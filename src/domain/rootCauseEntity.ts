import path from 'node:path';
import { maskPii } from '../security/scrubber.js';
import { NightlyDecision, RootCauseDoc, Ticket } from '../types/rca.js';

export const MAX_LESSONS_PER_ROOT_CAUSE = 5;

export function allocateNextRcId(existingIds: Iterable<string>): string {
  let maxNum = 0;
  for (const id of existingIds) {
    const match = /^RC-(\d{4})$/.exec(id);
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  return `RC-${String(maxNum + 1).padStart(4, '0')}`;
}

export function hasUsefulResolution(ticket: Ticket, minChars = 20): boolean {
  const combined = [
    ...ticket.comments.filter((c) => c.author !== 'auto-rca').map((c) => c.body),
    ...(ticket.linkedPrs ?? []),
  ]
    .join(' ')
    .trim();
  return combined.length >= minChars;
}

export function recordTicketMatchOnDoc(
  doc: RootCauseDoc,
  ticketIds: string[],
  dateStr: string,
  extras?: { fixRefs?: string[]; errorCodes?: string[] },
): void {
  for (const ticketId of ticketIds) {
    if (!doc.card.tickets.includes(ticketId)) {
      doc.card.tickets.push(ticketId);
      doc.card.seen += 1;
    }
  }
  doc.card.last_seen = dateStr;
  for (const fix of extras?.fixRefs ?? []) {
    if (!doc.card.fix.includes(fix)) doc.card.fix.push(fix);
  }
  for (const code of extras?.errorCodes ?? []) {
    if (!doc.card.error_codes.includes(code)) doc.card.error_codes.push(code);
  }
}

export function appendLessonWithCap(
  doc: RootCauseDoc,
  lesson: string,
  maxLessons: number = MAX_LESSONS_PER_ROOT_CAUSE,
): void {
  const cleaned = maskPii(lesson.trim());
  if (!cleaned) return;
  doc.lessons.push(cleaned);
  doc.lessons = doc.lessons.slice(-maxLessons);
}

export function createNewRootCauseDoc(params: {
  id: string;
  rootCausesDir: string;
  dateStr: string;
  ticketIds: string[];
  lesson?: string;
  spec: NonNullable<NightlyDecision['newRootCause']>;
}): RootCauseDoc {
  const { id, rootCausesDir, dateStr, ticketIds, lesson, spec } = params;
  return {
    card: {
      id,
      title: maskPii(spec.title),
      status: spec.status,
      error_codes: spec.error_codes,
      log_signatures: spec.log_signatures,
      code_locations: spec.code_locations,
      services: spec.services,
      merchants: spec.merchants,
      tickets: [...ticketIds],
      fix: spec.fix,
      seen: ticketIds.length,
      last_seen: dateStr,
    },
    filePath: path.join(rootCausesDir, `${id}.md`),
    summary: maskPii(spec.summary),
    symptoms: spec.symptoms.map(maskPii).slice(0, 4),
    mechanism: maskPii(spec.mechanism),
    howToCheck: spec.howToCheck.map(maskPii).slice(0, 4),
    workaroundOrFix: maskPii(spec.workaroundOrFix),
    lessons: lesson ? [maskPii(lesson.trim())] : [],
  };
}
