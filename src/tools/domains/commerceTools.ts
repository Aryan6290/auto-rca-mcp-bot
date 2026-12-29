import { z } from 'zod';
import {
  assertReadOnlyGraphql,
  assertReadOnlyHttpMethod,
  assertReadOnlySql,
} from '../../security/guards.js';
import { ToolDefinition } from '../types.js';

export function createCommerceTools(): ToolDefinition[] {
  return [
    {
      name: 'merchant_settings_get',
      description: 'Read merchant settings (coupons, automations, payment rules, integrations) using GET only.',
      schema: z.object({ endpointPath: z.string().min(1) }),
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
      description: 'Run a single read-only SELECT query against allowlisted tables in the database or warehouse.',
      schema: z.object({ sql: z.string().min(1) }),
      handler: async (input, ctx) => {
        const safeSql = assertReadOnlySql(String(input.sql));
        return ctx.warehouse.select(safeSql);
      },
    },
    {
      name: 'describe_tables',
      description: 'List columns, types, nullability, and indexed flags for allowlisted read-only database tables.',
      schema: z.object({
        tables: z.array(z.string().min(1)).optional(),
      }),
      handler: async (input, ctx) => {
        if (!ctx.warehouse.describeTables) {
          return {
            allowedTables: [],
            columns: [],
            note: 'Schema introspection is not supported by the configured warehouse adapter.',
          };
        }
        return ctx.warehouse.describeTables(input.tables as string[] | undefined);
      },
    },
  ];
}
