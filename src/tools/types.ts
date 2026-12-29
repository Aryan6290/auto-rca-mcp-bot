import { z } from 'zod';
import {
  AdminApiPort,
  CodeRepositoryPort,
  LogProviderPort,
  StorefrontGraphqlPort,
  SubscriptionsPort,
  TicketTrackerPort,
  WarehousePort,
} from '../domain/ports.js';
import { MemoryStore } from '../memory/store.js';
import { AuditLogger } from '../security/auth.js';
import { RcaStateStore } from '../state/rcaStore.js';

export interface ToolContext {
  memory: MemoryStore;
  codeRepo: CodeRepositoryPort;
  tickets: TicketTrackerPort;
  logs: LogProviderPort;
  adminApi: AdminApiPort;
  storefront: StorefrontGraphqlPort;
  warehouse: WarehousePort;
  subscriptions?: SubscriptionsPort;
  rcaStore: RcaStateStore;
  audit?: AuditLogger;
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.AnyZodObject;
  handler: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}
