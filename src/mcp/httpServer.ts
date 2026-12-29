import crypto from 'node:crypto';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AutoRcaPipeline } from '../agent/pipeline.js';
import { AppConfig } from '../config/env.js';
import { SlidingWindowRateLimiter, UserAuthStore } from '../security/auth.js';
import { RcaStateStore } from '../state/rcaStore.js';
import { ToolRegistry } from '../tools/registry.js';
import { createMcpServer } from './server.js';

export interface HttpServerDeps {
  config: AppConfig;
  tools: ToolRegistry;
  authStore: UserAuthStore;
  rateLimiter: SlidingWindowRateLimiter;
  rcaStore: RcaStateStore;
  pipeline: AutoRcaPipeline;
}

function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderJoinPage(domain: string, message?: string, mcpCommand?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Join auto-rca MCP Toolbox</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 20px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 24px; background: #fafafa; }
    label { display: block; font-weight: 600; margin-top: 14px; }
    input { width: 100%; box-sizing: border-box; padding: 10px; margin-top: 6px; border: 1px solid #bbb; border-radius: 6px; }
    button { margin-top: 18px; padding: 10px 18px; background: #111; color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    pre { background: #111; color: #e5e5e5; padding: 12px; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
    .msg { margin-top: 16px; padding: 10px 12px; border-radius: 6px; background: #eef6ff; border: 1px solid #bdd8ff; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Join auto-rca</h1>
    <p>Enter your <strong>@${escapeHtml(domain)}</strong> email and the invite code to get a personal read-only MCP key.</p>
    <form method="POST" action="/join">
      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" required placeholder="you@${escapeHtml(domain)}" />
      <label for="inviteCode">Invite Code</label>
      <input id="inviteCode" name="inviteCode" type="password" required />
      <button type="submit">Generate Setup Command</button>
    </form>
    ${message ? `<div class="msg">${escapeHtml(message)}</div>` : ''}
    ${mcpCommand ? `<h3>Paste this one line into Terminal:</h3><pre>${escapeHtml(mcpCommand)}</pre>` : ''}
  </div>
</body>
</html>`;
}

function verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
  if (!secret) return true;
  if (!signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  const bufA = Buffer.from(signatureHeader.trim(), 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createAutoRcaHttpServer(deps: HttpServerDeps): http.Server {
  const { config, tools, authStore, rateLimiter, rcaStore, pipeline } = deps;

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // Health check
      if (url.pathname === '/health' && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          mode: config.mode,
          demoMode: config.demoMode,
          tools: tools.list().length,
        });
        return;
      }

      // Admin status endpoint
      if (url.pathname === '/admin/status' && method === 'GET') {
        const auth = req.headers.authorization;
        const expected = `Bearer ${config.adminToken}`;
        if (!auth || auth !== expected) {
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

      // Onboarding join page (GET HTML)
      if (url.pathname === '/join' && method === 'GET') {
        const html = renderJoinPage(config.allowedEmailDomain);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      // Onboarding join submission (POST JSON or form-urlencoded)
      if (url.pathname === '/join' && method === 'POST') {
        const raw = await readBody(req);
        const contentType = req.headers['content-type'] ?? '';
        let email = '';
        let inviteCode = '';

        if (contentType.includes('application/json')) {
          const body = JSON.parse(raw) as { email?: string; inviteCode?: string };
          email = body.email ?? '';
          inviteCode = body.inviteCode ?? '';
        } else {
          const form = new URLSearchParams(raw);
          email = form.get('email') ?? '';
          inviteCode = form.get('inviteCode') ?? '';
        }

        try {
          const joined = authStore.joinUser(email, inviteCode);
          if (contentType.includes('application/json')) {
            sendJson(res, 200, joined);
          } else {
            const html = renderJoinPage(
              config.allowedEmailDomain,
              `Key created for ${joined.email}. Any previous key was rotated.`,
              joined.mcpCommand,
            );
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to join';
          if (contentType.includes('application/json')) {
            sendJson(res, 403, { error: msg });
          } else {
            const html = renderJoinPage(config.allowedEmailDomain, msg);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
          }
        }
        return;
      }

      // Linear webhook receiver
      if (url.pathname === '/webhooks/linear' && method === 'POST') {
        const raw = await readBody(req);
        const sig = req.headers['linear-signature'];
        if (
          !verifyWebhookSignature(
            raw,
            typeof sig === 'string' ? sig : undefined,
            config.linearWebhookSecret,
          )
        ) {
          sendJson(res, 401, { error: 'Invalid webhook signature' });
          return;
        }
        const payload = JSON.parse(raw) as {
          action?: string;
          type?: string;
          data?: { identifier?: string; id?: string };
        };
        const ticketId = payload.data?.identifier ?? payload.data?.id;
        if (!ticketId) {
          sendJson(res, 200, { ignored: true, reason: 'No ticket identifier in payload' });
          return;
        }
        // Trigger asynchronously so webhook responds quickly
        void pipeline.processTicket(ticketId).catch((err) => {
          console.error(`[webhook] failed processing ${ticketId}:`, err);
        });
        sendJson(res, 202, { accepted: true, ticketId });
        return;
      }

      // Authenticated Remote MCP endpoint (Streamable HTTP stateless mode)
      if (url.pathname === '/mcp') {
        const user = authStore.authenticateBearer(req.headers.authorization);
        if (!user) {
          sendJson(res, 401, { error: 'Missing or invalid bearer token. Visit /join to get a key.' });
          return;
        }

        const rate = rateLimiter.allow(user.email);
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
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        const mcpServer = createMcpServer(tools, user.email);
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });
}
