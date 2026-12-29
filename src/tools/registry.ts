import { ToolExecutorPort } from '../domain/ports.js';
import { assertReadOnlyToolAction } from '../security/guards.js';
import { scrubDeep } from '../security/scrubber.js';
import { createCodeTools } from './domains/codeTools.js';
import { createCommerceTools } from './domains/commerceTools.js';
import { createFormattingTools } from './domains/formattingTools.js';
import { createMemoryTools } from './domains/memoryTools.js';
import { createObservabilityTools } from './domains/observabilityTools.js';
import { createSubscriptionTools } from './domains/subscriptionTools.js';
import { createTicketTools } from './domains/ticketTools.js';
import { ToolContext, ToolDefinition } from './types.js';

export type { ToolContext, ToolDefinition } from './types.js';

export function createToolDefinitions(): ToolDefinition[] {
  return [
    ...createTicketTools(),
    ...createMemoryTools(),
    ...createObservabilityTools(),
    ...createCodeTools(),
    ...createCommerceTools(),
    ...createSubscriptionTools(),
    ...createFormattingTools(),
  ];
}

export class ToolRegistry implements ToolExecutorPort {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(
    private readonly ctx: ToolContext,
    definitions: ToolDefinition[] = createToolDefinitions(),
  ) {
    this.registerAll(definitions);
  }

  register(def: ToolDefinition): void {
    this.tools.set(def.name, def);
  }

  registerAll(defs: ToolDefinition[]): void {
    for (const def of defs) this.register(def);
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
