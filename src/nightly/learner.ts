import fs from 'node:fs';
import path from 'node:path';
import { GitHubWriterClient, MemoryFileChange, TicketTracker } from '../adapters/types.js';
import { AnthropicLlmRunner, extractJsonFromText } from '../agent/llm.js';
import { NIGHTLY_GRADER_SYSTEM_PROMPT } from '../agent/playbook.js';
import { extractFacts } from '../memory/extractor.js';
import { regenerateIndex, serializeRootCause } from '../memory/parser.js';
import { MemoryStore } from '../memory/store.js';
import { maskPii, scanSecrets } from '../security/scrubber.js';
import { RcaStateStore } from '../state/rcaStore.js';
import { NightlyDecision, NightlyGrade, RootCauseDoc, Ticket } from '../types/rca.js';

export interface NightlyRunSummary {
  date: string;
  reviewedTickets: number;
  fastPathUpdates: number;
  llmReviews: number;
  newRootCauses: string[];
  updatedRootCauses: string[];
  gradedTickets: Array<{ ticketId: string; grade: NightlyGrade; rcId: string }>;
  skippedTickets: string[];
  prUrl?: string;
  blockedBySecretScan?: string[];
  costUsd: number;
}

const CLEAR_MATCH_THRESHOLD = 0.025;

function hasUsefulResolution(ticket: Ticket): boolean {
  const combined = [
    ...ticket.comments.filter((c) => c.author !== 'auto-rca').map((c) => c.body),
    ...(ticket.linkedPrs ?? []),
  ]
    .join(' ')
    .trim();
  return combined.length >= 20;
}

function clusterTicketsBySharedFacts(tickets: Ticket[], memory: MemoryStore): Ticket[][] {
  const vocab = memory.getGraph().getFactVocabulary();
  const clusters: Array<{ keys: Set<string>; tickets: Ticket[] }> = [];

  for (const ticket of tickets) {
    const text = `${ticket.title}\n${ticket.description}\n${ticket.comments.map((c) => c.body).join('\n')}\n${(ticket.linkedPrs ?? []).join(' ')}`;
    const facts = extractFacts(text, vocab);
    const ticketKeys = new Set<string>([
      ...facts.errorCodes.map((e) => `err:${e.toLowerCase()}`),
      ...facts.codeSymbols.map((c) => `code:${c.toLowerCase()}`),
      ...facts.fixRefs.map((f) => `fix:${f.toLowerCase()}`),
    ]);

    const match = clusters.find((cl) => {
      for (const k of ticketKeys) {
        if (cl.keys.has(k)) return true;
      }
      return false;
    });

    if (match) {
      match.tickets.push(ticket);
      for (const k of ticketKeys) match.keys.add(k);
    } else {
      clusters.push({ keys: ticketKeys, tickets: [ticket] });
    }
  }

  return clusters.map((c) => c.tickets);
}

function appendEvalEntry(evalsDir: string, month: string, linesToAppend: string[]): { filePath: string; content: string } {
  const filePath = path.join(evalsDir, `${month}.md`);
  const header = `# Monthly RCA Eval Scorecard (${month})\n\n| Date | Ticket | RC ID | Grade | Summary |\n|---|---|---|---|---|\n`;
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').trimEnd() + '\n' : header;
  return { filePath, content: existing + linesToAppend.join('\n') + '\n' };
}

export class NightlyLearner {
  constructor(
    private readonly options: {
      memory: MemoryStore;
      tickets: TicketTracker;
      rcaStore: RcaStateStore;
      githubWriter: GitHubWriterClient;
      llm?: AnthropicLlmRunner;
      writeLocalKnowledge?: boolean;
    },
  ) {}

