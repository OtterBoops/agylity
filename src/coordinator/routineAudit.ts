import { createHash } from 'node:crypto';
import os from 'node:os';
import { z } from 'zod';
import {
  PR_POLICY_VALUES,
  ROUTINE_AUDIT_CATEGORY_VALUES,
  ROUTINE_AUDIT_SEVERITY_VALUES,
  ROUTINE_PR_MODE_VALUES,
  ROUTINE_REPO_STRATEGY_VALUES,
  ROUTINE_TRIGGER_MODE_VALUES,
  type RoutineAuditAction,
  type RoutineAuditApplyResult,
  type RoutineAuditFinding,
  type RoutineAuditReport,
  type RoutineAuditRepoOverlap,
  type RoutineAuditResponse,
  type RoutineAuditRoutinePatch,
  type RoutineAuditRoutineStats,
  type RoutineAuditStats,
  type RoutineTaskRecord,
  type RunnerExtensionPayload,
  type TaskStatus,
  type TrackedPrRecord,
} from '../shared/contracts.js';
import { ALL_EFFORTS, modelSupportsEffort, type ReasoningEffort } from '../shared/models.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
import { toPercentFloor } from '../shared/percent.js';
import { extractCliJsonPayload } from '../sentry/errors.js';
import { defaultExecFileAsync, type ExecFileAsyncFn } from '../sentry/discovery.js';
import { logger as rootLogger, type Logger } from '../logs/logger.js';
import { computeRunnerExtensionsHash } from './queueExtensions.js';
import type { RoutineAuditRunRow, TaskQueue } from './queue.js';

export const ROUTINE_AUDIT_REPORT_KEY = 'routineAuditReport';
export const ROUTINE_AUDIT_HASH_KEY = 'routineAuditHash';

const ROUTINE_AUDIT_TIMEOUT_MS = 120_000;
const ROUTINE_AUDIT_MAX_BUFFER = 4 * 1024 * 1024;
const TERMINAL_ROUTINE_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'completed',
  'no_changes',
  'failed',
  'aborted',
]);

export class RoutineAuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutineAuditError';
  }
}

export class RoutineAuditApplyError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 = 400
  ) {
    super(message);
    this.name = 'RoutineAuditApplyError';
  }
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const percentOf = (part: number, total: number): number =>
  total > 0 ? toPercentFloor(part / total) : 0;

