import path from 'node:path';
import {
  generatePrefixedToken,
  sha256Hex,
  timingSafeEqualStr,
} from '../shared/crypto.js';
import { atomicWriteJson, readJsonOrDefault } from '../shared/persistence.js';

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
    const parsed = readJsonOrDefault<unknown>(this.filePath, () => []);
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

    const token = generatePrefixedToken('arca_');
    const keyHash = sha256Hex(token);
    const createdAt = new Date().toISOString();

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
