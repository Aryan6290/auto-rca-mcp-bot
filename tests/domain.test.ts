import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyTicketType, hasSufficientIdentifiers } from '../src/domain/rcaPolicy.js';
import {
  allocateNextRcId,
  appendLessonWithCap,
  hasUsefulResolution,
  recordTicketMatchOnDoc,
} from '../src/domain/rootCauseEntity.js';
import { fuseAndRankRootCauses } from '../src/memory/ranking.js';
import { hmacSha256Hex, sha256Hex, timingSafeEqualStr } from '../src/shared/crypto.js';
import {
  appendNdjsonLine,
  atomicWriteJson,
  readJsonOrDefault,
  readNdjsonLines,
} from '../src/shared/persistence.js';
import { RootCauseDoc, Ticket } from '../src/types/rca.js';

function sampleTicket(overrides: Partial<Ticket> = {}): Ticket {
  const now = new Date().toISOString();
  return {
    id: 'SUP-500',
    title: 'Sample bug',
    description: 'Details',
    state: 'Triage',
    labels: [],
    comments: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function sampleDoc(id: string, seen = 1, lastSeen = '2026-12-20'): RootCauseDoc {
  return {
    card: {
      id,
      title: `Cause ${id}`,
      status: 'open',
      error_codes: ['ERR_ONE'],
      log_signatures: [],
      code_locations: ['checkout-api:Handler'],
      services: ['checkout-api'],
      merchants: [],
      tickets: ['SUP-1'],
      fix: [],
      seen,
      last_seen: lastSeen,
    },
    filePath: `/tmp/${id}.md`,
    summary: 'Summary',
    symptoms: [],
    mechanism: 'Mechanism',
    howToCheck: [],
    workaroundOrFix: 'None',
    lessons: [],
  };
}

describe('Pure Domain Policies & RootCause Entity', () => {
  it('classifies tickets and checks identifier sufficiency', () => {
    expect(classifyTicketType(sampleTicket({ title: 'Feature request: export CSV' }))).toBe('enhancement');
    expect(classifyTicketType(sampleTicket({ title: 'Coupon not applying on cart' }))).toBe('config');
    expect(classifyTicketType(sampleTicket({ title: 'Checkout crash on submit' }))).toBe('bug');

    expect(hasSufficientIdentifiers(sampleTicket({ description: 'no info here' }))).toBe(false);
    expect(hasSufficientIdentifiers(sampleTicket({ description: 'Saw AMOUNT_ERROR on submit' }))).toBe(true);
    expect(hasSufficientIdentifiers(sampleTicket({ description: 'check order ORD-123' }))).toBe(true);
  });

  it('allocates next RC ID, records ticket matches idempotently, and enforces FIFO-5 lessons', () => {
    expect(allocateNextRcId([])).toBe('RC-0001');
    expect(allocateNextRcId(['RC-0001', 'RC-0015', 'RC-0009'])).toBe('RC-0016');

    const doc = sampleDoc('RC-0001');
    recordTicketMatchOnDoc(doc, ['SUP-1', 'SUP-2'], '2026-12-29', {
      fixRefs: ['PR #99'],
      errorCodes: ['ERR_TWO'],
    });
    expect(doc.card.tickets).toEqual(['SUP-1', 'SUP-2']);
    expect(doc.card.seen).toBe(2);
    expect(doc.card.last_seen).toBe('2026-12-29');
    expect(doc.card.fix).toEqual(['PR #99']);
    expect(doc.card.error_codes).toEqual(['ERR_ONE', 'ERR_TWO']);

    for (let i = 1; i <= 7; i++) {
      appendLessonWithCap(doc, `Lesson ${i}`);
    }
    expect(doc.lessons).toHaveLength(5);
    expect(doc.lessons[0]).toBe('Lesson 3');
    expect(doc.lessons[4]).toBe('Lesson 7');

    expect(hasUsefulResolution(sampleTicket())).toBe(false);
    expect(
      hasUsefulResolution(
        sampleTicket({
          comments: [{ id: 'c1', author: 'eng', body: 'Fixed by preserving idempotency key.', createdAt: '' }],
        }),
      ),
    ).toBe(true);
  });
});

describe('Shared RRF Ranking', () => {
  it('keeps tie-breaker boosts smaller than the RRF rank-1 vs rank-2 gap', () => {
    const doc1 = sampleDoc('RC-0001', 1); // rank #1, low seen count
    const doc2 = sampleDoc('RC-0002', 50); // rank #2, very high seen count
    const docsById = new Map([
      ['RC-0001', doc1],
      ['RC-0002', doc2],
    ]);

    const ranked = fuseAndRankRootCauses({
      docsById,
      graphScores: new Map([
        ['RC-0001', 10],
        ['RC-0002', 2],
      ]),
      bm25Scores: new Map(),
      matchedFactsById: new Map(),
      mode: 'graph+bm25',
      topK: 2,
      currentYear: 2026,
    });

    expect(ranked[0]?.id).toBe('RC-0001');
    expect(ranked[1]?.id).toBe('RC-0002');
  });
});

describe('Shared Persistence & Crypto Helpers', () => {
  it('handles atomic JSON writes and NDJSON append/read cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-shared-'));
    try {
      const jsonPath = path.join(tmp, 'nested', 'data.json');
      expect(readJsonOrDefault(jsonPath, () => ({ ok: false }))).toEqual({ ok: false });
      atomicWriteJson(jsonPath, { ok: true, n: 42 });
      expect(readJsonOrDefault(jsonPath, () => ({ ok: false }))).toEqual({ ok: true, n: 42 });

      const ndPath = path.join(tmp, 'log.ndjson');
      appendNdjsonLine(ndPath, { a: 1 });
      appendNdjsonLine(ndPath, { a: 2 });
      expect(readNdjsonLines<{ a: number }>(ndPath)).toEqual([{ a: 1 }, { a: 2 }]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes deterministic SHA-256, HMAC, and timing-safe comparisons', () => {
    expect(sha256Hex('abc')).toBe(sha256Hex('abc'));
    expect(hmacSha256Hex('payload', 'secret')).toBe(hmacSha256Hex('payload', 'secret'));
    expect(timingSafeEqualStr('abc', 'abc')).toBe(true);
    expect(timingSafeEqualStr('abc', 'abd')).toBe(false);
    expect(timingSafeEqualStr('abc', 'abcd')).toBe(false);
  });
});