  async run(sinceIso?: string, dateStr: string = new Date().toISOString().slice(0, 10)): Promise<NightlyRunSummary> {
    const { memory, tickets, rcaStore, githubWriter, llm } = this.options;
    const cutoff = sinceIso ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const resolved = await tickets.listResolvedSince(cutoff);

    const summary: NightlyRunSummary = {
      date: dateStr,
      reviewedTickets: resolved.length,
      fastPathUpdates: 0,
      llmReviews: 0,
      newRootCauses: [],
      updatedRootCauses: [],
      gradedTickets: [],
      skippedTickets: [],
      costUsd: 0,
    };

    if (resolved.length === 0) {
      return summary;
    }

    const workingDocs = new Map<string, RootCauseDoc>();
    for (const d of memory.getAllDocs()) {
      workingDocs.set(d.card.id, structuredClone(d));
    }

    const changedRcIds = new Set<string>();
    const evalLines: string[] = [];
    const needsReview: Ticket[] = [];
    const vocab = memory.getGraph().getFactVocabulary();

    // Pass A: Deterministic fact extraction & free fast-path for clear matches with nothing to grade
    for (const ticket of resolved) {
      if (!hasUsefulResolution(ticket)) {
        summary.skippedTickets.push(ticket.id);
        continue;
      }

      const combinedText = [
        ticket.title,
        ticket.description,
        ...ticket.comments.filter((c) => c.author !== 'auto-rca').map((c) => c.body),
        ...(ticket.linkedPrs ?? []),
      ].join('\n');

      const facts = extractFacts(combinedText, vocab);
      const priorRca = rcaStore.getRca(ticket.id);
      const similar = memory.findSimilar(combinedText, 1).matches[0];

      const isClearMatch =
        similar &&
        similar.score >= CLEAR_MATCH_THRESHOLD &&
        similar.matchedFacts.some((f) => f.startsWith('err:') || f.startsWith('code:') || f.startsWith('log:'));

      if (isClearMatch && !priorRca) {
        const doc = workingDocs.get(similar.id);
        if (doc) {
          if (!doc.card.tickets.includes(ticket.id)) {
            doc.card.tickets.push(ticket.id);
            doc.card.seen += 1;
          }
          doc.card.last_seen = dateStr;
          for (const pr of ticket.linkedPrs ?? []) {
            if (!doc.card.fix.includes(pr)) doc.card.fix.push(pr);
          }
          for (const ec of facts.errorCodes) {
            if (!doc.card.error_codes.includes(ec)) doc.card.error_codes.push(ec);
          }
          changedRcIds.add(doc.card.id);
          summary.fastPathUpdates += 1;
          summary.updatedRootCauses.push(doc.card.id);
          continue;
        }
      }

      needsReview.push(ticket);
    }

    // Pass B: Cluster remaining tickets so multiple tickets sharing a cause produce ONE root-cause entry
    const clusters = clusterTicketsBySharedFacts(needsReview, memory);
    for (const cluster of clusters) {
      summary.llmReviews += 1;
      const decision = llm
        ? await this.reviewClusterWithLlm(cluster, memory, rcaStore, llm)
        : this.reviewClusterDeterministic(cluster, memory, rcaStore);

      summary.costUsd = Number((summary.costUsd + decision.costUsd).toFixed(5));
      const d = decision.decision;

      if (d.action === 'skip') {
        summary.skippedTickets.push(...d.ticketIds);
        continue;
      }

      if (d.action === 'update_existing' && d.targetRcId && workingDocs.has(d.targetRcId)) {
        const doc = workingDocs.get(d.targetRcId)!;
        for (const tid of d.ticketIds) {
          if (!doc.card.tickets.includes(tid)) {
            doc.card.tickets.push(tid);
            doc.card.seen += 1;
          }
        }
        doc.card.last_seen = dateStr;
        if (d.lesson) {
          doc.lessons.push(maskPii(d.lesson.trim()));
          doc.lessons = doc.lessons.slice(-5); // FIFO cap of 5
        }
        changedRcIds.add(doc.card.id);
        summary.updatedRootCauses.push(doc.card.id);

        if (d.grade) {
          for (const tid of d.ticketIds) {
            if (rcaStore.getRca(tid)) {
              summary.gradedTickets.push({ ticketId: tid, grade: d.grade, rcId: doc.card.id });
              evalLines.push(
                `| ${dateStr} | ${tid} | ${doc.card.id} | ${d.grade} | ${maskPii((d.gradeReason ?? d.lesson ?? 'Reviewed').replace(/\|/g, '/'))} |`,
              );
            }
          }
        }
        continue;
      }

      if (d.action === 'create_new' && d.newRootCause) {
        const existingIds = [...workingDocs.keys()];
        const nextNum =
          existingIds.reduce((max, id) => Math.max(max, Number(id.replace('RC-', '')) || 0), 0) + 1;
        const newId = `RC-${String(nextNum).padStart(4, '0')}`;
        const nrc = d.newRootCause;
        const newDoc: RootCauseDoc = {
          card: {
            id: newId,
            title: maskPii(nrc.title),
            status: nrc.status,
            error_codes: nrc.error_codes,
            log_signatures: nrc.log_signatures,
            code_locations: nrc.code_locations,
            services: nrc.services,
            merchants: nrc.merchants,
            tickets: d.ticketIds,
            fix: nrc.fix,
            seen: d.ticketIds.length,
            last_seen: dateStr,
          },
          filePath: path.join(memory.rootCausesDir, `${newId}.md`),
          summary: maskPii(nrc.summary),
          symptoms: nrc.symptoms.map(maskPii).slice(0, 4),
          mechanism: maskPii(nrc.mechanism),
          howToCheck: nrc.howToCheck.map(maskPii).slice(0, 4),
          workaroundOrFix: maskPii(nrc.workaroundOrFix),
          lessons: d.lesson ? [maskPii(d.lesson)] : [],
        };
        workingDocs.set(newId, newDoc);
        changedRcIds.add(newId);
        summary.newRootCauses.push(newId);

        if (d.grade) {
          for (const tid of d.ticketIds) {
            if (rcaStore.getRca(tid)) {
              summary.gradedTickets.push({ ticketId: tid, grade: d.grade, rcId: newId });
              evalLines.push(
                `| ${dateStr} | ${tid} | ${newId} | ${d.grade} | ${maskPii((d.gradeReason ?? 'New root cause discovered').replace(/\|/g, '/'))} |`,
              );
            }
          }
        }
      }
    }

    // Quiet night: no changes, no PR
    if (changedRcIds.size === 0 && evalLines.length === 0) {
      return summary;
    }

    // Build proposed file changes and run secret scan before writing or opening PR
    const filesToWrite: MemoryFileChange[] = [];
    for (const rcId of [...changedRcIds].sort()) {
      const doc = workingDocs.get(rcId)!;
      const content = maskPii(serializeRootCause(doc));
      filesToWrite.push({
        relativePath: `knowledge/root-causes/${rcId}.md`,
        content,
      });
    }

    filesToWrite.push({
      relativePath: 'knowledge/INDEX.md',
      content: regenerateIndex([...workingDocs.values()]),
    });

    if (evalLines.length > 0) {
      const month = dateStr.slice(0, 7);
      const evalUpdate = appendEvalEntry(memory.evalsDir, month, evalLines);
      filesToWrite.push({
        relativePath: `knowledge/evals/${month}.md`,
        content: evalUpdate.content,
      });
    }

    // Refuse any update containing detected secrets
    const secretFindings: string[] = [];
    for (const file of filesToWrite) {
      const scan = scanSecrets(file.content);
      if (!scan.clean) {
        secretFindings.push(`${file.relativePath}: ${scan.findings.join(', ')}`);
      }
    }
    if (secretFindings.length > 0) {
      summary.blockedBySecretScan = secretFindings;
      return summary;
    }

    // Optionally persist locally when running in local/demo mode
    if (this.options.writeLocalKnowledge) {
      for (const file of filesToWrite) {
        const relInsideKnowledge = file.relativePath.replace(/^knowledge\//, '');
        const absPath = path.resolve(path.dirname(memory.rootCausesDir), relInsideKnowledge);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, file.content, 'utf8');
      }
      memory.reload();
    }

    const pr = await githubWriter.createMemoryPullRequest({
      branchName: `memory/${dateStr}`,
      title: `chore(memory): nightly learning update (${dateStr})`,
      body: [
        `Nightly auto-rca memory update for ${dateStr}.`,
        `- Tickets reviewed: ${summary.reviewedTickets}`,
        `- Fast-path updates: ${summary.fastPathUpdates}`,
        `- New root causes: ${summary.newRootCauses.join(', ') || 'none'}`,
        `- Updated root causes: ${summary.updatedRootCauses.join(', ') || 'none'}`,
        `- Graded RCAs: ${summary.gradedTickets.length}`,
      ].join('\n'),
      files: filesToWrite,
    });
    summary.prUrl = pr.prUrl;
    return summary;
  }

