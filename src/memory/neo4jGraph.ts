import neo4j, { Driver } from 'neo4j-driver';
import { RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';
import { extractFacts, FactVocabulary } from './extractor.js';
import { computeBipartiteGraphData, extractedToSeedWeights } from './graph.js';
import { CodeStalenessChecker, fuseAndRankRootCauses } from './ranking.js';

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
      return result.records.map((rec) => ({ get: (key: string) => rec.get(key) }));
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

const NEIGHBOR_SPREAD_QUERY = `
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

    await this.runner.run(
      `UNWIND $causes AS c
       MERGE (rc:RootCause {id: c.id})
       SET rc.title = c.title, rc.status = c.status, rc.seen = c.seen, rc.last_seen = c.last_seen, rc.summary = c.summary`,
      { causes: causeRows },
      'WRITE',
    );
    await this.runner.run(
      `UNWIND $facts AS f
       MERGE (node:Fact {key: f.key})
       SET node.type = f.type, node.value = f.value, node.degree = f.degree`,
      { facts: factRows },
      'WRITE',
    );
    await this.runner.run(
      `UNWIND $edges AS e
       MATCH (rc:RootCause {id: e.causeId})
       MATCH (f:Fact {key: e.factKey})
       MERGE (rc)-[r:HAS_FACT]->(f)
       SET r.type = e.type, r.weight = e.weight`,
      { edges: edgeRows },
      'WRITE',
    );
    await this.runner.run(
      'MATCH (rc:RootCause) WHERE NOT rc.id IN $validIds DETACH DELETE rc',
      { validIds: causeRows.map((c) => c.id) },
      'WRITE',
    );
    await this.runner.run(
      "MATCH (rc:RootCause)-[r:HAS_FACT]->(f:Fact) WHERE NOT (rc.id + '|' + f.key) IN $validPairs DELETE r",
      { validPairs: edgeRows.map((e) => `${e.causeId}|${e.factKey}`) },
      'WRITE',
    );
    await this.runner.run('MATCH (f:Fact) WHERE NOT (f)<-[:HAS_FACT]-() DELETE f', {}, 'WRITE');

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
    options: { topK?: number; currentYear?: number; isCodeStale?: CodeStalenessChecker } = {},
  ): Promise<SimilarMatch[]> {
    const docsById = new Map(docs.map((d) => [d.card.id, d]));
    const bm25Scores = new Map(bm25.search(query).map((r) => [r.id, r.score]));
    const seeds = [...extractedToSeedWeights(extractFacts(query, vocab)).entries()].map(
      ([key, weight]) => ({ key, weight }),
    );

    const graphScores = new Map<string, number>();
    const matchedFactsById = new Map<string, string[]>();

    if (seeds.length > 0) {
      const rows = await this.runner.run(NEIGHBOR_SPREAD_QUERY, { seeds }, 'READ');
      for (const row of rows) {
        const id = String(row.get('id'));
        graphScores.set(id, (graphScores.get(id) ?? 0) + toNumber(row.get('score')));

        const rawFacts = row.get('matchedFacts');
        if (Array.isArray(rawFacts)) {
          const merged = new Set([...(matchedFactsById.get(id) ?? []), ...rawFacts.map(String)]);
          matchedFactsById.set(id, [...merged]);
        }

        const rawNeighbors = row.get('neighbors');
        if (Array.isArray(rawNeighbors)) {
          for (const n of rawNeighbors) {
            if (!n || typeof n !== 'object') continue;
            const nObj = n as { id?: unknown; w?: unknown };
            const nWeight = toNumber(nObj.w);
            if (nObj.id && nWeight > 0) {
              const nId = String(nObj.id);
              graphScores.set(nId, (graphScores.get(nId) ?? 0) + nWeight);
            }
          }
        }
      }
    }

    return fuseAndRankRootCauses({
      docsById,
      graphScores,
      bm25Scores,
      matchedFactsById,
      mode: 'neo4j+bm25',
      topK: options.topK,
      currentYear: options.currentYear,
      isCodeStale: options.isCodeStale,
    });
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
