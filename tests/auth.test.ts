import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLogger, SlidingWindowRateLimiter, UserAuthStore } from '../src/security/auth.js';

describe('Auth, Rate Limiter & Audit Logger', () => {
  it('enforces domain & invite code, rotates keys on re-join, and revokes keys', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-auth-'));
    try {
      const store = new UserAuthStore(tmp, 'acme.com', 'secret-code', 'http://localhost:3100');

      expect(() => store.joinUser('dev@other.com', 'secret-code')).toThrow(/acme\.com/);
      expect(() => store.joinUser('dev@acme.com', 'wrong-code')).toThrow(/invite/i);

      const first = store.joinUser('dev@acme.com', 'secret-code');
      expect(first.token).toMatch(/^arca_/);
      expect(first.mcpCommand).toContain('claude mcp add --transport http auto-rca');
      expect(store.authenticateBearer(`Bearer ${first.token}`)?.email).toBe('dev@acme.com');

      // Re-joining rotates the old token
      const second = store.joinUser('dev@acme.com', 'secret-code');
      expect(second.token).not.toBe(first.token);
      expect(store.authenticateBearer(`Bearer ${first.token}`)).toBeNull();
      expect(store.authenticateBearer(`Bearer ${second.token}`)?.email).toBe('dev@acme.com');

      // Revoking invalidates access immediately
      expect(store.revokeUser('dev@acme.com')).toBe(true);
      expect(store.authenticateBearer(`Bearer ${second.token}`)).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces sliding window rate limits and logs scrubbed audit entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-audit-'));
    try {
      const limiter = new SlidingWindowRateLimiter(3, 60_000);
      expect(limiter.allow('a@acme.com', 1000).allowed).toBe(true);
      expect(limiter.allow('a@acme.com', 2000).allowed).toBe(true);
      expect(limiter.allow('a@acme.com', 3000).allowed).toBe(true);
      expect(limiter.allow('a@acme.com', 4000).allowed).toBe(false);
      // After window passes, allowed again
      expect(limiter.allow('a@acme.com', 62_000).allowed).toBe(true);

      const audit = new AuditLogger(tmp);
      audit.record({
        user: 'a@acme.com',
        tool: 'search_logs',
        argsSummary: 'query=priya@example.com',
        ok: true,
        durationMs: 12,
      });
      const rows = audit.readAll();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.argsSummary).not.toContain('priya@example.com');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
