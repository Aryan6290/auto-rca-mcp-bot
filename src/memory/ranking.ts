import { RootCauseDoc, SimilarMatch } from '../types/rca.js';
import { Bm25Index } from './bm25.js';

export type CodeStalenessChecker = (codeLocation: string, lastSeen: string) => boolean;

export const RRF_K = 60;
const MAX_SEEN_BOOST = 0.00025;
const SEEN_BOOST_FACTOR = 0.00008;
const RECENCY_BOOST = 0.0001;
const STALE_PENALTY_MULTIPLIER = 0.88;

export function buildRootCauseSearchText(doc: RootCauseDoc): string {
  return [
    doc.card.id,
    doc.card.title,
    doc.card.error_codes.join(' '),
    doc.card.log_signatures.join(' '),
    doc.card.code_locations.join(' '),
    doc.card.services.join(' '),
    doc.card.merchants.join(' '),
    doc.card.tickets.join(' '),
    doc.card.fix.join(' '),
    doc.summary,
    doc.symptoms.join(' '),
    doc.mechanism,
    doc.howToCheck.join(' '),
    doc.workaroundOrFix,
    doc.lessons.join(' '),
  ].join(' ');
}

export function buildRootCauseBm25Index(docs: RootCauseDoc[]): Bm25Index {
  return new Bm25Index(
    docs.map((doc) => ({
      id: doc.card.id,
      text: buildRootCauseSearchText(doc),
    })),
  );
}

export function buildRankMap(entries: Array<[string, number]>): Map<string, number> {
  const sorted = [...entries].sort((a, b) => b[1] - a[1]);
  return new Map(sorted.map(([id], idx) => [id, idx + 1]));
}

export interface FusionRankingParams {
  docsById: Map<string, RootCauseDoc>;
  graphScores: Map<string, number>;
  bm25Scores: Map<string, number>;
  matchedFactsById: Map<string, string[]>;
  mode: SimilarMatch['mode'];
  topK?: number;
  currentYear?: number;
  isCodeStale?: CodeStalenessChecker;
}

/**
 * Single source of truth for Reciprocal Rank Fusion, tie-breaker boosts
 * (scaled below the RRF rank-1 vs rank-2 gap), staleness penalty, and
 * SimilarMatch projection across both in-memory PPR and Neo4j backends.
 */
export function fuseAndRankRootCauses(params: FusionRankingParams): SimilarMatch[] {
  const topK = params.topK ?? 3;
  const currentYear = params.currentYear ?? new Date().getFullYear();

  const graphRankMap = buildRankMap([...params.graphScores.entries()]);
  const bm25RankMap = buildRankMap([...params.bm25Scores.entries()]);
  const candidates = new Set<string>([...graphRankMap.keys(), ...bm25RankMap.keys()]);

  const scored: SimilarMatch[] = [];
  for (const rcId of candidates) {
    const doc = params.docsById.get(rcId);
    if (!doc) continue;

    const gRank = graphRankMap.get(rcId);
    const bRank = bm25RankMap.get(rcId);

    let score = 0;
    if (gRank !== undefined) score += 1 / (RRF_K + gRank);
    if (bRank !== undefined) score += 1 / (RRF_K + bRank);

    // Gentle tie-breakers scaled below (1/(RRF_K+1) - 1/(RRF_K+2)) ≈ 0.000265
    score += Math.min(MAX_SEEN_BOOST, Math.log1p(doc.card.seen) * SEEN_BOOST_FACTOR);

    const lastSeenYear = Number(doc.card.last_seen.slice(0, 4));
    if (Number.isFinite(lastSeenYear) && lastSeenYear >= currentYear) {
      score += RECENCY_BOOST;
    }

    const staleReasons: string[] = [];
    if (params.isCodeStale) {
      for (const loc of doc.card.code_locations) {
        if (params.isCodeStale(loc, doc.card.last_seen)) {
          staleReasons.push(`code changed since ${doc.card.last_seen}: ${loc}`);
        }
      }
    }
    const stale = staleReasons.length > 0;
    if (stale) score *= STALE_PENALTY_MULTIPLIER;

    scored.push({
      id: doc.card.id,
      title: doc.card.title,
      status: doc.card.status,
      score: Number(score.toFixed(6)),
      pprScore: Number((params.graphScores.get(rcId) ?? 0).toFixed(6)),
      bm25Score: Number((params.bm25Scores.get(rcId) ?? 0).toFixed(4)),
      matchedFacts: [...(params.matchedFactsById.get(rcId) ?? [])].sort(),
      summary: doc.summary,
      fix: doc.card.fix,
      howToCheck: doc.howToCheck,
      workaroundOrFix: doc.workaroundOrFix,
      lessons: doc.lessons,
      tickets: doc.card.tickets,
      seen: doc.card.seen,
      lastSeen: doc.card.last_seen,
      stale,
      staleReasons,
      mode: params.mode,
    });
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}
