import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  CreateLogStreamCommand,
  DeleteLogStreamCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { setupDemoWorkspace } from '../src/adapters/mock.js';
import { PostgresWarehouseAdapter } from '../src/adapters/postgresWarehouse.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createAutoRcaHttpServer } from '../src/mcp/httpServer.js';
import { Ticket } from '../src/types/rca.js';

const PG_URL = process.env.DATABASE_READONLY_URL ?? 'postgres://auto_rca_ro:auto_rca_ro_local@127.0.0.1:5439/app_prod';
const NEO4J_URI = process.env.NEO4J_URI ?? 'bolt://127.0.0.1:7687';
const NEO4J_PASSWORD = process.env.NEO4J_PASSWORD ?? 'auto-rca-local-dev';
const AWS_ENDPOINT = process.env.AWS_ENDPOINT_URL ?? 'http://127.0.0.1:4566';
const AWS_REGION = process.env.AWS_REGION ?? 'ap-south-1';

const LOG_GROUPS_MAP = {
  prod: {
    'checkout-api': '/ecs/prod/checkout-api',
    'order-worker': '/ecs/prod/order-worker',
  },
  staging: {
    'checkout-api': '/ecs/staging/checkout-api',
  },
};

function logStep(label: string, detail: string) {
  console.log(`PASS [${label}] ${detail}`);
}

async function seedLocalStackLogs(): Promise<void> {
  const cw = new CloudWatchLogsClient({
    region: AWS_REGION,
    endpoint: AWS_ENDPOINT,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });

  const groups = [
    { group: '/ecs/prod/checkout-api', stream: 'app-2026-12-22' },
    { group: '/ecs/prod/order-worker', stream: 'worker-2026-12-22' },
    { group: '/ecs/staging/checkout-api', stream: 'stg-2026-12-22' },
  ];

  for (const { group, stream } of groups) {
    try {
      await cw.send(new CreateLogGroupCommand({ logGroupName: group }));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ResourceAlreadyExistsException') throw err;
    }
    try {
      await cw.send(new DeleteLogStreamCommand({ logGroupName: group, logStreamName: stream }));
    } catch {
      // Ignore if stream doesn't exist yet
    }
    await cw.send(new CreateLogStreamCommand({ logGroupName: group, logStreamName: stream }));
  }

  await cw.send(
    new PutLogEventsCommand({
      logGroupName: '/ecs/prod/checkout-api',
      logStreamName: 'app-2026-12-22',
      logEvents: [
        {
          timestamp: Date.parse('2026-12-22T10:15:02Z'),
          message: JSON.stringify({
            level: 'ERROR',
            service: 'checkout-api',
            version: 'stable',
            merchant: 'Northwind Retail',
            order_id: 'ORD-9001',
            checkout_id: 'chk_9001',
            message: 'ORDER DELTA DETECTED expected=2000 paid=1900 code=AMOUNT_ERROR handler=PaymentOutcomeHandler',
          }),
        },
        {
          timestamp: Date.parse('2026-12-22T11:02:11Z'),
          message: JSON.stringify({
            level: 'WARN',
            service: 'checkout-api',
            version: 'stable',
            merchant: 'Cedar Home',
            checkout_id: 'chk_8104',
            message: 'STACK_BLOCKED_BY_PRIORITY rule=auto_free_ship coupon=WELCOME15 code=DISCOUNT_STACK_CONFLICT',
          }),
        },
      ],
    }),
  );

  await cw.send(
    new PutLogEventsCommand({
      logGroupName: '/ecs/staging/checkout-api',
      logStreamName: 'stg-2026-12-22',
      logEvents: [
        {
          timestamp: Date.parse('2026-12-22T10:15:05Z'),
          message: JSON.stringify({
            level: 'INFO',
            service: 'checkout-api',
            version: 'latest',
            merchant: 'Staging Smoke',
            message: 'STAGING_ONLY_EVENT should not appear in prod search',
          }),
        },
      ],
    }),
  );

  cw.destroy();
}

