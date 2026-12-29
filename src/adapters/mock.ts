import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertReadOnlyGraphql,
  assertReadOnlyHttpMethod,
  assertSafeDatabaseSql,
  SecurityGuardError,
} from '../security/guards.js';
import { Ticket } from '../types/rca.js';
import {
  AdminApiClient,
  GitHubWriterClient,
  LogEntry,
  LogProvider,
  LogSearchParams,
  MemoryFileChange,
  StorefrontGraphqlClient,
  TicketTracker,
  WarehouseClient,
} from './types.js';

function initGitRepo(repoDir: string, files: Record<string, string>, commitMessage: string, authorDate: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'bot@acme.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Demo Bot'], { cwd: repoDir, stdio: 'ignore' });
  }
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: authorDate,
    GIT_COMMITTER_DATE: authorDate,
  };
  try {
    execFileSync('git', ['commit', '-m', commitMessage], { cwd: repoDir, env, stdio: 'ignore' });
  } catch {
    // Already committed with identical content
  }
}

export function setupDemoWorkspace(reposDir: string): { repos: string[] } {
  const stablePaymentHandler = `// checkout-api (stable) - PaymentOutcomeHandler
export interface CartTotals {
  subtotal: number;
  prepaidDiscount: number;
  prepaidDiscountApplied: boolean;
}

export function recalculateAfterAddressChange(totals: CartTotals): CartTotals {
  // BUG: prepaidDiscountApplied flag is accidentally dropped on recalculation
  return {
    subtotal: totals.subtotal,
    prepaidDiscount: 0,
    prepaidDiscountApplied: false,
  };
}

export function verifyPaymentAmount(expected: number, paid: number): void {
  if (Math.abs(expected - paid) > 1) {
    console.error('ORDER DELTA DETECTED expected=' + expected + ' paid=' + paid);
    throw new Error('AMOUNT_ERROR');
  }
}
`;

  const latestPaymentHandler = `// checkout-api (latest) - PaymentOutcomeHandler
export interface CartTotals {
  subtotal: number;
  prepaidDiscount: number;
  prepaidDiscountApplied: boolean;
}

export function recalculateAfterAddressChange(totals: CartTotals): CartTotals {
  // Fixed in ENG-1402 (PR #418): preserve prepaidDiscountApplied marker
  return {
    subtotal: totals.subtotal,
    prepaidDiscount: totals.prepaidDiscountApplied ? totals.prepaidDiscount : 0,
    prepaidDiscountApplied: totals.prepaidDiscountApplied,
  };
}

export function verifyPaymentAmount(expected: number, paid: number): void {
  if (Math.abs(expected - paid) > 1) {
    console.error('ORDER DELTA DETECTED expected=' + expected + ' paid=' + paid);
    throw new Error('AMOUNT_ERROR');
  }
}
`;

  const couponApplicator = `// checkout-api - CouponApplicator
export interface DiscountRule {
  id: string;
  priority: number;
  allowStacking: boolean;
}

export function applyManualCoupon(rules: DiscountRule[], couponCode: string): string {
  const sorted = [...rules].sort((a, b) => b.priority - a.priority);
  for (const rule of sorted) {
    if (!rule.allowStacking) {
      console.warn('STACK_BLOCKED_BY_PRIORITY rule=' + rule.id + ' coupon=' + couponCode);
      throw new Error('DISCOUNT_STACK_CONFLICT');
    }
  }
  return couponCode;
}
`;

  const webhookConsumer = `// order-worker - WebhookRetryConsumer
export function handleWebhookRetry(payload: { version?: string; signatureValid: boolean; cartAlterations?: unknown }): void {
  if (!payload.signatureValid) {
    console.error('HMAC_VERIFICATION_FAILED WEBHOOK_SIG_INVALID');
    throw new Error('WEBHOOK_SIG_INVALID');
  }
  if (payload.cartAlterations === null) {
    console.error('null=[CartAlteration MODE_MISMATCH');
    throw new Error('MODE_MISMATCH');
  }
}
`;

  const storeCreditLedger = `// order-worker - StoreCreditLedger
export function debitStoreCredit(checkoutId: string, amount: number, idempotencyKey?: string): string {
  if (!idempotencyKey) {
    console.warn('DOUBLE_DEBIT_DETECTED checkoutId=' + checkoutId);
    throw new Error('LEDGER_LOCK_TIMEOUT');
  }
  return checkoutId + ':' + idempotencyKey + ':' + amount;
}
`;

  initGitRepo(
    path.join(reposDir, 'checkout-api', 'stable'),
    {
      'src/PaymentOutcomeHandler.ts': stablePaymentHandler,
      'src/CouponApplicator.ts': couponApplicator,
    },
    'checkout-api stable snapshot',
    '2026-12-01T10:00:00Z',
  );

  initGitRepo(
    path.join(reposDir, 'checkout-api', 'latest'),
    {
      'src/PaymentOutcomeHandler.ts': latestPaymentHandler,
      'src/CouponApplicator.ts': couponApplicator,
    },
    'ENG-1402 (PR #418): preserve prepaidDiscountApplied after address change',
    '2026-12-10T14:00:00Z',
  );

  initGitRepo(
    path.join(reposDir, 'order-worker', 'stable'),
    {
      'src/WebhookRetryConsumer.ts': webhookConsumer,
      'src/StoreCreditLedger.ts': storeCreditLedger,
    },
    'order-worker stable snapshot',
    '2026-12-05T09:00:00Z',
  );

  initGitRepo(
    path.join(reposDir, 'order-worker', 'latest'),
    {
      'src/WebhookRetryConsumer.ts': webhookConsumer,
      'src/StoreCreditLedger.ts': storeCreditLedger,
    },
    'order-worker latest snapshot',
    '2026-12-09T11:00:00Z',
  );

  return { repos: ['checkout-api', 'order-worker'] };
}

