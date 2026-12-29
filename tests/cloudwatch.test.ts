import { FilterLogEventsCommand, FilterLogEventsCommandOutput } from '@aws-sdk/client-cloudwatch-logs';
import { describe, expect, it } from 'vitest';
import {
  CloudWatchClientLike,
  CloudWatchLogProvider,
  parseCloudWatchLogGroupsJson,
} from '../src/adapters/cloudwatchLogs.js';
import {
  clampLogTimeWindow,
  parseIncidentTimestampFromText,
  resolveIncidentLogWindow,
} from '../src/domain/logWindow.js';
import { Ticket } from '../src/types/rca.js';

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'SUP-301',
    title: 'Checkout failed',
    description: 'No explicit timestamp here.',
    state: 'Triage',
    labels: [],
    comments: [],
    createdAt: '2026-12-28T10:00:00Z',
    updatedAt: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

class FakeCloudWatchClient implements CloudWatchClientLike {
  public readonly commands: FilterLogEventsCommand[] = [];
  public outputsByGroup: Record<string, FilterLogEventsCommandOutput> = {};

  async send(command: FilterLogEventsCommand): Promise<FilterLogEventsCommandOutput> {
    this.commands.push(command);
    const group = command.input.logGroupName ?? '';
    return this.outputsByGroup[group] ?? { events: [] };
  }
}

describe('Incident Log Window Resolver (4-tier + width clamp)', () => {
  it('prefers Tier 1 warehouse record timestamp (±15m)', () => {
    const res = resolveIncidentLogWindow({
      ticket: makeTicket({ description: 'Happened on 2026-12-20 12:00 IST' }),
      warehouseTimestampIso: '2026-12-22T10:15:00Z',
    });
    expect(res.source).toBe('warehouse_record');
    expect(res.anchorIso).toBe('2026-12-22T10:15:00.000Z');
    expect(res.fromIso).toBe('2026-12-22T10:00:00.000Z');
    expect(res.toIso).toBe('2026-12-22T10:30:00.000Z');
  });

  it('parses Tier 2 ISO, IST, and relative timestamps from ticket text (±30m)', () => {
    // Explicit UTC ISO
    const iso = resolveIncidentLogWindow({
      ticket: makeTicket({ description: 'Error occurred at 2026-12-19T14:00:00Z on checkout' }),
    });
    expect(iso.source).toBe('ticket_text');
    expect(iso.anchorIso).toBe('2026-12-19T14:00:00.000Z');
    expect(iso.fromIso).toBe('2026-12-19T13:30:00.000Z');
    expect(iso.toIso).toBe('2026-12-19T14:30:00.000Z');

    // "28 Dec 2026 3:15 PM IST" -> 09:45:00Z
    const istMs = parseIncidentTimestampFromText('Failed on 28 Dec 2026 at 3:15 PM IST', '2026-12-28T12:00:00Z');
    expect(istMs).toBe(Date.parse('2026-12-28T09:45:00.000Z'));

    // "yesterday at 2:00 pm" anchored to ticket.createdAt (2026-12-28T10:00:00Z -> 15:30 IST on 28 Dec -> 27 Dec 14:00 IST = 08:30Z)
    const relMs = parseIncidentTimestampFromText('Started yesterday at 2:00 pm', '2026-12-28T10:00:00Z');
    expect(relMs).toBe(Date.parse('2026-12-27T08:30:00.000Z'));

    // "2 hours ago"
    const agoMs = parseIncidentTimestampFromText('Saw errors 2 hours ago', '2026-12-28T10:00:00Z');
    expect(agoMs).toBe(Date.parse('2026-12-28T08:00:00.000Z'));
  });

  it('falls back to Tier 3 ticket.createdAt (-2h .. +15m) and Tier 4 live_default (-60m .. now)', () => {
    const t3 = resolveIncidentLogWindow({ ticket: makeTicket() });
    expect(t3.source).toBe('ticket_created_at');
    expect(t3.fromIso).toBe('2026-12-28T08:00:00.000Z');
    expect(t3.toIso).toBe('2026-12-28T10:15:00.000Z');

    const now = new Date('2026-12-29T09:00:00Z');
    const t4 = resolveIncidentLogWindow({ now });
    expect(t4.source).toBe('live_default');
    expect(t4.fromIso).toBe('2026-12-29T08:00:00.000Z');
    expect(t4.toIso).toBe('2026-12-29T09:00:00.000Z');
  });

  it('allows historical dates while clamping single-query width and rejecting reversed ranges', () => {
    // 10 days ago, 1-hour window -> NOT clamped
    const historical = clampLogTimeWindow({
      fromIso: '2026-12-19T14:00:00Z',
      toIso: '2026-12-19T15:00:00Z',
      maxWindowMinutes: 360,
    });
    expect(historical.clamped).toBe(false);
    expect(historical.fromIso).toBe('2026-12-19T14:00:00.000Z');

    // 7-day wide query -> clamped to 6 hours ending at toIso
    const wide = clampLogTimeWindow({
      fromIso: '2026-12-12T00:00:00Z',
      toIso: '2026-12-19T12:00:00Z',
      maxWindowMinutes: 360,
    });
    expect(wide.clamped).toBe(true);
    expect(wide.fromIso).toBe('2026-12-19T06:00:00.000Z');
    expect(wide.toIso).toBe('2026-12-19T12:00:00.000Z');

    expect(() =>
      clampLogTimeWindow({
        fromIso: '2026-12-20T00:00:00Z',
        toIso: '2026-12-19T00:00:00Z',
      }),
    ).toThrow(/after toIso/i);
  });
});

