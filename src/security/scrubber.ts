export interface SecretScanResult {
  clean: boolean;
  findings: string[];
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'private_key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { label: 'anthropic_key', regex: /\bsk-ant-[a-zA-Z0-9_-]{12,}\b/g },
  { label: 'openai_like_key', regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/g },
  { label: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { label: 'github_pat', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { label: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { label: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi },
  { label: 'auto_rca_token', regex: /\barca_[a-f0-9]{16,}\b/gi },
  {
    label: 'credential_assignment',
    regex: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?([^\s"',;]{8,})["']?/gi,
  },
];

// Matches emails reliably without corrupting non-email text.
const EMAIL_REGEX = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-])[A-Za-z0-9.-]*\.([A-Za-z]{2,})\b/g;

// Matches phone numbers (+country code with separators, or standalone 10-12 digit numbers)
// while avoiding ISO dates (2026-12-22), timestamps, and ticket IDs (SUP-101).
const INTL_PHONE_REGEX = /(?<![A-Za-z0-9-])\+\d{1,3}[\s.-]?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4}(?![A-Za-z0-9-])/g;
const LOCAL_PHONE_REGEX = /(?<![A-Za-z0-9_:\-/])(?:\d{3}[\s.-]\d{3}[\s.-]\d{4}|\d{5}[\s.-]\d{5}|[6-9]\d{9})(?![A-Za-z0-9_:\-/])/g;

function maskDigitsKeepLast(raw: string, keepLast = 2): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7) return raw;
  const suffix = digits.slice(-keepLast);
  return `[PHONE:***${suffix}]`;
}

export function maskPii(text: string): string {
  if (!text) return text;
  let result = text.replace(EMAIL_REGEX, (_m, firstUser: string, firstDomain: string, tld: string) => {
    return `${firstUser}***@${firstDomain}***.${tld}`;
  });
  result = result.replace(INTL_PHONE_REGEX, (m) => maskDigitsKeepLast(m, 2));
  result = result.replace(LOCAL_PHONE_REGEX, (m) => maskDigitsKeepLast(m, 2));
  return result;
}

export function scanSecrets(text: string): SecretScanResult {
  if (!text) return { clean: true, findings: [] };
  const findings: string[] = [];
  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      findings.push(label);
    }
    regex.lastIndex = 0;
  }
  return { clean: findings.length === 0, findings };
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (label === 'bearer_token') {
      result = result.replace(regex, 'Bearer [REDACTED_SECRET]');
    } else if (label === 'credential_assignment') {
      result = result.replace(regex, (match, value: string) => match.replace(value, '[REDACTED_SECRET]'));
    } else {
      result = result.replace(regex, '[REDACTED_SECRET]');
    }
    regex.lastIndex = 0;
  }
  return result;
}

export function scrubOutput(text: string): string {
  return maskPii(redactSecrets(text));
}

export function scrubDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return scrubOutput(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubDeep(v);
    }
    return out as T;
  }
  return value;
}

export function stripCodeBlocksAndDiffs(text: string): string {
  if (!text) return text;
  // Remove fenced code blocks (``` ... ```)
  let out = text.replace(/```[\s\S]*?```/g, '[code block removed]');

  // Remove unified diff hunks line by line
  const lines = out.split(/\r?\n/);
  const filtered: string[] = [];
  let inDiffBlock = false;
  for (const line of lines) {
    if (/^diff --git\s/.test(line) || /^@@\s*-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/.test(line)) {
      if (!inDiffBlock) {
        filtered.push('[diff removed]');
      }
      inDiffBlock = true;
      continue;
    }
    if (inDiffBlock) {
      if (/^(?:\+\+\+|---|\+|-| |index |new file mode|deleted file mode|similarity index)/.test(line)) {
        continue;
      }
      inDiffBlock = false;
    }
    if (/^(?:\+\+\+|---)\s+(?:a|b)\//.test(line)) {
      continue;
    }
    filtered.push(line);
  }
  return filtered.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function scrubTechnicalDetails(text: string): string {
  if (!text) return text;
  let out = stripCodeBlocksAndDiffs(text);
  out = scrubOutput(out);
  // Remove inline code backticks content if it looks like paths/ids/symbols
  out = out.replace(/`([^`]+)`/g, (_m, inner: string) => {
    if (/[\\/_.:]/.test(inner) || /\b[A-Z]{2,}-\d+\b/.test(inner) || /[a-z][A-Z]/.test(inner)) {
      return '';
    }
    return inner;
  });
  // Remove file paths with extensions
  out = out.replace(/\b(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.(?:java|ts|tsx|js|jsx|py|go|sql|yml|yaml|json|md|xml)\b(?::\d+(?:-\d+)?)?/g, '');
  out = out.replace(/\b[A-Za-z0-9_-]+\.(?:java|ts|tsx|js|jsx|py|go|sql|yml|yaml|json)\b(?::\d+)?/g, '');
  // Remove UUIDs and long hex trace IDs
  out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '');
  out = out.replace(/\b(?:trace[_-]?id|span[_-]?id|request[_-]?id|order[_-]?id|checkout[_-]?id|payment[_-]?id)\s*[:=#]?\s*[A-Za-z0-9_-]+/gi, '');
  out = out.replace(/\b[0-9a-f]{24,}\b/gi, '');
  // Remove ticket / internal IDs and uppercase error codes
  out = out.replace(/\b(?:SUP|CHEC|ORD|PAY|ENG|TICK|RC)-\d+\b/g, '');
  out = out.replace(/\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g, '');
  // Remove CamelCase class / handler names (keep simple acronyms or normal words)
  out = out.replace(/\b[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+\b/g, '');
  // Remove snake_case identifiers
  out = out.replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, '');
  // Remove log level prefixes / timestamps
  out = out.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '');
  out = out.replace(/\b(?:ERROR|WARN|INFO|DEBUG|TRACE)\s*(?:\[[^\]]+\])?\s*:?\s*/g, '');
  // Clean stray punctuation and extra spaces
  out = out
    .replace(/\(\s*[,:;/-]*\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return out;
}
