import { z } from 'zod';
import { RUNNER_EXTENSION_NAME_RE } from '../../shared/contracts.js';
import type {
  RunnerExtensionPayload,
  RunnerExtensionRecord,
  RunnerExtensionsBundle,
} from '../../shared/contracts.js';
import { RUNNER_EXTENSION_NAME_MAX_LENGTH } from '../../coordinator/queueExtensions.js';
import { RunnerExtensionKindSchema } from './common.js';

export const RunnerExtensionSchema = z.object({
  id: z.string(),
  kind: RunnerExtensionKindSchema,
  name: z.string(),
  description: z.string(),
  content: z.string(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<RunnerExtensionRecord>;

export const RunnerExtensionPayloadSchema = z.object({
  kind: RunnerExtensionKindSchema,
  name: z.string(),
  description: z.string(),
  content: z.string(),
}) satisfies z.ZodType<RunnerExtensionPayload>;

export const RunnerExtensionListResponseSchema = z.object({
  extensions: z.array(RunnerExtensionSchema),
  hash: z.string(),
});

export const RunnerExtensionListQuerySchema = z.object({
  kind: RunnerExtensionKindSchema.optional(),
});

export const RunnerExtensionCreateRequestSchema = z.object({
  kind: RunnerExtensionKindSchema,
  name: z.string().min(1).max(RUNNER_EXTENSION_NAME_MAX_LENGTH).regex(RUNNER_EXTENSION_NAME_RE),
  description: z.string().optional(),
  content: z.string().min(1),
  enabled: z.boolean().optional(),
});

export const RunnerExtensionPatchRequestSchema = z.object({
  kind: RunnerExtensionKindSchema.optional(),
  name: z
    .string()
    .min(1)
    .max(RUNNER_EXTENSION_NAME_MAX_LENGTH)
    .regex(RUNNER_EXTENSION_NAME_RE)
    .optional(),
  description: z.string().optional(),
  content: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
});

export const RunnerExtensionDeleteResponseSchema = z.object({
  success: z.boolean(),
  deleted: z.boolean(),
});

export const RunnerExtensionsBundleSchema = z.object({
  hash: z.string(),
  extensions: z.array(RunnerExtensionPayloadSchema),
}) satisfies z.ZodType<RunnerExtensionsBundle>;
