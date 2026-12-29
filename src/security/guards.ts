import fs from 'node:fs';
import path from 'node:path';

export class SecurityGuardError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'SecurityGuardError';
  }
}

export function assertPathInside(baseDir: string, requestedPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, requestedPath);

  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    throw new SecurityGuardError(
      `Path escapes allowed directory: ${requestedPath}`,
      'PATH_TRAVERSAL',
    );
  }

  const relative = path.relative(resolvedBase, candidate);
  const segments = relative.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    if (seg === '.git' || seg === '.env' || seg.startsWith('.env.')) {
      throw new SecurityGuardError(
        `Access to sensitive path segment "${seg}" is forbidden`,
        'FORBIDDEN_PATH',
      );
    }
  }

  // If the base and candidate exist, resolve symlinks to prevent symlink escapes.
  if (fs.existsSync(resolvedBase) && fs.existsSync(candidate)) {
    const realBase = fs.realpathSync(resolvedBase);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(realBase + path.sep)) {
      throw new SecurityGuardError(
        `Symlink target escapes allowed directory: ${requestedPath}`,
        'SYMLINK_ESCAPE',
      );
    }
    return realCandidate;
  }

  return candidate;
}

function stripSqlCommentsAndStrings(sql: string): string {
  return sql
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
}

const FORBIDDEN_SQL_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'CREATE',
  'GRANT',
  'REVOKE',
  'COPY',
  'CALL',
  'EXEC',
  'EXECUTE',
  'MERGE',
  'REPLACE',
  'PRAGMA',
  'ATTACH',
  'DETACH',
];

export function assertReadOnlySql(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new SecurityGuardError('SQL query cannot be empty', 'EMPTY_SQL');
  }

  const sanitized = stripSqlCommentsAndStrings(trimmed).trim();
  // Allow at most one trailing semicolon, never internal semicolons.
  const withoutTrailing = sanitized.replace(/;\s*$/, '').trim();
  if (withoutTrailing.includes(';')) {
    throw new SecurityGuardError(
      'Only a single SELECT statement is allowed (multiple statements blocked)',
      'MULTI_STATEMENT_SQL',
    );
  }

  if (!/^(?:SELECT|WITH)\b/i.test(withoutTrailing)) {
    throw new SecurityGuardError(
      'Only read-only SELECT (or WITH ... SELECT) queries are permitted',
      'NON_SELECT_SQL',
    );
  }

  if (/\bINTO\s+(?:OUTFILE|DUMPFILE|TABLE)\b/i.test(withoutTrailing)) {
    throw new SecurityGuardError('SQL INTO OUTFILE/DUMPFILE/TABLE is forbidden', 'WRITE_SQL');
  }

  for (const kw of FORBIDDEN_SQL_KEYWORDS) {
    const regex = new RegExp(`\\b${kw}\\b`, 'i');
    if (regex.test(withoutTrailing)) {
      throw new SecurityGuardError(
        `SQL keyword "${kw}" is forbidden in read-only mode`,
        'WRITE_SQL',
      );
    }
  }

  return trimmed.replace(/;\s*$/, '');
}

function stripGraphqlCommentsAndStrings(query: string): string {
  return query
    .replace(/#[^\r\n]*/g, ' ')
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

export function assertReadOnlyGraphql(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new SecurityGuardError('GraphQL query cannot be empty', 'EMPTY_GRAPHQL');
  }

  const sanitized = stripGraphqlCommentsAndStrings(trimmed).trim();
  if (/\b(?:mutation|subscription)\b/.test(sanitized)) {
    throw new SecurityGuardError(
      'Only read-only GraphQL queries are permitted (mutation/subscription blocked)',
      'MUTATION_GRAPHQL',
    );
  }

  if (!/^(?:query\b|\{)/.test(sanitized)) {
    throw new SecurityGuardError(
      'GraphQL document must be a query operation',
      'INVALID_GRAPHQL',
    );
  }

  return trimmed;
}

export function assertReadOnlyHttpMethod(method: string): string {
  const upper = method.trim().toUpperCase();
  if (upper !== 'GET' && upper !== 'HEAD') {
    throw new SecurityGuardError(
      `HTTP method "${upper}" is forbidden; only GET/HEAD are allowed`,
      'WRITE_HTTP_METHOD',
    );
  }
  return upper;
}

const FORBIDDEN_TOOL_PATTERNS = [
  /(?:^|[_-])(?:write|edit|delete|remove|drop|push|commit|merge|create|update|patch|put|post|exec|shell|bash|run)(?:$|[_-])/i,
  /^run_command$/i,
];

const SHELL_CHAIN_PATTERN = /(?:&&|\|\||[;|><`]|\$\()/;

export function assertReadOnlyToolAction(toolName: string, args: unknown): void {
  const normalized = toolName.trim().toLowerCase();
  if (FORBIDDEN_TOOL_PATTERNS.some((rx) => rx.test(normalized))) {
    throw new SecurityGuardError(
      `Tool "${toolName}" is blocked by read-only guard`,
      'FORBIDDEN_TOOL',
    );
  }

  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>;
    if (typeof record.method === 'string') {
      assertReadOnlyHttpMethod(record.method);
    }
    if (typeof record.command === 'string') {
      if (SHELL_CHAIN_PATTERN.test(record.command)) {
        throw new SecurityGuardError(
          'Chained or redirected shell commands are forbidden',
          'SHELL_CHAIN_BLOCKED',
        );
      }
      if (/\bgit\s+(?:push|commit|reset|clean|checkout|rebase|merge|tag|branch\s+-D)\b/i.test(record.command)) {
        throw new SecurityGuardError('Mutating git command is forbidden', 'GIT_WRITE_BLOCKED');
      }
    }
    if (typeof record.sql === 'string') {
      assertReadOnlySql(record.sql);
    }
    if (typeof record.query === 'string' && normalized.includes('graphql')) {
      assertReadOnlyGraphql(record.query);
    }
  }
}
