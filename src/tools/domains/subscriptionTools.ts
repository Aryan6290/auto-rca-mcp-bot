import { z } from 'zod';
import { ToolDefinition } from '../types.js';

export function createSubscriptionTools(): ToolDefinition[] {
  return [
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
        if (!ctx.subscriptions) {
          throw new Error('Subscriptions adapter is not configured');
        }
        return ctx.subscriptions.getTopSubscriptableItems({
          months: input.months as number | undefined,
          days: input.days as number | undefined,
          merchant: input.merchant as string | undefined,
          limit: input.limit as number | undefined,
          sortBy: input.sortBy as 'subscriptions' | 'revenue' | undefined,
        });
      },
    },
  ];
}