  private async reviewClusterWithLlm(
    cluster: Ticket[],
    memory: MemoryStore,
    rcaStore: RcaStateStore,
    llm: AnthropicLlmRunner,
  ): Promise<{ decision: NightlyDecision; costUsd: number }> {
    const compactCluster = cluster.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description.slice(0, 400),
      resolution: t.comments
        .filter((c) => c.author !== 'auto-rca')
        .map((c) => c.body.slice(0, 300)),
      linkedPrs: t.linkedPrs ?? [],
      priorAutoRca: rcaStore.getRca(t.id)?.rootCause ?? null,
    }));
    const existingList = memory.getAllDocs().map((d) => ({
      id: d.card.id,
      title: d.card.title,
      error_codes: d.card.error_codes,
    }));

    const res = await llm.runCompactJsonCall(
      NIGHTLY_GRADER_SYSTEM_PROMPT,
      JSON.stringify({ tickets: compactCluster, existingRootCauses: existingList }, null, 2),
    );
    const decision = extractJsonFromText<NightlyDecision>(res.text);
    return { decision, costUsd: res.costUsd };
  }

  private reviewClusterDeterministic(
    cluster: Ticket[],
    memory: MemoryStore,
    rcaStore: RcaStateStore,
  ): { decision: NightlyDecision; costUsd: number } {
    const combinedText = cluster
      .map((t) => `${t.title}\n${t.description}\n${t.comments.map((c) => c.body).join('\n')}`)
      .join('\n');
    const vocab = memory.getGraph().getFactVocabulary();
    const facts = extractFacts(combinedText, vocab);
    const topMatch = memory.findSimilar(combinedText, 1).matches[0];
    const priorRcaTicket = cluster.find((t) => Boolean(rcaStore.getRca(t.id)));
    const priorRca = priorRcaTicket ? rcaStore.getRca(priorRcaTicket.id) : undefined;

    if (topMatch && topMatch.matchedFacts.some((f) => f.startsWith('err:') || f.startsWith('code:'))) {
      let grade: NightlyGrade | undefined;
      let gradeReason: string | undefined;
      let lesson: string | undefined;
      if (priorRca) {
        const matched = priorRca.rootCause.includes(topMatch.id);
        grade = matched ? 'match' : 'partial';
        gradeReason = matched
          ? `Prior RCA matched ${topMatch.id}`
          : `Prior RCA pointed elsewhere; actual resolution matched ${topMatch.id}`;
        if (!matched) {
          lesson = `Check ${topMatch.id} signals (${topMatch.matchedFacts.join(', ')}) before concluding.`;
        }
      }
      return {
        costUsd: 0,
        decision: {
          ticketIds: cluster.map((t) => t.id),
          action: 'update_existing',
          targetRcId: topMatch.id,
          grade,
          gradeReason,
          lesson,
        },
      };
    }

    const first = cluster[0];
    const resolutionText =
      first.comments.find((c) => c.author !== 'auto-rca')?.body ?? first.description;

    return {
      costUsd: 0,
      decision: {
        ticketIds: cluster.map((t) => t.id),
        action: 'create_new',
        grade: priorRca ? 'miss' : undefined,
        gradeReason: priorRca ? 'New root cause not previously in memory' : undefined,
        lesson: priorRca ? `Watch for ${facts.errorCodes.join(', ') || first.title}` : undefined,
        newRootCause: {
          title: first.title,
          status: (first.linkedPrs?.length ?? 0) > 0 ? 'fixed' : 'open',
          summary: resolutionText.slice(0, 260),
          symptoms: [first.title],
          mechanism: resolutionText.slice(0, 320),
          howToCheck: [
            facts.errorCodes.length > 0
              ? `Search logs for ${facts.errorCodes.join(', ')}.`
              : 'Review service logs around the incident time.',
          ],
          workaroundOrFix:
            (first.linkedPrs?.length ?? 0) > 0
              ? `Resolved in ${first.linkedPrs!.join(', ')}.`
              : resolutionText.slice(0, 200),
          error_codes: facts.errorCodes,
          log_signatures: facts.logSignatures,
          code_locations: facts.codeSymbols.slice(0, 3),
          services: facts.services.length > 0 ? facts.services : ['checkout-api'],
          merchants: first.merchantHint ? [first.merchantHint] : facts.merchants,
          fix: cluster.flatMap((t) => t.linkedPrs ?? []),
        },
      },
    };
  }
}
