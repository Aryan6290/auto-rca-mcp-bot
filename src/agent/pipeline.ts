import { TicketTracker } from '../adapters/types.js';
import { AppMode } from '../config/env.js';
import { MemoryStore } from '../memory/store.js';
import { RcaStateStore } from '../state/rcaStore.js';
import {
  ACK_MESSAGE,
  enforceRcaInvariants,
  formatRcaComments,
  hiddenMarkerForTicket,
} from '../tools/formatters.js';
import { FormattedRcaComments, VerifiedRca } from '../types/rca.js';
import { TicketInvestigator } from './investigator.js';
import { BudgetExceededError, RateLimitError } from './llm.js';
import { IndependentVerifier } from './verifier.js';

export interface PipelineRunResult {
  ticketId: string;
  action: 'paused' | 'skipped_duplicate' | 'not_found' | 'completed' | 'retry_scheduled' | 'failed';
  mode: AppMode;
  rca?: VerifiedRca;
  comments?: FormattedRcaComments;
  commentsPosted?: boolean;
  labelApplied?: string;
  reason?: string;
}

export class AutoRcaPipeline {
  constructor(
    private readonly options: {
      mode: AppMode;
      tickets: TicketTracker;
      memory: MemoryStore;
      rcaStore: RcaStateStore;
      investigator: TicketInvestigator;
      verifier: IndependentVerifier;
      dailySpendCapUsd: number;
    },
  ) {}

  async processTicket(ticketId: string, opts: { force?: boolean } = {}): Promise<PipelineRunResult> {
    const { mode, tickets, memory, rcaStore, investigator, verifier } = this.options;

    if (mode === 'pause') {
      return { ticketId, action: 'paused', mode, reason: 'System mode is set to pause' };
    }

    // Idempotency: check both local state store and hidden marker on Linear ticket
    const marker = hiddenMarkerForTicket(ticketId);
    if (!opts.force) {
      if (rcaStore.isProcessed(ticketId) || (await tickets.hasCommentMarker(ticketId, marker))) {
        return {
          ticketId,
          action: 'skipped_duplicate',
          mode,
          reason: 'Ticket already has a completed auto-rca analysis',
        };
      }
      const existingRetry = rcaStore.getRetryRecord(ticketId);
      if (existingRetry?.failedPermanently) {
        return {
          ticketId,
          action: 'failed',
          mode,
          reason: `Ticket failed after ${existingRetry.attempts} attempts; use force=true to re-run`,
        };
      }
    }

    if (rcaStore.getDailySpendUsd() >= this.options.dailySpendCapUsd) {
      return {
        ticketId,
        action: 'failed',
        mode,
        reason: `Daily spend cap ($${this.options.dailySpendCapUsd.toFixed(2)}) reached`,
      };
    }

    const ticket = await tickets.getTicket(ticketId);
    if (!ticket) {
      return { ticketId, action: 'not_found', mode, reason: `Ticket ${ticketId} not found` };
    }

    // Step 1: Post instant acknowledgement ONCE (in live mode, never twice on retry)
    if (mode === 'live' && !rcaStore.hasAckBeenPosted(ticketId)) {
      await tickets.postComment(ticketId, ACK_MESSAGE);
      rcaStore.markAckPosted(ticketId);
    }

    const startTime = Date.now();
    try {
      const knownMerchants = memory.getGraph().getFactVocabulary().merchants;

      // Pass 1: Investigation
      const investigation = await investigator.investigate(ticket, knownMerchants);

      // Pass 2: Independent verification (fresh context)
      const verification = await verifier.verify(investigation.draft);

      const totalCost = investigation.costUsd + verification.costUsd;
      if (totalCost > 0) {
        rcaStore.addSpendUsd(totalCost);
      }

      // Deterministic invariant enforcement (code, not LLM)
      const verifiedRca = enforceRcaInvariants(investigation.draft, verification.evidence, {
        verifierRan: verification.verifierRan,
        verifierError: verification.verifierError,
        costUsd: totalCost,
        durationMs: Date.now() - startTime,
      });

      const comments = formatRcaComments(verifiedRca);
      let commentsPosted = false;
      let labelApplied: string | undefined;

      if (mode === 'live') {
        await tickets.postComment(ticketId, comments.supportComment);
        await tickets.postComment(ticketId, comments.engineeringComment);
        commentsPosted = true;
        if (verifiedRca.recommendedLabel) {
          await tickets.setLabel(ticketId, verifiedRca.recommendedLabel);
          labelApplied = verifiedRca.recommendedLabel;
        }
      }

      rcaStore.saveRca(verifiedRca, mode, commentsPosted);

      return {
        ticketId,
        action: 'completed',
        mode,
        rca: verifiedRca,
        comments,
        commentsPosted,
        labelApplied,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isRetryable = err instanceof RateLimitError || err instanceof BudgetExceededError;
      const retryRecord = rcaStore.recordRetryFailure(ticketId, message, 3);
      return {
        ticketId,
        action: isRetryable && !retryRecord.failedPermanently ? 'retry_scheduled' : 'failed',
        mode,
        reason: message,
      };
    }
  }
}
