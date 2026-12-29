import fs from 'node:fs';
import path from 'node:path';
import { allocateNextRcId } from '../domain/rootCauseEntity.js';
import { RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';
import { KnowledgeGraph } from './graph.js';
import { Neo4jGraphBackend, Neo4jSyncResult } from './neo4jGraph.js';
import { parseRootCauseMarkdown, regenerateIndex, serializeRootCause } from './parser.js';
import {
  buildRootCauseBm25Index,
  CodeStalenessChecker,
  fuseAndRankRootCauses,
} from './ranking.js';

export interface PatternEntry {
  symptom: string;
  pattern: string;
  likelyCause: string;
  firstCheck: string;
}

export interface SimilarSearchResult {
  matches: SimilarMatch[];
  matchingPatterns: PatternEntry[];
  mode: SimilarMatch['mode'];
}

function parsePatternRouter(markdown: string): PatternEntry[] {
  const entries: PatternEntry[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || trimmed.includes('---') || /\|\s*Symptom\s*\|/i.test(trimmed)) {
      continue;
    }
    const cols = trimmed.split('|').map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 4) {
      entries.push({ symptom: cols[0], pattern: cols[1], likelyCause: cols[2], firstCheck: cols[3] });
    }
  }
  return entries;
}

export class MemoryStore {
  private docs: RootCauseDoc[] = [];
  private docsById = new Map<string, RootCauseDoc>();
  private graph!: KnowledgeGraph;
  private docBm25!: Bm25Index;
  private patterns: PatternEntry[] = [];
  private referenceText = '';
  private patternBm25!: Bm25Index;

  constructor(
    private readonly knowledgeDir: string,
    private readonly neo4j?: Neo4jGraphBackend,
  ) {
    this.reload();
  }

  get rootCausesDir(): string {
    return path.join(this.knowledgeDir, 'root-causes');
  }

  get evalsDir(): string {
    return path.join(this.knowledgeDir, 'evals');
  }

  reload(): void {
    this.docs = [];
    this.docsById.clear();
    if (fs.existsSync(this.rootCausesDir)) {
      const files = fs.readdirSync(this.rootCausesDir).filter((f) => f.endsWith('.md')).sort();
      for (const file of files) {
        const fullPath = path.join(this.rootCausesDir, file);
        const doc = parseRootCauseMarkdown(fs.readFileSync(fullPath, 'utf8'), fullPath);
        this.docs.push(doc);
        this.docsById.set(doc.card.id, doc);
      }
    }

    this.docBm25 = buildRootCauseBm25Index(this.docs);
    this.graph = new KnowledgeGraph(this.docs, this.docBm25);

    const refPath = path.join(this.knowledgeDir, 'reference.md');
    this.referenceText = fs.existsSync(refPath) ? fs.readFileSync(refPath, 'utf8') : '';

    const patternPath = path.join(this.knowledgeDir, 'patterns', 'issue-router.md');
    this.patterns = fs.existsSync(patternPath)
      ? parsePatternRouter(fs.readFileSync(patternPath, 'utf8'))
      : [];
    this.patternBm25 = new Bm25Index(
      this.patterns.map((p, idx) => ({
        id: String(idx),
        text: `${p.symptom} ${p.pattern} ${p.likelyCause} ${p.firstCheck}`,
      })),
    );
  }

  getAllDocs(): RootCauseDoc[] {
    return [...this.docs];
  }

  getDoc(rcId: string): RootCauseDoc | undefined {
    return this.docsById.get(rcId);
  }

  getReference(): string {
    return this.referenceText;
  }

  getPatterns(): PatternEntry[] {
    return [...this.patterns];
  }

  getGraph(): KnowledgeGraph {
    return this.graph;
  }

  nextRcId(): string {
    return allocateNextRcId(this.docsById.keys());
  }

  hasNeo4j(): boolean {
    return Boolean(this.neo4j);
  }

  async syncNeo4j(): Promise<Neo4jSyncResult | null> {
    if (!this.neo4j) return null;
    return this.neo4j.syncDocs(this.docs);
  }

  private findMatchingPatterns(query: string): PatternEntry[] {
    return this.patternBm25
      .search(query)
      .slice(0, 2)
      .map((h) => this.patterns[Number(h.id)])
      .filter((p): p is PatternEntry => Boolean(p));
  }

  async findSimilarAsync(
    query: string,
    topK = 3,
    options: { isCodeStale?: CodeStalenessChecker; simulateGraphFailure?: boolean } = {},
  ): Promise<SimilarSearchResult> {
    if (this.neo4j && !options.simulateGraphFailure) {
      try {
        const matches = await this.neo4j.search(
          query,
          this.docs,
          this.docBm25,
          this.graph.getFactVocabulary(),
          { topK, isCodeStale: options.isCodeStale },
        );
        return { matches, matchingPatterns: this.findMatchingPatterns(query), mode: 'neo4j+bm25' };
      } catch {
        return this.findSimilar(query, topK, options);
      }
    }
    return this.findSimilar(query, topK, options);
  }

  findSimilar(
    query: string,
    topK = 3,
    options: { isCodeStale?: CodeStalenessChecker; simulateGraphFailure?: boolean } = {},
  ): SimilarSearchResult {
    try {
      if (options.simulateGraphFailure) {
        throw new Error('Graph index temporarily unavailable');
      }
      const matches = this.graph.search(query, { topK, isCodeStale: options.isCodeStale });
      return {
        matches,
        matchingPatterns: this.findMatchingPatterns(query),
        mode: matches[0]?.mode ?? 'bm25_fallback',
      };
    } catch {
      const bm25Scores = new Map(this.docBm25.search(query).map((r) => [r.id, r.score]));
      const matches = fuseAndRankRootCauses({
        docsById: this.docsById,
        graphScores: new Map(),
        bm25Scores,
        matchedFactsById: new Map(),
        mode: 'bm25_fallback',
        topK,
      });
      return { matches, matchingPatterns: this.findMatchingPatterns(query), mode: 'bm25_fallback' };
    }
  }

  upsertRootCauseContent(doc: RootCauseDoc): { filePath: string; content: string } {
    return {
      filePath: path.join(this.rootCausesDir, `${doc.card.id}.md`),
      content: serializeRootCause(doc),
    };
  }

  buildIndexContent(docsOverride?: RootCauseDoc[]): string {
    return regenerateIndex(docsOverride ?? this.docs);
  }
}
