import {
  ACK_MESSAGE,
  enforceRcaInvariants,
  hiddenMarkerForTicket,
  sanitizeRcaText,
} from '../domain/rcaPolicy.js';
import {
  maskPii,
  redactSecrets,
  scrubTechnicalDetails,
} from '../security/scrubber.js';
import {
  EvidenceItem,
  FormattedRcaComments,
  PlainAnswer,
  VerifiedRca,
} from '../types/rca.js';

export { ACK_MESSAGE, enforceRcaInvariants, hiddenMarkerForTicket };

function statusBadge(status: EvidenceItem['status']): string {
  if (status === 'verified') return '✅ re-checked';
  if (status === 'contradicted') return "❌ didn't match";
  return "⚠️ couldn't re-check";
}

function renderSupportComment(rca: VerifiedRca, draftBanner: string): string {
  const lines: string[] = [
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
    lines.push(
      '',
      '**Workaround:**',
      `- Steps: ${scrubTechnicalDetails(rca.workaround.steps)}`,
      `- Risk: ${scrubTechnicalDetails(rca.workaround.risk)}`,
      `- How to undo: ${scrubTechnicalDetails(rca.workaround.undo)}`,
    );
  }

  if (rca.missingInfo.length > 0) {
    lines.push(
      '',
      '**Missing info needed from merchant:**',
      ...rca.missingInfo.map((m) => `- ${scrubTechnicalDetails(m)}`),
    );
  }

  return maskPii(redactSecrets(lines.join('\n')));
}

function renderEngineeringComment(rca: VerifiedRca, draftBanner: string): string {
  const lines: string[] = [
    hiddenMarkerForTicket(rca.ticketId),
    draftBanner,
    '',
    '### Technical RCA',
    '',
    `- **Type:** ${rca.ticketType} | **Status:** ${rca.status} | **Confidence:** ${rca.confidence}`,
    `- **Service / Version:** ${rca.service ?? 'unknown'} (${rca.version})`,
    `- **Root Cause:** ${sanitizeRcaText(rca.rootCause)}`,
  ];

  if (rca.suggestedChangeArea) {
    lines.push(`- **Suggested area for enhancement:** ${sanitizeRcaText(rca.suggestedChangeArea)}`);
  }
  if (rca.recommendedLabel) {
    lines.push(`- **Recommended label:** ${sanitizeRcaText(rca.recommendedLabel)}`);
  }

  if (rca.verifiedCodeLocations.length > 0) {
    lines.push('', '**Confirmed code locations:**');
    for (const loc of rca.verifiedCodeLocations) {
      const suffix = loc.line ? `:${loc.line}${loc.endLine ? `-${loc.endLine}` : ''}` : '';
      lines.push(`- ${loc.repo} (${loc.version}) — ${loc.filePath}${suffix}`);
    }
  }

  if (rca.suspectedCodeLocations.length > 0) {
    lines.push('', '**Suspected (not verified):**');
    for (const loc of rca.suspectedCodeLocations) {
      const suffix = loc.line ? `:${loc.line}` : '';
      lines.push(`- ${loc.repo} (${loc.version}) — ${loc.filePath}${suffix}`);
    }
  }

  if (rca.conflictingRules.length > 0) {
    lines.push('', '**Conflicting automations / rules:**');
    for (const rule of rca.conflictingRules) lines.push(`- ${sanitizeRcaText(rule)}`);
  }

  lines.push('', '**Evidence Table:**', '| Check | Claim | Source | Note |', '|---|---|---|---|');
  if (rca.evidence.length === 0) {
    lines.push("| ⚠️ couldn't re-check | No direct evidence recorded | — | Needs manual check |");
  } else {
    for (const ev of rca.evidence) {
      const cleanClaim = sanitizeRcaText(ev.claim).replace(/\|/g, '/');
      const cleanSrc = sanitizeRcaText(ev.sourceRef).replace(/\|/g, '/');
      const cleanNote = sanitizeRcaText(ev.verifierNote ?? ev.excerpt.slice(0, 100)).replace(/\|/g, '/');
      lines.push(`| ${statusBadge(ev.status)} | ${cleanClaim} | ${cleanSrc} | ${cleanNote} |`);
    }
  }

  if (rca.similarTickets.length > 0) {
    lines.push('', `**Similar past tickets:** ${rca.similarTickets.join(', ')}`);
  }
  if (rca.unverifiedIdeas.length > 0) {
    lines.push('', '**Unverified ideas:**');
    for (const idea of rca.unverifiedIdeas) lines.push(`- ${sanitizeRcaText(idea)}`);
  }
  if (rca.inaccessibleSources.length > 0) {
    lines.push('', '**Could not access:**');
    for (const src of rca.inaccessibleSources) lines.push(`- ${sanitizeRcaText(src)}`);
  }
  if (rca.manualChecks.length > 0) {
    lines.push('', '**API checks to run by hand:**');
    for (const chk of rca.manualChecks) lines.push(`- ${sanitizeRcaText(chk)}`);
  }

  return maskPii(redactSecrets(lines.join('\n')));
}

export function formatRcaComments(rca: VerifiedRca): FormattedRcaComments {
  const draftBanner = '> **Draft — not verified by a human.** Please confirm before taking irreversible action.';
  return {
    supportComment: renderSupportComment(rca, draftBanner),
    engineeringComment: renderEngineeringComment(rca, draftBanner),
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
