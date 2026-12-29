import { LogEntry } from '../adapters/types.js';
import { CodeSearchHit } from '../adapters/codeRepo.js';
import { ToolRegistry } from '../tools/registry.js';
import {
  EvidenceItem,
  RcaDraft,
  RcaDraftSchema,
  SimilarMatch,
  Ticket,
  TicketType,
} from '../types/rca.js';
import { AnthropicLlmRunner, extractJsonFromText } from './llm.js';
import { INVESTIGATION_PLAYBOOK } from './playbook.js';

export function classifyTicketType(ticket: Ticket): TicketType {
  const text = `${ticket.title} ${ticket.description} ${ticket.labels.join(' ')}`.toLowerCase();
  if (/\b(feature request|enhancement|allow csv export|new button|would like to add|roadmap)\b/.test(text)) {
    return 'enhancement';
  }
  if (/\b(coupon|discount|automation|stacking|setting|config|not applying|how to configure)\b/.test(text)) {
    return 'config';
  }
  return 'bug';
}

function extractMerchant(ticket: Ticket, knownMerchants: string[]): string | undefined {
  if (ticket.merchantHint) return ticket.merchantHint;
  const hay = `${ticket.title} ${ticket.description}`.toLowerCase();
  return knownMerchants.find((m) => hay.includes(m.toLowerCase()));
}

function hasSufficientIdentifiers(ticket: Ticket, merchant?: string): boolean {
  const hay = `${ticket.title} ${ticket.description}`;
  const hasOrderOrCheckout = /\b(?:ORD-\d+|chk_\d+|pay_\d+|checkout\s+\S+)\b/i.test(hay);
  const hasErrorCode = /\b[A-Z]{2,}[A-Z0-9]*(?:_[A-Z0-9]+)+\b/.test(hay);
  return Boolean(merchant || hasOrderOrCheckout || hasErrorCode);
}

export interface InvestigatorResult {
  draft: RcaDraft;
  costUsd: number;
  usedLiveLlm: boolean;
  logSearchSkipped: boolean;
}

