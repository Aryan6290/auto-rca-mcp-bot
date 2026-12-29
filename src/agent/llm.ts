import Anthropic from '@anthropic-ai/sdk';
import {
  AgentLoopResult,
  LlmJsonCompletionPort,
  LlmToolLoopPort,
  ToolExecutorPort,
} from '../domain/ports.js';

export type { AgentLoopResult };

export class RateLimitError extends Error {
  constructor(message = 'LLM usage/rate limit reached') {
    super(message);
    this.name = 'RateLimitError';
  }
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

// Conservative per-token pricing estimate (USD per 1M tokens)
const INPUT_COST_PER_M = 3.0;
const OUTPUT_COST_PER_M = 15.0;

export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  return Number(
    ((inputTokens / 1_000_000) * INPUT_COST_PER_M + (outputTokens / 1_000_000) * OUTPUT_COST_PER_M).toFixed(5),
  );
}

export interface LlmRunnerOptions {
  apiKey: string;
  model: string;
  perRunBudgetUsd: number;
  remainingDailyBudgetUsd: number;
}

function zodToSimpleJsonSchema(zodObj: unknown): Record<string, unknown> {
  // Lightweight schema converter for Anthropic tool definitions
  const shape = (zodObj as { shape?: Record<string, { _def?: { typeName?: string; description?: string } }> })?.shape ?? {};
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const [key, field] of Object.entries(shape)) {
    const def = field?._def;
    let typeName = def?.typeName ?? '';
    let isOptional = false;
    let innerDef = def;
    while (typeName === 'ZodOptional' || typeName === 'ZodDefault') {
      isOptional = true;
      innerDef = (innerDef as unknown as { innerType?: { _def?: { typeName?: string } } })?.innerType?._def;
      typeName = innerDef?.typeName ?? '';
    }
    let jsonType = 'string';
    if (typeName === 'ZodNumber') jsonType = 'number';
    else if (typeName === 'ZodBoolean') jsonType = 'boolean';
    else if (typeName === 'ZodArray') jsonType = 'array';
    else if (typeName === 'ZodObject' || typeName === 'ZodRecord') jsonType = 'object';

    properties[key] = { type: jsonType };
    if (!isOptional) required.push(key);
  }

  return {
    type: 'object',
    properties,
    required,
  };
}

export class AnthropicLlmRunner implements LlmToolLoopPort, LlmJsonCompletionPort {
  private readonly client: Anthropic;

  constructor(private readonly opts: LlmRunnerOptions) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
  }

  async runToolLoop(params: {
    systemPrompt: string;
    userPrompt: string;
    tools: ToolExecutorPort;
    allowedToolNames: string[];
    maxTurns?: number;
    actor?: string;
  }): Promise<AgentLoopResult> {
    if (this.opts.remainingDailyBudgetUsd <= 0) {
      throw new BudgetExceededError('Daily automatic RCA spend cap reached');
    }

    const budget = Math.min(this.opts.perRunBudgetUsd, this.opts.remainingDailyBudgetUsd);
    const maxTurns = params.maxTurns ?? 8;
    const toolDefs = params.allowedToolNames
      .map((name) => params.tools.get(name))
      .filter((t): t is NonNullable<typeof t> => Boolean(t))
      .map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: zodToSimpleJsonSchema(t.schema) as Anthropic.Tool.InputSchema,
      }));

    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: params.userPrompt },
    ];

    let totalCost = 0;
    let finalText = '';

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (totalCost >= budget) {
        throw new BudgetExceededError(`Per-investigation budget of $${budget.toFixed(2)} reached`);
      }

      let response: Anthropic.Message;
      try {
        response = await this.client.messages.create({
          model: this.opts.model,
          max_tokens: 2048,
          system: params.systemPrompt,
          messages,
          tools: toolDefs,
        });
      } catch (err: unknown) {
        const status = (err as { status?: number }).status;
        if (status === 429) {
          throw new RateLimitError('Anthropic rate limit (HTTP 429)');
        }
        throw err;
      }

      totalCost += estimateCostUsd(response.usage.input_tokens, response.usage.output_tokens);

      const textBlocks = response.content.filter(
        (b): b is Anthropic.TextBlock => b.type === 'text',
      );
      if (textBlocks.length > 0) {
        finalText = textBlocks.map((b) => b.text).join('\n');
      }

      const toolUses = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
      );

      if (toolUses.length === 0 || response.stop_reason === 'end_turn') {
        return { text: finalText, costUsd: totalCost, turns: turn };
      }

      messages.push({ role: 'assistant', content: response.content });
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const use of toolUses) {
        const outcome = await params.tools.execute(
          use.name,
          (use.input ?? {}) as Record<string, unknown>,
          params.actor ?? 'auto-rca-agent',
        );
        toolResults.push({
          type: 'tool_result',
          tool_use_id: use.id,
          content: JSON.stringify(outcome),
          is_error: !outcome.ok,
        });
      }
      messages.push({ role: 'user', content: toolResults });
    }

    return { text: finalText, costUsd: totalCost, turns: maxTurns };
  }

  async runCompactJsonCall(systemPrompt: string, userPrompt: string): Promise<{ text: string; costUsd: number }> {
    if (this.opts.remainingDailyBudgetUsd <= 0) {
      throw new BudgetExceededError('Daily spend cap reached');
    }
    try {
      const response = await this.client.messages.create({
        model: this.opts.model,
        max_tokens: 1024,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      });
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      return {
        text,
        costUsd: estimateCostUsd(response.usage.input_tokens, response.usage.output_tokens),
      };
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status === 429) throw new RateLimitError('Anthropic rate limit (HTTP 429)');
      throw err;
    }
  }
}

export function extractJsonFromText<T>(text: string): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.search(/[{[]/);
  if (start === -1) {
    throw new Error('No JSON object/array found in model output');
  }
  return JSON.parse(candidate.slice(start)) as T;
}