export const computeRoutineAuditStats = (input: {
  routines: readonly RoutineTaskRecord[];
  runs: readonly RoutineAuditRunRow[];
  prs: readonly TrackedPrRecord[];
  nowMs?: number;
}): RoutineAuditStats => {
  const { routines, runs, prs, nowMs = Date.now() } = input;

  const runsByOrigin = new Map<string, RoutineAuditRunRow[]>();
  for (const run of runs) {
    if (!run.originId) continue;
    const bucket = runsByOrigin.get(run.originId);
    if (bucket) bucket.push(run);
    else runsByOrigin.set(run.originId, [run]);
  }
  const prsByOrigin = new Map<string, TrackedPrRecord[]>();
  for (const pr of prs) {
    if (!pr.originId) continue;
    const bucket = prsByOrigin.get(pr.originId);
    if (bucket) bucket.push(pr);
    else prsByOrigin.set(pr.originId, [pr]);
  }

  const routineStats = routines.map((routine): RoutineAuditRoutineStats => {
    const routineRuns = runsByOrigin.get(routine.id) ?? [];
    const terminal = routineRuns.filter((run) => TERMINAL_ROUTINE_STATUSES.has(run.status));
    const noOps = terminal.filter((run) => run.status === 'no_changes').length;
    const failures = terminal.filter((run) => run.status === 'failed').length;
    const durations = routineRuns
      .map((run) => run.durationMs)
      .filter((ms) => Number.isFinite(ms) && ms > 0);
    const tokens = routineRuns
      .map((run) => run.totalTokens)
      .filter(
        (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
      );
    const routinePrs = prsByOrigin.get(routine.id) ?? [];
    const openedPrUrls = new Set<string>();
    for (const pr of routinePrs) {
      if (pr.prUrl) openedPrUrls.add(pr.prUrl);
    }
    for (const run of routineRuns) {
      const url = run.prUrl?.trim();
      if (url) openedPrUrls.add(url);
    }
    const prsOpened = Math.max(routinePrs.length, openedPrUrls.size);

    return {
      routineId: routine.id,
      title: routine.title || `Routine #${routine.taskNumber}`,
      enabled: routine.enabled,
      runs: routineRuns.length,
      noOpPercent: percentOf(noOps, terminal.length),
      failPercent: percentOf(failures, terminal.length),
      prsOpened,
      prsMerged: routinePrs.filter((pr) => pr.state === 'merged').length,
      prsClosed: routinePrs.filter((pr) => pr.state === 'closed').length,
      avgDurationMs:
        durations.length > 0
          ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
          : 0,
      avgTokens:
        tokens.length > 0
          ? Math.round(tokens.reduce((sum, value) => sum + value, 0) / tokens.length)
          : 0,
    };
  });

  const repoOwners = new Map<string, Set<string>>();
  for (const routine of routines) {
    if (!routine.enabled) continue;
    const targets =
      routine.repositoryIds.length > 0 ? routine.repositoryIds : [routine.repositoryId];
    for (const repositoryId of new Set(targets.filter((id) => id.trim() !== ''))) {
      const owners = repoOwners.get(repositoryId) ?? new Set<string>();
      owners.add(routine.id);
      repoOwners.set(repositoryId, owners);
    }
  }

  const repoOverlap: RoutineAuditRepoOverlap[] = [...repoOwners.entries()]
    .filter(([, owners]) => owners.size > 1)
    .map(([repositoryId, owners]) => ({
      repositoryId,
      routineIds: [...owners].sort(compareIds),
    }))
    .sort(
      (left, right) =>
        right.routineIds.length - left.routineIds.length ||
        compareIds(left.repositoryId, right.repositoryId)
    );

  return { generatedAt: new Date(nowMs).toISOString(), routines: routineStats, repoOverlap };
};

export const computeRoutinesAuditHash = (
  routines: readonly RoutineTaskRecord[],
  extensions: readonly RunnerExtensionPayload[]
): string => {
  const canonicalRoutines = routines
    .map((routine) => ({
      id: routine.id,
      taskNumber: routine.taskNumber,
      title: routine.title,
      prompt: routine.prompt,
      repositoryId: routine.repositoryId,
      repositoryIds: routine.repositoryIds,
      repoStrategy: routine.repoStrategy,
      cascade: routine.cascade.map((hop) => ({ model: hop.model, effort: hop.effort })),
      autoCreatePr: routine.autoCreatePr,
      prPolicy: routine.prPolicy ?? null,
      prMode: routine.prMode,
      enabled: routine.enabled,
      triggerBeforeResetHours: routine.triggerBeforeResetHours,
      triggerMode: routine.triggerMode,
      minHeadroomPercent: routine.minHeadroomPercent,
    }))
    .sort((left, right) => compareIds(left.id, right.id));

  const payload = {
    routines: canonicalRoutines,
    extensionsHash: computeRunnerExtensionsHash(extensions),
  };
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
};

export interface RoutineAuditSources {
  routines: RoutineTaskRecord[];
  runs: RoutineAuditRunRow[];
  prs: TrackedPrRecord[];
  extensions: RunnerExtensionPayload[];
}

export const collectRoutineAuditSources = (queue: TaskQueue): RoutineAuditSources => ({
  routines: queue.listRoutineTasks(),
  runs: queue.listRoutineAuditRuns(),
  prs: queue.listTrackedPrs({ limit: 500 }).filter((pr) => pr.originTier === 'routine'),
  extensions: queue
    .listRunnerExtensions({ enabledOnly: true })
    .map(({ kind, name, description, content }) => ({ kind, name, description, content })),
});

export const readRoutineAuditReport = (queue: TaskQueue): RoutineAuditReport | null => {
  const raw = queue.getRuntimeValue(ROUTINE_AUDIT_REPORT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RoutineAuditReport>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) return null;
    return parsed as RoutineAuditReport;
  } catch {
    return null;
  }
};

export const writeRoutineAuditReport = (queue: TaskQueue, report: RoutineAuditReport): void => {
  queue.setRuntimeValue(ROUTINE_AUDIT_REPORT_KEY, JSON.stringify(report));
  queue.setRuntimeValue(ROUTINE_AUDIT_HASH_KEY, report.routinesHash);
};

export const clearRoutineAuditReport = (queue: TaskQueue): void => {
  queue.setRuntimeValue(ROUTINE_AUDIT_REPORT_KEY, '');
  queue.setRuntimeValue(ROUTINE_AUDIT_HASH_KEY, '');
};

