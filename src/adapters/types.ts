import { Ticket } from '../types/rca.js';

export interface LogEntry {
  ts: string;
  service: string;
  version: 'latest' | 'stable';
  level: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';
  merchant?: string;
  orderId?: string;
  checkoutId?: string;
  message: string;
}

export interface LogSearchParams {
  query: string;
  service?: string;
  version?: 'latest' | 'stable';
  merchant?: string;
  fromIso?: string;
  toIso?: string;
  limit?: number;
}

export interface TicketTracker {
  getTicket(ticketId: string): Promise<Ticket | null>;
  listResolvedSince(sinceIso: string): Promise<Ticket[]>;
  findSimilarTickets(query: string, limit?: number): Promise<Array<{ id: string; title: string; state: string }>>;
  postComment(ticketId: string, body: string): Promise<{ commentId: string }>;
  setLabel(ticketId: string, label: string): Promise<void>;
  hasCommentMarker(ticketId: string, marker: string): Promise<boolean>;
}

export interface LogProvider {
  searchLogs(params: LogSearchParams): Promise<LogEntry[]>;
}

export interface AdminApiClient {
  get(endpointPath: string): Promise<unknown>;
}

export interface StorefrontGraphqlClient {
  query(document: string, variables?: Record<string, unknown>): Promise<unknown>;
}

export interface WarehouseClient {
  select(sql: string): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }>;
}

export interface MemoryFileChange {
  relativePath: string; // must start with knowledge/
  content: string;
}

export interface GitHubWriterClient {
  createMemoryPullRequest(params: {
    branchName: string;
    title: string;
    body: string;
    files: MemoryFileChange[];
  }): Promise<{ prUrl: string; dryRun: boolean }>;
}

export interface SubscriptableItemStat {
  itemId: string;
  itemName: string;
  merchant: string;
  subscriptionCount: number;
  activeCount: number;
  totalRevenueInr: number;
}

export interface TopSubscriptableItemsParams {
  months?: number;
  days?: number;
  merchant?: string;
  limit?: number;
  sortBy?: 'subscriptions' | 'revenue';
}

export interface TopSubscriptableItemsResult {
  windowLabel: string;
  fromIso: string;
  toIso: string;
  merchantFilter: string | null;
  sortBy: 'subscriptions' | 'revenue';
  highestItem: SubscriptableItemStat | null;
  items: SubscriptableItemStat[];
}

export interface SubscriptionsClient {
  getTopSubscriptableItems(params: TopSubscriptableItemsParams): Promise<TopSubscriptableItemsResult>;
}
