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
  setupDemoWorkspace,
} from '../src/adapters/mock.js';
import { TicketInvestigator } from '../src/agent/investigator.js';
import { AutoRcaPipeline } from '../src/agent/pipeline.js';
import { IndependentVerifier } from '../src/agent/verifier.js';
import { MemoryStore } from '../src/memory/store.js';
import { RcaStateStore } from '../src/state/rcaStore.js';
import { ToolRegistry } from '../src/tools/registry.js';

function createFixture(mode: 'dry' | 'live' | 'pause') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-pipe-'));
  const reposDir = path.join(tmp, 'repos');
  setupDemoWorkspace(reposDir);
  const memory = new MemoryStore(path.resolve(process.cwd(), 'knowledge'));
  const codeRepo = new LocalCodeRepoAdapter(reposDir);
  const tickets = new MockTicketTracker();
  const logs = new MockLogProvider();
  const adminApi = new MockAdminApiClient();
  const storefront = new MockStorefrontGraphqlClient();
  const warehouse = new MockWarehouseClient();
  const rcaStore = new RcaStateStore(path.join(tmp, 'data'));
  const tools = new ToolRegistry({
    memory,
    codeRepo,
    tickets,
    logs,
    adminApi,
    storefront,
    warehouse,
    rcaStore,
  });
  const investigator = new TicketInvestigator(tools);
  const verifier = new IndependentVerifier(tools);
  const pipeline = new AutoRcaPipeline({
    mode,
    tickets,
    memory,
    rcaStore,
    investigator,
    verifier,
    dailySpendCapUsd: 10,
  });
  return { tmp, tickets, rcaStore, pipeline, tools };
}

describe('Two-Pass Auto-RCA Pipeline', () => {
  it('investigates & independently verifies SUP-101 in live mode, posts ack + 2 comments, and stays idempotent', async () => {
    const { tmp, tickets, pipeline } = createFixture('live');
    try {
      const first = await pipeline.processTicket('SUP-101');
      expect(first.action).toBe('completed');
      expect(first.commentsPosted).toBe(true);
      expect(first.rca?.verifierRan).toBe(true);
      expect(first.rca?.verifiedCodeLocations.length).toBeGreaterThan(0);
      expect(first.rca?.confidence).toBe('high');

      // Ack + Support + Engineering = 3 comments
      const posted = tickets.postedComments.get('SUP-101') ?? [];
      expect(posted).toHaveLength(3);
      expect(posted[0]).toContain('picked up this ticket');
      expect(posted[1]).not.toContain('priya.sharma@example.com');
      expect(posted[2]).toContain('✅ re-checked');

      // Second run skips duplicate
      const second = await pipeline.processTicket('SUP-101');
      expect(second.action).toBe('skipped_duplicate');
      expect(tickets.postedComments.get('SUP-101')).toHaveLength(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('routes enhancement tickets without log search and sets Enhancement label', async () => {
    const { tmp, tickets, pipeline } = createFixture('live');
    try {
      const res = await pipeline.processTicket('SUP-103');
      expect(res.action).toBe('completed');
      expect(res.rca?.ticketType).toBe('enhancement');
      expect(res.labelApplied).toBe('Enhancement');
      expect(tickets.labelsApplied.get('SUP-103')).toContain('Enhancement');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('respects pause mode and dry mode', async () => {
    const paused = createFixture('pause');
    const dry = createFixture('dry');
    try {
      const pRes = await paused.pipeline.processTicket('SUP-101');
      expect(pRes.action).toBe('paused');

      const dRes = await dry.pipeline.processTicket('SUP-101');
      expect(dRes.action).toBe('completed');
      expect(dRes.commentsPosted).toBe(false);
      expect(dry.tickets.postedComments.get('SUP-101')).toBeUndefined();
    } finally {
      fs.rmSync(paused.tmp, { recursive: true, force: true });
      fs.rmSync(dry.tmp, { recursive: true, force: true });
    }
  });

  it('asks for missing info rather than guessing on incomplete tickets', async () => {
    const { tmp, pipeline } = createFixture('dry');
    try {
      const res = await pipeline.processTicket('SUP-104');
      expect(res.rca?.status).toBe('needs_info');
      expect(res.rca?.confidence).toBe('low');
      expect(res.rca?.missingInfo.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps draft and marks items unverified when verifier throws', async () => {
    const { tmp, tickets, rcaStore, tools } = createFixture('dry');
    try {
      const memory = new MemoryStore(path.resolve(process.cwd(), 'knowledge'));
      const failingVerifier = {
        async verify(draft: { evidence: Array<Record<string, unknown>> }) {
          return {
            evidence: draft.evidence.map((e) => ({
              ...e,
              status: 'unverified' as const,
              verifierNote: 'not re-checked (simulated failure)',
            })),
            verifierRan: false,
            verifierError: 'simulated failure',
            costUsd: 0,
          };
        },
      } as unknown as IndependentVerifier;

      const pipeline = new AutoRcaPipeline({
        mode: 'dry',
        tickets,
        memory,
        rcaStore,
        investigator: new TicketInvestigator(tools),
        verifier: failingVerifier,
        dailySpendCapUsd: 10,
      });

      const res = await pipeline.processTicket('SUP-101');
      expect(res.action).toBe('completed');
      expect(res.rca?.verifierRan).toBe(false);
      // Code location must be demoted because verifier didn't confirm it
      expect(res.rca?.verifiedCodeLocations).toHaveLength(0);
      expect(res.rca?.suspectedCodeLocations.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
