import { assertReadOnlyHttpMethod } from '../security/guards.js';
import {
  SubscriptableItemStat,
  SubscriptionsClient,
  TopSubscriptableItemsParams,
  TopSubscriptableItemsResult,
} from './types.js';

export interface SubscriptionRecord {
  subscriptionId: string;
  itemId: string;
  itemName: string;
  merchant: string;
  status: 'ACTIVE' | 'PAUSED' | 'CANCELLED';
  priceInr: number;
  createdAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function computeWindow(params: TopSubscriptableItemsParams, now: Date): {
  windowLabel: string;
  fromMs: number;
  toMs: number;
} {
  const toMs = now.getTime();
  if (params.days !== undefined) {
    const days = Math.max(1, Math.min(365, Math.floor(params.days)));
    return {
      windowLabel: `last ${days} ${days === 1 ? 'day' : 'days'}`,
      fromMs: toMs - days * DAY_MS,
      toMs,
    };
  }
  const months = Math.max(1, Math.min(24, Math.floor(params.months ?? 1)));
  return {
    windowLabel: `last ${months} ${months === 1 ? 'month' : 'months'}`,
    fromMs: toMs - months * 30 * DAY_MS,
    toMs,
  };
}

/**
 * Generates deterministic timestamped subscription records relative to `now`
 * so lookback windows always behave realistically:
 * - Last 1 month: `Coffee Roast 500g` surges to #1 by subscription count.
 * - Last 2 months: `Whey Protein 1kg` leads by subscription count and revenue.
 * - Last 3 months: adds older `Omega-3 Capsules` records for wider windows.
 */
export function createDefaultMockSubscriptions(now: Date = new Date()): SubscriptionRecord[] {
  const records: SubscriptionRecord[] = [];
  const pushBatch = (
    prefix: string,
    itemId: string,
    itemName: string,
    merchant: string,
    priceInr: number,
    daysAgoList: number[],
    statuses: Array<'ACTIVE' | 'PAUSED' | 'CANCELLED'> = ['ACTIVE'],
  ) => {
    daysAgoList.forEach((daysAgo, idx) => {
      records.push({
        subscriptionId: `${prefix}_${idx + 1}`,
        itemId,
        itemName,
        merchant,
        status: statuses[idx % statuses.length],
        priceInr,
        createdAt: new Date(now.getTime() - daysAgo * DAY_MS).toISOString(),
      });
    });
  };

  // Recent surge (wins last 1 month by count: 9 subs in <= 30d)
  pushBatch(
    'sub_cof',
    'item_coffee_500g',
    'Coffee Roast 500g',
    'Solis Coffee',
    499,
    [2, 5, 7, 10, 14, 17, 21, 24, 27, 42, 50],
    ['ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'PAUSED'],
  );

  // Steady high-volume + high-ticket item (wins last 2 months by count: 14 vs 11, and always wins revenue)
  pushBatch(
    'sub_whey',
    'item_whey_1kg',
    'Whey Protein 1kg',
    'Northwind Retail',
    2499,
    [3, 9, 15, 22, 26, 33, 36, 39, 43, 46, 49, 53, 56, 58, 72],
    ['ACTIVE', 'ACTIVE', 'ACTIVE', 'CANCELLED'],
  );

  // Mid-tier item
  pushBatch(
    'sub_tea',
    'item_matcha_100g',
    'Organic Matcha 100g',
    'Solis Coffee',
    899,
    [6, 12, 19, 25, 34, 41, 48, 55],
    ['ACTIVE', 'ACTIVE', 'PAUSED'],
  );

  // Older steady item (mostly 2-3 months ago)
  pushBatch(
    'sub_omg',
    'item_omega3_60',
    'Omega-3 Capsules (60)',
    'Northwind Retail',
    1199,
    [11, 20, 38, 45, 52, 65, 68, 71, 74, 78, 82, 86],
    ['ACTIVE'],
  );

  // Small boutique merchant item
  pushBatch(
    'sub_lin',
    'item_linen_spray',
    'Cedar Linen Spray',
    'Cedar Home',
    699,
    [4, 13, 28, 44],
    ['ACTIVE', 'ACTIVE', 'ACTIVE', 'CANCELLED'],
  );

  return records;
}

export class MockSubscriptionsClient implements SubscriptionsClient {
  private readonly records: SubscriptionRecord[];
  private readonly nowProvider: () => Date;

  constructor(records?: SubscriptionRecord[], nowProvider: () => Date = () => new Date()) {
    this.nowProvider = nowProvider;
    this.records = records ?? createDefaultMockSubscriptions(this.nowProvider());
  }

  async getTopSubscriptableItems(params: TopSubscriptableItemsParams): Promise<TopSubscriptableItemsResult> {
    const { windowLabel, fromMs, toMs } = computeWindow(params, this.nowProvider());
    const sortBy = params.sortBy ?? 'subscriptions';
    const limit = Math.max(1, Math.min(20, Math.floor(params.limit ?? 5)));
    const merchantFilter = params.merchant?.trim() || null;

    const grouped = new Map<string, SubscriptableItemStat>();
    for (const rec of this.records) {
      const ts = Date.parse(rec.createdAt);
      if (Number.isNaN(ts) || ts < fromMs || ts > toMs) continue;
      if (merchantFilter && rec.merchant.toLowerCase() !== merchantFilter.toLowerCase()) continue;

      const key = `${rec.merchant.toLowerCase()}::${rec.itemId}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.subscriptionCount += 1;
        if (rec.status === 'ACTIVE') existing.activeCount += 1;
        existing.totalRevenueInr += rec.priceInr;
      } else {
        grouped.set(key, {
          itemId: rec.itemId,
          itemName: rec.itemName,
          merchant: rec.merchant,
          subscriptionCount: 1,
          activeCount: rec.status === 'ACTIVE' ? 1 : 0,
          totalRevenueInr: rec.priceInr,
        });
      }
    }

    const sorted = [...grouped.values()].sort((a, b) => {
      if (sortBy === 'revenue') {
        return b.totalRevenueInr - a.totalRevenueInr || b.subscriptionCount - a.subscriptionCount;
      }
      return b.subscriptionCount - a.subscriptionCount || b.totalRevenueInr - a.totalRevenueInr;
    });

    const items = sorted.slice(0, limit);
    return {
      windowLabel,
      fromIso: new Date(fromMs).toISOString(),
      toIso: new Date(toMs).toISOString(),
      merchantFilter,
      sortBy,
      highestItem: items[0] ?? null,
      items,
    };
  }
}

export class HttpSubscriptionsClient implements SubscriptionsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async getTopSubscriptableItems(params: TopSubscriptableItemsParams): Promise<TopSubscriptableItemsResult> {
    const url = new URL('/v1/subscriptions/top-items', this.baseUrl);
    if (params.days !== undefined) url.searchParams.set('days', String(params.days));
    else url.searchParams.set('months', String(params.months ?? 1));
    if (params.merchant) url.searchParams.set('merchant', params.merchant);
    url.searchParams.set('limit', String(params.limit ?? 5));
    url.searchParams.set('sortBy', params.sortBy ?? 'subscriptions');

    const method = assertReadOnlyHttpMethod('GET');
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      throw new Error(`Subscriptions API HTTP ${res.status}`);
    }
    return (await res.json()) as TopSubscriptableItemsResult;
  }
}
