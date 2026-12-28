import { z } from 'zod';
import {
  ROUTINE_AUDIT_CATEGORY_VALUES,
  ROUTINE_AUDIT_SEVERITY_VALUES,
} from '../../shared/contracts.js';
import {
  CascadeHopSchema,
  PrPolicySchema,
  ReasoningEffortSchema,
  RoutineEligibilityStateSchema,
  RoutinePrModeSchema,
  RoutineRepoStrategySchema,
  RoutineTriggerModeSchema,
  SuccessSchema,
} from './common.js';
import { CascadeHopRequestSchema, DispatchResultSchema } from './backlog.js';

export const RoutineEligibilityStatusSchema = z.object({
  state: RoutineEligibilityStateSchema,
  label: z.string(),
  detail: z.string(),
});

export const RoutineTaskSchema = z.object({
  id: z.string(),
  taskNumber: z.number(),
  title: z.string(),
  prompt: z.string(),
  /** Still mirrors `repositoryIds[0]` so a single-repo client reads the target it always has. */
  repositoryId: z.string(),
  repositoryIds: z.array(z.string()),
  repoStrategy: RoutineRepoStrategySchema,
  repoCursor: z.number(),
  cascade: z.array(CascadeHopSchema),
  autoCreatePr: z.boolean(),
  prPolicy: PrPolicySchema.optional(),
  prMode: RoutinePrModeSchema,
  enabled: z.boolean(),
  sortOrder: z.number(),
  triggerBeforeResetHours: z.number().nullable(),
  triggerMode: RoutineTriggerModeSchema,
  minHeadroomPercent: z.number().nullable(),
  lastTriggeredResetTime: z.string().optional(),
  lastTriggeredCycles: z.record(z.string(), z.string()),
  lastTaskId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  eligibility: RoutineEligibilityStatusSchema.optional(),
});

export const RoutineListResponseSchema = z.array(RoutineTaskSchema);

export const RoutineCreateRequestSchema = z.object({
  title: z.string(),
  prompt: z.string(),
  /** Legacy single target; `repositoryIds` supersedes it when both are sent. */
  repositoryId: z.string().optional(),
  repositoryIds: z.array(z.string()).optional(),
  repoStrategy: RoutineRepoStrategySchema.optional(),
  cascade: z.array(CascadeHopRequestSchema).optional(),
  autoCreatePr: z.boolean().optional(),
  /** `null` clears the routine's policy and leaves the run to the configured default. */
  prPolicy: PrPolicySchema.nullable().optional(),
  prMode: RoutinePrModeSchema.optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().optional(),
  triggerBeforeResetHours: z.number().nullable().optional(),
  triggerMode: RoutineTriggerModeSchema.optional(),
  minHeadroomPercent: z.number().nullable().optional(),
});

export const RoutinePatchRequestSchema = z.object({
  title: z.string().optional(),
  prompt: z.string().optional(),
  repositoryId: z.string().optional(),
  repositoryIds: z.array(z.string()).optional(),
  repoStrategy: RoutineRepoStrategySchema.optional(),
  cascade: z.array(CascadeHopRequestSchema).optional(),
  autoCreatePr: z.boolean().optional(),
  prPolicy: PrPolicySchema.nullable().optional(),
  prMode: RoutinePrModeSchema.optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().optional(),
  triggerBeforeResetHours: z.number().nullable().optional(),
  triggerMode: RoutineTriggerModeSchema.optional(),
  minHeadroomPercent: z.number().nullable().optional(),
});

export const RoutineDeleteResponseSchema = z.object({
  ...SuccessSchema.shape,
  deleted: z.boolean(),
});

export { DispatchResultSchema as RoutineTriggerResponseSchema };

export const RoutineAuditRoutineStatsSchema = z.object({
  routineId: z.string(),
  title: z.string(),
  enabled: z.boolean(),
  runs: z.number(),
  noOpPercent: z.number(),
  failPercent: z.number(),
  prsOpened: z.number(),
  prsMerged: z.number(),
  prsClosed: z.number(),
  avgDurationMs: z.number(),
  avgTokens: z.number(),
});

export const RoutineAuditRepoOverlapSchema = z.object({
  repositoryId: z.string(),
  routineIds: z.array(z.string()),
});

export const RoutineAuditStatsSchema = z.object({
  generatedAt: z.string(),
  routines: z.array(RoutineAuditRoutineStatsSchema),
  repoOverlap: z.array(RoutineAuditRepoOverlapSchema),
});

export const RoutineAuditRoutinePatchSchema = z.object({
  title: z.string().optional(),
  prompt: z.string().optional(),
  repositoryIds: z.array(z.string()).optional(),
  repoStrategy: RoutineRepoStrategySchema.optional(),
  cascade: z.array(CascadeHopSchema).optional(),
  prMode: RoutinePrModeSchema.optional(),
  prPolicy: PrPolicySchema.nullable().optional(),
  enabled: z.boolean().optional(),
  triggerMode: RoutineTriggerModeSchema.optional(),
  triggerBeforeResetHours: z.number().nullable().optional(),
  minHeadroomPercent: z.number().nullable().optional(),
});

export const RoutineAuditActionSchema = z.union([
  z.object({
    type: z.literal('update_routine'),
    routineId: z.string(),
    patch: RoutineAuditRoutinePatchSchema,
  }),
  z.object({
    type: z.literal('disable_routine'),
    routineId: z.string(),
  }),
  z.object({
    type: z.literal('merge_routines'),
    targetRoutineId: z.string(),
    absorbedRoutineIds: z.array(z.string()),
    patch: RoutineAuditRoutinePatchSchema.optional(),
  }),
]);

export const RoutineAuditFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(ROUTINE_AUDIT_SEVERITY_VALUES),
  category: z.enum(ROUTINE_AUDIT_CATEGORY_VALUES),
  title: z.string(),
  detail: z.string(),
  routineIds: z.array(z.string()),
  evidence: z.string(),
  action: RoutineAuditActionSchema.optional(),
});

export const RoutineAuditReportSchema = z.object({
  generatedAt: z.string(),
  model: z.string(),
  effort: ReasoningEffortSchema,
  routinesHash: z.string(),
  summary: z.string(),
  findings: z.array(RoutineAuditFindingSchema),
});

export const RoutineAuditResponseSchema = z.object({
  stats: RoutineAuditStatsSchema,
  report: RoutineAuditReportSchema.nullable(),
  stale: z.boolean(),
  inFlight: z.boolean(),
});

export const RoutineAuditRequestSchema = z.object({
  model: z.string().optional(),
  effort: ReasoningEffortSchema.optional(),
});

export const RoutineAuditApplyRequestSchema = z.object({
  action: RoutineAuditActionSchema,
});

export const RoutineAuditApplyResponseSchema = z.object({
  success: z.boolean(),
  updated: z.array(RoutineTaskSchema),
});
