import { z } from 'zod';
import { LogEntry } from '../adapters/types.js';
import { LlmToolLoopPort, ToolExecutorPort } from '../domain/ports.js';
import {
  EvidenceItem,
  EvidenceItemSchema,
  EvidenceSourceType,
  RcaDraft,
} from '../types/rca.js';
import { extractJsonFromText } from './llm.js';
import { VERIFIER_SYSTEM_PROMPT } from './playbook.js';

export interface VerifierResult {
  evidence: EvidenceItem[];
  verifierRan: boolean;
  verifierError?: string;
  costUsd: number;
}

type EvidenceCheckHandler = (
  item: EvidenceItem,
  draft: RcaDraft,
  tools: ToolExecutorPort,
) => Promise<EvidenceItem>;

const VERIFIER_TOOLS = ['read_code', 'search_logs', 'merchant_settings_get', 'warehouse_sql'];

const checkCodeEvidence: EvidenceCheckHandler = async (item, _draft, tools) => {
  const m = /^([^/]+)\/(latest|stable)\/([^:]+)(?::(\d+))?/.exec(item.sourceRef);
  if (!m) {
    return { ...item, status: 'unverified', verifierNote: 'Could not parse code reference' };
  }
  const [, repo, version, filePath, lineStr] = m;
  const lineNum = lineStr ? Number(lineStr) : 1;
  const res = await tools.execute(
    'read_code',
    {
      repo,
      version: version as 'latest' | 'stable',
      filePath,
      startLine: Math.max(1, lineNum - 3),
      endLine: lineNum + 3,
    },
    'verifier',
  );
  if (!res.ok) {
    return { ...item, status: 'contradicted', verifierNote: `File check failed: ${res.error}` };
  }
  const content = (res.data as { content: string }).content;
  const needle = item.excerpt.trim().slice(0, 24);
  if (needle && content.toLowerCase().includes(needle.toLowerCase())) {
    return { ...item, status: 'verified', verifierNote: `Confirmed line ${lineNum} in ${repo}/${version}` };
  }
  return {
    ...item,
    status: 'contradicted',
    verifierNote: `Excerpt not found at ${repo}/${version}/${filePath}:${lineNum}`,
  };
};

const checkLogEvidence: EvidenceCheckHandler = async (item, draft, tools) => {
  const token = item.excerpt.split(/\s+/)[0] ?? '';
  const tsMatch = /@(\d{4}-\d{2}-\d{2}T[0-9:.]+Z?)/.exec(item.sourceRef);
  let fromIso: string | undefined;
  let toIso: string | undefined;
  if (tsMatch) {
    const tsMs = Date.parse(tsMatch[1]);
    if (!Number.isNaN(tsMs)) {
      fromIso = new Date(tsMs - 5 * 60_000).toISOString();
      toIso = new Date(tsMs + 5 * 60_000).toISOString();
    }
  }
  const res = await tools.execute(
    'search_logs',
    {
      query: token,
      env: 'prod',
      service: draft.service !== 'unknown' ? draft.service : undefined,
      fromIso,
      toIso,
      limit: 10,
    },
    'verifier',
  );
  if (!res.ok) {
    return { ...item, status: 'unverified', verifierNote: `Log re-check unavailable: ${res.error}` };
  }
  const entries = (res.data as { entries: LogEntry[] }).entries;
  return entries.some((e) => e.message.includes(token))
    ? { ...item, status: 'verified', verifierNote: `Confirmed log token "${token}"` }
    : { ...item, status: 'contradicted', verifierNote: `Log token "${token}" not found on re-check` };
};

const checkSettingsEvidence: EvidenceCheckHandler = async (item, _draft, tools) => {
  const res = await tools.execute('merchant_settings_get', { endpointPath: item.sourceRef }, 'verifier');
  if (!res.ok) {
    return { ...item, status: 'unverified', verifierNote: `Settings re-check failed: ${res.error}` };
  }
  return { ...item, status: 'verified', verifierNote: 'Confirmed merchant settings via GET' };
};

const checkWarehouseEvidence: EvidenceCheckHandler = async (item, _draft, tools) => {
  const res = await tools.execute('warehouse_sql', { sql: item.sourceRef }, 'verifier');
  if (!res.ok) {
    return { ...item, status: 'unverified', verifierNote: `Warehouse re-check failed: ${res.error}` };
  }
  const rows = (res.data as { rows?: unknown[] }).rows ?? [];
  return rows.length > 0
    ? { ...item, status: 'verified', verifierNote: `Confirmed ${rows.length} warehouse row(s)` }
    : { ...item, status: 'contradicted', verifierNote: 'Warehouse query returned 0 rows on re-check' };
};

const preserveSecondaryEvidence: EvidenceCheckHandler = async (item) => ({
  ...item,
  status: item.status === 'verified' ? 'verified' : 'unverified',
  verifierNote: item.verifierNote ?? 'Secondary context',
});

const EVIDENCE_CHECK_STRATEGIES: Record<EvidenceSourceType, EvidenceCheckHandler> = {
  code: checkCodeEvidence,
  log: checkLogEvidence,
  settings: checkSettingsEvidence,
  warehouse: checkWarehouseEvidence,
  storefront: preserveSecondaryEvidence,
  ticket: preserveSecondaryEvidence,
  memory: preserveSecondaryEvidence,
};

export class IndependentVerifier {
  constructor(
    private readonly tools: ToolExecutorPort,
    private readonly llm?: LlmToolLoopPort,
  ) {}

  async verify(draft: RcaDraft): Promise<VerifierResult> {
    if (draft.evidence.length === 0) {
      return { evidence: [], verifierRan: true, costUsd: 0 };
    }

    try {
      if (this.llm) {
        const res = await this.llm.runToolLoop({
          systemPrompt: VERIFIER_SYSTEM_PROMPT,
          userPrompt: [
            `Re-check each evidence item below for ticket ${draft.ticketId}.`,
            JSON.stringify(draft.evidence, null, 2),
            'Return strictly a JSON array of EvidenceItem objects with updated status and verifierNote.',
          ].join('\n\n'),
          tools: this.tools,
          allowedToolNames: VERIFIER_TOOLS,
          actor: `verifier:${draft.ticketId}`,
        });
        const verified = z.array(EvidenceItemSchema).parse(extractJsonFromText<unknown>(res.text));
        return { evidence: verified, verifierRan: true, costUsd: res.costUsd };
      }

      const rechecked: EvidenceItem[] = [];
      for (const item of draft.evidence) {
        const handler = EVIDENCE_CHECK_STRATEGIES[item.sourceType] ?? preserveSecondaryEvidence;
        rechecked.push(await handler(item, draft, this.tools));
      }
      return { evidence: rechecked, verifierRan: true, costUsd: 0 };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        evidence: draft.evidence.map((e) => ({
          ...e,
          status: 'unverified',
          verifierNote: `not re-checked (${message})`,
        })),
        verifierRan: false,
        verifierError: message,
        costUsd: 0,
      };
    }
  }
}