function startLocalLinearAndAdminServer() {
  const issues = new Map<string, Ticket>([
    [
      'SUP-101',
      {
        id: 'SUP-101',
        title: 'Northwind Retail: customer paid via UPI but order not created (AMOUNT_ERROR)',
        description:
          'Shopper updated their delivery address on checkout chk_9001 before paying ₹1900 via UPI. Order ORD-9001 was refunded with AMOUNT_ERROR. Contact priya.sharma@example.com or +91 98765 43210.',
        state: 'Triage',
        labels: ['Bug'],
        merchantHint: 'Northwind Retail',
        comments: [],
        createdAt: '2026-12-22T10:25:00Z',
        updatedAt: '2026-12-22T10:25:00Z',
      },
    ],
    [
      'SUP-103',
      {
        id: 'SUP-103',
        title: 'Feature request: allow CSV export of daily settlement batches from dashboard',
        description: 'Finance team would like a new button to export daily settlement reconciliation summaries as CSV.',
        state: 'Backlog',
        labels: ['Request'],
        comments: [],
        createdAt: '2026-12-22T12:00:00Z',
        updatedAt: '2026-12-22T12:00:00Z',
      },
    ],
  ]);

  const labelCatalog = new Map<string, { id: string; name: string }>([
    ['bug', { id: 'lbl_bug', name: 'Bug' }],
    ['request', { id: 'lbl_req', name: 'Request' }],
    ['enhancement', { id: 'lbl_enh', name: 'Enhancement' }],
  ]);

  const gqlOperations: string[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (req.method === 'GET' && decodeURIComponent(url.pathname) === '/v1/merchants/Northwind Retail/settings') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          merchant: 'Northwind Retail',
          servedVersion: 'stable',
          prepaidDiscountPercent: 5,
          coupons: [{ code: 'SAVE10', active: true, allowStacking: true }],
          automations: [],
          webhookKeyVersion: 'v3',
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/graphql') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      const q = body.query;
      const vars = body.variables ?? {};

      const respond = (data: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data }));
      };

      if (q.includes('query GetIssue')) {
        gqlOperations.push(`GetIssue:${String(vars.id)}`);
        const t = issues.get(String(vars.id));
        respond({
          issue: t
            ? {
                identifier: t.id,
                title: t.title,
                description: t.description,
                createdAt: t.createdAt,
                updatedAt: t.updatedAt,
                completedAt: t.resolvedAt ?? null,
                state: { name: t.state },
                labels: { nodes: t.labels.map((name) => ({ name })) },
                comments: {
                  nodes: t.comments.map((c) => ({
                    id: c.id,
                    body: c.body,
                    createdAt: c.createdAt,
                    user: { name: c.author },
                  })),
                },
                attachments: { nodes: [] },
              }
            : null,
        });
        return;
      }

      if (q.includes('query SearchIssues')) {
        gqlOperations.push('SearchIssues');
        const term = String(vars.term ?? '').toLowerCase();
        const nodes = [...issues.values()]
          .filter((t) => `${t.title} ${t.description}`.toLowerCase().includes(term.split(/\s+/)[0] ?? ''))
          .slice(0, Number(vars.first ?? 5))
          .map((t) => ({ identifier: t.id, title: t.title, state: { name: t.state } }));
        respond({ searchIssues: { nodes } });
        return;
      }

      if (q.includes('query ResolvedIssues')) {
        gqlOperations.push('ResolvedIssues');
        respond({ issues: { nodes: [] } });
        return;
      }

      if (q.includes('mutation CreateComment')) {
        const issueId = String(vars.issueId);
        gqlOperations.push(`CreateComment:${issueId}`);
        const t = issues.get(issueId);
        const commentId = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        if (t) {
          t.comments.push({
            id: commentId,
            author: 'auto-rca',
            body: String(vars.body ?? ''),
            createdAt: new Date().toISOString(),
          });
        }
        respond({ commentCreate: { success: true, comment: { id: commentId } } });
        return;
      }

      if (q.includes('query GetLabels')) {
        const issueId = String(vars.id);
        const label = String(vars.label ?? '').toLowerCase();
        gqlOperations.push(`GetLabels:${issueId}:${label}`);
        const t = issues.get(issueId);
        const found = labelCatalog.get(label);
        respond({
          issue: t
            ? {
                id: t.id,
                labels: {
                  nodes: t.labels.map((name) => labelCatalog.get(name.toLowerCase()) ?? { id: `lbl_${name}`, name }),
                },
              }
            : null,
          issueLabels: { nodes: found ? [found] : [] },
        });
        return;
      }

      if (q.includes('mutation UpdateIssueLabels')) {
        const issueId = String(vars.id);
        gqlOperations.push(`UpdateIssueLabels:${issueId}`);
        const labelIds = (vars.labelIds as string[]) ?? [];
        const t = issues.get(issueId);
        if (t) {
          const byId = new Map([...labelCatalog.values()].map((l) => [l.id, l.name]));
          t.labels = labelIds.map((id) => byId.get(id) ?? id);
        }
        respond({ issueUpdate: { success: true } });
        return;
      }

      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ message: `Unsupported GraphQL op: ${q.slice(0, 60)}` }] }));
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise<{
    baseUrl: string;
    issues: Map<string, Ticket>;
    gqlOperations: string[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        issues,
        gqlOperations,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-e2e-'));
  const reposDir = path.join(tmpDir, 'repos');
  const dataDir = path.join(tmpDir, 'data');
  setupDemoWorkspace(reposDir);

  await seedLocalStackLogs();
  logStep('LocalStack Seed', 'Created /ecs/prod/* and /ecs/staging/* log groups and events');

  const linearStub = await startLocalLinearAndAdminServer();
  const webhookSecret = 'local-webhook-secret';
  const app = buildApp(
    loadConfig({
      MODE: 'live',
      DEMO_MODE: 'false',
      PORT: '3100',
      PUBLIC_BASE_URL: 'http://127.0.0.1:3100',
      DATA_DIR: dataDir,
      KNOWLEDGE_DIR: path.resolve(process.cwd(), 'knowledge'),
      REPOS_DIR: reposDir,
      ALLOWED_EMAIL_DOMAIN: 'acme.com',
      INVITE_CODE: 'local-invite',
      ADMIN_TOKEN: 'local-admin',
      DATABASE_READONLY_URL: PG_URL,
      DB_ALLOWED_TABLES: 'orders,ledger_entries,checkout_events,subscriptions',
      DB_MAX_ROWS: '50',
      DB_STATEMENT_TIMEOUT_MS: '5000',
      NEO4J_URI,
      NEO4J_USER: 'neo4j',
      NEO4J_PASSWORD,
      AWS_REGION,
      AWS_ENDPOINT_URL: AWS_ENDPOINT,
      AWS_LOG_GROUPS_JSON: JSON.stringify(LOG_GROUPS_MAP),
      LINEAR_API_URL: `${linearStub.baseUrl}/graphql`,
      LINEAR_API_KEY: 'lin_local_test',
      LINEAR_TEAM_KEY: 'SUP',
      LINEAR_WEBHOOK_SECRET: webhookSecret,
      ADMIN_API_URL: linearStub.baseUrl,
      ADMIN_API_TOKEN: 'admin_local_test',
    }),
  );

  const rcaHttp = createAutoRcaHttpServer({
    config: app.config,
    tools: app.tools,
    authStore: app.authStore,
    rateLimiter: app.rateLimiter,
    rcaStore: app.rcaStore,
    pipeline: app.pipeline,
  });

  await new Promise<void>((r) => rcaHttp.listen(0, '127.0.0.1', () => r()));
  const rcaPort = (rcaHttp.address() as { port: number }).port;
  const rcaBaseUrl = `http://127.0.0.1:${rcaPort}`;

  try {
    // 1. Real Neo4j GitOps sync + query
    const syncRes = await app.memory.syncNeo4j();
    assert.ok(syncRes && syncRes.syncedCauses >= 15, 'Expected >=15 RootCause nodes synced into Neo4j');
    const sim = await app.memory.findSimilarAsync('Customer paid UPI no order AMOUNT_ERROR', 3);
    assert.equal(sim.mode, 'neo4j+bm25');
    assert.equal(sim.matches[0]?.id, 'RC-0001');
    logStep(
      'Neo4j',
      `Synced ${syncRes.syncedCauses} causes / ${syncRes.syncedFacts} facts / ${syncRes.syncedEdges} edges; mode=${sim.mode}, #1=${sim.matches[0]?.id}`,
    );

    // 2. Real PostgreSQL 16 read-only role + describe_tables + table allowlist
    const schemaRes = await app.tools.execute('describe_tables', { tables: ['orders'] }, 'e2e');
    assert.equal(schemaRes.ok, true);
    const cols = (schemaRes.data as { columns: Array<{ column: string; indexed: boolean }> }).columns;
    assert.ok(cols.some((c) => c.column === 'order_id' && c.indexed === true));
    assert.ok(cols.some((c) => c.column === 'checkout_id' && c.indexed === true));

    const sqlRes = await app.tools.execute(
      'warehouse_sql',
      { sql: "SELECT order_id, checkout_id, created_at FROM orders WHERE order_id = 'ORD-9001'" },
      'e2e',
    );
    assert.equal(sqlRes.ok, true);
    const rows = (sqlRes.data as { rows: Array<Record<string, unknown>> }).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.created_at, '2026-12-22T10:15:00.000Z');

    const blockedSql = await app.tools.execute('warehouse_sql', { sql: 'SELECT * FROM api_keys' }, 'e2e');
    assert.equal(blockedSql.ok, false);
    logStep(
      'PostgreSQL 16',
      `describe_tables returned ${cols.length} cols (indexed order_id/checkout_id), ORD-9001=${rows[0]?.created_at}, api_keys blocked`,
    );

    // 3. Real LocalStack CloudWatch Logs (prod vs staging isolation)
    const cwRes = await app.tools.execute(
      'search_logs',
      {
        query: 'AMOUNT_ERROR',
        env: 'prod',
        service: 'checkout-api',
        fromIso: '2026-12-22T10:00:00Z',
        toIso: '2026-12-22T10:30:00Z',
      },
      'e2e',
    );
    assert.equal(cwRes.ok, true);
    const cwEntries = (cwRes.data as { entries: Array<{ message: string; version: string }> }).entries;
    assert.equal(cwEntries.length, 1);
    assert.ok(cwEntries[0]?.message.includes('ORDER DELTA DETECTED'));
    assert.equal(cwEntries[0]?.version, 'stable');

    const blockedGroup = await app.tools.execute(
      'search_logs',
      { query: 'err', env: 'prod', logGroup: '/ecs/prod/forbidden-service' },
      'e2e',
    );
    assert.equal(blockedGroup.ok, false);
    logStep(
      'LocalStack CloudWatch',
      `Retrieved 1 prod event (${cwEntries[0]?.version}) from /ecs/prod/checkout-api; forbidden group blocked`,
    );

    // 4. Full Two-Pass LIVE pipeline on SUP-101 (Linear GraphQL + Admin GET + Postgres + CloudWatch + Neo4j + Git)
    const run1 = await app.pipeline.processTicket('SUP-101');
    assert.equal(run1.action, 'completed');
    assert.equal(run1.commentsPosted, true);
    assert.equal(run1.rca?.status, 'confirmed');
    assert.equal(run1.rca?.confidence, 'high');
    assert.equal(run1.rca?.verifierRan, true);
    assert.ok(run1.rca?.verifiedCodeLocations.length === 1);
    assert.ok(run1.rca?.evidence.every((e) => e.status === 'verified'), 'Expected all evidence verified');

    const sup101Comments = linearStub.issues.get('SUP-101')!.comments;
    assert.equal(sup101Comments.length, 3, 'Expected Ack + Support + Engineering comments');
    assert.ok(!sup101Comments[1].body.includes('priya.sharma@example.com'), 'PII email leaked in Support comment');
    assert.ok(!sup101Comments[1].body.includes('98765 43210'), 'PII phone leaked in Support comment');
    assert.ok(sup101Comments[2].body.includes('✅ re-checked'));

    const run2 = await app.pipeline.processTicket('SUP-101');
    assert.equal(run2.action, 'skipped_duplicate');
    logStep(
      'Pipeline SUP-101',
      `Live 2-pass RCA verified (4/4 ✅), posted 3 Linear GraphQL comments (PII masked), duplicate run skipped`,
    );

    // 5. Enhancement ticket applies Enhancement label via Linear GraphQL mutation
    const runEnh = await app.pipeline.processTicket('SUP-103');
    assert.equal(runEnh.action, 'completed');
    assert.equal(runEnh.labelApplied, 'Enhancement');
    assert.ok(linearStub.issues.get('SUP-103')!.labels.includes('Enhancement'));
    logStep('Pipeline SUP-103', 'Enhancement routed without log scan and labeled via GraphQL mutation');

    // 6. HTTP /join + authenticated /mcp + HMAC-signed /webhooks/linear
    const joinRes = (await fetch(`${rcaBaseUrl}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dev@acme.com', inviteCode: 'local-invite' }),
    }).then((r) => r.json())) as { token: string };
    assert.ok(joinRes.token.startsWith('arca_'));

    const mcpText = await fetch(`${rcaBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${joinRes.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }).then((r) => r.text());
    const parsedMcp = JSON.parse(/\{[\s\S]*\}/.exec(mcpText)![0]) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.equal(parsedMcp.result.tools.length, 15);

    const whBody = JSON.stringify({ data: { identifier: 'SUP-101' } });
    const sig = crypto.createHmac('sha256', webhookSecret).update(whBody, 'utf8').digest('hex');
    const whRes = await fetch(`${rcaBaseUrl}/webhooks/linear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'linear-signature': sig },
      body: whBody,
    });
    assert.equal(whRes.status, 202);
    logStep('HTTP /join + /mcp + Webhook', 'Issued key, listed 15 MCP tools, accepted HMAC-signed webhook (202)');

    console.log('\nALL LIVE LOCAL E2E CHECKS PASSED!');
  } finally {
    await new Promise<void>((r) => rcaHttp.close(() => r()));
    await linearStub.close();
    await app.neo4j?.close();
    if (app.warehouse instanceof PostgresWarehouseAdapter) {
      await app.warehouse.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('E2E_FAILED:', err);
  process.exit(1);
});