export const removeRoutineAuditFinding = (queue: TaskQueue, findingId: string): void => {
  const report = readRoutineAuditReport(queue);
  if (!report) return;
  const nextFindings = report.findings.filter((finding) => finding.id !== findingId);
  if (nextFindings.length === report.findings.length) return;
  writeRoutineAuditReport(queue, { ...report, findings: nextFindings });
};

export const buildRoutineAuditResponse = (
  queue: TaskQueue,
  options: { inFlight: boolean; nowMs?: number }
): RoutineAuditResponse => {
  const sources = collectRoutineAuditSources(queue);
  const stats = computeRoutineAuditStats({ ...sources, nowMs: options.nowMs });
  const currentHash = computeRoutinesAuditHash(sources.routines, sources.extensions);
  const report = readRoutineAuditReport(queue);
  const storedHash = queue.getRuntimeValue(ROUTINE_AUDIT_HASH_KEY);
  const stale = report !== null && (storedHash ?? report.routinesHash) !== currentHash;
  return { stats, report, stale, inFlight: options.inFlight };
};

export interface RoutineAuditInvocation {
  prompt: string;
  model: string;
  effort: ReasoningEffort;
  signal?: AbortSignal;
}

export type RoutineAuditRunner = (invocation: RoutineAuditInvocation) => Promise<string>;

export interface RoutineAuditCliOptions {
  execFileFn?: ExecFileAsyncFn;
  agyBinPath?: string;
  timeoutMs?: number;
  logger?: Logger;
}

export const createRoutineAuditRunner = (
  options: RoutineAuditCliOptions = {}
): RoutineAuditRunner => {
  const execFileFn = options.execFileFn ?? defaultExecFileAsync;
  const agyBinPath = options.agyBinPath ?? process.env.AGY_BIN_PATH ?? 'agy';
  const timeoutMs = options.timeoutMs ?? ROUTINE_AUDIT_TIMEOUT_MS;
  const log = options.logger ?? rootLogger.child('routine-audit');

  return async ({ prompt, model, effort, signal }) => {
    const args = ['--output-format', 'json', '-p', prompt, '--model', model];
    if (modelSupportsEffort(model)) args.push('--effort', effort);
    log.info('Running routine audit with model %s (effort %s)', model, effort);
    const startedAt = Date.now();
    const { stdout } = await execFileFn(agyBinPath, args, {
      cwd: os.tmpdir(),
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: ROUTINE_AUDIT_MAX_BUFFER,
      env: scrubCredentialEnv(process.env),
      ...(signal ? { signal } : {}),
    });
    log.debug('Routine audit agy run finished in %dms', Date.now() - startedAt);
    return stdout;
  };
};