export class MockTicketTracker implements TicketTracker {
  private readonly tickets = new Map<string, Ticket>();
  public readonly postedComments = new Map<string, string[]>();
  public readonly labelsApplied = new Map<string, string[]>();

  constructor(seedTickets?: Ticket[]) {
    const defaults = seedTickets ?? createDefaultMockTickets();
    for (const t of defaults) {
      this.tickets.set(t.id, structuredClone(t));
    }
  }

  async getTicket(ticketId: string): Promise<Ticket | null> {
    const found = this.tickets.get(ticketId);
    return found ? structuredClone(found) : null;
  }

  async listResolvedSince(sinceIso: string): Promise<Ticket[]> {
    const sinceMs = Date.parse(sinceIso);
    const out: Ticket[] = [];
    for (const t of this.tickets.values()) {
      if (t.state.toLowerCase() === 'done' && t.resolvedAt && Date.parse(t.resolvedAt) >= sinceMs) {
        out.push(structuredClone(t));
      }
    }
    return out;
  }

  async findSimilarTickets(query: string, limit = 5): Promise<Array<{ id: string; title: string; state: string }>> {
    const tokens = query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length >= 3);
    const scored = [...this.tickets.values()]
      .map((t) => {
        const hay = `${t.title} ${t.description}`.toLowerCase();
        const hits = tokens.filter((tok) => hay.includes(tok)).length;
        return { ticket: t, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, limit);
    return scored.map((s) => ({ id: s.ticket.id, title: s.ticket.title, state: s.ticket.state }));
  }

  async postComment(ticketId: string, body: string): Promise<{ commentId: string }> {
    const ticket = this.tickets.get(ticketId);
    const commentId = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (ticket) {
      ticket.comments.push({
        id: commentId,
        author: 'auto-rca',
        body,
        createdAt: new Date().toISOString(),
      });
    }
    const existing = this.postedComments.get(ticketId) ?? [];
    existing.push(body);
    this.postedComments.set(ticketId, existing);
    return { commentId };
  }

  async setLabel(ticketId: string, label: string): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    if (ticket && !ticket.labels.includes(label)) {
      ticket.labels.push(label);
    }
    const existing = this.labelsApplied.get(ticketId) ?? [];
    if (!existing.includes(label)) existing.push(label);
    this.labelsApplied.set(ticketId, existing);
  }

  async hasCommentMarker(ticketId: string, marker: string): Promise<boolean> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return false;
    return ticket.comments.some((c) => c.body.includes(marker));
  }
}

export class MockLogProvider implements LogProvider {
  private readonly logs: LogEntry[];

  constructor(logs?: LogEntry[]) {
    this.logs = logs ?? createDefaultMockLogs();
  }

