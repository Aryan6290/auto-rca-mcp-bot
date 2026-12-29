import { Ticket } from '../types/rca.js';

export type CodeVersion = 'latest' | 'stable';

export interface CodeSearchHit {
  repo: string;
  version: CodeVersion;
  filePath: string;
  line: number;
  snippet: string;
}

export interface CodeHistoryEntry {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

export interface CodeReadResult {
  repo: string;
  version: CodeVersion;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface CodeRepositoryPort {
  listRepos(): string[];
  searchCode(params: {
    query: string;
    repo?: string;
    version?: CodeVersion;
    maxResults?: number;
  }): CodeSearchHit[];
  readCode(params: {
    repo: string;
    version: CodeVersion;
    filePath: string;
    startLine?: number;
    endLine?: number;
  }): CodeReadResult;
  codeHistory(params: {
    repo: string;
    version: CodeVersion;
    filePath?: string;
    searchText?: string;
    limit?: number;
  }): CodeHistoryEntry[];
  hasCodeChangedSince(codeLocation: string, isoDate: string): boolean;
}

export interface LogEntry {
  ts: string;
  service: string;
  version: CodeVersion;
  level: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';
  merchant?: string;
  orderId?: string;
  checkoutId?: string;
  message: string;
}

export interface LogSearchParams {
  query: string;
  env?: string;
  service?: string;
  logGroup?: string;
  version?: CodeVersion;
  merchant?: string;
  fromIso?: string;
  toIso?: string;
  limit?: number;
}

export interface TicketTrackerPort {
  getTicket(ticketId: string): Promise<Ticket | null>;
  listResolvedSince(sinceIso: string): Promise<Ticket[]>;
  findSimilarTickets(query: string, limit?: number): Promise<Array<{ id: string; title: string; state: string }>>;
  postComment(ticketId: string, body: string): Promise<{ commentId: string }>;
  setLabel(ticketId: string, label: string): Promise<void>;
  hasCommentMarker(ticketId: string, marker: string): Promise<boolean>;
}

export interface LogProviderPort {
  searchLogs(params: LogSearchParams): Promise<LogEntry[]>;
}

export interface AdminApiPort {
  get(endpointPath: string): Promise<unknown>;
}

export interface StorefrontGraphqlPort {
  query(document: string, variables?: Record<string, unknown>): Promise<unknown>;
}

export interface TableColumnSchema {
  table: string;
  column: string;
  dataType: string;
  nullable: boolean;
  indexed: boolean;
}

export interface WarehousePort {
  select(sql: string): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }>;
  describeTables?(
    tables?: string[],
  ): Promise<{ allowedTables: string[]; columns: TableColumnSchema[] }>;
}

export interface MemoryFileChange {
  relativePath: string; // must start with knowledge/
  content: string;
}

export interface MemoryPullRequestPort {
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

export interface SubscriptionsPort {
  getTopSubscriptableItems(params: TopSubscriptableItemsParams): Promise<TopSubscriptableItemsResult>;
}

/**
 * ISP-segregated LLM ports so consumers only depend on the capability they use:
 * - Investigator / Verifier depend only on `LlmToolLoopPort`.
 * - NightlyLearner depends only on `LlmJsonCompletionPort`.
 */
export interface ToolExecutorPort {
  get(name: string): { name: string; description: string; schema: unknown } | undefined;
  execute(
    name: string,
    rawArgs: Record<string, unknown>,
    actor?: string,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
}

export interface AgentLoopResult {
  text: string;
  costUsd: number;
  turns: number;
}

export interface LlmToolLoopPort {
  runToolLoop(params: {
    systemPrompt: string;
    userPrompt: string;
    tools: ToolExecutorPort;
    allowedToolNames: string[];
    maxTurns?: number;
    actor?: string;
  }): Promise<AgentLoopResult>;
}

export interface LlmJsonCompletionPort {
  runCompactJsonCall(systemPrompt: string, userPrompt: string): Promise<{ text: string; costUsd: number }>;
}
