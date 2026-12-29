import {
  CloudWatchLogProvider,
  parseCloudWatchLogGroupsJson,
} from './adapters/cloudwatchLogs.js';
import { LocalCodeRepoAdapter } from './adapters/codeRepo.js';
import {
  HttpAdminApiClient,
  HttpLogProvider,
  HttpStorefrontGraphqlClient,
  HttpWarehouseClient,
  IsolatedGitHubMemoryWriter,
} from './adapters/external.js';
import { LinearTicketTracker } from './adapters/linear.js';
import {
  DryRunGitHubMemoryWriter,
  MockAdminApiClient,
  MockLogProvider,
  MockStorefrontGraphqlClient,
  MockTicketTracker,
  MockWarehouseClient,
} from './adapters/mock.js';
import { HttpSubscriptionsClient, MockSubscriptionsClient } from './adapters/subscriptions.js';
import { PostgresWarehouseAdapter } from './adapters/postgresWarehouse.js';
import { TicketInvestigator } from './agent/investigator.js';
import { AnthropicLlmRunner } from './agent/llm.js';
import { AutoRcaPipeline } from './agent/pipeline.js';
import { IndependentVerifier } from './agent/verifier.js';
import { AppConfig, loadConfig } from './config/env.js';
import { Neo4jDriverRunner, Neo4jGraphBackend } from './memory/neo4jGraph.js';
import { MemoryStore } from './memory/store.js';
import { NightlyLearner } from './nightly/learner.js';
import { AuditLogger, SlidingWindowRateLimiter, UserAuthStore } from './security/auth.js';
import { RcaStateStore } from './state/rcaStore.js';
import { ToolRegistry } from './tools/registry.js';

/**
 * Hexagonal Composition Root: chooses live vs. offline/demo adapters based on
 * configuration while keeping domain and agent layers strictly decoupled.
 */
function createAdapters(config: AppConfig) {
  const useLive = !config.demoMode;
  return {
    codeRepo: new LocalCodeRepoAdapter(config.reposDir),
    tickets:
      useLive && config.linearApiKey
        ? new LinearTicketTracker(config.linearApiKey, config.linearTeamKey, config.linearApiUrl)
        : new MockTicketTracker(),
    logs:
      useLive && config.awsLogGroupsJson
        ? new CloudWatchLogProvider({
            region: config.awsRegion,
            endpointUrl: config.awsEndpointUrl || undefined,
            logGroups: parseCloudWatchLogGroupsJson(config.awsLogGroupsJson),
            defaultEnv: config.cloudwatchDefaultEnv,
            maxWindowMinutes: config.cloudwatchMaxWindowMinutes,
          })
        : useLive && config.logsApiUrl
          ? new HttpLogProvider(config.logsApiUrl, config.logsApiKey)
          : new MockLogProvider(),
    adminApi:
      useLive && config.adminApiUrl
        ? new HttpAdminApiClient(config.adminApiUrl, config.adminApiToken)
        : new MockAdminApiClient(),
    storefront:
      useLive && config.storefrontGraphqlUrl
        ? new HttpStorefrontGraphqlClient(config.storefrontGraphqlUrl, config.storefrontGraphqlToken)
        : new MockStorefrontGraphqlClient(),
    warehouse:
      useLive && config.databaseReadonlyUrl
        ? new PostgresWarehouseAdapter({
            connectionString: config.databaseReadonlyUrl,
            allowedTables: config.dbAllowedTables,
            maxRows: config.dbMaxRows,
            statementTimeoutMs: config.dbStatementTimeoutMs,
            poolMax: config.dbPoolMax,
          })
        : useLive && config.warehouseSqlUrl
          ? new HttpWarehouseClient(config.warehouseSqlUrl, config.warehouseSqlToken)
          : new MockWarehouseClient(),
    subscriptions:
      useLive && config.subscriptionsApiUrl
        ? new HttpSubscriptionsClient(config.subscriptionsApiUrl, config.subscriptionsApiToken)
        : new MockSubscriptionsClient(),
    githubWriter:
      useLive && config.githubWriterToken
        ? new IsolatedGitHubMemoryWriter(
            config.githubWriterToken,
            config.githubMemoryRepo,
            config.githubMemoryBaseBranch,
          )
        : new DryRunGitHubMemoryWriter(),
    neo4j: config.neo4jUri
      ? new Neo4jGraphBackend(
          new Neo4jDriverRunner(
            config.neo4jUri,
            config.neo4jUser,
            config.neo4jPassword,
            config.neo4jDatabase,
          ),
        )
      : undefined,
  };
}

export function buildApp(configOverride?: AppConfig) {
  const config = configOverride ?? loadConfig();
  const adapters = createAdapters(config);
  const memory = new MemoryStore(config.knowledgeDir, adapters.neo4j);
  const rcaStore = new RcaStateStore(config.dataDir);
  const audit = new AuditLogger(config.dataDir);
  const authStore = new UserAuthStore(
    config.dataDir,
    config.allowedEmailDomain,
    config.inviteCode,
    config.publicBaseUrl,
  );
  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMin, 60_000);

  const tools = new ToolRegistry({
    memory,
    codeRepo: adapters.codeRepo,
    tickets: adapters.tickets,
    logs: adapters.logs,
    adminApi: adapters.adminApi,
    storefront: adapters.storefront,
    warehouse: adapters.warehouse,
    subscriptions: adapters.subscriptions,
    rcaStore,
    audit,
  });

  const remainingDailyBudgetUsd = Math.max(0, config.dailySpendCapUsd - rcaStore.getDailySpendUsd());
  const llm =
    !config.demoMode && config.anthropicApiKey
      ? new AnthropicLlmRunner({
          apiKey: config.anthropicApiKey,
          model: config.anthropicModel,
          perRunBudgetUsd: config.perInvestigationBudgetUsd,
          remainingDailyBudgetUsd,
        })
      : undefined;

  const pipeline = new AutoRcaPipeline({
    mode: config.mode,
    tickets: adapters.tickets,
    memory,
    rcaStore,
    investigator: new TicketInvestigator(tools, llm),
    verifier: new IndependentVerifier(tools, llm),
    dailySpendCapUsd: config.dailySpendCapUsd,
  });

  const nightly = new NightlyLearner({
    memory,
    tickets: adapters.tickets,
    rcaStore,
    githubWriter: adapters.githubWriter,
    llm,
    writeLocalKnowledge: false,
  });

  return {
    config,
    memory,
    neo4j: adapters.neo4j,
    codeRepo: adapters.codeRepo,
    warehouse: adapters.warehouse,
    rcaStore,
    audit,
    authStore,
    rateLimiter,
    tickets: adapters.tickets,
    tools,
    pipeline,
    nightly,
  };
}

export type AppContainer = ReturnType<typeof buildApp>;
