import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scrubDeep } from './scrubber.js';

export interface StoredUserRecord {
  email: string;
  keyHash: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface JoinResult {
  email: string;
  token: string;
  mcpCommand: string;
  createdAt: string;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class UserAuthStore {
  private readonly filePath: string;
  private users: StoredUserRecord[] = [];

  constructor(
    dataDir: string,
    private readonly allowedDomain: string,
    private readonly inviteCode: string,
    private readonly publicBaseUrl: string,
  ) {
    this.filePath = path.join(dataDir, 'users.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.users = [];
      return;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    this.users = Array.isArray(parsed) ? (parsed as StoredUserRecord[]) : [];
  }

  private save(): void {
    atomicWriteJson(this.filePath, this.users);
  }

  joinUser(emailRaw: string, inviteCodeRaw: string): JoinResult {
    const email = emailRaw.trim().toLowerCase();
    const expectedSuffix = `@${this.allowedDomain.toLowerCase()}`;
    if (!email.includes('@') || !email.endsWith(expectedSuffix)) {
      throw new Error(`Email must belong to ${expectedSuffix}`);
    }

    if (!timingSafeEqualStr(inviteCodeRaw.trim(), this.inviteCode)) {
      throw new Error('Invalid invite code');
    }

    const token = `arca_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = sha256Hex(token);
    const createdAt = new Date().toISOString();

    // Rotate / replace any existing entry for this email
    const existingIdx = this.users.findIndex((u) => u.email === email);
    const record: StoredUserRecord = { email, keyHash, createdAt, revokedAt: null };
    if (existingIdx >= 0) {
      this.users[existingIdx] = record;
    } else {
      this.users.push(record);
    }
    this.save();

    const mcpUrl = `${this.publicBaseUrl.replace(/\/+$/, '')}/mcp`;
    const mcpCommand = `claude mcp add --transport http auto-rca ${mcpUrl} --header "Authorization: Bearer ${token}"`;
    return { email, token, mcpCommand, createdAt };
  }

  authenticateBearer(authHeader: string | undefined): { email: string } | null {
    if (!authHeader) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) return null;
    const presentedHash = sha256Hex(match[1]);

    for (const user of this.users) {
      if (user.revokedAt !== null) continue;
      if (timingSafeEqualStr(user.keyHash, presentedHash)) {
        return { email: user.email };
      }
    }
    return null;
  }

  listUsers(): Array<{ email: string; createdAt: string; revokedAt: string | null; active: boolean }> {
    return this.users.map((u) => ({
      email: u.email,
      createdAt: u.createdAt,
      revokedAt: u.revokedAt,
      active: u.revokedAt === null,
    }));
  }

  revokeUser(emailRaw: string): boolean {
    const email = emailRaw.trim().toLowerCase();
    const user = this.users.find((u) => u.email === email && u.revokedAt === null);
    if (!user) return false;
    user.revokedAt = new Date().toISOString();
    this.save();
    return true;
  }
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
  ) {}

  allow(key: string, now: number = Date.now()): { allowed: boolean; remaining: number; resetMs: number } {
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= this.limit) {
      this.hits.set(key, timestamps);
      const oldest = timestamps[0] ?? now;
      return { allowed: false, remaining: 0, resetMs: Math.max(0, oldest + this.windowMs - now) };
    }
    timestamps.push(now);
    this.hits.set(key, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, this.limit - timestamps.length),
      resetMs: this.windowMs,
    };
  }
}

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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const safe: AuditEntry = {
      ts: new Date().toISOString(),
      ...scrubDeep(entry),
    };
    fs.appendFileSync(this.filePath, `${JSON.stringify(safe)}\n`, 'utf8');
  }

  readAll(): AuditEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    return fs
      .readFileSync(this.filePath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditEntry);
  }
}
