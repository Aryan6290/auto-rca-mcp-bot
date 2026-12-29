import { z } from 'zod';
import { ToolDefinition } from '../types.js';

export function createCodeTools(): ToolDefinition[] {
  return [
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
      handler: async (input, ctx) =>
        ctx.codeRepo.readCode({
          repo: String(input.repo),
          version: (input.version as 'latest' | 'stable') ?? 'stable',
          filePath: String(input.filePath),
          startLine: input.startLine as number | undefined,
          endLine: input.endLine as number | undefined,
        }),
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
  ];
}
