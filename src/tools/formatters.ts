import {
  maskPii,
  redactSecrets,
  scrubOutput,
  scrubTechnicalDetails,
  stripCodeBlocksAndDiffs,
} from '../security/scrubber.js';
import {
  CodeLocationRef,
  EvidenceItem,
  FormattedRcaComments,
  PlainAnswer,
  RcaDraft,
  VerifiedRca,
} from '../types/rca.js';

export const ACK_MESSAGE = 'Auto-RCA has picked up this ticket — you can rest while I investigate.';

export function hiddenMarkerForTicket(ticketId: string): string {
  return `<!-- auto-rca:v1 ticket=${ticketId} -->`;
}

function sanitizeText(text: string): string {
  return scrubOutput(stripCodeBlocksAndDiffs(text));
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

export function enforceRcaInvariants(
  draft: RcaDraft,
  verifiedEvidence: EvidenceItem[],
  meta: { verifierRan: boolean; verifierError?: string; costUsd?: number; durationMs?: number },
): VerifiedRca {
  const sanitizedEvidence = verifiedEvidence.map((e) => ({
    ...e,
    claim: sanitizeText(e.claim),
    sourceRef: sanitizeText(e.sourceRef),
    excerpt: sanitizeText(e.excerpt),
    verifierNote: e.verifierNote ? sanitizeText(e.verifierNote) : undefined,
  }));

  // Programmatically separate verified vs suspected code locations (never left to LLM)
  const verifiedCodeLocations: CodeLocationRef[] = [];
  const suspectedCodeLocations: CodeLocationRef[] = [];
  for (const loc of draft.codeLocations) {
    if (matchesVerifiedCodeLocation(loc, sanitizedEvidence)) {
      verifiedCodeLocations.push(loc);
    } else {
      suspectedCodeLocations.push(loc);
    }
  }

  // Force confidence to 'low' when status is cannot_verify or needs_info
  const confidence =
    draft.status === 'cannot_verify' || draft.status === 'needs_info'
      ? 'low'
      : draft.confidence;

  return {
    ...draft,
    confidence,
    tldr: sanitizeText(draft.tldr),
    rootCause: sanitizeText(draft.rootCause),
    evidence: sanitizedEvidence,
    nextSteps: draft.nextSteps.map(sanitizeText),
    workaround: draft.workaround
      ? {
          steps: sanitizeText(draft.workaround.steps),
          risk: sanitizeText(draft.workaround.risk),
          undo: sanitizeText(draft.workaround.undo),
        }
      : undefined,
    missingInfo: draft.missingInfo.map(sanitizeText),
    conflictingRules: draft.conflictingRules.map(sanitizeText),
    similarTickets: draft.similarTickets.map(sanitizeText),
    unverifiedIdeas: [
      ...draft.unverifiedIdeas.map(sanitizeText),
      ...sanitizedEvidence
        .filter((e) => e.status === 'contradicted')
        .map((e) => `Contradicted during verification: ${e.claim}`),
    ],
    inaccessibleSources: draft.inaccessibleSources.map(sanitizeText),
    manualChecks: draft.manualChecks.map(sanitizeText),
    suggestedChangeArea: draft.suggestedChangeArea ? sanitizeText(draft.suggestedChangeArea) : undefined,
    verifiedCodeLocations,
    suspectedCodeLocations,
    verifiedAt: new Date().toISOString(),
    verifierRan: meta.verifierRan,
    verifierError: meta.verifierError ? sanitizeText(meta.verifierError) : undefined,
    costUsd: meta.costUsd ?? 0,
    durationMs: meta.durationMs ?? 0,
  };
}

function statusBadge(status: EvidenceItem['status']): string {
  if (status === 'verified') return '✅ re-checked';
  if (status === 'contradicted') return '❌ didn\'t match';
  return '⚠️ couldn\'t re-check';
}

export function formatRcaComments(rca: VerifiedRca): FormattedRcaComments {
  const marker = hiddenMarkerForTicket(rca.ticketId);
  const draftBanner = '> **Draft — not verified by a human.** Please confirm before taking irreversible action.';

  // Comment 1: Support & Solutions (plain language, scrubbed of class names/paths/trace IDs)
  const supportLines: string[] = [
    draftBanner,
    '',
    '### Support Summary',
    '',
    `**TL;DR:** ${scrubTechnicalDetails(rca.tldr)}`,
    '',
    '**Next steps:**',
    ...(rca.nextSteps.length > 0
      ? rca.nextSteps.map((s) => `- ${scrubTechnicalDetails(s)}`)
      : ['- Review the ticket details and follow up with the merchant if needed.']),
  ];

  if (rca.workaround) {
    supportLines.push(
      '',
      '**Workaround:**',
      `- Steps: ${scrubTechnicalDetails(rca.workaround.steps)}`,
      `- Risk: ${scrubTechnicalDetails(rca.workaround.risk)}`,
      `- How to undo: ${scrubTechnicalDetails(rca.workaround.undo)}`,
    );
  }

  if (rca.missingInfo.length > 0) {
    supportLines.push(
      '',
      '**Missing info needed from merchant:**',
      ...rca.missingInfo.map((m) => `- ${scrubTechnicalDetails(m)}`),
    );
  }

  // Comment 2: Engineering breakdown with evidence table
  const engLines: string[] = [
    marker,
    draftBanner,
    '',
    '### Technical RCA',
    '',
    `- **Type:** ${rca.ticketType} | **Status:** ${rca.status} | **Confidence:** ${rca.confidence}`,
    `- **Service / Version:** ${rca.service ?? 'unknown'} (${rca.version})`,
    `- **Root Cause:** ${sanitizeText(rca.rootCause)}`,
  ];

  if (rca.suggestedChangeArea) {
    engLines.push(`- **Suggested area for enhancement:** ${sanitizeText(rca.suggestedChangeArea)}`);
  }

  if (rca.recommendedLabel) {
    engLines.push(`- **Recommended label:** ${sanitizeText(rca.recommendedLabel)}`);
  }

  if (rca.verifiedCodeLocations.length > 0) {
    engLines.push('', '**Confirmed code locations:**');
    for (const loc of rca.verifiedCodeLocations) {
      const lineSuffix = loc.line ? `:${loc.line}${loc.endLine ? `-${loc.endLine}` : ''}` : '';
      engLines.push(`- ${loc.repo} (${loc.version}) — ${loc.filePath}${lineSuffix}`);
    }
  }

  if (rca.suspectedCodeLocations.length > 0) {
    engLines.push('', '**Suspected (not verified):**');
    for (const loc of rca.suspectedCodeLocations) {
      const lineSuffix = loc.line ? `:${loc.line}` : '';
      engLines.push(`- ${loc.repo} (${loc.version}) — ${loc.filePath}${lineSuffix}`);
    }
  }

  if (rca.conflictingRules.length > 0) {
    engLines.push('', '**Conflicting automations / rules:**');
    for (const rule of rca.conflictingRules) engLines.push(`- ${sanitizeText(rule)}`);
  }

  engLines.push('', '**Evidence Table:**', '| Check | Claim | Source | Note |', '|---|---|---|---|');
  if (rca.evidence.length === 0) {
    engLines.push('| ⚠️ couldn\'t re-check | No direct evidence recorded | — | Needs manual check |');
  } else {
    for (const ev of rca.evidence) {
      const cleanClaim = sanitizeText(ev.claim).replace(/\|/g, '/');
      const cleanSrc = sanitizeText(ev.sourceRef).replace(/\|/g, '/');
      const cleanNote = sanitizeText(ev.verifierNote ?? ev.excerpt.slice(0, 100)).replace(/\|/g, '/');
      engLines.push(`| ${statusBadge(ev.status)} | ${cleanClaim} | ${cleanSrc} | ${cleanNote} |`);
    }
  }

  if (rca.similarTickets.length > 0) {
    engLines.push('', `**Similar past tickets:** ${rca.similarTickets.join(', ')}`);
  }

  if (rca.unverifiedIdeas.length > 0) {
    engLines.push('', '**Unverified ideas:**');
    for (const idea of rca.unverifiedIdeas) engLines.push(`- ${sanitizeText(idea)}`);
  }

  if (rca.inaccessibleSources.length > 0) {
    engLines.push('', '**Could not access:**');
    for (const src of rca.inaccessibleSources) engLines.push(`- ${sanitizeText(src)}`);
  }

  if (rca.manualChecks.length > 0) {
    engLines.push('', '**API checks to run by hand:**');
    for (const chk of rca.manualChecks) engLines.push(`- ${sanitizeText(chk)}`);
  }

  return {
    supportComment: maskPii(redactSecrets(supportLines.join('\n'))),
    engineeringComment: maskPii(redactSecrets(engLines.join('\n'))),
  };
}

export function formatPlainAnswer(input: PlainAnswer): string {
  const answer = scrubTechnicalDetails(input.answer) || 'Unable to determine a clear answer yet.';
  const why = scrubTechnicalDetails(input.why) || 'Not enough verified information yet.';
  const whatToDoNow = scrubTechnicalDetails(input.whatToDoNow) || 'Share more details so support can confirm.';
  const howSure = scrubTechnicalDetails(input.howSureWeAre) || 'Low — needs manual confirmation.';
  const infoNeeded = scrubTechnicalDetails(input.infoNeeded) || 'None';

  return [
    `**Answer:** ${answer}`,
    `**Why:** ${why}`,
    `**What to do now:** ${whatToDoNow}`,
    `**How sure we are:** ${howSure}`,
    `**Info needed:** ${infoNeeded}`,
  ].join('\n\n');
}
