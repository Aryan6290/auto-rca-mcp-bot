import { z } from 'zod';
import { ToolDefinition } from '../types.js';

export function createObservabilityTools(): ToolDefinition[] {
  return [
    {
      name: 'search_logs',
      description: 'Search production logs by query string, env (default prod), allowlisted logGroup, service, version, merchant, or incident time window (fromIso/toIso).',
      schema: z.object({
        query: z.string(),
        env: z.string().optional(),
        service: z.string().optional(),
        logGroup: z.string().optional(),
        version: z.enum(['latest', 'stable']).optional(),
        merchant: z.string().optional(),
        fromIso: z.string().optional(),
        toIso: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      handler: async (input, ctx) => {
        const entries = await ctx.logs.searchLogs({
          query: String(input.query),
          env: input.env as string | undefined,
          service: input.service as string | undefined,
          logGroup: input.logGroup as string | undefined,
          version: input.version as 'latest' | 'stable' | undefined,
          merchant: input.merchant as string | undefined,
          fromIso: input.fromIso as string | undefined,
          toIso: input.toIso as string | undefined,
          limit: (input.limit as number | undefined) ?? 20,
        });
        return { count: entries.length, entries };
      },
    },
  ];
}
