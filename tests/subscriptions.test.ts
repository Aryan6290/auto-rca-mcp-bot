import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalCodeRepoAdapter } from '../src/adapters/codeRepo.js';
import {
  MockAdminApiClient,
  MockLogProvider,
  MockStorefrontGraphqlClient,
  MockTicketTracker,
  MockWarehouseClient,
} from '../src/adapters/mock.js';
import {
  createDefaultMockSubscriptions,
  MockSubscriptionsClient,
} from '../src/adapters/subscriptions.js';
import { MemoryStore } from '../src/memory/store.js';
import { RcaStateStore } from '../src/state/rcaStore.js';
import { ToolRegistry } from '../src/tools/registry.js';

describe('Subscriptions MCP tool (get_top_subscriptable_items)', () => {
  const fixedNow = new Date('2026-12-23T12:00:00Z');
  const client = new MockSubscriptionsClient(
    createDefaultMockSubscriptions(fixedNow),
    () => fixedNow,
  );

  it('returns different #1 items for last 1 month vs last 2 months by subscription count', async () => {
    const oneMonth = await client.getTopSubscriptableItems({ months: 1 });
    expect(oneMonth.windowLabel).toBe('last 1 month');
    expect(oneMonth.highestItem?.itemId).toBe('item_coffee_500g');
    expect(oneMonth.highestItem?.subscriptionCount).toBe(9);

    const twoMonths = await client.getTopSubscriptableItems({ months: 2 });
    expect(twoMonths.windowLabel).toBe('last 2 months');
    expect(twoMonths.highestItem?.itemId).toBe('item_whey_1kg');
    expect(twoMonths.highestItem?.subscriptionCount).toBe(14);
  });

  it('supports days override, merchant filter, sortBy revenue, limit, and empty merchant', async () => {
    const sevenDays = await client.getTopSubscriptableItems({ days: 7 });
    expect(sevenDays.windowLabel).toBe('last 7 days');
    expect(sevenDays.items.length).toBeGreaterThan(0);

    const byRevenue = await client.getTopSubscriptableItems({ months: 1, sortBy: 'revenue', limit: 2 });
    expect(byRevenue.items).toHaveLength(2);
    expect(byRevenue.highestItem?.itemId).toBe('item_whey_1kg');

    const byMerchant = await client.getTopSubscriptableItems({ months: 2, merchant: 'solis coffee' });
    expect(byMerchant.merchantFilter).toBe('solis coffee');
    expect(byMerchant.items.every((i) => i.merchant === 'Solis Coffee')).toBe(true);

    const empty = await client.getTopSubscriptableItems({ months: 1, merchant: 'Unknown Brand' });
    expect(empty.highestItem).toBeNull();
    expect(empty.items).toEqual([]);
  });

  it('executes cleanly through ToolRegistry', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-sub-'));
    try {
      const registry = new ToolRegistry({
        memory: new MemoryStore(path.resolve(process.cwd(), 'knowledge')),
        codeRepo: new LocalCodeRepoAdapter(path.join(tmp, 'repos')),
        tickets: new MockTicketTracker([]),
        logs: new MockLogProvider([]),
        adminApi: new MockAdminApiClient(),
        storefront: new MockStorefrontGraphqlClient(),
        warehouse: new MockWarehouseClient(),
        subscriptions: client,
        rcaStore: new RcaStateStore(path.join(tmp, 'data')),
      });

      const res = await registry.execute('get_top_subscriptable_items', { months: 1, limit: 3 }, 'test-user');
      expect(res.ok).toBe(true);
      if (res.ok) {
        const data = res.data as { highestItem: { itemId: string }; items: unknown[] };
        expect(data.highestItem.itemId).toBe('item_coffee_500g');
        expect(data.items).toHaveLength(3);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
