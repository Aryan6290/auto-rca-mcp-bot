import http, { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AutoRcaPipeline } from '../agent/pipeline.js';
import { AppConfig } from '../config/env.js';
import { SlidingWindowRateLimiter, UserAuthStore } from '../security/auth.js';
import { timingSafeEqualStr } from '../shared/crypto.js';
import { RcaStateStore } from '../state/rcaStore.js';
import { ToolRegistry } from '../tools/registry.js';
import {
  parseJoinCredentials,
  readBody,
  sendHtml,
  sendJson,
  verifyWebhookSignature,
} from './httpHelpers.js';
import { renderJoinPage } from './joinView.js';
import { createMcpServer } from './server.js';

export interface HttpServerDeps {
  config: AppConfig;
  tools: ToolRegistry;
  authStore: UserAuthStore;
  rateLimiter: SlidingWindowRateLimiter;
  rcaStore: RcaStateStore;
  pipeline: AutoRcaPipeline;
}

async function handleJoinPost(req: IncomingMessage, res: ServerResponse, deps: HttpServerDeps): Promise<void> {
  const { config, authStore } = deps;
  const raw = await readBody(req);
  const contentType = req.headers['content-type'] ?? '';
  const { email, inviteCode } = parseJoinCredentials(raw, contentType);
  const wantsJson = contentType.includes('application/json');

  try {
    const joined = authStore.joinUser(email, inviteCode);
    if (wantsJson) {
      sendJson(res, 200, joined);
    } else {
      sendHtml(
        res,
        200,
        renderJoinPage(
          config.allowedEmailDomain,
          `Key created for ${joined.email}. Any previous key was rotated.`,
          joined.mcpCommand,
        ),
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to join';
    if (wantsJson) sendJson(res, 403, { error: msg });
    else sendHtml(res, 403, renderJoinPage(config.allowedEmailDomain, msg));
  }
}

async function handleLinearWebhook(req: IncomingMessage, res: ServerResponse, deps: HttpServerDeps): Promise<void> {
  const raw = await readBody(req);
  const sig = req.headers['linear-signature'];
  if (!verifyWebhookSignature(raw, typeof sig === 'string' ? sig : undefined, deps.config.linearWebhookSecret)) {
    sendJson(res, 401, { error: 'Invalid webhook signature' });
    return;
  }
  const payload = JSON.parse(raw) as { data?: { identifier?: string; id?: string } };
  const ticketId = payload.data?.identifier ?? payload.data?.id;
  if (!ticketId) {
    sendJson(res, 200, { ignored: true, reason: 'No ticket identifier in payload' });
    return;
  }
  void deps.pipeline.processTicket(ticketId).catch((err) => {
    console.error(`[webhook] failed processing ${ticketId}:`, err);
  });
  sendJson(res, 202, { accepted: true, ticketId });
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  deps: HttpServerDeps,
): Promise<void> {
  const user = deps.authStore.authenticateBearer(req.headers.authorization);
  if (!user) {
    sendJson(res, 401, { error: 'Missing or invalid bearer token. Visit /join to get a key.' });
    return;
  }

  const rate = deps.rateLimiter.allow(user.email);
  res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(Math.ceil(rate.resetMs / 1000)));
    sendJson(res, 429, { error: 'Rate limit exceeded (max 60 tool calls per minute).' });
    return;
  }

  if (method === 'GET' || method === 'DELETE') {
    sendJson(res, 405, { error: 'Stateless MCP endpoint accepts POST requests only.' });
    return;
  }

  const raw = await readBody(req);
  const parsedBody = raw ? (JSON.parse(raw) as unknown) : undefined;
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const mcpServer = createMcpServer(deps.tools, user.email);
  res.on('close', () => {
    void transport.close();
    void mcpServer.close();
  });
  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

export function createAutoRcaHttpServer(deps: HttpServerDeps): http.Server {
  const { config, tools, authStore, rcaStore } = deps;

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (url.pathname === '/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, mode: config.mode, demoMode: config.demoMode, tools: tools.list().length });
        return;
      }

      if (url.pathname === '/admin/status' && method === 'GET') {
        const auth = req.headers.authorization ?? '';
        const expected = `Bearer ${config.adminToken}`;
        if (!timingSafeEqualStr(auth, expected)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const users = authStore.listUsers();
        sendJson(res, 200, {
          mode: config.mode,
          demoMode: config.demoMode,
          dailySpendCapUsd: config.dailySpendCapUsd,
          ...rcaStore.getStatusSummary(),
          activeUsers: users.filter((u) => u.active).length,
          totalUsers: users.length,
        });
        return;
      }

      if (url.pathname === '/join' && method === 'GET') {
        sendHtml(res, 200, renderJoinPage(config.allowedEmailDomain));
        return;
      }
      if (url.pathname === '/join' && method === 'POST') {
        await handleJoinPost(req, res, deps);
        return;
      }
      if (url.pathname === '/webhooks/linear' && method === 'POST') {
        await handleLinearWebhook(req, res, deps);
        return;
      }
      if (url.pathname === '/mcp') {
        await handleMcpRequest(req, res, method, deps);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}
