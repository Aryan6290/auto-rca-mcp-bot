import { scrubOutput, stripCodeBlocksAndDiffs } from '../security/scrubber.js';
import {
  CodeLocationRef,
  EvidenceItem,
  RcaDraft,
  Ticket,
  TicketType,
  VerifiedRca,
} from '../types/rca.js';

export const ACK_MESSAGE = 'Auto-RCA has picked up this ticket — you can rest while I investigate.';

export function hiddenMarkerForTicket(ticketId: string): string {
  return `<!-- auto-rca:v1 ticket=${ticketId} -->`;
}

export function sanitizeRcaText(text: string): string {
  return scrubOutput(stripCodeBlocksAndDiffs(text));
}

export function classifyTicketType(ticket: Ticket): TicketType {
  const text = `${ticket.title} ${ticket.description} ${ticket.labels.join(' ')}`.toLowerCase();
  if (/\b(feature request|enhancement|allow csv export|new button|would like to add|roadmap)\b/.test(text)) {
    return 'enhancement';
  }
  if (/\b(coupon|discount|automation|stacking|setting|config|not applying|how to configure)\b/.test(text)) {
    return 'config';
  }
  return 'bug';
}

export function hasSufficientIdentifiers(ticket: Ticket, merchant?: string): boolean {
  const hay = `${ticket.title} ${ticket.description}`;
  const hasOrderOrCheckout = /\b(?:ORD-\d+|chk_\d+|pay_\d+|checkout\s+\S+)\b/i.test(hay);
  const hasErrorCode = /\b[A-Z]{2,}[A-Z0-9]*(?:_[A-Z0-9]+)+\b/.test(hay);
  return Boolean(merchant || hasOrderOrCheckout || hasErrorCode);
}

function matchesVerifiedCodeLocation(loc: CodeLocationRef, evidence: EvidenceItem[]): boolean {
  const fileBase = loc.filePath.split('/').pop()?.toLowerCase() ?? loc.filePath.toLowerCase();
  const fullRef = `${loc.repo}/${loc.version}/${loc.filePath}`.toLowerCase();
  return evidence.some((ev) => {
    if (ev.sourceType !== 'code' || ev.status !== 'verified') return false;
    const refLower = ev.sourceRef.toLowerCase();
    return refLower.includes(loc.filePath.toLowerCase()) || refLower.includes(fullRef) || refLower.includes(fileBase);
  });
}

/**
 * Deterministic domain policy enforced in code (never left to LLM prompts):
 * - Separates verified code locations from unverified/suspected locations.
 * - Clamps confidence to `low` on `cannot_verify` / `needs_info`.
 * - Strips code blocks/diffs and masks PII/secrets across all text fields.
 */
export function enforceRcaInvariants(
  draft: RcaDraft,
  verifiedEvidence: EvidenceItem[],
  meta: { verifierRan: boolean; verifierError?: string; costUsd?: number; durationMs?: number },
): VerifiedRca {
  const sanitizedEvidence = verifiedEvidence.map((e) => ({
    ...e,
    claim: sanitizeRcaText(e.claim),
    sourceRef: sanitizeRcaText(e.sourceRef),
    excerpt: sanitizeRcaText(e.excerpt),
    verifierNote: e.verifierNote ? sanitizeRcaText(e.verifierNote) : undefined,
  }));

  const verifiedCodeLocations: CodeLocationRef[] = [];
  const suspectedCodeLocations: CodeLocationRef[] = [];
  for (const loc of draft.codeLocations) {
    if (matchesVerifiedCodeLocation(loc, sanitizedEvidence)) {
      verifiedCodeLocations.push(loc);
    } else {
      suspectedCodeLocations.push(loc);
    }
  }

  const confidence =
    draft.status === 'cannot_verify' || draft.status === 'needs_info'
      ? 'low'
      : draft.confidence;

  return {
    ...draft,
    confidence,
    tldr: sanitizeRcaText(draft.tldr),
    rootCause: sanitizeRcaText(draft.rootCause),
    evidence: sanitizedEvidence,
    nextSteps: draft.nextSteps.map(sanitizeRcaText),
    workaround: draft.workaround
      ? {
          steps: sanitizeRcaText(draft.workaround.steps),
          risk: sanitizeRcaText(draft.workaround.risk),
          undo: sanitizeRcaText(draft.workaround.undo),
        }
      : undefined,
    missingInfo: draft.missingInfo.map(sanitizeRcaText),
    conflictingRules: draft.conflictingRules.map(sanitizeRcaText),
    similarTickets: draft.similarTickets.map(sanitizeRcaText),
    unverifiedIdeas: [
      ...draft.unverifiedIdeas.map(sanitizeRcaText),
      ...sanitizedEvidence
        .filter((e) => e.status === 'contradicted')
        .map((e) => `Contradicted during verification: ${e.claim}`),
    ],
    inaccessibleSources: draft.inaccessibleSources.map(sanitizeRcaText),
    manualChecks: draft.manualChecks.map(sanitizeRcaText),
    suggestedChangeArea: draft.suggestedChangeArea ? sanitizeRcaText(draft.suggestedChangeArea) : undefined,
    verifiedCodeLocations,
    suspectedCodeLocations,
    verifiedAt: new Date().toISOString(),
    verifierRan: meta.verifierRan,
    verifierError: meta.verifierError ? sanitizeRcaText(meta.verifierError) : undefined,
    costUsd: meta.costUsd ?? 0,
    durationMs: meta.durationMs ?? 0,
  };
}
