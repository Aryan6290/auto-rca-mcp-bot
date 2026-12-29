import { Ticket } from '../types/rca.js';

export type LogWindowSource =
  | 'warehouse_record'
  | 'ticket_text'
  | 'ticket_created_at'
  | 'live_default';

export interface ResolvedLogWindow {
  fromIso: string;
  toIso: string;
  source: LogWindowSource;
  anchorIso: string;
}

export interface ClampedLogWindow {
  fromMs: number;
  toMs: number;
  fromIso: string;
  toIso: string;
  clamped: boolean;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_TZ_OFFSET = '+05:30'; // IST default for timezone-less ticket timestamps
const IST_OFFSET_MS = 330 * MINUTE_MS;

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function to24Hour(hour: number, meridiem?: string): number {
  if (!meridiem) return hour;
  const m = meridiem.toLowerCase();
  if (m === 'pm' && hour < 12) return hour + 12;
  if (m === 'am' && hour === 12) return 0;
  return hour;
}

function buildOffsetIso(
  year: number,
  monthIdx: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tzLabel?: string,
): number | null {
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const offset =
    tzLabel && /^z|utc|gmt$/i.test(tzLabel) ? 'Z' : DEFAULT_TZ_OFFSET;
  const iso = `${year}-${pad(monthIdx + 1)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${offset}`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

function istDayParts(anchorMs: number): { year: number; monthIdx: number; day: number } {
  const shifted = new Date(anchorMs + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    monthIdx: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
  };
}

/**
 * Extracts an explicit or relative incident timestamp from ticket text.
 * Timezone-less timestamps default to IST (+05:30).
 */
export function parseIncidentTimestampFromText(text: string, referenceIso: string): number | null {
  if (!text) return null;
  const refMs = Number.isNaN(Date.parse(referenceIso)) ? Date.now() : Date.parse(referenceIso);
  const refYear = istDayParts(refMs).year;

  // 1. ISO timestamp (with explicit offset/Z, or timezone-less -> IST)
  const isoMatch =
    /\b(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2}|IST|UTC|GMT)?\b/i.exec(
      text,
    );
  if (isoMatch) {
    const [, datePart, hm, sec = '00', rawTz] = isoMatch;
    let tz = DEFAULT_TZ_OFFSET;
    if (rawTz) {
      if (/^z|utc|gmt$/i.test(rawTz)) tz = 'Z';
      else if (/^ist$/i.test(rawTz)) tz = '+05:30';
      else tz = rawTz.includes(':') ? rawTz : `${rawTz.slice(0, 3)}:${rawTz.slice(3)}`;
    }
    const ms = Date.parse(`${datePart}T${hm}:${sec}${tz}`);
    if (!Number.isNaN(ms)) return ms;
  }

  // 2. "28 Dec 2026 3:15 PM IST" or "28 Dec at 15:15"
  const dmyMatch =
    /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?(?:,?\s+(?:at|around|@))?\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*(ist|utc|gmt|z)?\b/i.exec(
      text,
    );
  if (dmyMatch) {
    const [, dStr, mStr, yStr, hStr, minStr, ampm, tz] = dmyMatch;
    const ms = buildOffsetIso(
      yStr ? Number(yStr) : refYear,
      MONTHS[mStr.toLowerCase()] ?? -1,
      Number(dStr),
      to24Hour(Number(hStr), ampm),
      Number(minStr),
      0,
      tz,
    );
    if (ms !== null) return ms;
  }

  // 3. "Dec 28, 2026 at 3:15 PM IST" or "Dec 28 around 15:15"
  const mdyMatch =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+(?:at|around|@))?\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*(ist|utc|gmt|z)?\b/i.exec(
      text,
    );
  if (mdyMatch) {
    const [, mStr, dStr, yStr, hStr, minStr, ampm, tz] = mdyMatch;
    const ms = buildOffsetIso(
      yStr ? Number(yStr) : refYear,
      MONTHS[mStr.toLowerCase()] ?? -1,
      Number(dStr),
      to24Hour(Number(hStr), ampm),
      Number(minStr),
      0,
      tz,
    );
    if (ms !== null) return ms;
  }

  // 4. Relative day + time: "yesterday at 3:15 pm" / "today around 14:30"
  const relDayMatch =
    /\b(yesterday|today)\s+(?:at|around|@)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(ist|utc|gmt|z)?\b/i.exec(
      text,
    );
  if (relDayMatch && (relDayMatch[3] !== undefined || relDayMatch[4] !== undefined)) {
    const [, dayWord, hStr, minStr = '00', ampm, tz] = relDayMatch;
    const baseMs = dayWord.toLowerCase() === 'yesterday' ? refMs - DAY_MS : refMs;
    const { year, monthIdx, day } = istDayParts(baseMs);
    const ms = buildOffsetIso(
      year,
      monthIdx,
      day,
      to24Hour(Number(hStr), ampm),
      Number(minStr),
      0,
      tz,
    );
    if (ms !== null) return ms;
  }

