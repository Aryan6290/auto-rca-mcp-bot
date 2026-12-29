import fs from 'node:fs';
import path from 'node:path';
import { VerifiedRca } from '../types/rca.js';

export interface RetryRecord {
  attempts: number;
  firstAttemptAt: string;
  lastAttemptAt: string;
  lastError: string;
  ackPosted: boolean;
  failedPermanently: boolean;
}

interface StateFileShape {
  rcas: Record<string, VerifiedRca>;
  processedTickets: Record<string, { processedAt: string; mode: 'dry' | 'live'; commentsPosted: boolean }>;
  retries: Record<string, RetryRecord>;
  dailySpendUsd: Record<string, number>;
}

const EMPTY_STATE: StateFileShape = {
  rcas: {},
  processedTickets: {},
  retries: {},
  dailySpendUsd: {},
};

function todayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export class RcaStateStore {
  private readonly filePath: string;
  private state: StateFileShape = structuredClone(EMPTY_STATE);

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'state.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.state = structuredClone(EMPTY_STATE);
      return;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StateFileShape>;
    this.state = {
      rcas: parsed.rcas ?? {},
      processedTickets: parsed.processedTickets ?? {},
      retries: parsed.retries ?? {},
      dailySpendUsd: parsed.dailySpendUsd ?? {},
    };
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  getRca(ticketId: string): VerifiedRca | undefined {
    return this.state.rcas[ticketId];
  }

  saveRca(rca: VerifiedRca, mode: 'dry' | 'live', commentsPosted: boolean): void {
    this.state.rcas[rca.ticketId] = rca;
    this.state.processedTickets[rca.ticketId] = {
      processedAt: new Date().toISOString(),
      mode,
      commentsPosted,
    };
    delete this.state.retries[rca.ticketId];
    this.save();
  }

  isProcessed(ticketId: string): boolean {
    return ticketId in this.state.processedTickets;
  }

  getRetryRecord(ticketId: string): RetryRecord | undefined {
    return this.state.retries[ticketId];
  }

  markAckPosted(ticketId: string): void {
    const existing = this.state.retries[ticketId];
    const now = new Date().toISOString();
    this.state.retries[ticketId] = {
      attempts: existing?.attempts ?? 0,
      firstAttemptAt: existing?.firstAttemptAt ?? now,
      lastAttemptAt: now,
      lastError: existing?.lastError ?? '',
      ackPosted: true,
      failedPermanently: existing?.failedPermanently ?? false,
    };
    this.save();
  }

  hasAckBeenPosted(ticketId: string): boolean {
    return Boolean(this.state.retries[ticketId]?.ackPosted || this.state.processedTickets[ticketId]?.commentsPosted);
  }

  recordRetryFailure(ticketId: string, error: string, maxAttempts = 3): RetryRecord {
    const now = new Date().toISOString();
    const existing = this.state.retries[ticketId];
    const within24h =
      existing && Date.now() - Date.parse(existing.firstAttemptAt) < 24 * 60 * 60 * 1000;
    const attempts = within24h ? existing.attempts + 1 : 1;
    const record: RetryRecord = {
      attempts,
      firstAttemptAt: within24h ? existing.firstAttemptAt : now,
      lastAttemptAt: now,
      lastError: error,
      ackPosted: existing?.ackPosted ?? false,
      failedPermanently: attempts >= maxAttempts,
    };
    this.state.retries[ticketId] = record;
    this.save();
    return record;
  }

  getDailySpendUsd(dateKey: string = todayKey()): number {
    return Number((this.state.dailySpendUsd[dateKey] ?? 0).toFixed(4));
  }

  addSpendUsd(amountUsd: number, dateKey: string = todayKey()): number {
    const next = Number(((this.state.dailySpendUsd[dateKey] ?? 0) + Math.max(0, amountUsd)).toFixed(4));
    this.state.dailySpendUsd[dateKey] = next;
    this.save();
    return next;
  }

  getStatusSummary() {
    const today = todayKey();
    const failedTickets = Object.entries(this.state.retries)
      .filter(([, rec]) => rec.failedPermanently)
      .map(([ticketId, rec]) => ({ ticketId, attempts: rec.attempts, lastError: rec.lastError }));
    const retryingTickets = Object.entries(this.state.retries)
      .filter(([, rec]) => !rec.failedPermanently && rec.attempts > 0)
      .map(([ticketId, rec]) => ({ ticketId, attempts: rec.attempts, lastError: rec.lastError }));

    return {
      processedCount: Object.keys(this.state.processedTickets).length,
      savedRcaCount: Object.keys(this.state.rcas).length,
      todaySpendUsd: this.getDailySpendUsd(today),
      failedTickets,
      retryingTickets,
    };
  }
}
