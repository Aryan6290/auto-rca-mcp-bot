import { z } from 'zod';
import { ToolDefinition } from '../types.js';

export function createMemoryTools(): ToolDefinition[] {
  return [
    {
      name: 'find_similar',
      description: 'Search the team knowledge graph (Neo4j or in-memory PPR + BM25 + RRF) and pattern router for similar root causes.',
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
        return { ...graphResult, relatedTickets };
      },
    },
    {
      name: 'reference',
      description: 'Return the investigation playbook, API catalogue, warehouse table map, and issue-pattern router.',
      schema: z.object({}),
      handler: async (_input, ctx) => ({
        reference: ctx.memory.getReference(),
        patterns: ctx.memory.getPatterns(),
        repos: ctx.codeRepo.listRepos(),
      }),
    },
  ];
}