describe('CloudWatchLogProvider (multi-env allowlist)', () => {
  const logGroups = parseCloudWatchLogGroupsJson(
    JSON.stringify({
      prod: {
        'checkout-api': '/ecs/prod/checkout-api',
        'order-worker': '/ecs/prod/order-worker',
      },
      staging: {
        'checkout-api': '/ecs/staging/checkout-api',
      },
    }),
  );

  it('routes to allowlisted env/service, quotes special chars, and normalizes JSON + text logs', async () => {
    const fake = new FakeCloudWatchClient();
    fake.outputsByGroup['/ecs/prod/checkout-api'] = {
      events: [
        {
          timestamp: Date.parse('2026-12-22T10:15:02Z'),
          message: JSON.stringify({
            level: 'ERROR',
            version: 'stable',
            merchant: 'Northwind Retail',
            order_id: 'ORD-9001',
            message: 'ORDER DELTA DETECTED code=AMOUNT_ERROR',
          }),
        },
        {
          timestamp: Date.parse('2026-12-22T10:16:00Z'),
          message: 'WARN latest retry queued for chk_9001',
        },
      ],
    };

    const provider = new CloudWatchLogProvider({
      region: 'ap-south-1',
      logGroups,
      client: fake,
      maxWindowMinutes: 360,
    });

    const entries = await provider.searchLogs({
      query: 'code=AMOUNT_ERROR',
      env: 'prod',
      service: 'checkout-api',
      version: 'stable',
      fromIso: '2026-12-22T10:00:00Z',
      toIso: '2026-12-22T10:30:00Z',
    });

    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]?.input.logGroupName).toBe('/ecs/prod/checkout-api');
    expect(fake.commands[0]?.input.filterPattern).toBe('"code=AMOUNT_ERROR"');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      service: 'checkout-api',
      version: 'stable',
      level: 'ERROR',
      merchant: 'Northwind Retail',
      orderId: 'ORD-9001',
    });

    // Staging routing hits staging group
    await provider.searchLogs({ query: 'health', env: 'staging', service: 'checkout-api' });
    expect(fake.commands[1]?.input.logGroupName).toBe('/ecs/staging/checkout-api');
  });

  it('blocks un-allowlisted log groups, unknown envs, and unknown services', async () => {
    const fake = new FakeCloudWatchClient();
    const provider = new CloudWatchLogProvider({
      region: 'ap-south-1',
      logGroups,
      client: fake,
    });

    await expect(
      provider.searchLogs({ query: 'err', env: 'prod', logGroup: '/ecs/prod/secrets-service' }),
    ).rejects.toThrow(/not allowlisted/i);

    await expect(provider.searchLogs({ query: 'err', env: 'qa' })).rejects.toThrow(/Unknown or unconfigured/i);

    await expect(
      provider.searchLogs({ query: 'err', env: 'staging', service: 'order-worker' }),
    ).rejects.toThrow(/no allowlisted log group/i);

    expect(fake.commands).toHaveLength(0);
  });
});
