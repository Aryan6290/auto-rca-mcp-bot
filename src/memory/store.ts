import fs from 'node:fs';
import path from 'node:path';
import { RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';
import { CodeStalenessChecker, KnowledgeGraph } from './graph.js';
import { Neo4jGraphBackend, Neo4jSyncResult } from './neo4jGraph.js';
import { parseRootCauseMarkdown, regenerateIndex, serializeRootCause } from './parser.js';

export interface PatternEntry {
  symptom: string;
  pattern: string;
  likelyCause: string;
  firstCheck: string;
}

function parsePatternRouter(markdown: string): PatternEntry[] {
  const entries: PatternEntry[] = [];
  const lines = markdown.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || trimmed.includes('---') || /\|\s*Symptom\s*\|/i.test(trimmed)) {
      continue;
    }
    const cols = trimmed
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cols.length >= 4) {
      entries.push({
        symptom: cols[0],
        pattern: cols[1],
        likelyCause: cols[2],
        firstCheck: cols[3],
      });
    }
  }
  return entries;
}

export class MemoryStore {
  private docs: RootCauseDoc[] = [];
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
    if (fs.existsSync(this.rootCausesDir)) {
      const files = fs
        .readdirSync(this.rootCausesDir)
        .filter((f) => f.endsWith('.md'))
        .sort();
      for (const file of files) {
        const fullPath = path.join(this.rootCausesDir, file);
        const content = fs.readFileSync(fullPath, 'utf8');
        this.docs.push(parseRootCauseMarkdown(content, fullPath));
      }
    }

    this.graph = new KnowledgeGraph(this.docs);
    this.docBm25 = new Bm25Index(
      this.docs.map((doc) => ({
        id: doc.card.id,
        text: [
          doc.card.id,
          doc.card.title,
          doc.card.error_codes.join(' '),
          doc.card.log_signatures.join(' '),
          doc.card.code_locations.join(' '),
          doc.card.services.join(' '),
          doc.card.merchants.join(' '),
          doc.card.tickets.join(' '),
          doc.card.fix.join(' '),
          doc.summary,
          doc.symptoms.join(' '),
          doc.mechanism,
          doc.howToCheck.join(' '),
          doc.workaroundOrFix,
          doc.lessons.join(' '),
        ].join(' '),
      })),
    );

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
    return this.docs.find((d) => d.card.id === rcId);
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
    let maxNum = 0;
    for (const doc of this.docs) {
      const m = /^RC-(\d{4})$/.exec(doc.card.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `RC-${String(maxNum + 1).padStart(4, '0')}`;
  }

  hasNeo4j(): boolean {
    return Boolean(this.neo4j);
  }

  async syncNeo4j(): Promise<Neo4jSyncResult | null> {
    if (!this.neo4j) return null;
    return this.neo4j.syncDocs(this.docs);
  }

  async findSimilarAsync(
    query: string,
    topK = 3,
    options: { isCodeStale?: CodeStalenessChecker; simulateGraphFailure?: boolean } = {},
  ): Promise<{
    matches: SimilarMatch[];
    matchingPatterns: PatternEntry[];
    mode: 'graph+bm25' | 'neo4j+bm25' | 'bm25_fallback';
  }> {
    if (this.neo4j && !options.simulateGraphFailure) {
      try {
        const matches = await this.neo4j.search(
          query,
          this.docs,
          this.docBm25,
          this.graph.getFactVocabulary(),
          { topK, isCodeStale: options.isCodeStale },
        );
        const patternHits = this.patternBm25
          .search(query)
          .slice(0, 2)
          .map((h) => this.patterns[Number(h.id)])
          .filter((p): p is PatternEntry => Boolean(p));
        return { matches, matchingPatterns: patternHits, mode: 'neo4j+bm25' };
      } catch {
        // Gracefully fall back to in-memory PPR+BM25 when Neo4j is unreachable
        return this.findSimilar(query, topK, options);
      }
    }
    return this.findSimilar(query, topK, options);
  }

  findSimilar(
    query: string,
    topK = 3,
    options: { isCodeStale?: CodeStalenessChecker; simulateGraphFailure?: boolean } = {},
  ): { matches: SimilarMatch[]; matchingPatterns: PatternEntry[]; mode: 'graph+bm25' | 'neo4j+bm25' | 'bm25_fallback' } {
    let matches: SimilarMatch[];
    let mode: 'graph+bm25' | 'neo4j+bm25' | 'bm25_fallback' = 'graph+bm25';

    try {
      if (options.simulateGraphFailure) {
        throw new Error('Graph index temporarily unavailable');
      }
      matches = this.graph.search(query, {
        topK,
        isCodeStale: options.isCodeStale,
      });
      mode = matches[0]?.mode ?? 'bm25_fallback';
    } catch {
      mode = 'bm25_fallback';
      const fallbackBm25 = new Bm25Index(
        this.docs.map((d) => ({
          id: d.card.id,
          text: `${d.card.title} ${d.card.error_codes.join(' ')} ${d.summary} ${d.symptoms.join(' ')} ${d.mechanism}`,
        })),
      );
      matches = fallbackBm25
        .search(query)
        .slice(0, topK)
        .map((r) => {
          const doc = this.getDoc(r.id)!;
          return {
            id: doc.card.id,
            title: doc.card.title,
            status: doc.card.status,
            score: Number(r.score.toFixed(4)),
            pprScore: 0,
            bm25Score: Number(r.score.toFixed(4)),
            matchedFacts: [],
            summary: doc.summary,
            fix: doc.card.fix,
            howToCheck: doc.howToCheck,
            workaroundOrFix: doc.workaroundOrFix,
            lessons: doc.lessons,
            tickets: doc.card.tickets,
            seen: doc.card.seen,
            lastSeen: doc.card.last_seen,
            stale: false,
            staleReasons: [],
            mode: 'bm25_fallback' as const,
          };
        });
    }

    const patternHits = this.patternBm25
      .search(query)
      .slice(0, 2)
      .map((h) => this.patterns[Number(h.id)])
      .filter((p): p is PatternEntry => Boolean(p));

    return { matches, matchingPatterns: patternHits, mode };
  }

  upsertRootCauseContent(doc: RootCauseDoc): { filePath: string; content: string } {
    const filePath = path.join(this.rootCausesDir, `${doc.card.id}.md`);
    return { filePath, content: serializeRootCause(doc) };
  }

  buildIndexContent(docsOverride?: RootCauseDoc[]): string {
    return regenerateIndex(docsOverride ?? this.docs);
  }
}
