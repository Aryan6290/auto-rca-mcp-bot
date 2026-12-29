import { ExtractedFacts, RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';
import { buildVocabulary, extractFacts, FactVocabulary } from './extractor.js';

export type FactType = 'err' | 'code' | 'log' | 'ticket' | 'fix' | 'merchant' | 'svc';

export const FACT_TYPE_WEIGHTS: Record<FactType, number> = {
  err: 3.0,
  code: 3.0,
  log: 2.2,
  ticket: 1.5,
  fix: 1.5,
  merchant: 1.0,
  svc: 0.6,
};

interface Edge {
  to: string;
  weight: number;
}

export type CodeStalenessChecker = (codeLocation: string, lastSeen: string) => boolean;

function canonicalFactKey(type: FactType, rawValue: string): string {
  const cleaned = rawValue.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${type}:${cleaned}`;
}

function codeLocationKeys(loc: string): string[] {
  const keys = new Set<string>();
  keys.add(canonicalFactKey('code', loc));
  const afterColon = loc.includes(':') ? loc.split(':').slice(1).join(':') : loc;
  const baseName = afterColon.split('/').pop()?.replace(/\.[a-z]+$/i, '') ?? afterColon;
  if (baseName) {
    keys.add(canonicalFactKey('code', baseName));
  }
  return [...keys];
}

function docToFactKeys(doc: RootCauseDoc): Array<{ key: string; type: FactType }> {
  const items: Array<{ key: string; type: FactType }> = [];
  const seen = new Set<string>();
  const add = (type: FactType, key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      items.push({ key, type });
    }
  };

  for (const e of doc.card.error_codes) add('err', canonicalFactKey('err', e));
  for (const c of doc.card.code_locations) {
    for (const k of codeLocationKeys(c)) add('code', k);
  }
  for (const l of doc.card.log_signatures) add('log', canonicalFactKey('log', l));
  for (const t of doc.card.tickets) add('ticket', canonicalFactKey('ticket', t));
  for (const f of doc.card.fix) {
    add('fix', canonicalFactKey('fix', f));
    for (const tm of f.match(/\b[A-Z]{2,6}-\d+\b/g) ?? []) {
      add('ticket', canonicalFactKey('ticket', tm));
    }
    for (const pm of f.match(/\bPR\s*#?\d+\b/gi) ?? []) {
      add('fix', canonicalFactKey('fix', pm));
    }
  }
  for (const m of doc.card.merchants) add('merchant', canonicalFactKey('merchant', m));
  for (const s of doc.card.services) add('svc', canonicalFactKey('svc', s));

  return items;
}

export function extractedToSeedWeights(facts: ExtractedFacts): Map<string, number> {
  const seeds = new Map<string, number>();
  const bump = (key: string, weight: number) => {
    seeds.set(key, Math.max(seeds.get(key) ?? 0, weight));
  };

  for (const e of facts.errorCodes) bump(canonicalFactKey('err', e), FACT_TYPE_WEIGHTS.err);
  for (const c of facts.codeSymbols) {
    for (const k of codeLocationKeys(c)) bump(k, FACT_TYPE_WEIGHTS.code);
  }
  for (const l of facts.logSignatures) bump(canonicalFactKey('log', l), FACT_TYPE_WEIGHTS.log);
  for (const t of facts.ticketIds) bump(canonicalFactKey('ticket', t), FACT_TYPE_WEIGHTS.ticket);
  for (const f of facts.fixRefs) bump(canonicalFactKey('fix', f), FACT_TYPE_WEIGHTS.fix);
  for (const m of facts.merchants) bump(canonicalFactKey('merchant', m), FACT_TYPE_WEIGHTS.merchant);
  for (const s of facts.services) bump(canonicalFactKey('svc', s), FACT_TYPE_WEIGHTS.svc);

  return seeds;
}

export interface BipartiteFactNode {
  key: string;
  type: FactType;
  value: string;
  degree: number;
}

export interface BipartiteEdge {
  causeId: string;
  factKey: string;
  type: FactType;
  weight: number;
}

export interface BipartiteGraphData {
  causeNodes: RootCauseDoc[];
  factNodes: BipartiteFactNode[];
  edges: BipartiteEdge[];
  factToCauses: Map<string, Set<string>>;
}

export function computeBipartiteGraphData(docs: RootCauseDoc[]): BipartiteGraphData {
  const factDegrees = new Map<string, number>();
  const factMeta = new Map<string, { type: FactType; value: string }>();
  const factToCauses = new Map<string, Set<string>>();
  const docFacts = new Map<string, Array<{ key: string; type: FactType }>>();

  for (const doc of docs) {
    const facts = docToFactKeys(doc);
    docFacts.set(doc.card.id, facts);
    for (const { key, type } of facts) {
      factDegrees.set(key, (factDegrees.get(key) ?? 0) + 1);
      if (!factMeta.has(key)) {
        const value = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
        factMeta.set(key, { type, value });
      }
      const set = factToCauses.get(key) ?? new Set<string>();
      set.add(doc.card.id);
      factToCauses.set(key, set);
    }
  }

  const factNodes: BipartiteFactNode[] = [];
  for (const [key, meta] of factMeta.entries()) {
    factNodes.push({
      key,
      type: meta.type,
      value: meta.value,
      degree: factDegrees.get(key) ?? 1,
    });
  }

  const edges: BipartiteEdge[] = [];
  for (const doc of docs) {
    const facts = docFacts.get(doc.card.id) ?? [];
    for (const { key, type } of facts) {
      const degree = factDegrees.get(key) ?? 1;
      // Rare facts (degree 1) keep full weight; high-degree facts (e.g. common services) decay logarithmically
      const weight = FACT_TYPE_WEIGHTS[type] / Math.log2(1 + degree);
      edges.push({ causeId: doc.card.id, factKey: key, type, weight });
    }
  }

  return {
    causeNodes: docs,
    factNodes,
    edges,
    factToCauses,
  };
}

export class KnowledgeGraph {
  private readonly docsById = new Map<string, RootCauseDoc>();
  private readonly causeNodes = new Map<string, string>(); // cause:<id> -> <id>
  private readonly adjacency = new Map<string, Edge[]>();
  private readonly factToCauses: Map<string, Set<string>>;
  private readonly vocab: FactVocabulary;
  private readonly bm25: Bm25Index;

  constructor(private readonly docs: RootCauseDoc[]) {
    for (const doc of docs) {
      this.docsById.set(doc.card.id, doc);
      this.causeNodes.set(`cause:${doc.card.id}`, doc.card.id);
    }

    this.vocab = buildVocabulary(docs);

    const bipartite = computeBipartiteGraphData(docs);
    this.factToCauses = bipartite.factToCauses;

    const addEdge = (from: string, to: string, weight: number) => {
      const list = this.adjacency.get(from) ?? [];
      list.push({ to, weight });
      this.adjacency.set(from, list);
    };

    for (const edge of bipartite.edges) {
      const causeNode = `cause:${edge.causeId}`;
      addEdge(causeNode, edge.factKey, edge.weight);
      addEdge(edge.factKey, causeNode, edge.weight);
    }

    // Build parallel BM25 index
    const bm25Docs = docs.map((doc) => ({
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
    }));
    this.bm25 = new Bm25Index(bm25Docs);
  }

  getFactVocabulary(): FactVocabulary {
    return this.vocab;
  }

  private runPersonalizedPageRank(seedMap: Map<string, number>, iterations = 40, alpha = 0.25): Map<string, number> {
    const activeSeeds = new Map<string, number>();
    let totalSeed = 0;

    for (const [key, weight] of seedMap.entries()) {
      if (this.adjacency.has(key)) {
        activeSeeds.set(key, weight);
        totalSeed += weight;
      }
    }

    if (totalSeed === 0) return new Map();

    // Normalized personalization vector p
    const p = new Map<string, number>();
    for (const [key, weight] of activeSeeds.entries()) {
      p.set(key, weight / totalSeed);
    }

    // Initialize rank r = p
    let r = new Map<string, number>(p);

    for (let iter = 0; iter < iterations; iter++) {
      const next = new Map<string, number>();
      // Teleport back to seed facts
      for (const [node, prob] of p.entries()) {
        next.set(node, alpha * prob);
      }

      // Propagate (1 - alpha) along normalized outgoing edges
      for (const [node, mass] of r.entries()) {
        if (mass === 0) continue;
        const edges = this.adjacency.get(node);
        if (!edges || edges.length === 0) {
          // Dangling node redistributes to p
          for (const [seedNode, prob] of p.entries()) {
            next.set(seedNode, (next.get(seedNode) ?? 0) + (1 - alpha) * mass * prob);
          }
          continue;
        }
        const totalOut = edges.reduce((sum, e) => sum + e.weight, 0);
        const share = ((1 - alpha) * mass) / totalOut;
        for (const edge of edges) {
          next.set(edge.to, (next.get(edge.to) ?? 0) + share * edge.weight);
        }
      }

      r = next;
    }

    const causeScores = new Map<string, number>();
    for (const [causeNode, rcId] of this.causeNodes.entries()) {
      const score = r.get(causeNode) ?? 0;
      if (score > 0) {
        causeScores.set(rcId, score);
      }
    }
    return causeScores;
  }

  search(
    query: string,
    options: {
      topK?: number;
      currentYear?: number;
      isCodeStale?: CodeStalenessChecker;
      forceBm25Only?: boolean;
    } = {},
  ): SimilarMatch[] {
    const topK = options.topK ?? 3;
    const currentYear = options.currentYear ?? new Date().getFullYear();

    const bm25Results = this.bm25.search(query);
    const bm25ScoreMap = new Map(bm25Results.map((r) => [r.id, r.score]));
    const bm25RankMap = new Map(bm25Results.map((r, idx) => [r.id, idx + 1]));

    const extracted = extractFacts(query, this.vocab);
    const seedWeights = extractedToSeedWeights(extracted);
    const pprScores = options.forceBm25Only
      ? new Map<string, number>()
      : this.runPersonalizedPageRank(seedWeights);

    const pprSorted = [...pprScores.entries()].sort((a, b) => b[1] - a[1]);
    const pprRankMap = new Map(pprSorted.map(([id], idx) => [id, idx + 1]));

    const usedGraph = pprSorted.length > 0 && !options.forceBm25Only;
    const rrfK = 60;

    const candidates = new Set<string>([...pprRankMap.keys(), ...bm25RankMap.keys()]);
    const scored: SimilarMatch[] = [];

    for (const rcId of candidates) {
      const doc = this.docsById.get(rcId);
      if (!doc) continue;

      const pprRank = pprRankMap.get(rcId);
      const bm25Rank = bm25RankMap.get(rcId);

      // Reciprocal Rank Fusion
      let score = 0;
      if (pprRank !== undefined) score += 1 / (rrfK + pprRank);
      if (bm25Rank !== undefined) score += 1 / (rrfK + bm25Rank);

      // Gentle tie-breaker boost for frequently seen causes (scaled below RRF rank-1 vs rank-2 gap)
      const seenBoost = Math.min(0.00025, Math.log1p(doc.card.seen) * 0.00008);
      score += seenBoost;

      // Gentle tie-breaker boost for causes seen in the current year
      const lastSeenYear = Number(doc.card.last_seen.slice(0, 4));
      if (Number.isFinite(lastSeenYear) && lastSeenYear >= currentYear) {
        score += 0.0001;
      }

      // Check staleness if checker is provided
      const staleReasons: string[] = [];
      if (options.isCodeStale) {
        for (const loc of doc.card.code_locations) {
          if (options.isCodeStale(loc, doc.card.last_seen)) {
            staleReasons.push(`code changed since ${doc.card.last_seen}: ${loc}`);
          }
        }
      }
      const stale = staleReasons.length > 0;
      if (stale) {
        score *= 0.88; // gently lower stale causes
      }

      // Explainability: which query seed facts directly connected to this cause
      const matchedFacts: string[] = [];
      for (const factKey of seedWeights.keys()) {
        if (this.factToCauses.get(factKey)?.has(rcId)) {
          matchedFacts.push(factKey);
        }
      }

      scored.push({
        id: doc.card.id,
        title: doc.card.title,
        status: doc.card.status,
        score: Number(score.toFixed(6)),
        pprScore: Number((pprScores.get(rcId) ?? 0).toFixed(6)),
        bm25Score: Number((bm25ScoreMap.get(rcId) ?? 0).toFixed(4)),
        matchedFacts: matchedFacts.sort(),
        summary: doc.summary,
        fix: doc.card.fix,
        howToCheck: doc.howToCheck,
        workaroundOrFix: doc.workaroundOrFix,
        lessons: doc.lessons,
        tickets: doc.card.tickets,
        seen: doc.card.seen,
        lastSeen: doc.card.last_seen,
        stale,
        staleReasons,
        mode: usedGraph ? 'graph+bm25' : 'bm25_fallback',
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}
