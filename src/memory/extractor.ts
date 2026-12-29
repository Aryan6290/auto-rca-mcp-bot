import { ExtractedFacts, RootCauseDoc } from '../types/rca.js';

export interface FactVocabulary {
  merchants: string[];
  services: string[];
  logSignatures: string[];
}

export function buildVocabulary(docs: RootCauseDoc[]): FactVocabulary {
  const merchants = new Set<string>();
  const services = new Set<string>();
  const logSignatures = new Set<string>();

  for (const doc of docs) {
    for (const m of doc.card.merchants) merchants.add(m);
    for (const s of doc.card.services) services.add(s);
    for (const l of doc.card.log_signatures) logSignatures.add(l);
  }

  return {
    merchants: [...merchants],
    services: [...services],
    logSignatures: [...logSignatures],
  };
}

// Common English words that look like ticket or error tokens if unmatched
const EXCLUDED_ERROR_CODES = new Set([
  'AUTO_RCA',
  'DRY_RUN',
  'READ_ONLY',
  'HTTP_GET',
  'JSON_RPC',
  'UTF_8',
]);

const ERROR_CODE_REGEX = /\b[A-Z]{2,}[A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const TICKET_ID_REGEX = /\b[A-Z]{2,6}-\d+\b/g;
const REPO_CODE_REF_REGEX = /\b([a-z0-9-]+):([A-Za-z_][A-Za-z0-9_./]*)\b/g;
const CAMEL_SYMBOL_REGEX = /\b[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+\b/g;
const PR_REF_REGEX = /\bPR\s*#?\d+\b/gi;

function normalizeSet(values: Iterable<string>): string[] {
  return [...new Set([...values].map((v) => v.trim()).filter(Boolean))];
}

export function extractFacts(text: string, vocab: FactVocabulary): ExtractedFacts {
  if (!text) {
    return {
      errorCodes: [],
      codeSymbols: [],
      ticketIds: [],
      merchants: [],
      services: [],
      logSignatures: [],
      fixRefs: [],
    };
  }

  const lower = text.toLowerCase();

  const errorCodes = normalizeSet(
    (text.match(ERROR_CODE_REGEX) ?? []).filter((code) => !EXCLUDED_ERROR_CODES.has(code)),
  );

  const ticketIds = normalizeSet(text.match(TICKET_ID_REGEX) ?? []);

  const codeSymbolsSet = new Set<string>();
  for (const sym of text.match(CAMEL_SYMBOL_REGEX) ?? []) {
    codeSymbolsSet.add(sym);
  }
  let repoMatch: RegExpExecArray | null;
  REPO_CODE_REF_REGEX.lastIndex = 0;
  while ((repoMatch = REPO_CODE_REF_REGEX.exec(text)) !== null) {
    const symbolPart = repoMatch[2];
    if (symbolPart && !/^\/\//.test(symbolPart)) {
      const baseName = symbolPart.split('/').pop()?.replace(/\.[a-z]+$/i, '') ?? symbolPart;
      codeSymbolsSet.add(baseName);
      codeSymbolsSet.add(repoMatch[0]);
    }
  }

  const merchants = normalizeSet(
    vocab.merchants.filter((m) => m.length >= 2 && lower.includes(m.toLowerCase())),
  );

  const services = normalizeSet(
    vocab.services.filter((s) => {
      if (s.length < 2) return false;
      const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
    }),
  );

  const logSignatures = normalizeSet(
    vocab.logSignatures.filter((sig) => {
      if (sig.length < 4) return false;
      return lower.includes(sig.toLowerCase());
    }),
  );

  const fixRefs = normalizeSet((text.match(PR_REF_REGEX) ?? []).map((s) => s.replace(/\s+/g, ' ').toUpperCase()));

  return {
    errorCodes,
    codeSymbols: [...codeSymbolsSet],
    ticketIds,
    merchants,
    services,
    logSignatures,
    fixRefs,
  };
}
