import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DryRunGitHubMemoryWriter, MockTicketTracker } from '../src/adapters/mock.js';
import { MemoryStore } from '../src/memory/store.js';
import { NightlyLearner } from '../src/nightly/learner.js';
import { RcaStateStore } from '../src/state/rcaStore.js';
import { Ticket } from '../src/types/rca.js';

function copyKnowledge(targetDir: string): void {
  fs.cpSync(path.resolve(process.cwd(), 'knowledge'), targetDir, { recursive: true });
}

describe('Nightly Learning Loop', () => {
  it('takes deterministic fast path for clear matches and creates new RC for novel causes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-nightly-'));
    try {
      const kDir = path.join(tmp, 'knowledge');
      copyKnowledge(kDir);
      const memory = new MemoryStore(kDir);
      const tickets = new MockTicketTracker();
      const rcaStore = new RcaStateStore(path.join(tmp, 'data'));
      const writer = new DryRunGitHubMemoryWriter();

      const learner = new NightlyLearner({
        memory,
        tickets,
        rcaStore,
        githubWriter: writer,
        writeLocalKnowledge: false,
      });

      const summary = await learner.run(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), '2026-12-22');
      expect(summary.reviewedTickets).toBeGreaterThanOrEqual(3);
      expect(summary.fastPathUpdates).toBeGreaterThanOrEqual(1);
      expect(summary.newRootCauses.length).toBeGreaterThanOrEqual(1);
      expect(summary.prUrl).toContain('memory/2026-12-22');
      expect(writer.openedPrs).toHaveLength(1);
      expect(writer.openedPrs[0]?.files.every((f) => f.relativePath.startsWith('knowledge/'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('produces no PR on a quiet night', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-quiet-'));
    try {
      const kDir = path.join(tmp, 'knowledge');
      copyKnowledge(kDir);
      const writer = new DryRunGitHubMemoryWriter();
      const learner = new NightlyLearner({
        memory: new MemoryStore(kDir),
        tickets: new MockTicketTracker([]),
        rcaStore: new RcaStateStore(path.join(tmp, 'data')),
        githubWriter: writer,
      });

      const summary = await learner.run();
      expect(summary.reviewedTickets).toBe(0);
      expect(summary.prUrl).toBeUndefined();
      expect(writer.openedPrs).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks memory PR when a secret is detected in a ticket resolution', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rca-secret-'));
    try {
      const kDir = path.join(tmp, 'knowledge');
      copyKnowledge(kDir);
      const now = new Date().toISOString();
      const leakyTicket: Ticket = {
        id: 'SUP-999',
        title: 'Novel issue LEAK_CHECK_ERROR in TokenService',
        description: 'Debug details attached',
        state: 'Done',
        labels: [],
        comments: [
          {
            id: 'c1',
            author: 'eng',
            body: 'Resolved by rotating secret key sk-ant-1234567890abcdefghij inside TokenService.',
            createdAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        resolvedAt: now,
      };
      const writer = new DryRunGitHubMemoryWriter();
      const learner = new NightlyLearner({
        memory: new MemoryStore(kDir),
        tickets: new MockTicketTracker([leakyTicket]),
        rcaStore: new RcaStateStore(path.join(tmp, 'data')),
        githubWriter: writer,
      });

      const summary = await learner.run();
      expect(summary.blockedBySecretScan?.length).toBeGreaterThan(0);
      expect(summary.prUrl).toBeUndefined();
      expect(writer.openedPrs).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