  // 5. Relative duration: "2 hours ago", "30 mins ago"
  const agoMatch = /\b(\d+)\s*(hour|hours|hr|hrs|minute|minutes|min|mins)\s+ago\b/i.exec(text);
  if (agoMatch) {
    const amount = Number(agoMatch[1]);
    const unit = agoMatch[2].toLowerCase();
    const deltaMs = unit.startsWith('h') ? amount * HOUR_MS : amount * MINUTE_MS;
    if (Number.isFinite(deltaMs) && deltaMs > 0) {
      return refMs - deltaMs;
    }
  }

  return null;
}

/**
 * 4-tier incident time-window resolver:
 * 1. Exact order/checkout timestamp from warehouse (`±15 min`)
 * 2. Timestamp parsed from ticket body/comments (`±30 min`)
 * 3. `ticket.createdAt` (`-2h .. +15m`)
 * 4. `now` fallback for ad-hoc live MCP queries (`-60m .. now`)
 */
export function resolveIncidentLogWindow(params: {
  ticket?: Ticket;
  warehouseTimestampIso?: string;
  now?: Date;
}): ResolvedLogWindow {
  const now = params.now ?? new Date();

  if (params.warehouseTimestampIso) {
    const ts = Date.parse(params.warehouseTimestampIso);
    if (!Number.isNaN(ts)) {
      return {
        fromIso: new Date(ts - 15 * MINUTE_MS).toISOString(),
        toIso: new Date(ts + 15 * MINUTE_MS).toISOString(),
        source: 'warehouse_record',
        anchorIso: new Date(ts).toISOString(),
      };
    }
  }

  if (params.ticket) {
    const combinedText = [
      params.ticket.title,
      params.ticket.description,
      ...params.ticket.comments.filter((c) => c.author !== 'auto-rca').map((c) => c.body),
    ].join('\n');
    const parsedMs = parseIncidentTimestampFromText(combinedText, params.ticket.createdAt);
    if (parsedMs !== null) {
      return {
        fromIso: new Date(parsedMs - 30 * MINUTE_MS).toISOString(),
        toIso: new Date(parsedMs + 30 * MINUTE_MS).toISOString(),
        source: 'ticket_text',
        anchorIso: new Date(parsedMs).toISOString(),
      };
    }

    const createdMs = Date.parse(params.ticket.createdAt);
    if (!Number.isNaN(createdMs)) {
      return {
        fromIso: new Date(createdMs - 2 * HOUR_MS).toISOString(),
        toIso: new Date(createdMs + 15 * MINUTE_MS).toISOString(),
        source: 'ticket_created_at',
        anchorIso: new Date(createdMs).toISOString(),
      };
    }
  }

  const nowMs = now.getTime();
  return {
    fromIso: new Date(nowMs - 60 * MINUTE_MS).toISOString(),
    toIso: new Date(nowMs).toISOString(),
    source: 'live_default',
    anchorIso: new Date(nowMs).toISOString(),
  };
}

/**
 * Allows querying any historical date within retention while clamping the
 * single-query width (`toMs - fromMs <= maxWindowMinutes`) to cap scan cost.
 */
export function clampLogTimeWindow(params: {
  fromIso?: string;
  toIso?: string;
  maxWindowMinutes?: number;
  defaultLookbackMinutes?: number;
  now?: Date;
}): ClampedLogWindow {
  const nowMs = (params.now ?? new Date()).getTime();
  const maxWindowMs = Math.max(1, params.maxWindowMinutes ?? 360) * MINUTE_MS;
  const defaultLookbackMs = Math.max(1, params.defaultLookbackMinutes ?? 60) * MINUTE_MS;

  const toMs = params.toIso ? Date.parse(params.toIso) : nowMs;
  if (Number.isNaN(toMs)) {
    throw new Error(`Invalid toIso timestamp: ${params.toIso}`);
  }
  const rawFromMs = params.fromIso ? Date.parse(params.fromIso) : toMs - defaultLookbackMs;
  if (Number.isNaN(rawFromMs)) {
    throw new Error(`Invalid fromIso timestamp: ${params.fromIso}`);
  }
  if (rawFromMs > toMs) {
    throw new Error(`Invalid log window: fromIso (${params.fromIso}) is after toIso (${params.toIso})`);
  }

  const clamped = toMs - rawFromMs > maxWindowMs;
  const fromMs = clamped ? toMs - maxWindowMs : rawFromMs;

  return {
    fromMs,
    toMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    clamped,
  };
}
