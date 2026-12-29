import neo4j, { Driver } from 'neo4j-driver';
import { RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';
import { extractFacts, FactVocabulary } from './extractor.js';
import {
  CodeStalenessChecker,
  computeBipartiteGraphData,
  extractedToSeedWeights,
} from './graph.js';

export interface CypherResultRow {
  get(key: string): unknown;
}

export interface CypherRunner {
  run(
    cypher: string,
    params?: Record<string, unknown>,
    mode?: 'READ' | 'WRITE',
  ): Promise<CypherResultRow[]>;
  close(): Promise<void>;
}

export class Neo4jDriverRunner implements CypherRunner {
  private readonly driver: Driver;

  constructor(
    uri: string,
    user: string,
    password: string,
    private readonly database: string = 'neo4j',
  ) {
    this.driver = neo4j.driver(uri, neo4j.auth.basic(user, password));
  }

  async run(
    cypher: string,
    params: Record<string, unknown> = {},
    mode: 'READ' | 'WRITE' = 'WRITE',
  ): Promise<CypherResultRow[]> {
    const session = this.driver.session({
      database: this.database,
      defaultAccessMode: mode === 'READ' ? neo4j.session.READ : neo4j.session.WRITE,
    });
    try {
      const result = await session.run(cypher, params);
      return result.records.map((rec) => ({
        get: (key: string) => rec.get(key),
      }));
    } finally {
      await session.close();
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}

export interface Neo4jSyncResult {
  syncedCauses: number;
  syncedFacts: number;
  syncedEdges: number;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object' && 'toNumber' in value) {
    return (value as { toNumber(): number }).toNumber();
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * GitOps Neo4j graph backend:
 * - Git-tracked `knowledge/root-causes/*.md` remains the single source of truth.
 * - `syncDocs()` mirrors the exact IDF-weighted bipartite graph into Neo4j via idempotent MERGE + pruning.
 * - `search()` executes weighted 1-hop + 3-hop Cypher traversal and fuses with BM25 via RRF.
 */
export class Neo4jGraphBackend {
  constructor(private readonly runner: CypherRunner) {}

  async ensureSchema(): Promise<void> {
    await this.runner.run(
      'CREATE CONSTRAINT rc_id_unique IF NOT EXISTS FOR (rc:RootCause) REQUIRE rc.id IS UNIQUE',
      {},
      'WRITE',
    );
    await this.runner.run(
      'CREATE CONSTRAINT fact_key_unique IF NOT EXISTS FOR (f:Fact) REQUIRE f.key IS UNIQUE',
      {},
      'WRITE',
    );
  }

  async syncDocs(docs: RootCauseDoc[]): Promise<Neo4jSyncResult> {
    await this.ensureSchema();
    const bipartite = computeBipartiteGraphData(docs);

    const causeRows = bipartite.causeNodes.map((doc) => ({
      id: doc.card.id,
      title: doc.card.title,
      status: doc.card.status,
      seen: doc.card.seen,
      last_seen: doc.card.last_seen,
      summary: doc.summary,
    }));
    const validCauseIds = causeRows.map((c) => c.id);

    const factRows = bipartite.factNodes.map((f) => ({
      key: f.key,
      type: f.type,
      value: f.value,
      degree: f.degree,
    }));

    const edgeRows = bipartite.edges.map((e) => ({
      causeId: e.causeId,
      factKey: e.factKey,
      type: e.type,
      weight: Number(e.weight.toFixed(6)),
    }));

    // 1. Upsert RootCause nodes
    await this.runner.run(
      `UNWIND $causes AS c
       MERGE (rc:RootCause {id: c.id})
       SET rc.title = c.title,
           rc.status = c.status,
           rc.seen = c.seen,
           rc.last_seen = c.last_seen,
           rc.summary = c.summary`,
      { causes: causeRows },
      'WRITE',
    );

    // 2. Upsert Fact nodes
    await this.runner.run(
      `UNWIND $facts AS f
       MERGE (node:Fact {key: f.key})
       SET node.type = f.type,
           node.value = f.value,
           node.degree = f.degree`,
      { facts: factRows },
      'WRITE',
    );

    // 3. Upsert weighted HAS_FACT edges
    await this.runner.run(
      `UNWIND $edges AS e
       MATCH (rc:RootCause {id: e.causeId})
       MATCH (f:Fact {key: e.factKey})
       MERGE (rc)-[r:HAS_FACT]->(f)
       SET r.type = e.type,
           r.weight = e.weight`,
      { edges: edgeRows },
      'WRITE',
    );

    // 4. Prune RootCause nodes removed from git
    await this.runner.run(
      `MATCH (rc:RootCause)
       WHERE NOT rc.id IN $validIds
       DETACH DELETE rc`,
      { validIds: validCauseIds },
      'WRITE',
    );

    // 5. Prune stale HAS_FACT edges no longer present in git
    await this.runner.run(
      `MATCH (rc:RootCause)-[r:HAS_FACT]->(f:Fact)
       WHERE NOT (rc.id + '|' + f.key) IN $validPairs
       DELETE r`,
      { validPairs: edgeRows.map((e) => `${e.causeId}|${e.factKey}`) },
      'WRITE',
    );

    // 6. Prune orphaned Fact nodes
    await this.runner.run(
      `MATCH (f:Fact)
       WHERE NOT (f)<-[:HAS_FACT]-()
       DELETE f`,
      {},
      'WRITE',
    );

    return {
      syncedCauses: causeRows.length,
      syncedFacts: factRows.length,
      syncedEdges: edgeRows.length,
    };
  }

  async search(
    query: string,
    docs: RootCauseDoc[],
    bm25: Bm25Index,
    vocab: FactVocabulary,
    options: {
      topK?: number;
      currentYear?: number;
      isCodeStale?: CodeStalenessChecker;
    } = {},
  ): Promise<SimilarMatch[]> {
    const topK = options.topK ?? 3;
    const currentYear = options.currentYear ?? new Date().getFullYear();
    const docsById = new Map(docs.map((d) => [d.card.id, d]));

    const bm25Results = bm25.search(query);
    const bm25ScoreMap = new Map(bm25Results.map((r) => [r.id, r.score]));
    const bm25RankMap = new Map(bm25Results.map((r, idx) => [r.id, idx + 1]));

    const extracted = extractFacts(query, vocab);
    const seedWeights = extractedToSeedWeights(extracted);
    const seeds = [...seedWeights.entries()].map(([key, weight]) => ({ key, weight }));

    const graphScoreMap = new Map<string, number>();
    const matchedFactsMap = new Map<string, string[]>();

    if (seeds.length > 0) {
      // Weighted 1-hop direct match + damped 3-hop shared-fact neighbor spread
      const cypher = `
        UNWIND $seeds AS seed
        MATCH (sf:Fact {key: seed.key})<-[r1:HAS_FACT]-(rc1:RootCause)
        WITH rc1, sf.key AS matchedKey, seed.weight * r1.weight AS directContribution
        WITH rc1, sum(directContribution) AS directScore, collect(DISTINCT matchedKey) AS directFacts
        OPTIONAL MATCH (rc1)-[r2:HAS_FACT]->(shared:Fact)<-[r3:HAS_FACT]-(neighbor:RootCause)
        WHERE neighbor.id <> rc1.id
        WITH rc1, directScore, directFacts,
             collect(DISTINCT { id: neighbor.id, w: 0.15 * directScore * (CASE WHEN r2.weight < r3.weight THEN r2.weight ELSE r3.weight END) }) AS neighbors
        RETURN rc1.id AS id, directScore AS score, directFacts AS matchedFacts, neighbors AS neighbors
      `;

      const rows = await this.runner.run(cypher, { seeds }, 'READ');
      for (const row of rows) {
        const id = String(row.get('id'));
        const score = toNumber(row.get('score'));
        const rawFacts = row.get('matchedFacts');
        const facts = Array.isArray(rawFacts) ? rawFacts.map(String) : [];

        graphScoreMap.set(id, (graphScoreMap.get(id) ?? 0) + score);
        const existingFacts = new Set(matchedFactsMap.get(id) ?? []);
        for (const f of facts) existingFacts.add(f);
        matchedFactsMap.set(id, [...existingFacts].sort());

        const rawNeighbors = row.get('neighbors');
        if (Array.isArray(rawNeighbors)) {
          for (const n of rawNeighbors) {
            if (!n || typeof n !== 'object') continue;
            const nObj = n as { id?: unknown; w?: unknown };
            if (!nObj.id) continue;
            const nId = String(nObj.id);
            const nWeight = toNumber(nObj.w);
            if (nWeight > 0) {
              graphScoreMap.set(nId, (graphScoreMap.get(nId) ?? 0) + nWeight);
            }
          }
        }
      }
    }

    const graphSorted = [...graphScoreMap.entries()].sort((a, b) => b[1] - a[1]);
    const graphRankMap = new Map(graphSorted.map(([id], idx) => [id, idx + 1]));
    const rrfK = 60;

    const candidates = new Set<string>([...graphRankMap.keys(), ...bm25RankMap.keys()]);
    const scored: SimilarMatch[] = [];

    for (const rcId of candidates) {
      const doc = docsById.get(rcId);
      if (!doc) continue;

      const gRank = graphRankMap.get(rcId);
      const bRank = bm25RankMap.get(rcId);

      let score = 0;
      if (gRank !== undefined) score += 1 / (rrfK + gRank);
      if (bRank !== undefined) score += 1 / (rrfK + bRank);

      // Gentle tie-breaker boosts scaled below the RRF rank-1 vs rank-2 gap
      const seenBoost = Math.min(0.00025, Math.log1p(doc.card.seen) * 0.00008);
      score += seenBoost;

      const lastSeenYear = Number(doc.card.last_seen.slice(0, 4));
      if (Number.isFinite(lastSeenYear) && lastSeenYear >= currentYear) {
        score += 0.0001;
      }

      const staleReasons: string[] = [];
      if (options.isCodeStale) {
        for (const loc of doc.card.code_locations) {
          if (options.isCodeStale(loc, doc.card.last_seen)) {
            staleReasons.push(`code changed since ${doc.card.last_seen}: ${loc}`);
          }
        }
      }
      const stale = staleReasons.length > 0;
      if (stale) score *= 0.88;

      scored.push({
        id: doc.card.id,
        title: doc.card.title,
        status: doc.card.status,
        score: Number(score.toFixed(6)),
        pprScore: Number((graphScoreMap.get(rcId) ?? 0).toFixed(6)),
        bm25Score: Number((bm25ScoreMap.get(rcId) ?? 0).toFixed(4)),
        matchedFacts: matchedFactsMap.get(rcId) ?? [],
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
        mode: 'neo4j+bm25',
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
