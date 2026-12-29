import fs from 'node:fs';
import path from 'node:path';
import {
  LlmJsonCompletionPort,
  MemoryFileChange,
  MemoryPullRequestPort,
  TicketTrackerPort,
} from '../domain/ports.js';
import {
  allocateNextRcId,
  appendLessonWithCap,
  createNewRootCauseDoc,
  hasUsefulResolution,
  recordTicketMatchOnDoc,
} from '../domain/rootCauseEntity.js';
import { extractJsonFromText } from '../agent/llm.js';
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

    const match = clusters.find((cl) => [...ticketKeys].some((k) => cl.keys.has(k)));
    if (match) {
      match.tickets.push(ticket);
      for (const k of ticketKeys) match.keys.add(k);
    } else {
      clusters.push({ keys: ticketKeys, tickets: [ticket] });
    }
  }

  return clusters.map((c) => c.tickets);
}

function appendEvalEntry(evalsDir: string, month: string, linesToAppend: string[]): string {
  const filePath = path.join(evalsDir, `${month}.md`);
  const header = `# Monthly RCA Eval Scorecard (${month})\n\n| Date | Ticket | RC ID | Grade | Summary |\n|---|---|---|---|---|\n`;
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').trimEnd() + '\n' : header;
  return existing + linesToAppend.join('\n') + '\n';
}