export const buildRoutineAuditPrompt = (input: {
  routines: readonly RoutineTaskRecord[];
  stats: RoutineAuditStats;
  extensions: readonly RunnerExtensionPayload[];
  prTrackingEnabled?: boolean;
}): string => {
  const routineSummaries = input.routines.map((routine) => ({
    id: routine.id,
    title: routine.title,
    prompt: routine.prompt,
    repositoryId: routine.repositoryId,
    repositoryIds: routine.repositoryIds,
    repoStrategy: routine.repoStrategy,
    cascade: routine.cascade,
    autoCreatePr: routine.autoCreatePr,
    prPolicy: routine.prPolicy ?? 'inherit',
    prMode: routine.prMode,
    enabled: routine.enabled,
    triggerBeforeResetHours: routine.triggerBeforeResetHours,
    triggerMode: routine.triggerMode,
    minHeadroomPercent: routine.minHeadroomPercent,
  }));
  const extensionSummaries = input.extensions.map((extension) => ({
    kind: extension.kind,
    name: extension.name,
    description: extension.description,
  }));

  return [
    'You are auditing the scheduled routines of an autonomous coding coordinator (Agylity).',
    'Each routine runs an AI coding agent against repositories on a schedule; the stats come from SQLite run history.',
    'Identify concrete problems: overlapping routines on the same repository, vague or risky prompts, wasteful schedules, repeated failures or no-op runs, and policy issues.',
    'Every finding must cite routine ids from the input and state the evidence behind it.',
    'This is a read-only analysis: do not edit files, run commands or create tasks.',
    '',
    'Domain rules (do not violate these):',
    '- Concise copy: Keep `summary` to 1 short sentence (<= 25 words). Keep `title` <= 8 words. Keep `detail` to 1-2 short, plain sentences (<= 35 words) stating what is wrong and what the fix changes - never write multi-clause essays, numbered lists, or raw shell/JSON dumps in `detail`. Keep `evidence` to 1 short line of key numbers or field names.',
    '- Actionable findings only: Every finding should carry a concrete `action` (`update_routine`, `disable_routine`, or `merge_routines`) whenever a routine config, prompt, repo list, or cascade change fixes it. Skip vague observations that have no clear fix, and cap the report at the top 5 highest-impact findings.',
    '- PR policies (`prPolicy`): `all` allows code & doc PRs; `docs_only` allows documentation-only PRs; `issues_only` ALREADY enforces no repository edits and suppresses PR creation (even if `autoCreatePr` is true) while allowing GitHub Issues to be filed; `none` is read-only analysis with no edits, PRs, or issues. Never recommend switching an issue-filing routine from `issues_only` to `none` or claim `autoCreatePr: true` can open PRs under `issues_only`.',
    `- PR merge/close telemetry: \`prsMerged\` and \`prsClosed\` only count PRs tracked by Agylity's PR poller (currently ${input.prTrackingEnabled === false ? 'DISABLED' : input.prTrackingEnabled === true ? 'ENABLED' : 'unknown'}). When \`prsOpened > 0\` with \`prsMerged === 0\` and \`prsClosed === 0\`, merge/close outcomes are untracked (humans may merge PRs directly on GitHub) - NEVER assume PRs are sitting unmerged or raise a critical backlog finding solely from 0 merged/closed.`,
    '- Pool-opener routines (`triggerMode: "on_reset"`): Minimal 1-turn prompts with ~100% `no_changes` are intentionally designed to start the reset clock on idle "starts on first use" quota pools (e.g. Claude). Do not flag them as wasteful no-ops or leftover tests.',
    '- Disabled routines (`enabled: false`): Do not treat historical stats from disabled routines as active emergencies; only mention concrete config bugs that would break them when re-enabled (at `info` or `warning` severity).',
    '',
    'Respond with ONLY a JSON object, no prose and no Markdown fences, in this shape:',
    '{',
    '  "summary": "one or two sentence overview",',
    '  "findings": [',
    '    {',
    '      "severity": "info" | "warning" | "critical",',
    '      "category": "overlap" | "prompt" | "schedule" | "reliability" | "policy" | "other",',
    '      "title": "short finding title",',
    '      "detail": "what is wrong and what to do",',
    '      "routineIds": ["routine-..."],',
    '      "evidence": "the specific stats or fields behind this finding",',
    '      "action": { "type": "...", ... }',
    '    }',
    '  ]',
    '}',
    'Optional action shapes (omit "action" when no safe automated change applies):',
    '- { "type": "update_routine", "routineId": "...", "patch": { "title"?, "prompt"?, "repositoryIds"?, "repoStrategy"?, "cascade"?, "prMode"?, "prPolicy"?, "enabled"?, "triggerMode"?, "triggerBeforeResetHours"?, "minHeadroomPercent"? } }',
    '- { "type": "disable_routine", "routineId": "..." }',
    '- { "type": "merge_routines", "targetRoutineId": "...", "absorbedRoutineIds": ["..."], "patch"?: { ... } }',
    'merge_routines keeps the target routine and disables the absorbed routines without deleting them.',
    'Only name routine ids that appear in the input below.',
    '',
    'Routines:',
    JSON.stringify(routineSummaries),
    '',
    'Enabled runner extensions:',
    JSON.stringify(extensionSummaries),
    '',
    'Run stats:',
    JSON.stringify(input.stats),
  ].join('\n');
};

const ReasoningEffortZod = z.enum(
  ALL_EFFORTS as unknown as [ReasoningEffort, ...ReasoningEffort[]]
);

