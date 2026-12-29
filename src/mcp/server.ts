import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { INVESTIGATION_PLAYBOOK, PLAIN_QUERY_PROMPT } from '../agent/playbook.js';
import { ToolRegistry } from '../tools/registry.js';

export function createMcpServer(tools: ToolRegistry, actorEmail: string): McpServer {
  const server = new McpServer({
    name: 'auto-rca',
    version: '1.0.0',
  });

  // Register all 13 read-only investigation tools
  for (const def of tools.list()) {
    server.registerTool(
      def.name,
      {
        title: def.name,
        description: def.description,
        inputSchema: def.schema.shape,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>) => {
        const outcome = await tools.execute(def.name, args ?? {}, actorEmail);
        if (!outcome.ok) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: outcome.error }) }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(outcome.data, null, 2) }],
        };
      },
    );
  }

  // Register built-in investigation playbook prompt
  server.registerPrompt(
    'investigate_ticket',
    {
      title: 'Investigate Support Ticket',
      description: 'Runs a full evidence-backed investigation using auto-rca\'s disciplined playbook.',
      argsSchema: { ticketId: z.string() },
    },
    ({ ticketId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `${INVESTIGATION_PLAYBOOK}\n\nInvestigate ticket ${ticketId}. Start with get_auto_rca and get_ticket, then find_similar, search_logs (unless enhancement), search_code/read_code on the served version, and finish with format_rca.`,
          },
        },
      ],
    }),
  );

  // Register non-technical /query prompt
  server.registerPrompt(
    'query',
    {
      title: 'Plain-Language Question',
      description: 'Answers a support or product question in plain words without code, paths, log lines, or IDs.',
      argsSchema: { question: z.string() },
    },
    ({ question }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `${PLAIN_QUERY_PROMPT}\n\nQuestion: ${question}`,
          },
        },
      ],
    }),
  );

  return server;
}