export class TicketInvestigator {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly llm?: AnthropicLlmRunner,
  ) {}

  async investigate(ticket: Ticket, knownMerchants: string[]): Promise<InvestigatorResult> {
    const ticketType = classifyTicketType(ticket);
    const merchant = extractMerchant(ticket, knownMerchants);

    // Step 4: Pull top 3 matching known root causes from team memory BEFORE investigating
    const simResult = await this.tools.execute(
      'find_similar',
      { query: `${ticket.title}\n${ticket.description}`, topK: 3 },
      'investigator',
    );
    const simData = simResult.ok
      ? (simResult.data as { matches: SimilarMatch[]; relatedTickets: Array<{ id: string; title: string }> })
      : { matches: [], relatedTickets: [] };

    // If live Anthropic runner is configured, delegate investigation loop to Claude
    if (this.llm) {
      const allowedTools =
        ticketType === 'enhancement'
          ? ['get_ticket', 'find_similar', 'search_code', 'read_code', 'reference']
          : [
              'get_ticket',
              'find_similar',
              'search_logs',
              'search_code',
              'read_code',
              'code_history',
              'merchant_settings_get',
              'storefront_graphql',
              'warehouse_sql',
              'reference',
            ];

      const prompt = [
        `Investigate ticket ${ticket.id} (${ticket.title}).`,
        `Ticket type pre-check: ${ticketType}.`,
        `Description: ${ticket.description}`,
        `Top 3 memory matches (hypotheses to test):\n${JSON.stringify(simData.matches.slice(0, 3), null, 2)}`,
        'Return strictly valid JSON matching RcaDraftSchema.',
      ].join('\n\n');

      const res = await this.llm.runToolLoop({
        systemPrompt: INVESTIGATION_PLAYBOOK,
        userPrompt: prompt,
        tools: this.tools,
        allowedToolNames: allowedTools,
        actor: `investigator:${ticket.id}`,
      });
      const parsed = RcaDraftSchema.parse(extractJsonFromText<unknown>(res.text));
      return {
        draft: parsed,
        costUsd: res.costUsd,
        usedLiveLlm: true,
        logSearchSkipped: ticketType === 'enhancement',
      };
    }

    // Deterministic offline investigator using the exact same read-only tools
    return this.investigateDeterministic(ticket, ticketType, merchant, simData);
  }

  private async investigateDeterministic(
    ticket: Ticket,
    ticketType: TicketType,
    merchant: string | undefined,
    simData: { matches: SimilarMatch[]; relatedTickets: Array<{ id: string; title: string }> },
  ): Promise<InvestigatorResult> {
    const evidence: EvidenceItem[] = [];
    const inaccessibleSources: string[] = [];
    const manualChecks: string[] = [];
    const conflictingRules: string[] = [];
    const unverifiedIdeas: string[] = [];
    const similarTickets = [
      ...new Set([
        ...simData.matches.flatMap((m) => m.tickets),
        ...simData.relatedTickets.map((t) => t.id).filter((id) => id !== ticket.id),
      ]),
    ].slice(0, 5);

    const topMatch = simData.matches[0];

    // Enhancement requests: skip log search, note where change lives, link up to 2 related tickets
    if (ticketType === 'enhancement') {
      const codeSearch = await this.tools.execute('search_code', { query: 'export', maxResults: 3 }, 'investigator');
      const suggestedArea =
        codeSearch.ok && (codeSearch.data as { hits: CodeSearchHit[] }).hits.length > 0
          ? (codeSearch.data as { hits: CodeSearchHit[] }).hits[0].repo
          : 'merchant dashboard & settlement reporting service';

      const draft: RcaDraft = {
        ticketId: ticket.id,
        ticketType: 'enhancement',
        status: 'enhancement',
        confidence: 'medium',
        tldr: `This looks like an enhancement request rather than a production incident. No logs were searched.`,
        rootCause: 'Requested capability does not currently exist; tracked as a product/engineering enhancement.',
        service: suggestedArea,
        version: 'unknown',
        codeLocations: [],
        conflictingRules: [],
        evidence: [
          {
            id: 'ev_ticket_1',
            claim: 'Ticket requests a new capability rather than reporting broken behavior.',
            sourceType: 'ticket',
            sourceRef: ticket.id,
            excerpt: ticket.title,
            status: 'verified',
          },
        ],
        nextSteps: [
          'Triage with product team and prioritize under the Enhancement label.',
          'Confirm required CSV columns and date range filters with the merchant.',
        ],
        missingInfo: [],
        similarTickets: similarTickets.slice(0, 2),
        unverifiedIdeas: [],
        inaccessibleSources: [],
        manualChecks: [],
        recommendedLabel: 'Enhancement',
        suggestedChangeArea: suggestedArea,
      };

      return { draft, costUsd: 0, usedLiveLlm: false, logSearchSkipped: true };
    }

    // Missing merchant/order/error details: ask rather than guess
    if (!hasSufficientIdentifiers(ticket, merchant)) {
      const draft: RcaDraft = {
        ticketId: ticket.id,
        ticketType,
        status: 'needs_info',
        confidence: 'low',
        tldr: 'Cannot investigate yet because the merchant name, order/checkout ID, and incident time are missing.',
        rootCause: 'Insufficient identifiers to look up logs, settings, or warehouse rows.',
        version: 'unknown',
        codeLocations: [],
        conflictingRules: [],
        evidence: [],
        nextSteps: ['Ask support to collect the missing identifiers below before re-running investigation.'],
        missingInfo: [
          'Merchant name or store domain',
          'Affected order ID or checkout ID',
          'Approximate date/time of the incident',
        ],
        similarTickets: similarTickets.slice(0, 2),
        unverifiedIdeas: [],
        inaccessibleSources: [],
        manualChecks: [],
      };
      return { draft, costUsd: 0, usedLiveLlm: false, logSearchSkipped: true };
    }

    // Check merchant settings (GET only)
    let servedVersion: 'latest' | 'stable' | 'unknown' = 'unknown';
    if (merchant) {
      const endpointPath = `/v1/merchants/${merchant}/settings`;
      const settingsRes = await this.tools.execute('merchant_settings_get', { endpointPath }, 'investigator');
      if (settingsRes.ok) {
        const data = (settingsRes.data as { data: Record<string, unknown> }).data;
        if (data.servedVersion === 'latest' || data.servedVersion === 'stable') {
          servedVersion = data.servedVersion;
        }
        evidence.push({
          id: 'ev_settings_1',
          claim: `Merchant "${merchant}" is served by version "${servedVersion}".`,
          sourceType: 'settings',
          sourceRef: endpointPath,
          excerpt: JSON.stringify(data).slice(0, 220),
          status: 'unverified',
        });

        const automations = Array.isArray(data.automations) ? data.automations : [];
        const coupons = Array.isArray(data.coupons) ? data.coupons : [];
        for (const auto of automations) {
          const rule = auto as Record<string, unknown>;
          if (rule.allowStacking === false && rule.active !== false && coupons.length > 0) {
            conflictingRules.push(
              `Active automatic rule "${String(rule.id ?? rule.type)}" (priority ${String(rule.priority ?? '?')}) has allowStacking=false, blocking manual coupons.`,
            );
          }
        }
      } else {
        inaccessibleSources.push(`Merchant settings (${endpointPath}): ${settingsRes.error}`);
        manualChecks.push(`GET ${endpointPath} — verify active automations, coupon priority, and servedVersion.`);
      }
    }

    // Search production logs (for bugs & config tickets)
    const searchQuery = merchant ?? topMatch?.id ?? ticket.title.split(' ').slice(0, 3).join(' ');
    const logRes = await this.tools.execute(
      'search_logs',
      { query: searchQuery, merchant, limit: 10 },
      'investigator',
    );
    let matchedLogs: LogEntry[] = [];
    if (logRes.ok) {
      matchedLogs = (logRes.data as { entries: LogEntry[] }).entries;
      if (matchedLogs.length > 0) {
        const firstLog = matchedLogs[0];
        if (servedVersion === 'unknown') servedVersion = firstLog.version;
        evidence.push({
          id: 'ev_log_1',
          claim: `Production log confirms ${firstLog.level} event on ${firstLog.service} (${firstLog.version}).`,
          sourceType: 'log',
          sourceRef: `${firstLog.service}/${firstLog.version}@${firstLog.ts}`,
          excerpt: firstLog.message,
          status: 'unverified',
        });
      }
    } else {
      inaccessibleSources.push(`Production logs: ${logRes.error}`);
      manualChecks.push(`Search logs for merchant="${merchant ?? 'unknown'}" around ticket creation time.`);
    }

    // Search code on the served version (defaults to stable if unknown)
    const versionToSearch: 'latest' | 'stable' = servedVersion === 'latest' ? 'latest' : 'stable';
    const codeLocations: RcaDraft['codeLocations'] = [];
    const codeKeyword =
      matchedLogs[0]?.message.includes('AMOUNT_ERROR')
        ? 'AMOUNT_ERROR'
        : matchedLogs[0]?.message.includes('STACK_BLOCKED_BY_PRIORITY')
          ? 'STACK_BLOCKED_BY_PRIORITY'
          : matchedLogs[0]?.message.includes('HMAC_VERIFICATION_FAILED')
            ? 'HMAC_VERIFICATION_FAILED'
            : topMatch?.id === 'RC-0001'
              ? 'AMOUNT_ERROR'
              : topMatch?.id === 'RC-0003'
                ? 'STACK_BLOCKED_BY_PRIORITY'
                : undefined;

    if (codeKeyword) {
      const codeRes = await this.tools.execute(
        'search_code',
        { query: codeKeyword, version: versionToSearch, maxResults: 5 },
        'investigator',
      );
      if (codeRes.ok) {
        const hits = (codeRes.data as { hits: CodeSearchHit[] }).hits;
        if (hits.length > 0) {
          const hit = hits[0];
          codeLocations.push({
            repo: hit.repo,
            version: hit.version,
            filePath: hit.filePath,
            line: hit.line,
          });
          evidence.push({
            id: 'ev_code_1',
            claim: `Code match for "${codeKeyword}" found in ${hit.repo} (${hit.version}).`,
            sourceType: 'code',
            sourceRef: `${hit.repo}/${hit.version}/${hit.filePath}:${hit.line}`,
            excerpt: hit.snippet,
            status: 'unverified',
          });
        }
      }
    }

    // If top memory match exists, add it as supporting context
    if (topMatch) {
      evidence.push({
        id: 'ev_memory_1',
        claim: `Matches known root cause ${topMatch.id}: ${topMatch.title}`,
        sourceType: 'memory',
        sourceRef: `knowledge/root-causes/${topMatch.id}.md`,
        excerpt: `linked by: ${topMatch.matchedFacts.join(', ') || 'keyword similarity'}`,
        status: 'verified',
      });
    } else {
      unverifiedIdeas.push('No prior matching root cause found in team memory.');
    }

    const hasStrongEvidence = matchedLogs.length > 0 || codeLocations.length > 0 || conflictingRules.length > 0;
    const status: RcaDraft['status'] = hasStrongEvidence ? 'confirmed' : 'cannot_verify';
    const confidence: RcaDraft['confidence'] = hasStrongEvidence
      ? matchedLogs.length > 0 && codeLocations.length > 0
        ? 'high'
        : 'medium'
      : 'low';

    const tldr = topMatch
      ? `${topMatch.summary}`
      : hasStrongEvidence
        ? `Investigated ${merchant ?? ticket.id} and found matching production signals on the ${versionToSearch} release.`
        : `Could not confirm a definitive root cause from the available logs and settings.`;

    const draft: RcaDraft = {
      ticketId: ticket.id,
      ticketType,
      status,
      confidence,
      tldr,
      rootCause: topMatch ? `${topMatch.id}: ${topMatch.title}` : tldr,
      service: matchedLogs[0]?.service ?? codeLocations[0]?.repo ?? 'unknown',
      version: servedVersion,
      codeLocations,
      conflictingRules,
      evidence,
      nextSteps: topMatch?.howToCheck.slice(0, 3) ?? [
        'Confirm incident timestamp and reproduce on the affected merchant checkout.',
      ],
      workaround: topMatch?.workaroundOrFix
        ? {
            steps: topMatch.workaroundOrFix,
            risk: 'Low — merchant-scoped or temporary guidance only.',
            undo: 'Revert the rule or setting change in merchant admin.',
          }
        : undefined,
      missingInfo: [],
      similarTickets,
      unverifiedIdeas,
      inaccessibleSources,
      manualChecks,
    };

    return { draft, costUsd: 0, usedLiveLlm: false, logSearchSkipped: false };
  }
}
