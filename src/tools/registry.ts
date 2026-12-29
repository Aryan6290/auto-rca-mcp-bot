import { z } from 'zod';
import { LocalCodeRepoAdapter } from '../adapters/codeRepo.js';
import { MockSubscriptionsClient } from '../adapters/subscriptions.js';
import {
  AdminApiClient,
  LogProvider,
  StorefrontGraphqlClient,
  SubscriptionsClient,
  TicketTracker,
  WarehouseClient,
} from '../adapters/types.js';
import { MemoryStore } from '../memory/store.js';
import { AuditLogger } from '../security/auth.js';
import {
  assertReadOnlyGraphql,
  assertReadOnlyHttpMethod,
  assertReadOnlySql,
  assertReadOnlyToolAction,
} from '../security/guards.js';
import { scrubDeep } from '../security/scrubber.js';
import { RcaStateStore } from '../state/rcaStore.js';
import {
  EvidenceItemSchema,
  PlainAnswerInputSchema,
  RcaDraftSchema,
} from '../types/rca.js';
import { enforceRcaInvariants, formatPlainAnswer, formatRcaComments } from './formatters.js';

export interface ToolContext {
  memory: MemoryStore;
  codeRepo: LocalCodeRepoAdapter;
  tickets: TicketTracker;
  logs: LogProvider;
  adminApi: AdminApiClient;
  storefront: StorefrontGraphqlClient;
  warehouse: WarehouseClient;
  subscriptions?: SubscriptionsClient;
  rcaStore: RcaStateStore;
  audit?: AuditLogger;
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.AnyZodObject;
  handler: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export function createToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'get_auto_rca',
      description: 'Return a previously generated automatic RCA for a ticket, if one exists.',
      schema: z.object({ ticketId: z.string().min(1) }),
      handler: async (input, ctx) => {
        const ticketId = String(input.ticketId).trim();
        const saved = ctx.rcaStore.getRca(ticketId);
        if (!saved) return { found: false, ticketId };
        return { found: true, rca: saved, formatted: formatRcaComments(saved) };
      },
    },
    {
      name: 'get_ticket',
      description: 'Fetch a ticket description, state, labels, and comments.',
      schema: z.object({ ticketId: z.string().min(1) }),
      handler: async (input, ctx) => {
        const ticket = await ctx.tickets.getTicket(String(input.ticketId).trim());
        if (!ticket) return { found: false, ticketId: input.ticketId };
        return { found: true, ticket };
      },
    },
    {
      name: 'find_similar',
      description: 'Search the team knowledge graph (PPR + BM25 + RRF) and pattern router for similar root causes.',
      schema: z.object({
        query: z.string().min(1),
        topK: z.number().int().min(1).max(10).optional(),
      }),
      handler: async (input, ctx) => {
        const query = String(input.query);
        const topK = (input.topK as number | undefined) ?? 3;
        const graphResult = await ctx.memory.findSimilarAsync(query, topK, {
          isCodeStale: (loc, lastSeen) => ctx.codeRepo.hasCodeChangedSince(loc, lastSeen),
        });
        const relatedTickets = await ctx.tickets.findSimilarTickets(query, 3).catch(() => []);
        return {
          ...graphResult,
          relatedTickets,
        };
      },
    },
    {
      name: 'search_logs',
      description: 'Search production logs for a query string, service, version, merchant, or time window.',
      schema: z.object({
        query: z.string(),
        service: z.string().optional(),
        version: z.enum(['latest', 'stable']).optional(),
        merchant: z.string().optional(),
        fromIso: z.string().optional(),
        toIso: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      handler: async (input, ctx) => {
        const entries = await ctx.logs.searchLogs({
          query: String(input.query),
          service: input.service as string | undefined,
          version: input.version as 'latest' | 'stable' | undefined,
          merchant: input.merchant as string | undefined,
          fromIso: input.fromIso as string | undefined,
          toIso: input.toIso as string | undefined,
          limit: (input.limit as number | undefined) ?? 20,
        });
        return { count: entries.length, entries };
      },
    },
    {
      name: 'search_code',
      description: 'Search text or error codes across local read-only production repositories (latest and stable).',
      schema: z.object({
        query: z.string().min(1),
        repo: z.string().optional(),
        version: z.enum(['latest', 'stable']).optional(),
        maxResults: z.number().int().min(1).max(50).optional(),
      }),
      handler: async (input, ctx) => {
        const hits = ctx.codeRepo.searchCode({
          query: String(input.query),
          repo: input.repo as string | undefined,
          version: input.version as 'latest' | 'stable' | undefined,
          maxResults: (input.maxResults as number | undefined) ?? 20,
        });
        return { count: hits.length, hits };
      },
    },
    {
      name: 'read_code',
      description: 'Read a bounded line range from a production file (path-guarded, read-only).',
      schema: z.object({
        repo: z.string().min(1),
        version: z.enum(['latest', 'stable']).default('stable'),
        filePath: z.string().min(1),
        startLine: z.number().int().positive().optional(),
        endLine: z.number().int().positive().optional(),
      }),
      handler: async (input, ctx) => {
        return ctx.codeRepo.readCode({
          repo: String(input.repo),
          version: (input.version as 'latest' | 'stable') ?? 'stable',
          filePath: String(input.filePath),
          startLine: input.startLine as number | undefined,
          endLine: input.endLine as number | undefined,
        });
      },
    },
    {
      name: 'code_history',
      description: 'Inspect recent git commits for a file or when a piece of text was changed.',
      schema: z.object({
        repo: z.string().min(1),
        version: z.enum(['latest', 'stable']).default('stable'),
        filePath: z.string().optional(),
        searchText: z.string().optional(),
        limit: z.number().int().min(1).max(30).optional(),
      }),
      handler: async (input, ctx) => {
        const commits = ctx.codeRepo.codeHistory({
          repo: String(input.repo),
          version: (input.version as 'latest' | 'stable') ?? 'stable',
          filePath: input.filePath as string | undefined,
          searchText: input.searchText as string | undefined,
          limit: (input.limit as number | undefined) ?? 10,
        });
        return { count: commits.length, commits };
      },
    },
    {
      name: 'merchant_settings_get',
      description: 'Read merchant settings (coupons, automations, payment rules, integrations) using GET only.',
      schema: z.object({
        endpointPath: z.string().min(1),
      }),
      handler: async (input, ctx) => {
        assertReadOnlyHttpMethod('GET');
        const data = await ctx.adminApi.get(String(input.endpointPath));
        return { endpointPath: input.endpointPath, data };
      },
    },
    {
      name: 'storefront_graphql',
      description: 'Run a read-only GraphQL query against storefront data (mutations blocked).',
      schema: z.object({
        query: z.string().min(1),
        variables: z.record(z.unknown()).optional(),
      }),
      handler: async (input, ctx) => {
        const safeQuery = assertReadOnlyGraphql(String(input.query));
        return ctx.storefront.query(safeQuery, input.variables as Record<string, unknown> | undefined);
      },
    },
    {
      name: 'warehouse_sql',
      description: 'Run a single read-only SELECT query against the data warehouse.',
      schema: z.object({
        sql: z.string().min(1),
      }),
      handler: async (input, ctx) => {
        const safeSql = assertReadOnlySql(String(input.sql));
        return ctx.warehouse.select(safeSql);
      },
    },
    {
      name: 'format_rca',
      description: 'Apply deterministic guardrails and render dual Support + Engineering ticket comments.',
      schema: z.object({
        draft: RcaDraftSchema,
        verifiedEvidence: z.array(EvidenceItemSchema).optional(),
        verifierRan: z.boolean().default(false),
      }),
      handler: async (input) => {
        const draft = RcaDraftSchema.parse(input.draft);
        const evidence = (input.verifiedEvidence as z.infer<typeof EvidenceItemSchema>[] | undefined) ?? draft.evidence;
        const verified = enforceRcaInvariants(draft, evidence, {
          verifierRan: Boolean(input.verifierRan),
        });
        return { verifiedRca: verified, comments: formatRcaComments(verified) };
      },
    },
    {
      name: 'format_answer',
      description: 'Format a plain-language 5-part answer for non-technical /query mode, stripping all technical details.',
      schema: PlainAnswerInputSchema,
      handler: async (input) => {
        const parsed = PlainAnswerInputSchema.parse(input);
        return { formattedAnswer: formatPlainAnswer(parsed) };
      },
    },
    {
      name: 'get_top_subscriptable_items',
      description: 'Return the highest subscribed / top subscriptable items over a lookback window (last 1 month, 2 months, N months, or N days).',
      schema: z.object({
        months: z.number().int().min(1).max(24).optional(),
        days: z.number().int().min(1).max(365).optional(),
        merchant: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
        sortBy: z.enum(['subscriptions', 'revenue']).optional(),
      }),
      handler: async (input, ctx) => {
        const client = ctx.subscriptions ?? new MockSubscriptionsClient();
        return client.getTopSubscriptableItems({
          months: input.months as number | undefined,
          days: input.days as number | undefined,
          merchant: input.merchant as string | undefined,
          limit: input.limit as number | undefined,
          sortBy: input.sortBy as 'subscriptions' | 'revenue' | undefined,
        });
      },
    },
    {
      name: 'reference',
      description: 'Return the investigation playbook, API catalogue, warehouse table map, and issue-pattern router.',
      schema: z.object({}),
      handler: async (_input, ctx) => {
        return {
          reference: ctx.memory.getReference(),
          patterns: ctx.memory.getPatterns(),
          repos: ctx.codeRepo.listRepos(),
        };
      },
    },
  ];
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly ctx: ToolContext) {
    for (const def of createToolDefinitions()) {
      this.tools.set(def.name, def);
    }
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  async execute(
    name: string,
    rawArgs: Record<string, unknown>,
    actor = 'system',
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
    const start = Date.now();
    const argsSummary = JSON.stringify(scrubDeep(rawArgs)).slice(0, 200);
    try {
      assertReadOnlyToolAction(name, rawArgs);
      const def = this.tools.get(name);
      if (!def) {
        throw new Error(`Unknown tool: ${name}`);
      }
      const parsed = def.schema.parse(rawArgs);
      const result = await def.handler(parsed, this.ctx);
      const scrubbed = scrubDeep(result);
      this.ctx.audit?.record({
        user: actor,
        tool: name,
        argsSummary,
        ok: true,
        durationMs: Date.now() - start,
      });
      return { ok: true, data: scrubbed };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.ctx.audit?.record({
        user: actor,
        tool: name,
        argsSummary,
        ok: false,
        durationMs: Date.now() - start,
        error: message,
      });
      return { ok: false, error: message };
    }
  }
}
