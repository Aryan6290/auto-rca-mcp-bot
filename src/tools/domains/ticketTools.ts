import { z } from 'zod';
import { formatRcaComments } from '../formatters.js';
import { ToolDefinition } from '../types.js';

export function createTicketTools(): ToolDefinition[] {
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
  ];
}
