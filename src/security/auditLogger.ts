import path from 'node:path';
import { appendNdjsonLine, readNdjsonLines } from '../shared/persistence.js';
import { scrubDeep } from './scrubber.js';

export interface AuditEntry {
  ts: string;
  user: string;
  tool: string;
  argsSummary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export class AuditLogger {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'audit.ndjson');
  }

  record(entry: Omit<AuditEntry, 'ts'>): void {
    const safe: AuditEntry = {
      ts: new Date().toISOString(),
      ...scrubDeep(entry),
    };
    appendNdjsonLine(this.filePath, safe);
  }

  readAll(): AuditEntry[] {
    return readNdjsonLines<AuditEntry>(this.filePath);
  }
}
