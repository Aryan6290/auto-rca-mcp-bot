import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertPathInside,
  assertReadOnlyGraphql,
  assertReadOnlyHttpMethod,
  assertReadOnlySql,
  assertReadOnlyToolAction,
} from '../src/security/guards.js';
import {
  maskPii,
  redactSecrets,
  scanSecrets,
  stripCodeBlocksAndDiffs,
} from '../src/security/scrubber.js';

describe('Security guards', () => {
  it('allows single SELECT and WITH...SELECT queries and blocks writes/multi-statements', () => {
    expect(assertReadOnlySql('SELECT * FROM orders LIMIT 5;')).toBe('SELECT * FROM orders LIMIT 5');
    expect(assertReadOnlySql('WITH x AS (SELECT 1) SELECT * FROM x')).toContain('WITH x AS');
    expect(() => assertReadOnlySql('DELETE FROM orders WHERE id = 1')).toThrow();
    expect(() => assertReadOnlySql('SELECT 1; DROP TABLE orders')).toThrow();
    expect(() => assertReadOnlySql('SELECT * INTO OUTFILE "/tmp/x" FROM orders')).toThrow();
    expect(() => assertReadOnlySql('UPDATE orders SET status = "paid"')).toThrow();
  });

  it('allows GraphQL queries and blocks mutations/subscriptions', () => {
    expect(assertReadOnlyGraphql('query { shop { name } }')).toContain('shop');
    expect(assertReadOnlyGraphql('{ shop { name } }')).toContain('shop');
    expect(() => assertReadOnlyGraphql('mutation { orderCancel(id: "1") { id } }')).toThrow();
    expect(() => assertReadOnlyGraphql('subscription { orders { id } }')).toThrow();
  });

  it('allows GET/HEAD only and blocks mutating HTTP methods', () => {
    expect(assertReadOnlyHttpMethod('get')).toBe('GET');
    expect(assertReadOnlyHttpMethod('HEAD')).toBe('HEAD');
    expect(() => assertReadOnlyHttpMethod('POST')).toThrow();
    expect(() => assertReadOnlyHttpMethod('DELETE')).toThrow();
  });

  it('blocks path traversal and .env/.git access', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-path-'));
    try {
      const ok = assertPathInside(tmp, 'src/index.ts');
      expect(ok.startsWith(tmp)).toBe(true);
      expect(() => assertPathInside(tmp, '../etc/passwd')).toThrow();
      expect(() => assertPathInside(tmp, '.env')).toThrow();
      expect(() => assertPathInside(tmp, '.git/config')).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks mutating tools and chained shell commands', () => {
    expect(() => assertReadOnlyToolAction('search_code', { query: 'foo' })).not.toThrow();
    expect(() => assertReadOnlyToolAction('write_file', {})).toThrow();
    expect(() => assertReadOnlyToolAction('git_push', {})).toThrow();
    expect(() => assertReadOnlyToolAction('search_code', { command: 'ls && rm -rf /' })).toThrow();
    expect(() => assertReadOnlyToolAction('search_code', { command: 'git push origin main' })).toThrow();
  });
});

describe('PII masking, secret detection, and diff stripping', () => {
  it('masks emails and phone numbers while preserving ticket IDs and ISO dates', () => {
    const input = 'Ticket SUP-101 on 2026-12-22: reach priya.sharma@example.com or +91 98765 43210 or 9876543210.';
    const out = maskPii(input);
    expect(out).toContain('SUP-101');
    expect(out).toContain('2026-12-22');
    expect(out).not.toContain('priya.sharma@example.com');
    expect(out).toContain('p***@e***.com');
    expect(out).not.toContain('98765 43210');
    expect(out).not.toContain('9876543210');
    expect(out).toContain('[PHONE:***10]');
  });

  it('detects and redacts secrets', () => {
    const sample = 'token=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdefghijkl.mnopqrstuvwxyz key=sk-ant-1234567890abcdef';
    const scan = scanSecrets(sample);
    expect(scan.clean).toBe(false);
    expect(scan.findings).toContain('anthropic_key');

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain('sk-ant-1234567890abcdef');
    expect(redacted).toContain('[REDACTED_SECRET]');
  });

  it('strips fenced code blocks and unified diffs', () => {
    const text = [
      'Root cause identified.',
      '```ts',
      'const fix = true;',
      '```',
      'diff --git a/foo.ts b/foo.ts',
      '--- a/foo.ts',
      '+++ b/foo.ts',
      '@@ -1,2 +1,2 @@',
      '-old()',
      '+new()',
      'End note.',
    ].join('\n');
    const out = stripCodeBlocksAndDiffs(text);
    expect(out).not.toContain('const fix = true');
    expect(out).not.toContain('-old()');
    expect(out).not.toContain('+new()');
    expect(out).toContain('Root cause identified.');
    expect(out).toContain('End note.');
  });
});
