import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const BooleanStringSchema = z
  .string()
  .optional()
  .transform((val) => {
    if (val === undefined || val === '') return undefined;
    return val === 'true' || val === '1' || val === 'yes';
  });

const RawEnvSchema = z.object({
  MODE: z.enum(['dry', 'live', 'pause']).default('dry'),
  DEMO_MODE: BooleanStringSchema,
  PORT: z.coerce.number().int().positive().default(3100),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3100'),

  DATA_DIR: z.string().default('./data'),
  KNOWLEDGE_DIR: z.string().default('./knowledge'),
  REPOS_DIR: z.string().default('./demo-repos'),

  ALLOWED_EMAIL_DOMAIN: z.string().min(3).default('acme.com'),
  INVITE_CODE: z.string().min(4).default('demo-invite-2026'),
  ADMIN_TOKEN: z.string().min(4).default('demo-admin-token'),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(60),

  ANTHROPIC_API_KEY: z.string().optional().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-4-20250514'),
  PER_INVESTIGATION_BUDGET_USD: z.coerce.number().positive().default(2.0),
  DAILY_SPEND_CAP_USD: z.coerce.number().positive().default(25.0),

  NIGHTLY_CRON: z.string().default('0 22 * * *'),

  LINEAR_API_KEY: z.string().optional().default(''),
  LINEAR_API_URL: z.string().default('https://api.linear.app/graphql'),
  LINEAR_TEAM_KEY: z.string().default('SUP'),
  LINEAR_WEBHOOK_SECRET: z.string().optional().default(''),

  LOGS_API_URL: z.string().optional().default(''),
  LOGS_API_KEY: z.string().optional().default(''),

  AWS_REGION: z.string().default('ap-south-1'),
  AWS_ENDPOINT_URL: z.string().optional().default(''),
  AWS_LOG_GROUPS_JSON: z.string().optional().default(''),
  CLOUDWATCH_DEFAULT_ENV: z.string().default('prod'),
  CLOUDWATCH_MAX_WINDOW_MINUTES: z.coerce.number().int().positive().max(1440).default(360),

  ADMIN_API_URL: z.string().optional().default(''),
  ADMIN_API_TOKEN: z.string().optional().default(''),

  STOREFRONT_GRAPHQL_URL: z.string().optional().default(''),
  STOREFRONT_GRAPHQL_TOKEN: z.string().optional().default(''),

  WAREHOUSE_SQL_URL: z.string().optional().default(''),
  WAREHOUSE_SQL_TOKEN: z.string().optional().default(''),

  DATABASE_READONLY_URL: z.string().optional().default(''),
  DB_ALLOWED_TABLES: z.string().default('orders,ledger_entries,checkout_events,subscriptions'),
  DB_MAX_ROWS: z.coerce.number().int().positive().max(500).default(100),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(30000).default(5000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(10).default(4),

  SUBSCRIPTIONS_API_URL: z.string().optional().default(''),
  SUBSCRIPTIONS_API_TOKEN: z.string().optional().default(''),

  NEO4J_URI: z.string().optional().default(''),
  NEO4J_USER: z.string().default('neo4j'),
  NEO4J_PASSWORD: z.string().optional().default(''),
  NEO4J_DATABASE: z.string().default('neo4j'),

  GITHUB_READER_APP_ID: z.string().optional().default(''),
  GITHUB_READER_PRIVATE_KEY_PATH: z.string().optional().default(''),
  GITHUB_WRITER_APP_ID: z.string().optional().default(''),
  GITHUB_WRITER_PRIVATE_KEY_PATH: z.string().optional().default(''),
  GITHUB_WRITER_TOKEN: z.string().optional().default(''),
  GITHUB_MEMORY_REPO: z.string().default('acme-org/auto-rca'),
  GITHUB_MEMORY_BASE_BRANCH: z.string().default('main'),
});

export type AppMode = 'dry' | 'live' | 'pause';

export interface AppConfig {
  mode: AppMode;
  demoMode: boolean;
  port: number;
  publicBaseUrl: string;
  dataDir: string;
  knowledgeDir: string;
  reposDir: string;
  allowedEmailDomain: string;
  inviteCode: string;
  adminToken: string;
  rateLimitPerMin: number;
  anthropicApiKey: string;
  anthropicModel: string;
  perInvestigationBudgetUsd: number;
  dailySpendCapUsd: number;
  nightlyCron: string;
  linearApiKey: string;
  linearApiUrl: string;
  linearTeamKey: string;
  linearWebhookSecret: string;
  logsApiUrl: string;
  logsApiKey: string;
  awsRegion: string;
  awsEndpointUrl: string;
  awsLogGroupsJson: string;
  cloudwatchDefaultEnv: string;
  cloudwatchMaxWindowMinutes: number;
  adminApiUrl: string;
  adminApiToken: string;
  storefrontGraphqlUrl: string;
  storefrontGraphqlToken: string;
  warehouseSqlUrl: string;
  warehouseSqlToken: string;
  databaseReadonlyUrl: string;
  dbAllowedTables: string[];
  dbMaxRows: number;
  dbStatementTimeoutMs: number;
  dbPoolMax: number;
  subscriptionsApiUrl: string;
  subscriptionsApiToken: string;
  neo4jUri: string;
  neo4jUser: string;
  neo4jPassword: string;
  neo4jDatabase: string;
  githubReaderAppId: string;
  githubReaderPrivateKeyPath: string;
  githubWriterAppId: string;
  githubWriterPrivateKeyPath: string;
  githubWriterToken: string;
  githubMemoryRepo: string;
  githubMemoryBaseBranch: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  const parsed = RawEnvSchema.parse(env);
  const hasAnyLiveCred = Boolean(
    parsed.LINEAR_API_KEY ||
    parsed.LOGS_API_URL ||
    parsed.AWS_LOG_GROUPS_JSON ||
    parsed.ADMIN_API_URL ||
    parsed.STOREFRONT_GRAPHQL_URL ||
    parsed.WAREHOUSE_SQL_URL ||
    parsed.DATABASE_READONLY_URL ||
    parsed.SUBSCRIPTIONS_API_URL,
  );
  const demoMode = parsed.DEMO_MODE ?? !hasAnyLiveCred;

  return {
    mode: parsed.MODE,
    demoMode,
    port: parsed.PORT,
    publicBaseUrl: parsed.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    dataDir: path.resolve(cwd, parsed.DATA_DIR),
    knowledgeDir: path.resolve(cwd, parsed.KNOWLEDGE_DIR),
    reposDir: path.resolve(cwd, parsed.REPOS_DIR),
    allowedEmailDomain: parsed.ALLOWED_EMAIL_DOMAIN.toLowerCase().replace(/^@/, ''),
    inviteCode: parsed.INVITE_CODE,
    adminToken: parsed.ADMIN_TOKEN,
    rateLimitPerMin: parsed.RATE_LIMIT_PER_MIN,
    anthropicApiKey: parsed.ANTHROPIC_API_KEY,
    anthropicModel: parsed.ANTHROPIC_MODEL,
    perInvestigationBudgetUsd: parsed.PER_INVESTIGATION_BUDGET_USD,
    dailySpendCapUsd: parsed.DAILY_SPEND_CAP_USD,
    nightlyCron: parsed.NIGHTLY_CRON,
    linearApiKey: parsed.LINEAR_API_KEY,
    linearApiUrl: parsed.LINEAR_API_URL,
    linearTeamKey: parsed.LINEAR_TEAM_KEY,
    linearWebhookSecret: parsed.LINEAR_WEBHOOK_SECRET,
    logsApiUrl: parsed.LOGS_API_URL,
    logsApiKey: parsed.LOGS_API_KEY,
    awsRegion: parsed.AWS_REGION,
    awsEndpointUrl: parsed.AWS_ENDPOINT_URL,
    awsLogGroupsJson: parsed.AWS_LOG_GROUPS_JSON,
    cloudwatchDefaultEnv: parsed.CLOUDWATCH_DEFAULT_ENV,
    cloudwatchMaxWindowMinutes: parsed.CLOUDWATCH_MAX_WINDOW_MINUTES,
    adminApiUrl: parsed.ADMIN_API_URL,
    adminApiToken: parsed.ADMIN_API_TOKEN,
    storefrontGraphqlUrl: parsed.STOREFRONT_GRAPHQL_URL,
    storefrontGraphqlToken: parsed.STOREFRONT_GRAPHQL_TOKEN,
    warehouseSqlUrl: parsed.WAREHOUSE_SQL_URL,
    warehouseSqlToken: parsed.WAREHOUSE_SQL_TOKEN,
    databaseReadonlyUrl: parsed.DATABASE_READONLY_URL,
    dbAllowedTables: parsed.DB_ALLOWED_TABLES.split(',').map((t) => t.trim()).filter(Boolean),
    dbMaxRows: parsed.DB_MAX_ROWS,
    dbStatementTimeoutMs: parsed.DB_STATEMENT_TIMEOUT_MS,
    dbPoolMax: parsed.DB_POOL_MAX,
    subscriptionsApiUrl: parsed.SUBSCRIPTIONS_API_URL,
    subscriptionsApiToken: parsed.SUBSCRIPTIONS_API_TOKEN,
    neo4jUri: parsed.NEO4J_URI,
    neo4jUser: parsed.NEO4J_USER,
    neo4jPassword: parsed.NEO4J_PASSWORD,
    neo4jDatabase: parsed.NEO4J_DATABASE,
    githubReaderAppId: parsed.GITHUB_READER_APP_ID,
    githubReaderPrivateKeyPath: parsed.GITHUB_READER_PRIVATE_KEY_PATH,
    githubWriterAppId: parsed.GITHUB_WRITER_APP_ID,
    githubWriterPrivateKeyPath: parsed.GITHUB_WRITER_PRIVATE_KEY_PATH,
    githubWriterToken: parsed.GITHUB_WRITER_TOKEN,
    githubMemoryRepo: parsed.GITHUB_MEMORY_REPO,
    githubMemoryBaseBranch: parsed.GITHUB_MEMORY_BASE_BRANCH,
  };
}