export class NightlyLearner {
  constructor(
    private readonly options: {
      memory: MemoryStore;
      tickets: TicketTrackerPort;
      rcaStore: RcaStateStore;
      githubWriter: MemoryPullRequestPort;
      llm?: LlmJsonCompletionPort;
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

    if (resolved.length === 0) return summary;

    const workingDocs = new Map<string, RootCauseDoc>();
    for (const d of memory.getAllDocs()) workingDocs.set(d.card.id, structuredClone(d));

    const changedRcIds = new Set<string>();
    const evalLines: string[] = [];
    const needsReview: Ticket[] = [];
    const vocab = memory.getGraph().getFactVocabulary();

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
          recordTicketMatchOnDoc(doc, [ticket.id], dateStr, {
            fixRefs: ticket.linkedPrs,
            errorCodes: facts.errorCodes,
          });
          changedRcIds.add(doc.card.id);
          summary.fastPathUpdates += 1;
          summary.updatedRootCauses.push(doc.card.id);
          continue;
        }
      }
      needsReview.push(ticket);
    }

    for (const cluster of clusterTicketsBySharedFacts(needsReview, memory)) {
      summary.llmReviews += 1;
      const outcome = llm
        ? await this.reviewClusterWithLlm(cluster, memory, rcaStore, llm)
        : this.reviewClusterDeterministic(cluster, memory, rcaStore);

      summary.costUsd = Number((summary.costUsd + outcome.costUsd).toFixed(5));
      this.applyDecision(outcome.decision, dateStr, workingDocs, changedRcIds, evalLines, summary);
    }

    if (changedRcIds.size === 0 && evalLines.length === 0) return summary;

    const filesToWrite = this.buildFileChanges(dateStr, workingDocs, changedRcIds, evalLines);
    const secretFindings = filesToWrite
      .map((file) => ({ file: file.relativePath, scan: scanSecrets(file.content) }))
      .filter((item) => !item.scan.clean)
      .map((item) => `${item.file}: ${item.scan.findings.join(', ')}`);

    if (secretFindings.length > 0) {
      summary.blockedBySecretScan = secretFindings;
      return summary;
    }

    if (this.options.writeLocalKnowledge) {
      for (const file of filesToWrite) {
        const rel = file.relativePath.replace(/^knowledge\//, '');
        const absPath = path.resolve(path.dirname(memory.rootCausesDir), rel);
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

  private applyDecision(
    d: NightlyDecision,
    dateStr: string,
    workingDocs: Map<string, RootCauseDoc>,
    changedRcIds: Set<string>,
    evalLines: string[],
    summary: NightlyRunSummary,
  ): void {
    const { memory, rcaStore } = this.options;

    if (d.action === 'skip') {
      summary.skippedTickets.push(...d.ticketIds);
      return;
    }

    if (d.action === 'update_existing' && d.targetRcId && workingDocs.has(d.targetRcId)) {
      const doc = workingDocs.get(d.targetRcId)!;
      recordTicketMatchOnDoc(doc, d.ticketIds, dateStr);
      if (d.lesson) appendLessonWithCap(doc, d.lesson);
      changedRcIds.add(doc.card.id);
      summary.updatedRootCauses.push(doc.card.id);
      this.recordGrades(d, doc.card.id, dateStr, rcaStore, evalLines, summary);
      return;
    }

    if (d.action === 'create_new' && d.newRootCause) {
      const newId = allocateNextRcId(workingDocs.keys());
      const newDoc = createNewRootCauseDoc({
        id: newId,
        rootCausesDir: memory.rootCausesDir,
        dateStr,
        ticketIds: d.ticketIds,
        lesson: d.lesson,
        spec: d.newRootCause,
      });
      workingDocs.set(newId, newDoc);
      changedRcIds.add(newId);
      summary.newRootCauses.push(newId);
      this.recordGrades(d, newId, dateStr, rcaStore, evalLines, summary);
    }
  }

  private recordGrades(
    d: NightlyDecision,
    rcId: string,
    dateStr: string,
    rcaStore: RcaStateStore,
    evalLines: string[],
    summary: NightlyRunSummary,
  ): void {
    if (!d.grade) return;
    for (const tid of d.ticketIds) {
      if (!rcaStore.getRca(tid)) continue;
      summary.gradedTickets.push({ ticketId: tid, grade: d.grade, rcId });
      const note = maskPii((d.gradeReason ?? d.lesson ?? 'Reviewed').replace(/\|/g, '/'));
      evalLines.push(`| ${dateStr} | ${tid} | ${rcId} | ${d.grade} | ${note} |`);
    }
  }

  private buildFileChanges(
    dateStr: string,
    workingDocs: Map<string, RootCauseDoc>,
    changedRcIds: Set<string>,
    evalLines: string[],
  ): MemoryFileChange[] {
    const files: MemoryFileChange[] = [...changedRcIds].sort().map((rcId) => ({
      relativePath: `knowledge/root-causes/${rcId}.md`,
      content: maskPii(serializeRootCause(workingDocs.get(rcId)!)),
    }));
    files.push({
      relativePath: 'knowledge/INDEX.md',
      content: regenerateIndex([...workingDocs.values()]),
    });
    if (evalLines.length > 0) {
      const month = dateStr.slice(0, 7);
      files.push({
        relativePath: `knowledge/evals/${month}.md`,
        content: appendEvalEntry(this.options.memory.evalsDir, month, evalLines),
      });
    }
    return files;
  }

  private async reviewClusterWithLlm(
    cluster: Ticket[],
    memory: MemoryStore,
    rcaStore: RcaStateStore,
    llm: LlmJsonCompletionPort,
  ): Promise<{ decision: NightlyDecision; costUsd: number }> {
    const compactCluster = cluster.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description.slice(0, 400),
      resolution: t.comments.filter((c) => c.author !== 'auto-rca').map((c) => c.body.slice(0, 300)),
      linkedPrs: t.linkedPrs ?? [],
      priorAutoRca: rcaStore.getRca(t.id)?.rootCause ?? null,
    }));
    const existingRootCauses = memory.getAllDocs().map((d) => ({
      id: d.card.id,
      title: d.card.title,
      error_codes: d.card.error_codes,
    }));

    const res = await llm.runCompactJsonCall(
      NIGHTLY_GRADER_SYSTEM_PROMPT,
      JSON.stringify({ tickets: compactCluster, existingRootCauses }, null, 2),
    );
    return { decision: extractJsonFromText<NightlyDecision>(res.text), costUsd: res.costUsd };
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
    const resolutionText = first.comments.find((c) => c.author !== 'auto-rca')?.body ?? first.description;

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
