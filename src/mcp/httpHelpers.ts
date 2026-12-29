import { IncomingMessage, ServerResponse } from 'node:http';
import { hmacSha256Hex, timingSafeEqualStr } from '../shared/crypto.js';

export function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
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

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret) return true;
  if (!signatureHeader) return false;
  return timingSafeEqualStr(signatureHeader.trim(), hmacSha256Hex(rawBody, secret));
}

export function parseJoinCredentials(raw: string, contentType: string): { email: string; inviteCode: string } {
  if (contentType.includes('application/json')) {
    const body = JSON.parse(raw) as { email?: string; inviteCode?: string };
    return { email: body.email ?? '', inviteCode: body.inviteCode ?? '' };
  }
  const form = new URLSearchParams(raw);
  return { email: form.get('email') ?? '', inviteCode: form.get('inviteCode') ?? '' };
}
