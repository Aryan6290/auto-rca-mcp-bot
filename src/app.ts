import { LocalCodeRepoAdapter } from './adapters/codeRepo.js';
import {
  HttpAdminApiClient,
  HttpLogProvider,
  HttpStorefrontGraphqlClient,
  HttpWarehouseClient,
  IsolatedGitHubMemoryWriter,
} from './adapters/external.js';
import { LinearTicketTracker } from './adapters/linear.js';
import { HttpSubscriptionsClient, MockSubscriptionsClient } from './adapters/subscriptions.js';
import {
  DryRunGitHubMemoryWriter,
  MockAdminApiClient,
  MockLogProvider,
  MockStorefrontGraphqlClient,
  MockTicketTracker,
  MockWarehouseClient,
} from './adapters/mock.js';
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

export function buildApp(configOverride?: AppConfig) {
  const config = configOverride ?? loadConfig();
  const neo4j = config.neo4jUri
    ? new Neo4jGraphBackend(
        new Neo4jDriverRunner(
          config.neo4jUri,
          config.neo4jUser,
          config.neo4jPassword,
          config.neo4jDatabase,
        ),
      )
    : undefined;
  const memory = new MemoryStore(config.knowledgeDir, neo4j);
  const codeRepo = new LocalCodeRepoAdapter(config.reposDir);
  const rcaStore = new RcaStateStore(config.dataDir);
  const audit = new AuditLogger(config.dataDir);
  const authStore = new UserAuthStore(
    config.dataDir,
    config.allowedEmailDomain,
    config.inviteCode,
    config.publicBaseUrl,
  );
  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMin, 60_000);

  const tickets =
    !config.demoMode && config.linearApiKey
      ? new LinearTicketTracker(config.linearApiKey, config.linearTeamKey)
      : new MockTicketTracker();

  const logs =
    !config.demoMode && config.logsApiUrl
      ? new HttpLogProvider(config.logsApiUrl, config.logsApiKey)
      : new MockLogProvider();

  const adminApi =
    !config.demoMode && config.adminApiUrl
      ? new HttpAdminApiClient(config.adminApiUrl, config.adminApiToken)
      : new MockAdminApiClient();

  const storefront =
    !config.demoMode && config.storefrontGraphqlUrl
      ? new HttpStorefrontGraphqlClient(config.storefrontGraphqlUrl, config.storefrontGraphqlToken)
      : new MockStorefrontGraphqlClient();

  const warehouse =
    !config.demoMode && config.warehouseSqlUrl
      ? new HttpWarehouseClient(config.warehouseSqlUrl, config.warehouseSqlToken)
      : new MockWarehouseClient();

  const subscriptions =
    !config.demoMode && config.subscriptionsApiUrl
      ? new HttpSubscriptionsClient(config.subscriptionsApiUrl, config.subscriptionsApiToken)
      : new MockSubscriptionsClient();

  const githubWriter =
    !config.demoMode && config.githubWriterToken
      ? new IsolatedGitHubMemoryWriter(
          config.githubWriterToken,
          config.githubMemoryRepo,
          config.githubMemoryBaseBranch,
        )
      : new DryRunGitHubMemoryWriter();

  const tools = new ToolRegistry({
    memory,
    codeRepo,
    tickets,
    logs,
    adminApi,
    storefront,
    warehouse,
    subscriptions,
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

  const investigator = new TicketInvestigator(tools, llm);
  const verifier = new IndependentVerifier(tools, llm);
  const pipeline = new AutoRcaPipeline({
    mode: config.mode,
    tickets,
    memory,
    rcaStore,
    investigator,
    verifier,
    dailySpendCapUsd: config.dailySpendCapUsd,
  });

  const nightly = new NightlyLearner({
    memory,
    tickets,
    rcaStore,
    githubWriter,
    llm,
    writeLocalKnowledge: false, // Never silently mutate git-tracked knowledge/ unless explicitly requested
  });

  return {
    config,
    memory,
    neo4j,
    codeRepo,
    rcaStore,
    audit,
    authStore,
    rateLimiter,
    tickets,
    tools,
    pipeline,
    nightly,
  };
}
