import { LogEntry } from '../adapters/types.js';
import { ToolRegistry } from '../tools/registry.js';
import { EvidenceItem, EvidenceItemSchema, RcaDraft } from '../types/rca.js';
import { AnthropicLlmRunner, extractJsonFromText } from './llm.js';
import { VERIFIER_SYSTEM_PROMPT } from './playbook.js';
import { z } from 'zod';

export interface VerifierResult {
  evidence: EvidenceItem[];
  verifierRan: boolean;
  verifierError?: string;
  costUsd: number;
}

export class IndependentVerifier {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly llm?: AnthropicLlmRunner,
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
          allowedToolNames: ['read_code', 'search_logs', 'merchant_settings_get', 'warehouse_sql'],
          actor: `verifier:${draft.ticketId}`,
        });
        const verified = z.array(EvidenceItemSchema).parse(extractJsonFromText<unknown>(res.text));
        return { evidence: verified, verifierRan: true, costUsd: res.costUsd };
      }

      // Deterministic independent re-check using read-only tools directly
      const rechecked: EvidenceItem[] = [];
      for (const item of draft.evidence) {
        rechecked.push(await this.recheckItem(item, draft));
      }
      return { evidence: rechecked, verifierRan: true, costUsd: 0 };
    } catch (err) {
      // Fallback: keep draft but mark every item as "unverified" (not re-checked)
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

  private async recheckItem(item: EvidenceItem, draft: RcaDraft): Promise<EvidenceItem> {
    if (item.sourceType === 'code') {
      // Format: repo/version/path/to/file.ts:line
      const m = /^([^/]+)\/(latest|stable)\/([^:]+)(?::(\d+))?/.exec(item.sourceRef);
      if (!m) {
        return { ...item, status: 'unverified', verifierNote: 'Could not parse code reference' };
      }
      const [, repo, version, filePath, lineStr] = m;
      const lineNum = lineStr ? Number(lineStr) : 1;
      const res = await this.tools.execute(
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
      const snippetNeedle = item.excerpt.trim().slice(0, 24);
      if (snippetNeedle && content.toLowerCase().includes(snippetNeedle.toLowerCase())) {
        return { ...item, status: 'verified', verifierNote: `Confirmed line ${lineNum} in ${repo}/${version}` };
      }
      return { ...item, status: 'contradicted', verifierNote: `Excerpt not found at ${repo}/${version}/${filePath}:${lineNum}` };
    }

    if (item.sourceType === 'log') {
      const token = item.excerpt.split(/\s+/)[0] ?? '';
      const res = await this.tools.execute(
        'search_logs',
        { query: token, service: draft.service !== 'unknown' ? draft.service : undefined, limit: 10 },
        'verifier',
      );
      if (!res.ok) {
        return { ...item, status: 'unverified', verifierNote: `Log re-check unavailable: ${res.error}` };
      }
      const entries = (res.data as { entries: LogEntry[] }).entries;
      const matched = entries.some((e) => e.message.includes(token));
      return matched
        ? { ...item, status: 'verified', verifierNote: `Confirmed log token "${token}"` }
        : { ...item, status: 'contradicted', verifierNote: `Log token "${token}" not found on re-check` };
    }

    if (item.sourceType === 'settings') {
      const res = await this.tools.execute(
        'merchant_settings_get',
        { endpointPath: item.sourceRef },
        'verifier',
      );
      if (!res.ok) {
        return { ...item, status: 'unverified', verifierNote: `Settings re-check failed: ${res.error}` };
      }
      return { ...item, status: 'verified', verifierNote: 'Confirmed merchant settings via GET' };
    }

    // Memory & ticket references are preserved if already sourced
    return {
      ...item,
      status: item.status === 'verified' ? 'verified' : 'unverified',
      verifierNote: item.verifierNote ?? 'Secondary context',
    };
  }
}
