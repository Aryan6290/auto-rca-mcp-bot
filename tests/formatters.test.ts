import { describe, expect, it } from 'vitest';
import {
  enforceRcaInvariants,
  formatPlainAnswer,
  formatRcaComments,
  hiddenMarkerForTicket,
} from '../src/tools/formatters.js';
import { RcaDraft } from '../src/types/rca.js';

describe('RCA Formatters & Deterministic Invariants', () => {
  it('demotes unverified code locations to suspected and forces confidence to low when cannot_verify', () => {
    const draft: RcaDraft = {
      ticketId: 'SUP-200',
      ticketType: 'bug',
      status: 'cannot_verify',
      confidence: 'high', // should be clamped to low
      tldr: 'Issue in PaymentOutcomeHandler (src/PaymentOutcomeHandler.ts:42) for user@example.com.',
      rootCause: 'Suspected bug.\n```ts\nreturn fixed;\n```',
      version: 'stable',
      codeLocations: [
        { repo: 'checkout-api', version: 'stable', filePath: 'src/Verified.ts', line: 10 },
        { repo: 'checkout-api', version: 'stable', filePath: 'src/Unverified.ts', line: 22 },
      ],
      conflictingRules: [],
      evidence: [],
      nextSteps: ['Check with merchant +91 9876543210.'],
      missingInfo: ['Order ID'],
      similarTickets: ['SUP-071'],
      unverifiedIdeas: [],
      inaccessibleSources: [],
      manualChecks: [],
    };

    const verified = enforceRcaInvariants(
      draft,
      [
        {
          id: 'e1',
          claim: 'Confirmed line 10',
          sourceType: 'code',
          sourceRef: 'checkout-api/stable/src/Verified.ts:10',
          excerpt: 'throw new Error("AMOUNT_ERROR")',
          status: 'verified',
        },
        {
          id: 'e2',
          claim: 'Could not confirm line 22',
          sourceType: 'code',
          sourceRef: 'checkout-api/stable/src/Unverified.ts:22',
          excerpt: 'maybe()',
          status: 'unverified',
        },
      ],
      { verifierRan: true },
    );

    expect(verified.confidence).toBe('low');
    expect(verified.verifiedCodeLocations.map((l) => l.filePath)).toEqual(['src/Verified.ts']);
    expect(verified.suspectedCodeLocations.map((l) => l.filePath)).toEqual(['src/Unverified.ts']);
    expect(verified.rootCause).not.toContain('return fixed');
    expect(verified.tldr).not.toContain('user@example.com');

    const comments = formatRcaComments(verified);
    expect(comments.supportComment).toContain('Draft — not verified by a human');
    expect(comments.supportComment).not.toContain('PaymentOutcomeHandler');
    expect(comments.supportComment).not.toContain('9876543210');
    expect(comments.engineeringComment).toContain(hiddenMarkerForTicket('SUP-200'));
    expect(comments.engineeringComment).toContain('✅ re-checked');
    expect(comments.engineeringComment).toContain('⚠️ couldn\'t re-check');
    expect(comments.engineeringComment).toContain('Suspected (not verified)');
  });

  it('scrubs technical details in plain-language /query format_answer output', () => {
    const out = formatPlainAnswer({
      answer: 'The payment succeeded, but PaymentOutcomeHandler in src/PaymentOutcomeHandler.ts:12 threw AMOUNT_ERROR for checkout chk_123.',
      why: 'ERROR [checkout-api] trace_id=abc1234567890abcdef123456789 dropped the flag for alice@acme.com.',
      whatToDoNow: 'Ask the shopper to retry after updating their address on SUP-101.',
      howSureWeAre: 'High',
      infoNeeded: 'None',
    });

    expect(out).toContain('**Answer:**');
    expect(out).toContain('**Why:**');
    expect(out).toContain('**What to do now:**');
    expect(out).toContain('**How sure we are:**');
    expect(out).toContain('**Info needed:**');
    expect(out).not.toContain('PaymentOutcomeHandler');
    expect(out).not.toContain('src/PaymentOutcomeHandler.ts');
    expect(out).not.toContain('AMOUNT_ERROR');
    expect(out).not.toContain('SUP-101');
    expect(out).not.toContain('alice@acme.com');
  });
});