const RoutineAuditPatchSchema = z.object({
  title: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  repositoryIds: z.array(z.string().trim().min(1)).min(1).optional(),
  repoStrategy: z.enum(ROUTINE_REPO_STRATEGY_VALUES).optional(),
  cascade: z
    .array(z.object({ model: z.string().trim().min(1), effort: ReasoningEffortZod }))
    .min(1)
    .optional(),
  prMode: z.enum(ROUTINE_PR_MODE_VALUES).optional(),
  prPolicy: z.enum(PR_POLICY_VALUES).nullable().optional(),
  enabled: z.boolean().optional(),
  triggerMode: z.enum(ROUTINE_TRIGGER_MODE_VALUES).optional(),
  triggerBeforeResetHours: z.number().finite().positive().nullable().optional(),
  minHeadroomPercent: z.number().finite().min(0).max(100).nullable().optional(),
});

export const RoutineAuditActionSchema = z.union([
  z.object({
    type: z.literal('update_routine'),
    routineId: z.string().trim().min(1),
    patch: RoutineAuditPatchSchema.optional().default({}),
  }),
  z.object({
    type: z.literal('disable_routine'),
    routineId: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal('merge_routines'),
    targetRoutineId: z.string().trim().min(1),
    absorbedRoutineIds: z.array(z.string().trim().min(1)).min(1),
    patch: RoutineAuditPatchSchema.optional(),
  }),
]);

export type ParsedRoutineAuditAction = z.infer<typeof RoutineAuditActionSchema>;

const RoutineAuditFindingZod = z.object({
  severity: z.enum(ROUTINE_AUDIT_SEVERITY_VALUES),
  category: z.enum(ROUTINE_AUDIT_CATEGORY_VALUES).catch('other'),
  title: z.string().trim().min(1),
  detail: z.string().trim().min(1),
  routineIds: z.array(z.string()).optional().default([]),
  evidence: z.string().optional().default(''),
  action: RoutineAuditActionSchema.optional(),
});

const RoutineAuditPayloadZod = z.object({
  summary: z.string().optional().default(''),
  findings: z.array(RoutineAuditFindingZod).optional().default([]),
});

const parseEmbeddedJson = (text: string): unknown => {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(body);
  } catch {
    const first = body.indexOf('{');
    const last = body.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(body.slice(first, last + 1));
      } catch {}
    }
    throw new RoutineAuditError('agy returned no JSON object for the routine audit');
  }
};

const extractAuditPayload = (stdout: string): unknown => {
  let envelope: any;
  try {
    envelope = extractCliJsonPayload(stdout);
  } catch {
    return parseEmbeddedJson(stdout);
  }
  if (envelope && typeof envelope === 'object') {
    if (Array.isArray(envelope.findings)) return envelope;
    if (
      envelope.result &&
      typeof envelope.result === 'object' &&
      Array.isArray(envelope.result.findings)
    ) {
      return envelope.result;
    }
    if (Array.isArray(envelope.command?.data?.findings)) return envelope.command.data;
    const candidates: unknown[] = [
      envelope.result?.response,
      envelope.response,
      envelope.result,
      envelope.command?.data?.response,
      envelope.command?.data?.content,
      envelope.content,
      envelope.output,
      envelope.text,
    ];
    const text = candidates.find(
      (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== ''
    );
    if (text) return parseEmbeddedJson(text);
  }
  throw new RoutineAuditError('agy returned no routine audit response text');
};

const actionReferencesExist = (
  action: ParsedRoutineAuditAction,
  known: ReadonlySet<string>
): boolean => {
  if (action.type === 'update_routine' || action.type === 'disable_routine') {
    return known.has(action.routineId);
  }
  if (!known.has(action.targetRoutineId)) return false;
  const absorbed = new Set(action.absorbedRoutineIds);
  if (absorbed.size === 0) return false;
  for (const id of absorbed) {
    if (id === action.targetRoutineId || !known.has(id)) return false;
  }
  return true;
};

const normalizeAuditAction = (action: ParsedRoutineAuditAction): RoutineAuditAction | undefined => {
  if (action.type === 'update_routine') {
    if (Object.keys(action.patch).length === 0) return undefined;
    return { type: 'update_routine', routineId: action.routineId, patch: action.patch };
  }
  if (action.type === 'disable_routine') {
    return { type: 'disable_routine', routineId: action.routineId };
  }
  return {
    type: 'merge_routines',
    targetRoutineId: action.targetRoutineId,
    absorbedRoutineIds: [...new Set(action.absorbedRoutineIds)],
    ...(action.patch && Object.keys(action.patch).length > 0 ? { patch: action.patch } : {}),
  };
};

export const parseRoutineAuditOutput = (
  stdout: string,
  routines: readonly RoutineTaskRecord[]
): { summary: string; findings: RoutineAuditFinding[] } => {
  const raw = extractAuditPayload(stdout);
  const parsed = RoutineAuditPayloadZod.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RoutineAuditError(
      `Invalid routine audit output: ${issue ? `${issue.path.join('.') || 'root'}: ${issue.message}` : 'unexpected shape'}`
    );
  }
  const known = new Set(routines.map((routine) => routine.id));
  const findings = parsed.data.findings.map((finding, index): RoutineAuditFinding => {
    const action =
      finding.action && actionReferencesExist(finding.action, known)
        ? normalizeAuditAction(finding.action)
        : undefined;
    return {
      id: `f-${index + 1}`,
      severity: finding.severity,
      category: finding.category,
      title: finding.title,
      detail: finding.detail,
      routineIds: [...new Set(finding.routineIds)].filter((id) => known.has(id)),
      evidence: finding.evidence.trim(),
      ...(action ? { action } : {}),
    };
  });
  return { summary: parsed.data.summary.trim(), findings };
};

