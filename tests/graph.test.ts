import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractFacts } from '../src/memory/extractor.js';
import { MemoryStore } from '../src/memory/store.js';

const KNOWLEDGE_DIR = path.resolve(process.cwd(), 'knowledge');

describe('KnowledgeGraph + BM25 + RRF', () => {
  it('extracts error codes, code symbols, ticket IDs, merchants, services, and log signatures', () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const vocab = store.getGraph().getFactVocabulary();
    const facts = extractFacts(
      'SUP-071 on Northwind Retail in checkout-api: PaymentOutcomeHandler logged ORDER DELTA DETECTED and threw AMOUNT_ERROR (PR #418)',
      vocab,
    );

    expect(facts.errorCodes).toContain('AMOUNT_ERROR');
    expect(facts.codeSymbols).toContain('PaymentOutcomeHandler');
    expect(facts.ticketIds).toContain('SUP-071');
    expect(facts.merchants).toContain('Northwind Retail');
    expect(facts.services).toContain('checkout-api');
    expect(facts.logSignatures).toContain('ORDER DELTA DETECTED');
    expect(facts.fixRefs).toContain('PR #418');
  });

  it('ranks RC-0001 #1 with explainability for prepaid AMOUNT_ERROR query', () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const result = store.findSimilar(
      'Customer paid with UPI, no order was created, refund was triggered, error says AMOUNT_ERROR after changing address.',
      3,
    );

    expect(result.mode).toBe('graph+bm25');
    expect(result.matches[0]?.id).toBe('RC-0001');
    expect(result.matches[0]?.matchedFacts).toContain('err:amount_error');
    expect(result.matchingPatterns.length).toBeGreaterThan(0);
  });

  it('surfaces neighboring cause via shared code fact even with different symptom words', () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const result = store.findSimilar('WebhookRetryConsumer saw null=[CartAlteration on retry', 3);
    expect(result.matches[0]?.id).toBe('RC-0002');
    expect(result.matches[0]?.pprScore).toBeGreaterThan(0);
    // RC-0005 shares WebhookRetryConsumer and should surface as a related neighbor
    expect(result.matches.some((m) => m.id === 'RC-0005')).toBe(true);
  });

  it('flags and gently lowers causes marked stale when code changed after last_seen', () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const normal = store.findSimilar('AMOUNT_ERROR', 3).matches[0]!;
    const stale = store.findSimilar('AMOUNT_ERROR', 3, {
      isCodeStale: (loc) => loc.includes('PaymentOutcomeHandler'),
    }).matches[0]!;

    expect(normal.stale).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.staleReasons.length).toBeGreaterThan(0);
    expect(stale.score).toBeLessThan(normal.score);
  });

  it('falls back cleanly to BM25 when graph is unavailable', () => {
    const store = new MemoryStore(KNOWLEDGE_DIR);
    const res = store.findSimilar('coupon free shipping stacking rule', 3, {
      simulateGraphFailure: true,
    });
    expect(res.mode).toBe('bm25_fallback');
    expect(res.matches[0]?.id).toBe('RC-0003');
  });
});