  async searchLogs(params: LogSearchParams): Promise<LogEntry[]> {
    const q = params.query.toLowerCase();
    return this.logs
      .filter((l) => {
        if (params.service && l.service !== params.service) return false;
        if (params.version && l.version !== params.version) return false;
        if (params.merchant && l.merchant?.toLowerCase() !== params.merchant.toLowerCase()) return false;
        if (q && !`${l.message} ${l.orderId ?? ''} ${l.checkoutId ?? ''} ${l.merchant ?? ''}`.toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .slice(0, params.limit ?? 30);
  }
}

export class MockAdminApiClient implements AdminApiClient {
  private readonly store: Record<string, unknown> = {
    '/v1/merchants/Northwind Retail/settings': {
      merchant: 'Northwind Retail',
      servedVersion: 'stable',
      prepaidDiscountPercent: 5,
      coupons: [{ code: 'SAVE10', active: true, allowStacking: true }],
      automations: [],
      webhookKeyVersion: 'v3',
    },
    '/v1/merchants/Cedar Home/settings': {
      merchant: 'Cedar Home',
      servedVersion: 'stable',
      coupons: [{ code: 'WELCOME15', active: true, priority: 10, allowStacking: true }],
      automations: [{ id: 'auto_free_ship', type: 'FREE_SHIPPING', priority: 50, allowStacking: false, active: true }],
      webhookKeyVersion: 'v2',
    },
    '/v1/merchants/Solis Coffee/settings': {
      merchant: 'Solis Coffee',
      servedVersion: 'stable',
      webhookKeyVersion: 'v1',
      gatewayExpectedKeyVersion: 'v2',
    },
  };

  async get(endpointPath: string): Promise<unknown> {
    assertReadOnlyHttpMethod('GET');
    const decoded = decodeURIComponent(endpointPath);
    if (decoded in this.store) {
      return this.store[decoded];
    }
    throw new Error(`No mock settings found for path: ${decoded}`);
  }
}

export class MockStorefrontGraphqlClient implements StorefrontGraphqlClient {
  async query(document: string): Promise<unknown> {
    assertReadOnlyGraphql(document);
    return {
      data: {
        shop: {
          name: 'Demo Merchant Store',
          currencyCode: 'INR',
        },
        discountNodes: {
          nodes: [
            { title: 'Prepaid 5% Off', status: 'ACTIVE' },
            { title: 'Free Shipping Over ₹999', status: 'ACTIVE' },
          ],
        },
      },
    };
  }
}

export class MockWarehouseClient implements WarehouseClient {
  private readonly schemaColumns = [
    { table: 'orders', column: 'order_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'orders', column: 'checkout_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'orders', column: 'merchant', dataType: 'text', nullable: false, indexed: true },
    { table: 'orders', column: 'payment_status', dataType: 'text', nullable: false, indexed: false },
    { table: 'orders', column: 'paid_amount', dataType: 'numeric', nullable: false, indexed: false },
    { table: 'orders', column: 'expected_amount', dataType: 'numeric', nullable: false, indexed: false },
    { table: 'orders', column: 'served_version', dataType: 'text', nullable: false, indexed: false },
    { table: 'orders', column: 'created_at', dataType: 'timestamptz', nullable: false, indexed: true },
    { table: 'ledger_entries', column: 'entry_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'ledger_entries', column: 'checkout_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'ledger_entries', column: 'merchant', dataType: 'text', nullable: false, indexed: true },
    { table: 'ledger_entries', column: 'amount', dataType: 'numeric', nullable: false, indexed: false },
    { table: 'ledger_entries', column: 'entry_type', dataType: 'text', nullable: false, indexed: false },
    { table: 'ledger_entries', column: 'idempotency_key', dataType: 'text', nullable: true, indexed: true },
    { table: 'ledger_entries', column: 'created_at', dataType: 'timestamptz', nullable: false, indexed: true },
    { table: 'checkout_events', column: 'event_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'checkout_events', column: 'checkout_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'checkout_events', column: 'event_type', dataType: 'text', nullable: false, indexed: false },
    { table: 'checkout_events', column: 'served_version', dataType: 'text', nullable: false, indexed: false },
    { table: 'checkout_events', column: 'created_at', dataType: 'timestamptz', nullable: false, indexed: true },
    { table: 'subscriptions', column: 'subscription_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'subscriptions', column: 'item_id', dataType: 'text', nullable: false, indexed: true },
    { table: 'subscriptions', column: 'merchant', dataType: 'text', nullable: false, indexed: true },
    { table: 'subscriptions', column: 'status', dataType: 'text', nullable: false, indexed: false },
    { table: 'subscriptions', column: 'created_at', dataType: 'timestamptz', nullable: false, indexed: true },
  ];
  private readonly allowedTables = ['orders', 'ledger_entries', 'checkout_events', 'subscriptions'];

  async describeTables(requestedTables?: string[]) {
    const targets =
      requestedTables && requestedTables.length > 0
        ? requestedTables.map((t) => t.trim().toLowerCase()).filter(Boolean)
        : this.allowedTables;
    const allowedSet = new Set(this.allowedTables);
    for (const tbl of targets) {
      if (!allowedSet.has(tbl)) {
        throw new SecurityGuardError(
          `Table "${tbl}" is not in the read-only allowlist (${this.allowedTables.join(', ')})`,
          'DISALLOWED_TABLE',
        );
      }
    }
    return {
      allowedTables: this.allowedTables,
      columns: this.schemaColumns.filter((c) => targets.includes(c.table)),
    };
  }

  async select(sql: string): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
    const safeSql = assertSafeDatabaseSql(sql, this.allowedTables);
    const lower = safeSql.toLowerCase();
    if (lower.includes('ledger_entries')) {
      return {
        columns: ['entry_id', 'checkout_id', 'merchant', 'amount', 'entry_type', 'idempotency_key', 'created_at'],
        rows: [
          {
            entry_id: 'led_1',
            checkout_id: 'chk_7002',
            merchant: 'Harbor Outfitters',
            amount: 1200,
            entry_type: 'DEBIT',
            idempotency_key: null,
            created_at: '2026-12-22T09:14:01Z',
          },
          {
            entry_id: 'led_2',
            checkout_id: 'chk_7002',
            merchant: 'Harbor Outfitters',
            amount: 1200,
            entry_type: 'DEBIT',
            idempotency_key: null,
            created_at: '2026-12-22T09:14:02Z',
          },
        ],
      };
    }
    return {
      columns: ['order_id', 'checkout_id', 'merchant', 'payment_status', 'paid_amount', 'expected_amount', 'served_version', 'created_at'],
      rows: [
        {
          order_id: 'ORD-9001',
          checkout_id: 'chk_9001',
          merchant: 'Northwind Retail',
          payment_status: 'REFUNDED',
          paid_amount: 1900,
          expected_amount: 2000,
          served_version: 'stable',
          created_at: '2026-12-22T10:15:00Z',
        },
      ],
    };
  }
}

export class DryRunGitHubMemoryWriter implements GitHubWriterClient {
  public readonly openedPrs: Array<{ branchName: string; title: string; body: string; files: MemoryFileChange[] }> = [];

  async createMemoryPullRequest(params: {
    branchName: string;
    title: string;
    body: string;
    files: MemoryFileChange[];
  }): Promise<{ prUrl: string; dryRun: boolean }> {
    if (!params.branchName.startsWith('memory/')) {
      throw new Error(`Invalid memory branch: ${params.branchName}`);
    }
    for (const f of params.files) {
      if (!f.relativePath.replace(/\\/g, '/').startsWith('knowledge/')) {
        throw new Error(`Invalid memory file path: ${f.relativePath}`);
      }
    }
    this.openedPrs.push(params);
    return {
      prUrl: `dry-run://memory-pr/${params.branchName}`,
      dryRun: true,
    };
  }
}

export function createDefaultMockTickets(): Ticket[] {
  const today = new Date().toISOString();
  return [
    {
      id: 'SUP-101',
      title: 'Northwind Retail: customer paid via UPI but order not created (AMOUNT_ERROR)',
      description:
        'Shopper updated their delivery address on checkout chk_9001 before paying ₹1900 via UPI. Payment succeeded and then refunded automatically with AMOUNT_ERROR. Contact customer at priya.sharma@example.com or +91 98765 43210.',
      state: 'Triage',
      labels: ['Bug'],
      merchantHint: 'Northwind Retail',
      comments: [],
      createdAt: today,
      updatedAt: today,
    },
    {
      id: 'SUP-102',
      title: 'Cedar Home: coupon WELCOME15 not applying on orders above free shipping threshold',
      description:
        'Merchant reports WELCOME15 coupon is active but disappears during checkout on Cedar Home for carts above ₹999.',
      state: 'Triage',
      labels: ['Question'],
      merchantHint: 'Cedar Home',
      comments: [],
      createdAt: today,
      updatedAt: today,
    },
    {
      id: 'SUP-103',
      title: 'Feature request: allow CSV export of daily settlement batches from dashboard',
      description:
        'Merchant finance team would like a new button to export settlement reconciliation summaries as CSV for accounting.',
      state: 'Backlog',
      labels: ['Request'],
      comments: [],
      createdAt: today,
      updatedAt: today,
    },
    {
      id: 'SUP-104',
      title: 'Customer refund complaint without merchant or order details',
      description: 'Someone said their refund is delayed. No merchant name, order id, or timestamp attached.',
      state: 'Triage',
      labels: [],
      comments: [],
      createdAt: today,
      updatedAt: today,
    },
    {
      id: 'SUP-098',
      title: 'Northwind Retail prepaid order refunded with AMOUNT_ERROR after address edit',
      description: 'ORDER DELTA DETECTED in checkout-api PaymentOutcomeHandler on stable.',
      state: 'Done',
      labels: ['Bug'],
      merchantHint: 'Northwind Retail',
      linkedPrs: ['ENG-1402 (PR #418)'],
      comments: [
        {
          id: 'c98',
          author: 'oncall-eng',
          body: 'Confirmed same prepaidDiscountApplied drop in PaymentOutcomeHandler on stable. Fixed by ENG-1402 (PR #418).',
          createdAt: today,
        },
      ],
      createdAt: today,
      updatedAt: today,
      resolvedAt: today,
    },
    {
      id: 'SUP-099',
      title: 'BluePeak Goods delayed webhook retry failing with MODE_MISMATCH',
      description: 'Logs show null=[CartAlteration in order-worker WebhookRetryConsumer when retrying a latest checkout on stable.',
      state: 'Done',
      labels: ['Bug'],
      merchantHint: 'BluePeak Goods',
      comments: [
        {
          id: 'c99',
          author: 'oncall-eng',
          body: 'Pinning webhook retry routing to latest resolved the MODE_MISMATCH error.',
          createdAt: today,
        },
      ],
      createdAt: today,
      updatedAt: today,
      resolvedAt: today,
    },
    {
      id: 'SUP-100',
      title: 'Pinecrest Apparel gift-card PIN check returning PIN_EXPIRED_RACE after clock skew',
      description: 'Gift-card redemption failed intermittently with PIN_EXPIRED_RACE across GiftCardValidator in checkout-api.',
      state: 'Done',
      labels: ['Bug'],
      merchantHint: 'Pinecrest Apparel',
      linkedPrs: ['ENG-1455 (PR #451)'],
      comments: [
        {
          id: 'c100',
          author: 'oncall-eng',
          body: 'GiftCardValidator compared local pod clock against issuer expiry with 0s leeway. Added 30s grace window in ENG-1455 (PR #451).',
          createdAt: today,
        },
      ],
      createdAt: today,
      updatedAt: today,
      resolvedAt: today,
    },
  ];
}

export function createDefaultMockLogs(): LogEntry[] {
  return [
    {
      ts: '2026-12-22T10:15:02Z',
      service: 'checkout-api',
      version: 'stable',
      level: 'ERROR',
      merchant: 'Northwind Retail',
      orderId: 'ORD-9001',
      checkoutId: 'chk_9001',
      message: 'ORDER DELTA DETECTED expected=2000 paid=1900 code=AMOUNT_ERROR handler=PaymentOutcomeHandler',
    },
    {
      ts: '2026-12-22T11:02:11Z',
      service: 'checkout-api',
      version: 'stable',
      level: 'WARN',
      merchant: 'Cedar Home',
      checkoutId: 'chk_8104',
      message: 'STACK_BLOCKED_BY_PRIORITY rule=auto_free_ship coupon=WELCOME15 code=DISCOUNT_STACK_CONFLICT',
    },
    {
      ts: '2026-12-22T12:20:44Z',
      service: 'order-worker',
      version: 'stable',
      level: 'ERROR',
      merchant: 'Solis Coffee',
      message: 'HMAC_VERIFICATION_FAILED code=WEBHOOK_SIG_INVALID handler=WebhookRetryConsumer',
    },
  ];
}