export interface ApplyRoutineAuditOptions {
  allowedRepositoryIds?: ReadonlySet<string>;
  allowedModelIds?: ReadonlySet<string>;
}

const validateRoutineAuditPatch = (
  patch: RoutineAuditRoutinePatch | undefined,
  options?: ApplyRoutineAuditOptions
): void => {
  if (!patch || !options) return;
  if (patch.repositoryIds && options.allowedRepositoryIds) {
    const unknownRepos = patch.repositoryIds.filter((id) => !options.allowedRepositoryIds!.has(id));
    if (unknownRepos.length > 0) {
      throw new RoutineAuditApplyError(
        `Unknown repository id(s) in audit action: ${unknownRepos.join(', ')}`,
        400
      );
    }
  }
  if (patch.cascade && options.allowedModelIds) {
    const unknownModels = patch.cascade
      .map((hop) => hop.model)
      .filter((model) => !options.allowedModelIds!.has(model));
    if (unknownModels.length > 0) {
      throw new RoutineAuditApplyError(
        `Unknown model id(s) in audit action: ${unknownModels.join(', ')}`,
        400
      );
    }
  }
};

export const applyRoutineAuditAction = (
  queue: TaskQueue,
  action: RoutineAuditAction,
  options?: ApplyRoutineAuditOptions
): RoutineAuditApplyResult => {
  const patchRoutine = (id: string, patch: RoutineAuditRoutinePatch): RoutineTaskRecord => {
    if (!queue.getRoutineTask(id)) {
      throw new RoutineAuditApplyError(`Routine task ${id} not found`, 404);
    }
    const updated = queue.updateRoutineTask(id, patch);
    if (!updated) throw new RoutineAuditApplyError(`Routine task ${id} not found`, 404);
    return updated;
  };

  if (action.type === 'update_routine') {
    validateRoutineAuditPatch(action.patch, options);
    return { success: true, updated: [patchRoutine(action.routineId, action.patch)] };
  }
  if (action.type === 'disable_routine') {
    return { success: true, updated: [patchRoutine(action.routineId, { enabled: false })] };
  }

  validateRoutineAuditPatch(action.patch, options);
  const target = queue.getRoutineTask(action.targetRoutineId);
  if (!target) {
    throw new RoutineAuditApplyError(`Routine task ${action.targetRoutineId} not found`, 404);
  }
  const absorbedIds = [...new Set(action.absorbedRoutineIds)];
  if (absorbedIds.length === 0) {
    throw new RoutineAuditApplyError('merge_routines requires at least one absorbed routine', 400);
  }
  if (absorbedIds.includes(action.targetRoutineId)) {
    throw new RoutineAuditApplyError('merge_routines cannot absorb the target routine', 400);
  }
  const missing = absorbedIds.filter((id) => !queue.getRoutineTask(id));
  if (missing.length > 0) {
    throw new RoutineAuditApplyError(`Routine task ${missing.join(', ')} not found`, 404);
  }

  return queue.inTransaction(() => {
    const updatedTarget =
      action.patch && Object.keys(action.patch).length > 0
        ? patchRoutine(action.targetRoutineId, action.patch)
        : target;
    const disabled = absorbedIds.map((id) => patchRoutine(id, { enabled: false }));
    return { success: true, updated: [updatedTarget, ...disabled] };
  });
};
