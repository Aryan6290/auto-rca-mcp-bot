import { z } from 'zod';
import {
  EvidenceItemSchema,
  PlainAnswerInputSchema,
  RcaDraftSchema,
} from '../../types/rca.js';
import {
  enforceRcaInvariants,
  formatPlainAnswer,
  formatRcaComments,
} from '../formatters.js';
import { ToolDefinition } from '../types.js';

export function createFormattingTools(): ToolDefinition[] {
  return [
    {
      name: 'format_rca',
      description: 'Apply deterministic guardrails and render dual Support + Engineering ticket comments.',
      schema: z.object({
        draft: RcaDraftSchema,
        verifiedEvidence: z.array(EvidenceItemSchema).optional(),
        verifierRan: z.boolean().default(false),
      }),
      handler: async (input) => {
        const draft = RcaDraftSchema.parse(input.draft);
        const evidence =
          (input.verifiedEvidence as z.infer<typeof EvidenceItemSchema>[] | undefined) ?? draft.evidence;
        const verified = enforceRcaInvariants(draft, evidence, {
          verifierRan: Boolean(input.verifierRan),
        });
        return { verifiedRca: verified, comments: formatRcaComments(verified) };
      },
    },
    {
      name: 'format_answer',
      description: 'Format a plain-language 5-part answer for non-technical /query mode, stripping all technical details.',
      schema: PlainAnswerInputSchema,
      handler: async (input) => {
        const parsed = PlainAnswerInputSchema.parse(input);
        return { formattedAnswer: formatPlainAnswer(parsed) };
      },
    },
  ];
}
