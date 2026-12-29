import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import cron from 'node-cron';
import { setupDemoWorkspace } from './adapters/mock.js';
import { AppContainer, buildApp } from './app.js';
import { createAutoRcaHttpServer } from './mcp/httpServer.js';
import { createMcpServer } from './mcp/server.js';

type CliCommandHandler = (app: AppContainer, args: string[]) => Promise<void>;

const USAGE = `auto-rca CLI commands:
  setup-demo                    Create synthetic dual-version git repos for local testing
  search "<query>"              Search the knowledge graph (Neo4j or in-memory PPR + BM25 + RRF)
  sync-graph                    Sync knowledge/root-causes/*.md into Neo4j (GitOps mirror)
  investigate <id> [--force]    Run two-pass RCA pipeline on a ticket
  nightly                       Run nightly learning loop (dry-run PR in demo mode)
  top-subscriptions [months] [--merchant <name>] [--sort revenue]
                                Show highest subscriptable items in lookback window
  status                        Show mode, spend, processed & failed tickets
  admin users                   List MCP users
  admin revoke <email>          Revoke a user's MCP key
  serve                         Start HTTP server (/mcp, /join, /webhooks/linear, /health)
  mcp-stdio                     Run MCP server over stdio (for local clients like agy)`;

const COMMANDS: Record<string, CliCommandHandler> = {
  'setup-demo': async (app) => {
    const res = setupDemoWorkspace(app.config.reposDir);
    console.log(`Initialized synthetic dual-version git repos in ${app.config.reposDir}: ${res.repos.join(', ')}`);
  },

  'sync-graph': async (app) => {
    if (!app.memory.hasNeo4j()) {
      console.error('NEO4J_URI is not set. Set NEO4J_URI (and NEO4J_PASSWORD) to sync knowledge/ into Neo4j.');
      process.exit(1);
    }
    const res = await app.memory.syncNeo4j();
    console.log(JSON.stringify({ status: 'synced', ...res }, null, 2));
    await app.neo4j?.close();
  },

  search: async (app, args) => {
    const query = args.join(' ').trim();
    if (!query) {
      console.error('Usage: npm run cli -- search "<query>"');
      process.exit(1);
    }
    const res = await app.memory.findSimilarAsync(query, 3, {
      isCodeStale: (loc, lastSeen) => app.codeRepo.hasCodeChangedSince(loc, lastSeen),
    });
    console.log(`Search mode: ${res.mode}`);
    console.log(JSON.stringify(res.matches, null, 2));
    await app.neo4j?.close();
  },

  investigate: async (app, args) => {
    const ticketId = args[0];
    if (!ticketId) {
      console.error('Usage: npm run cli -- investigate <ticketId> [--force]');
      process.exit(1);
    }
    const result = await app.pipeline.processTicket(ticketId, { force: args.includes('--force') });
    console.log(
      JSON.stringify(
        {
          ticketId: result.ticketId,
          action: result.action,
          mode: result.mode,
          status: result.rca?.status,
          confidence: result.rca?.confidence,
          verifierRan: result.rca?.verifierRan,
          verifiedCodeLocations: result.rca?.verifiedCodeLocations,
          suspectedCodeLocations: result.rca?.suspectedCodeLocations,
          commentsPosted: result.commentsPosted,
          reason: result.reason,
        },
        null,
        2,
      ),
    );
    if (result.comments) {
      console.log('\n--- COMMENT 1: SUPPORT ---\n');
      console.log(result.comments.supportComment);
      console.log('\n--- COMMENT 2: ENGINEERING ---\n');
      console.log(result.comments.engineeringComment);
    }
  },

  'top-subscriptions': async (app, args) => {
    const months = args[0] && !args[0].startsWith('--') ? Number(args[0]) : 1;
    const merchantIdx = args.indexOf('--merchant');
    const merchant = merchantIdx >= 0 ? args[merchantIdx + 1] : undefined;
    const sortIdx = args.indexOf('--sort');
    const sortBy = sortIdx >= 0 && args[sortIdx + 1] === 'revenue' ? 'revenue' : 'subscriptions';
    const outcome = await app.tools.execute(
      'get_top_subscriptable_items',
      { months, merchant, sortBy },
      'cli',
    );
    if (!outcome.ok) {
      console.error(outcome.error);
      process.exit(1);
    }
    console.log(JSON.stringify(outcome.data, null, 2));
  },

  nightly: async (app) => {
    console.log(JSON.stringify(await app.nightly.run(), null, 2));
  },

  status: async (app) => {
    console.log(
      JSON.stringify(
        {
          mode: app.config.mode,
          demoMode: app.config.demoMode,
          repos: app.codeRepo.listRepos(),
          rootCauses: app.memory.getAllDocs().length,
          ...app.rcaStore.getStatusSummary(),
          users: app.authStore.listUsers().length,
        },
        null,
        2,
      ),
    );
  },

  admin: async (app, args) => {
    const sub = args[0];
    if (sub === 'users') {
      console.log(JSON.stringify(app.authStore.listUsers(), null, 2));
    } else if (sub === 'revoke' && args[1]) {
      const ok = app.authStore.revokeUser(args[1]);
      console.log(ok ? `Revoked ${args[1]}` : `No active key found for ${args[1]}`);
    } else {
      console.error('Usage: npm run cli -- admin <users | revoke <email>>');
      process.exit(1);
    }
  },

  'mcp-stdio': async (app) => {
    const mcpServer = createMcpServer(app.tools, process.env.AUTO_RCA_ACTOR ?? 'local-agy-user');
    await mcpServer.connect(new StdioServerTransport());
  },

  serve: async (app) => {
    if (app.memory.hasNeo4j()) {
      void app.memory
        .syncNeo4j()
        .then((res) => console.log('[neo4j] startup sync complete:', JSON.stringify(res)))
        .catch((err) =>
          console.warn(
            '[neo4j] startup sync skipped (using in-memory fallback):',
            err instanceof Error ? err.message : err,
          ),
        );
    }

    const server = createAutoRcaHttpServer({
      config: app.config,
      tools: app.tools,
      authStore: app.authStore,
      rateLimiter: app.rateLimiter,
      rcaStore: app.rcaStore,
      pipeline: app.pipeline,
    });

    if (cron.validate(app.config.nightlyCron)) {
      cron.schedule(app.config.nightlyCron, () => {
        void app.nightly.run().then((s) => console.log('[nightly]', JSON.stringify(s)));
      });
    }

    server.listen(app.config.port, () => {
      console.log(`auto-rca server listening on http://localhost:${app.config.port}`);
      console.log(`  MCP endpoint:  POST ${app.config.publicBaseUrl}/mcp`);
      console.log(`  Join page:     GET  ${app.config.publicBaseUrl}/join`);
      console.log(`  Health check:  GET  ${app.config.publicBaseUrl}/health`);
      console.log(`  Mode:          ${app.config.mode} (demoMode=${app.config.demoMode})`);
    });
  },
};

async function main() {
  const [, , command, ...args] = process.argv;
  const handler = command ? COMMANDS[command] : undefined;
  if (!handler) {
    console.log(USAGE);
    return;
  }
  await handler(buildApp(), args);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
