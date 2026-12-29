import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bm25Index } from '../src/memory/bm25.js';
import { CypherResultRow, CypherRunner, Neo4jGraphBackend } from '../src/memory/neo4jGraph.js';
import { MemoryStore } from '../src/memory/store.js';

const KNOWLEDGE_DIR = path.resolve(process.cwd(), 'knowledge');

class RecordingCypherRunner implements CypherRunner {
  public readonly calls: Array<{ cypher: string; params: Record<string, unknown>; mode: 'READ' | 'WRITE' }> = [];
  public readRows: Array<Record<string, unknown>> = [];
  public shouldFail = false;

  async run(
    cypher: string,
    params: Record<string, unknown> = {},
    mode: 'READ' | 'WRITE' = 'WRITE',
  ): Promise<CypherResultRow[]> {
    this.calls.push({ cypher, params, mode });
    if (this.shouldFail) {
      throw new Error('Neo4j connection refused');
    }
    if (mode === 'READ') {
      return this.readRows.map((row) => ({
        get: (key: string) => row[key],
      }));
    }
    return [];
  }

  async close(): Promise<void> {}
}

describe('Neo4jGraphBackend (GitOps mirror + RRF)', () => {
  it('syncs constraints, RootCause nodes, Fact nodes, IDF-weighted HAS_FACT edges, and prunes stale data', async () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const runner = new RecordingCypherRunner();
    const backend = new Neo4jGraphBackend(runner);

    const docs = store.getAllDocs();
    const res = await backend.syncDocs(docs);

    expect(res.syncedCauses).toBe(docs.length);
    expect(res.syncedFacts).toBeGreaterThan(docs.length);
    expect(res.syncedEdges).toBeGreaterThan(docs.length);

    // Schema uniqueness constraints
    expect(runner.calls[0]?.cypher).toContain('CREATE CONSTRAINT rc_id_unique');
    expect(runner.calls[1]?.cypher).toContain('CREATE CONSTRAINT fact_key_unique');

    // MERGE upserts for nodes and edges
    expect(runner.calls[2]?.cypher).toContain('MERGE (rc:RootCause');
    expect(runner.calls[3]?.cypher).toContain('MERGE (node:Fact');
    expect(runner.calls[4]?.cypher).toContain('MERGE (rc)-[r:HAS_FACT]->(f)');

    // Check that rare error code gets higher weight than common service
    const edgeRows = runner.calls[4]?.params.edges as Array<{ factKey: string; weight: number }>;
    const rareErr = edgeRows.find((e) => e.factKey === 'err:amount_error');
    const commonSvc = edgeRows.find((e) => e.factKey === 'svc:checkout-api');
    expect(rareErr).toBeDefined();
    expect(commonSvc).toBeDefined();
    expect(rareErr!.weight).toBeGreaterThan(commonSvc!.weight);

    // Stale pruning statements executed
    expect(runner.calls.some((c) => c.cypher.includes('DETACH DELETE rc'))).toBe(true);
    expect(runner.calls.some((c) => c.cypher.includes('DELETE r'))).toBe(true);
    expect(runner.calls.some((c) => c.cypher.includes('DELETE f'))).toBe(true);
  });

  it('fuses weighted Cypher traversal with BM25 via RRF and flags stale causes', async () => {
    const baseStore = new MemoryStore(KNOWLEDGE_DIR);
    const docs = baseStore.getAllDocs();
    const vocab = baseStore.getGraph().getFactVocabulary();
    const bm25 = new Bm25Index(docs.map((d) => ({ id: d.card.id, text: `${d.card.title} ${d.summary}` })));

    const runner = new RecordingCypherRunner();
    runner.readRows = [
      {
        id: 'RC-0001',
        score: 9.0,
        matchedFacts: ['err:amount_error'],
        neighbors: [{ id: 'RC-0002', w: 1.5 }],
      },
    ];
    const backend = new Neo4jGraphBackend(runner);

    const results = await backend.search(
      'Customer paid UPI no order AMOUNT_ERROR',
      docs,
      bm25,
      vocab,
      { topK: 3 },
    );

    expect(results[0]?.id).toBe('RC-0001');
    expect(results[0]?.mode).toBe('neo4j+bm25');
    expect(results[0]?.matchedFacts).toContain('err:amount_error');
    expect(results.some((r) => r.id === 'RC-0002')).toBe(true);

    // Check read-only access mode used for search query
    expect(runner.calls[0]?.mode).toBe('READ');

    // Staleness penalty lowers score
    const staleResults = await backend.search(
      'Customer paid UPI no order AMOUNT_ERROR',
      docs,
      bm25,
      vocab,
      { topK: 3, isCodeStale: (loc) => loc.includes('PaymentOutcomeHandler') },
    );
    const rc1Normal = results.find((r) => r.id === 'RC-0001')!;
    const rc1Stale = staleResults.find((r) => r.id === 'RC-0001')!;
    expect(rc1Stale.stale).toBe(true);
    expect(rc1Stale.score).toBeLessThan(rc1Normal.score);
  });

  it('uses Neo4j via MemoryStore.findSimilarAsync and falls back to in-memory PPR+BM25 on failure', async () => {
    const runner = new RecordingCypherRunner();
    runner.readRows = [
      {
        id: 'RC-0001',
        score: 8.5,
        matchedFacts: ['err:amount_error'],
        neighbors: [],
      },
    ];
    const backend = new Neo4jGraphBackend(runner);
    const store = new MemoryStore(KNOWLEDGE_DIR, backend);

    const online = await store.findSimilarAsync('AMOUNT_ERROR', 3);
    expect(online.mode).toBe('neo4j+bm25');
    expect(online.matches[0]?.id).toBe('RC-0001');

    // Simulate Neo4j outage -> seamless fallback to in-memory PPR+BM25
    runner.shouldFail = true;
    const fallback = await store.findSimilarAsync('AMOUNT_ERROR', 3);
    expect(fallback.mode).toBe('graph+bm25');
    expect(fallback.matches[0]?.id).toBe('RC-0001');
  });
});
