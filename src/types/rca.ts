import { z } from 'zod';

export const TicketTypeSchema = z.enum(['bug', 'enhancement', 'config']);
export type TicketType = z.infer<typeof TicketTypeSchema>;

export const RcaStatusSchema = z.enum([
  'confirmed',
  'likely',
  'cannot_verify',
  'needs_info',
  'enhancement',
]);
export type RcaStatus = z.infer<typeof RcaStatusSchema>;

export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type Confidence = z.infer<typeof ConfidenceSchema>;

export const EvidenceStatusSchema = z.enum(['verified', 'contradicted', 'unverified']);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const EvidenceSourceTypeSchema = z.enum([
  'log',
  'code',
  'settings',
  'warehouse',
  'storefront',
  'ticket',
  'memory',
]);
export type EvidenceSourceType = z.infer<typeof EvidenceSourceTypeSchema>;

export const NightlyGradeSchema = z.enum(['match', 'partial', 'miss']);
export type NightlyGrade = z.infer<typeof NightlyGradeSchema>;

export interface TicketComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface Ticket {
  id: string;
  title: string;
  description: string;
  state: string;
  labels: string[];
  comments: TicketComment[];
  attachments?: Array<{ url: string; mimeType: string; name?: string }>;
  linkedPrs?: string[];
  merchantHint?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export const RootCauseStatusSchema = z.enum(['fixed', 'open', 'config', 'by_design']);
export type RootCauseStatus = z.infer<typeof RootCauseStatusSchema>;

export const RootCauseFactCardSchema = z.object({
  id: z.string().regex(/^RC-\d{4}$/),
  title: z.string().min(1),
  status: RootCauseStatusSchema,
  error_codes: z.array(z.string()).default([]),
  log_signatures: z.array(z.string()).default([]),
  code_locations: z.array(z.string()).default([]),
  services: z.array(z.string()).default([]),
  merchants: z.array(z.string()).default([]),
  tickets: z.array(z.string()).default([]),
  fix: z.array(z.string()).default([]),
  seen: z.number().int().min(1).default(1),
  last_seen: z.string(),
});
export type RootCauseFactCard = z.infer<typeof RootCauseFactCardSchema>;

export interface RootCauseDoc {
  card: RootCauseFactCard;
  filePath: string;
  summary: string;
  symptoms: string[];
  mechanism: string;
  howToCheck: string[];
  workaroundOrFix: string;
  lessons: string[];
}

export interface ExtractedFacts {
  errorCodes: string[];
  codeSymbols: string[];
  ticketIds: string[];
  merchants: string[];
  services: string[];
  logSignatures: string[];
  fixRefs: string[];
}

export interface SimilarMatch {
  id: string;
  title: string;
  status: RootCauseStatus;
  score: number;
  pprScore: number;
  bm25Score: number;
  matchedFacts: string[];
  summary: string;
  fix: string[];
  howToCheck: string[];
  workaroundOrFix: string;
  lessons: string[];
  tickets: string[];
  seen: number;
  lastSeen: string;
  stale: boolean;
  staleReasons: string[];
  mode: 'graph+bm25' | 'neo4j+bm25' | 'bm25_fallback';
}

export const CodeLocationRefSchema = z.object({
  repo: z.string(),
  version: z.enum(['latest', 'stable']).default('stable'),
  filePath: z.string(),
  line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  symbol: z.string().optional(),
});
export type CodeLocationRef = z.infer<typeof CodeLocationRefSchema>;

export const EvidenceItemSchema = z.object({
  id: z.string(),
  claim: z.string(),
  sourceType: EvidenceSourceTypeSchema,
  sourceRef: z.string(),
  excerpt: z.string(),
  status: EvidenceStatusSchema.default('unverified'),
  verifierNote: z.string().optional(),
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const WorkaroundSchema = z.object({
  steps: z.string(),
  risk: z.string(),
  undo: z.string(),
});
export type Workaround = z.infer<typeof WorkaroundSchema>;

export const RcaDraftSchema = z.object({
  ticketId: z.string(),
  ticketType: TicketTypeSchema,
  status: RcaStatusSchema,
  confidence: ConfidenceSchema,
  tldr: z.string(),
  rootCause: z.string(),
  service: z.string().optional(),
  version: z.enum(['latest', 'stable', 'unknown']).default('unknown'),
  codeLocations: z.array(CodeLocationRefSchema).default([]),
  conflictingRules: z.array(z.string()).default([]),
  evidence: z.array(EvidenceItemSchema).default([]),
  nextSteps: z.array(z.string()).default([]),
  workaround: WorkaroundSchema.optional(),
  missingInfo: z.array(z.string()).default([]),
  similarTickets: z.array(z.string()).default([]),
  unverifiedIdeas: z.array(z.string()).default([]),
  inaccessibleSources: z.array(z.string()).default([]),
  manualChecks: z.array(z.string()).default([]),
  recommendedLabel: z.string().optional(),
  suggestedChangeArea: z.string().optional(),
});
export type RcaDraft = z.infer<typeof RcaDraftSchema>;

export interface VerifiedRca extends RcaDraft {
  verifiedCodeLocations: CodeLocationRef[];
  suspectedCodeLocations: CodeLocationRef[];
  verifiedAt: string;
  verifierRan: boolean;
  verifierError?: string;
  costUsd: number;
  durationMs: number;
}

export const PlainAnswerInputSchema = z.object({
  answer: z.string(),
  why: z.string(),
  whatToDoNow: z.string(),
  howSureWeAre: z.string(),
  infoNeeded: z.string().default('None'),
});
export type PlainAnswer = z.infer<typeof PlainAnswerInputSchema>;

export interface FormattedRcaComments {
  supportComment: string;
  engineeringComment: string;
}

export interface NightlyDecision {
  ticketIds: string[];
  action: 'update_existing' | 'create_new' | 'skip';
  targetRcId?: string;
  grade?: NightlyGrade;
  gradeReason?: string;
  lesson?: string;
  newRootCause?: {
    title: string;
    status: RootCauseStatus;
    summary: string;
    symptoms: string[];
    mechanism: string;
    howToCheck: string[];
    workaroundOrFix: string;
    error_codes: string[];
    log_signatures: string[];
    code_locations: string[];
    services: string[];
    merchants: string[];
    fix: string[];
  };
  skipReason?: string;
}
