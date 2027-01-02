import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { AppDatabase } from '../../src/storage/db.js';
import { ConfigStore } from '../../src/config/store.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { TaskQueue } from '../../src/coordinator/queue.js';
import type { RoutineAuditRunRow } from '../../src/coordinator/queue.js';
import {
  ROUTINE_AUDIT_HASH_KEY,
  ROUTINE_AUDIT_REPORT_KEY,
  RoutineAuditApplyError,
  RoutineAuditError,
  applyRoutineAuditAction,
  buildRoutineAuditPrompt,
  buildRoutineAuditResponse,
  computeRoutineAuditStats,
  computeRoutinesAuditHash,
  createRoutineAuditRunner,
  parseRoutineAuditOutput,
  writeRoutineAuditReport,
} from '../../src/coordinator/routineAudit.js';
import type { RoutineTaskRecord, TaskStatus, TrackedPrRecord } from '../../src/shared/contracts.js';
import { closeWebServer, startWebServer } from '../../src/web/server.js';
import { logger } from '../../src/logs/logger.js';

const WEB_TOKEN = 'test-web-token-routine-audit';

const makeRoutine = (
  overrides: Partial<RoutineTaskRecord> & { id: string }
): RoutineTaskRecord => ({
  taskNumber: 1,
  title: 'Routine',
  prompt: 'Do work',
  repositoryId: 'repo-a',
  repositoryIds: ['repo-a'],
  repoStrategy: 'first_only',
  repoCursor: 0,
  cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
  autoCreatePr: true,
  prMode: 'per_run',
  enabled: true,
  triggerBeforeResetHours: null,
  triggerMode: 'pre_reset',
  minHeadroomPercent: null,
  lastTriggeredCycles: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const makeRun = (
  originId: string,
  status: TaskStatus,
  durationMs = 0,
  totalTokens: number | null = null
): RoutineAuditRunRow => ({ originId, status, durationMs, totalTokens });

const makeTrackedPr = (
  originId: string,
  prNumber: number,
  state: TrackedPrRecord['state']
): TrackedPrRecord => ({
  repositoryId: 'repo-a',
  prNumber,
  prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
  branchName: null,
  headSha: null,
  originTier: 'routine',
  originId,
  latestTaskId: null,
  state,
  isDraft: false,
  mergeable: 'UNKNOWN',
  ciState: 'unknown',
  failingChecks: [],
  healAttempts: 0,
  lastHealedSha: null,
  lastAuthorLogin: null,
  lastPolledAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const auditStdout = (findings: unknown[], summary = 'Audit summary'): string =>
  JSON.stringify({
    conversation_id: 'c-audit',
    status: 'completed',
    result: {
      response: '```json\n' + JSON.stringify({ summary, findings }) + '\n```',
    },
  });

describe('Routine audit deterministic stats', () => {
  it('counts historical swarm_tasks pr_url values in prsOpened and deduplicates against tracked_prs', () => {
    const routines = [makeRoutine({ id: 'r1', taskNumber: 1, enabled: true })];
    const tracked = makeTrackedPr('r1', 1, 'merged');
    const runs: RoutineAuditRunRow[] = [
      {
        originId: 'r1',
        status: 'completed',
        durationMs: 1000,
        totalTokens: 100,
        prUrl: tracked.prUrl,
      },
      {
        originId: 'r1',
        status: 'completed',
        durationMs: 1000,
        totalTokens: 100,
        prUrl: tracked.prUrl,
      },
      {
        originId: 'r1',
        status: 'completed',
        durationMs: 1000,
        totalTokens: 100,
        prUrl: 'https://github.com/org/repo/pull/99',
      },
    ];
    const stats = computeRoutineAuditStats({ routines, runs, prs: [tracked] });
    assert.equal(stats.routines[0]?.prsOpened, 2);
    assert.equal(stats.routines[0]?.prsMerged, 1);
    assert.equal(stats.routines[0]?.prsClosed, 0);
  });

  it('computes run, no-op, failure, PR, duration, token and overlap stats deterministically', () => {
    const nowMs = Date.parse('2026-03-01T12:00:00.000Z');
    const routines = [
      makeRoutine({
        id: 'r1',
        taskNumber: 1,
        enabled: true,
        repositoryId: 'repo-a',
        repositoryIds: ['repo-a', 'repo-b'],
      }),
      makeRoutine({
        id: 'r2',
        taskNumber: 2,
        title: 'Second',
        enabled: true,
        repositoryId: 'repo-a',
        repositoryIds: ['repo-a'],
      }),
      makeRoutine({
        id: 'r3',
        taskNumber: 3,
        title: 'Disabled',
        enabled: false,
        repositoryId: 'repo-a',
        repositoryIds: ['repo-a', 'repo-c'],
      }),
    ];
    const runs = [
      makeRun('r1', 'completed', 12000, 1000),
      makeRun('r1', 'no_changes', 4000, 500),
      makeRun('r1', 'failed', 8000, 2000),
      makeRun('r1', 'aborted', 0, null),
      makeRun('r1', 'queued', 0, null),
      makeRun('r2', 'failed', 6000, 100),
      makeRun('r2', 'completed', 2000, 300),
      makeRun('r3', 'failed', 9999, 999),
      makeRun('other-routine', 'completed', 1, 1),
    ];
    const prs = [
      makeTrackedPr('r1', 1, 'merged'),
      makeTrackedPr('r1', 2, 'closed'),
      makeTrackedPr('r1', 3, 'open'),
    ];

    const stats = computeRoutineAuditStats({ routines, runs, prs, nowMs });
    assert.equal(stats.generatedAt, '2026-03-01T12:00:00.000Z');
    assert.equal(stats.routines.length, 3);

    const r1 = stats.routines[0]!;
    assert.equal(r1.routineId, 'r1');
    assert.equal(r1.enabled, true);
    assert.equal(r1.runs, 5);
    assert.equal(r1.noOpPercent, 25);
    assert.equal(r1.failPercent, 25);
    assert.equal(r1.prsOpened, 3);
    assert.equal(r1.prsMerged, 1);
    assert.equal(r1.prsClosed, 1);
    assert.equal(r1.avgDurationMs, 8000);
    assert.equal(r1.avgTokens, 1167);

    const r2 = stats.routines[1]!;
    assert.equal(r2.runs, 2);
    assert.equal(r2.noOpPercent, 0);
    assert.equal(r2.failPercent, 50);
    assert.equal(r2.avgDurationMs, 4000);
    assert.equal(r2.avgTokens, 200);

    assert.deepEqual(stats.repoOverlap, [{ repositoryId: 'repo-a', routineIds: ['r1', 'r2'] }]);
  });

  it('floors percentages and yields empty stats when a routine has no settled runs', () => {
    const routines = [
      makeRoutine({ id: 'r1' }),
      makeRoutine({ id: 'r2', title: 'Idle', repositoryId: 'repo-b', repositoryIds: ['repo-b'] }),
    ];
    const runs = [
      makeRun('r1', 'no_changes'),
      makeRun('r1', 'completed'),
      makeRun('r1', 'completed'),
    ];
    const stats = computeRoutineAuditStats({
      routines,
      runs,
      prs: [],
      nowMs: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    assert.equal(stats.routines[0]!.noOpPercent, 33);
    assert.equal(stats.routines[0]!.avgDurationMs, 0);
    assert.equal(stats.routines[0]!.avgTokens, 0);
    assert.equal(stats.routines[1]!.runs, 0);
    assert.equal(stats.routines[1]!.failPercent, 0);
    assert.deepEqual(stats.repoOverlap, []);
  });

  it('reads routine runs and PRs from SQLite and persists report state with staleness detection', () => {
    const db = new AppDatabase(':memory:');
    try {
      const queue = new TaskQueue(db);
      const r1 = queue.createRoutineTask({
        title: 'Routine one',
        prompt: 'Check repository health',
        repositoryId: 'repo-a',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const r2 = queue.createRoutineTask({
        title: 'Routine two',
        prompt: 'Update documentation',
        repositoryId: 'repo-a',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });

      const run = queue.enqueue({
        repositoryName: 'repo-a',
        repositoryId: 'repo-a',
        prompt: 'routine run',
        tier: 'routine',
        originId: r1.id,
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      queue.updateTaskStatus(run.id, {
        status: 'no_changes',
        durationMs: 5000,
        totalTokens: 400,
      });
      const unrelated = queue.enqueue({
        repositoryName: 'repo-a',
        repositoryId: 'repo-a',
        prompt: 'immediate work',
        tier: 'immediate',
      });
      queue.updateTaskStatus(unrelated.id, {
        status: 'failed',
        durationMs: 9000,
        totalTokens: 900,
      });

      const prTask = queue.enqueue({
        repositoryName: 'repo-a',
        repositoryId: 'repo-a',
        prompt: 'routine pr',
        tier: 'routine',
        originId: r1.id,
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const settled = queue.updateTaskStatus(prTask.id, {
        status: 'completed',
        durationMs: 7000,
        totalTokens: 600,
        prUrl: 'https://github.com/owner/repo/pull/7',
      })!.task;
      queue.upsertTrackedPrFromTask(settled);
      queue.updateTrackedPrState({
        repositoryId: 'repo-a',
        prNumber: 7,
        state: 'merged',
        isDraft: false,
        mergeable: 'MERGEABLE',
        ciState: 'passing',
        failingChecks: [],
        headSha: 'abc1234',
        lastAuthorLogin: 'bot',
        lastPolledAt: '2026-03-01T00:00:00.000Z',
      });

      assert.equal(queue.listRoutineAuditRuns().length, 2);

      const initial = buildRoutineAuditResponse(queue, {
        inFlight: false,
        nowMs: Date.parse('2026-03-01T00:00:00.000Z'),
      });
      assert.equal(initial.report, null);
      assert.equal(initial.stale, false);
      assert.equal(initial.inFlight, false);
      const stats = initial.stats.routines.find((entry) => entry.routineId === r1.id)!;
      assert.equal(stats.runs, 2);
      assert.equal(stats.noOpPercent, 50);
      assert.equal(stats.failPercent, 0);
      assert.equal(stats.prsOpened, 1);
      assert.equal(stats.prsMerged, 1);
      assert.equal(stats.avgDurationMs, 6000);
      assert.equal(stats.avgTokens, 500);
      assert.deepEqual(initial.stats.repoOverlap, [
        { repositoryId: 'repo-a', routineIds: [r1.id, r2.id].sort() },
      ]);

      const sources = {
        routines: queue.listRoutineTasks(),
        runs: queue.listRoutineAuditRuns(),
        prs: queue.listTrackedPrs({ limit: 500 }).filter((pr) => pr.originTier === 'routine'),
        extensions: [],
      };
      const hash = computeRoutinesAuditHash(sources.routines, sources.extensions);
      const report = {
        generatedAt: '2026-03-01T00:00:00.000Z',
        model: 'gemini-4-argon',
        effort: 'high' as const,
        routinesHash: hash,
        summary: 'All good',
        findings: [],
      };
      writeRoutineAuditReport(queue, report);
      assert.equal(queue.getRuntimeValue(ROUTINE_AUDIT_HASH_KEY), hash);
      assert.ok(queue.getRuntimeValue(ROUTINE_AUDIT_REPORT_KEY)?.includes('All good'));

      const fresh = buildRoutineAuditResponse(queue, { inFlight: false });
      assert.equal(fresh.stale, false);
      assert.equal(fresh.report?.summary, 'All good');

      queue.updateRoutineTask(r2.id, { prompt: 'Update documentation thoroughly' });
      const staleAfterEdit = buildRoutineAuditResponse(queue, { inFlight: false });
      assert.equal(staleAfterEdit.stale, true);

      queue.createRunnerExtension({
        kind: 'rule',
        name: 'audit-rule',
        content: 'Always cite evidence.',
      });
      queue.updateRoutineTask(r2.id, { prompt: 'Update documentation' });
      const staleAfterExtension = buildRoutineAuditResponse(queue, { inFlight: false });
      assert.equal(staleAfterExtension.stale, true);
    } finally {
      db.close();
    }
  });
});

describe('Routine audit hash, prompt and output validation', () => {
  it('hashes routine definitions order-independently and tracks edits and enabled extensions', () => {
    const a = makeRoutine({ id: 'r-b', title: 'B' });
    const b = makeRoutine({ id: 'r-a', title: 'A' });
    const extension = {
      kind: 'rule' as const,
      name: 'zero-em-dash',
      description: 'Punctuation',
      content: 'Never emit U+2014.',
    };

    const base = computeRoutinesAuditHash([a, b], []);
    assert.equal(computeRoutinesAuditHash([b, a], []), base);
    assert.equal(
      computeRoutinesAuditHash([a, b], [extension]),
      computeRoutinesAuditHash([a, b], [extension])
    );
    assert.notEqual(computeRoutinesAuditHash([a, b], [extension]), base);
    assert.notEqual(computeRoutinesAuditHash([{ ...a, prompt: 'Changed prompt' }, b], []), base);
    assert.notEqual(computeRoutinesAuditHash([{ ...a, enabled: false }, b], []), base);
    assert.notEqual(
      computeRoutinesAuditHash(
        [{ ...a, cascade: [{ model: 'gemini-4-neon', effort: 'high' }] }, b],
        []
      ),
      base
    );
  });

  it('builds a read-only prompt naming every routine and its stats', () => {
    const routine = makeRoutine({
      id: 'routine-alpha',
      title: 'Alpha',
      prompt: 'Tend the backlog',
    });
    const stats = computeRoutineAuditStats({
      routines: [routine],
      runs: [],
      prs: [],
      nowMs: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    const prompt = buildRoutineAuditPrompt({ routines: [routine], stats, extensions: [] });
    assert.match(prompt, /read-only/);
    assert.match(prompt, /routine-alpha/);
    assert.match(prompt, /Tend the backlog/);
    assert.match(prompt, /merge_routines/);
    assert.match(prompt, /"findings"/);
  });

  it('runs agy once from the temp dir with a scrubbed env and omits --effort for orchestrator models', async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const runner = createRoutineAuditRunner({
      agyBinPath: 'agy-test',
      timeoutMs: 4321,
      logger: logger.child('test-routine-audit-runner'),
      execFileFn: async (file, args, options = {}) => {
        calls.push({ file, args, options });
        return { stdout: '{}', stderr: '' };
      },
    });

    const previousToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'should-not-leak';
    try {
      await runner({ prompt: 'audit prompt', model: 'gemini-4-argon', effort: 'high' });
      await runner({ prompt: 'audit prompt', model: 'gemini-pro-orchestrator', effort: 'medium' });
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    }

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.file, 'agy-test');
    assert.deepEqual(calls[0]!.args, [
      '--output-format',
      'json',
      '-p',
      'audit prompt',
      '--model',
      'gemini-4-argon',
      '--effort',
      'high',
    ]);
    assert.equal(calls[0]!.options.cwd, os.tmpdir());
    assert.equal(calls[0]!.options.timeout, 4321);
    assert.equal(calls[0]!.options.windowsHide, true);
    assert.equal((calls[0]!.options.env as NodeJS.ProcessEnv).GITHUB_TOKEN, undefined);
    assert.equal((calls[0]!.options.env as NodeJS.ProcessEnv).WEB_UI_AUTH_TOKEN, undefined);

    assert.deepEqual(calls[1]!.args, [
      '--output-format',
      'json',
      '-p',
      'audit prompt',
      '--model',
      'gemini-pro-orchestrator',
    ]);
  });

  it('parses and Zod-validates structured findings, normalizes ids and drops unsafe actions', () => {
    const routines = [makeRoutine({ id: 'r1' }), makeRoutine({ id: 'r2' })];
    const stdout = auditStdout(
      [
        {
          severity: 'warning',
          category: 'overlap',
          title: 'Overlapping routines',
          detail: 'Both routines target repo-a.',
          routineIds: ['r1', 'r2', 'ghost'],
          evidence: 'repoOverlap lists r1 and r2',
          action: {
            type: 'merge_routines',
            targetRoutineId: 'r1',
            absorbedRoutineIds: ['r2', 'r2'],
            patch: { title: 'Merged routine' },
          },
        },
        {
          severity: 'info',
          category: 'not-a-category',
          title: 'Unknown category',
          detail: 'Falls back to other.',
          routineIds: [],
          evidence: '',
          action: { type: 'update_routine', routineId: 'ghost', patch: { title: 'Nope' } },
        },
        {
          severity: 'critical',
          category: 'reliability',
          title: 'Repeated failures',
          detail: 'Disable until fixed.',
          routineIds: ['r2'],
          evidence: 'failPercent 75',
          action: { type: 'disable_routine', routineId: 'r2' },
        },
      ],
      'Two findings'
    );

    const parsed = parseRoutineAuditOutput(stdout, routines);
    assert.equal(parsed.summary, 'Two findings');
    assert.equal(parsed.findings.length, 3);
    assert.deepEqual(
      parsed.findings.map((finding) => finding.id),
      ['f-1', 'f-2', 'f-3']
    );
    assert.deepEqual(parsed.findings[0]!.routineIds, ['r1', 'r2']);
    assert.deepEqual(parsed.findings[0]!.action, {
      type: 'merge_routines',
      targetRoutineId: 'r1',
      absorbedRoutineIds: ['r2'],
      patch: { title: 'Merged routine' },
    });
    assert.equal(parsed.findings[1]!.category, 'other');
    assert.equal(parsed.findings[1]!.action, undefined);
    assert.deepEqual(parsed.findings[2]!.action, { type: 'disable_routine', routineId: 'r2' });
  });

  it('accepts a plain JSON response envelope with a leading status banner', () => {
    const routines = [makeRoutine({ id: 'r1' })];
    const stdout = `Fetching audit...\n${JSON.stringify({
      status: 'completed',
      result: {
        response: JSON.stringify({
          summary: 'Plain envelope',
          findings: [
            {
              severity: 'info',
              category: 'prompt',
              title: 'Tighten prompt',
              detail: 'Prompt is vague.',
              routineIds: ['r1'],
              evidence: 'prompt field',
              action: { type: 'update_routine', routineId: 'r1', patch: { prompt: 'Be specific' } },
            },
          ],
        }),
      },
    })}`;
    const parsed = parseRoutineAuditOutput(stdout, routines);
    assert.equal(parsed.summary, 'Plain envelope');
    assert.equal(parsed.findings[0]!.action?.type, 'update_routine');
  });

  it('rejects malformed or schema-invalid audit outputs', () => {
    const routines = [makeRoutine({ id: 'r1' })];
    assert.throws(
      () => parseRoutineAuditOutput('no json here', routines),
      (err: unknown) => err instanceof RoutineAuditError
    );
    assert.throws(
      () => parseRoutineAuditOutput(JSON.stringify({ result: { response: 'not json' } }), routines),
      (err: unknown) => err instanceof RoutineAuditError
    );
    assert.throws(
      () =>
        parseRoutineAuditOutput(
          auditStdout([
            {
              severity: 'warning',
              category: 'overlap',
              title: 'Missing detail',
            },
          ]),
          routines
        ),
      (err: unknown) =>
        err instanceof RoutineAuditError && /Invalid routine audit output/.test(err.message)
    );
  });
});

describe('Routine audit apply actions', () => {
  it('applies update, disable and merge, disabling absorbed routines without deleting them', () => {
    const db = new AppDatabase(':memory:');
    try {
      const queue = new TaskQueue(db);
      const target = queue.createRoutineTask({
        title: 'Target',
        prompt: 'Target prompt',
        repositoryId: 'repo-a',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const absorbedOne = queue.createRoutineTask({
        title: 'Absorbed one',
        prompt: 'Prompt one',
        repositoryId: 'repo-a',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const absorbedTwo = queue.createRoutineTask({
        title: 'Absorbed two',
        prompt: 'Prompt two',
        repositoryId: 'repo-b',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const toggled = queue.createRoutineTask({
        title: 'Toggled',
        prompt: 'Toggle prompt',
        repositoryId: 'repo-c',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });

      const updated = applyRoutineAuditAction(queue, {
        type: 'update_routine',
        routineId: toggled.id,
        patch: { title: 'Updated title', minHeadroomPercent: 25 },
      });
      assert.equal(updated.success, true);
      assert.equal(updated.updated[0]!.title, 'Updated title');
      assert.equal(updated.updated[0]!.minHeadroomPercent, 25);
      assert.equal(queue.getRoutineTask(toggled.id)!.title, 'Updated title');

      const disabled = applyRoutineAuditAction(queue, {
        type: 'disable_routine',
        routineId: toggled.id,
      });
      assert.equal(disabled.updated[0]!.enabled, false);
      assert.equal(queue.getRoutineTask(toggled.id)!.enabled, false);

      const merged = applyRoutineAuditAction(queue, {
        type: 'merge_routines',
        targetRoutineId: target.id,
        absorbedRoutineIds: [absorbedOne.id, absorbedTwo.id],
        patch: { title: 'Merged', prompt: 'Combined prompt' },
      });
      assert.equal(merged.success, true);
      assert.deepEqual(
        merged.updated.map((routine) => routine.id),
        [target.id, absorbedOne.id, absorbedTwo.id]
      );
      assert.equal(merged.updated[0]!.title, 'Merged');
      assert.equal(merged.updated[0]!.prompt, 'Combined prompt');
      assert.equal(merged.updated[0]!.enabled, true);
      assert.equal(merged.updated[1]!.enabled, false);
      assert.equal(merged.updated[2]!.enabled, false);

      const targetRow = queue.getRoutineTask(target.id)!;
      const absorbedRow = queue.getRoutineTask(absorbedOne.id)!;
      assert.equal(targetRow.enabled, true);
      assert.equal(absorbedRow.enabled, false);
      assert.equal(queue.listRoutineTasks().length, 4);

      assert.throws(
        () =>
          applyRoutineAuditAction(queue, {
            type: 'update_routine',
            routineId: 'missing',
            patch: { title: 'Nope' },
          }),
        (err: unknown) => err instanceof RoutineAuditApplyError && err.statusCode === 404
      );
      assert.throws(
        () =>
          applyRoutineAuditAction(queue, {
            type: 'merge_routines',
            targetRoutineId: target.id,
            absorbedRoutineIds: [target.id],
          }),
        (err: unknown) => err instanceof RoutineAuditApplyError && err.statusCode === 400
      );
      assert.throws(
        () =>
          applyRoutineAuditAction(queue, {
            type: 'merge_routines',
            targetRoutineId: target.id,
            absorbedRoutineIds: ['missing'],
          }),
        (err: unknown) => err instanceof RoutineAuditApplyError && err.statusCode === 404
      );
    } finally {
      db.close();
    }
  });
});

interface AuditServerContext {
  baseUrl: string;
  queue: TaskQueue;
}

const withAuditServer = async (
  runnerOptions: {
    runner?: (invocation: { prompt: string; model: string; effort: string }) => Promise<string>;
  },
  fn: (ctx: AuditServerContext) => Promise<void>
): Promise<void> => {
  const db = new AppDatabase(':memory:');
  const configStore = new ConfigStore(db, {
    webUiAuthToken: WEB_TOKEN,
    webUiAuthExemptLocalhost: false,
    coordinatorEnabled: true,
    defaultDispatchModel: 'gemini-4-argon',
    defaultDispatchEffort: 'high',
  });
  const coordinator = new Coordinator({ configStore });
  const started = await startWebServer({
    port: 0,
    host: '127.0.0.1',
    configStore,
    coordinator,
    routineAuditRunner: runnerOptions.runner,
    logger: logger.child('test-routine-audit-web'),
  });
  try {
    await fn({ baseUrl: `http://127.0.0.1:${started.port}`, queue: coordinator.queue });
  } finally {
    await closeWebServer(started.server);
    db.close();
  }
};

const authHeaders = {
  Authorization: `Bearer ${WEB_TOKEN}`,
  'Content-Type': 'application/json',
};

describe('Routine audit HTTP routes', () => {
  it('serves stats, runs an audit, flags staleness and applies actions with auth', async () => {
    const invocations: Array<{ prompt: string; model: string; effort: string }> = [];
    await withAuditServer(
      {
        runner: async (invocation) => {
          invocations.push(invocation);
          const routineId =
            JSON.parse(
              invocation.prompt
                .split('\n')
                .find((line) => line.startsWith('[{"id"') || line.startsWith('[{"id":')) ?? '[]'
            )[0]?.id ?? null;
          return auditStdout([
            {
              severity: 'warning',
              category: 'prompt',
              title: 'Tighten the routine prompt',
              detail: 'The prompt is vague.',
              routineIds: routineId ? [routineId] : [],
              evidence: 'prompt field',
              ...(routineId
                ? {
                    action: {
                      type: 'update_routine',
                      routineId,
                      patch: { title: 'Audited routine' },
                    },
                  }
                : {}),
            },
          ]);
        },
      },
      async ({ baseUrl, queue }) => {
        const first = queue.createRoutineTask({
          title: 'First routine',
          prompt: 'First prompt',
          repositoryId: 'repo-a',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const second = queue.createRoutineTask({
          title: 'Second routine',
          prompt: 'Second prompt',
          repositoryId: 'repo-a',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        const unauth = await fetch(`${baseUrl}/api/routines/audit`);
        assert.equal(unauth.status, 401);

        const initialRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        assert.equal(initialRes.status, 200);
        const initial = (await initialRes.json()) as {
          stats: { routines: Array<{ routineId: string; runs: number }>; repoOverlap: unknown[] };
          report: unknown;
          stale: boolean;
          inFlight: boolean;
        };
        assert.equal(initial.report, null);
        assert.equal(initial.stale, false);
        assert.equal(initial.inFlight, false);
        assert.equal(initial.stats.routines.length, 2);
        assert.equal(initial.stats.routines[0]!.runs, 0);
        assert.equal(initial.stats.repoOverlap.length, 1);

        const auditRes = await fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ model: 'gemini-4-argon', effort: 'high' }),
        });
        assert.equal(auditRes.status, 200);
        const audited = (await auditRes.json()) as {
          report: { model: string; effort: string; summary: string; findings: unknown[] };
          stale: boolean;
          inFlight: boolean;
        };
        assert.equal(audited.report.model, 'gemini-4-argon');
        assert.equal(audited.report.effort, 'high');
        assert.equal(audited.report.summary, 'Audit summary');
        assert.equal(audited.report.findings.length, 1);
        assert.equal(audited.stale, false);
        assert.equal(audited.inFlight, false);
        assert.equal(invocations.length, 1);
        assert.match(invocations[0]!.prompt, new RegExp(first.id));
        assert.equal(invocations[0]!.model, 'gemini-4-argon');
        assert.equal(invocations[0]!.effort, 'high');

        const persistedRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const persisted = (await persistedRes.json()) as {
          report: { summary: string };
          stale: boolean;
        };
        assert.equal(persisted.report.summary, 'Audit summary');
        assert.equal(persisted.stale, false);

        queue.updateRoutineTask(second.id, { prompt: 'Edited prompt' });
        const staleRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const stale = (await staleRes.json()) as { stale: boolean };
        assert.equal(stale.stale, true);

        const badModel = await fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ model: 'not-a-model' }),
        });
        assert.equal(badModel.status, 400);

        const badEffort = await fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ effort: 'extreme' }),
        });
        assert.equal(badEffort.status, 400);

        const badAction = await fetch(`${baseUrl}/api/routines/audit/apply`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ action: { type: 'unknown_action' } }),
        });
        assert.equal(badAction.status, 400);

        const missingAction = await fetch(`${baseUrl}/api/routines/audit/apply`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ action: { type: 'disable_routine', routineId: 'missing' } }),
        });
        assert.equal(missingAction.status, 404);

        const applyRes = await fetch(`${baseUrl}/api/routines/audit/apply`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            action: {
              type: 'merge_routines',
              targetRoutineId: first.id,
              absorbedRoutineIds: [second.id],
              patch: { title: 'Merged routine' },
            },
          }),
        });
        assert.equal(applyRes.status, 200);
        const applied = (await applyRes.json()) as {
          success: boolean;
          updated: Array<{ id: string; enabled: boolean; title: string }>;
        };
        assert.equal(applied.success, true);
        assert.equal(applied.updated[0]!.title, 'Merged routine');
        assert.equal(applied.updated[1]!.enabled, false);
        assert.equal(queue.getRoutineTask(first.id)!.title, 'Merged routine');
        assert.equal(queue.getRoutineTask(second.id)!.enabled, false);
        assert.equal(queue.listRoutineTasks().length, 2);
      }
    );
  });

  it('returns 409 while an audit is in flight and 502 when the runner fails', async () => {
    let releaseRunner: ((stdout: string) => void) | null = null;
    let notifyStarted: (() => void) | null = null;
    const runnerStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let calls = 0;

    await withAuditServer(
      {
        runner: async () => {
          calls += 1;
          if (calls === 1) {
            notifyStarted?.();
            return await new Promise<string>((resolve) => {
              releaseRunner = resolve;
            });
          }
          throw new Error('agy failed');
        },
      },
      async ({ baseUrl, queue }) => {
        queue.createRoutineTask({
          title: 'Concurrent routine',
          prompt: 'Run something',
          repositoryId: 'repo-a',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        const firstPromise = fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        await runnerStarted;

        const conflictRes = await fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(conflictRes.status, 409);

        const inFlightRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const inFlightBody = (await inFlightRes.json()) as { inFlight: boolean };
        assert.equal(inFlightBody.inFlight, true);

        releaseRunner?.(auditStdout([]));
        const firstRes = await firstPromise;
        assert.equal(firstRes.status, 200);
        assert.equal(calls, 1);

        const afterRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const afterBody = (await afterRes.json()) as { inFlight: boolean };
        assert.equal(afterBody.inFlight, false);

        const failingRes = await fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(failingRes.status, 502);
        const failingBody = (await failingRes.json()) as { error: string };
        assert.match(failingBody.error, /Routine audit runner failed/);
        assert.doesNotMatch(failingBody.error, /agy failed/);

        const clearedRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const clearedBody = (await clearedRes.json()) as { inFlight: boolean };
        assert.equal(clearedBody.inFlight, false);
      }
    );
  });

  it('rejects unknown repositoryIds and unknown models in apply actions', () => {
    const db = new AppDatabase(':memory:');
    try {
      const queue = new TaskQueue(db);
      const routine = queue.createRoutineTask({
        title: 'Repo routine',
        prompt: 'Audit repo',
        repositoryId: 'repo-a',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });

      assert.throws(
        () =>
          applyRoutineAuditAction(
            queue,
            {
              type: 'update_routine',
              routineId: routine.id,
              patch: { repositoryIds: ['hallucinated-repo'] },
            },
            { allowedRepositoryIds: new Set(['repo-a']) }
          ),
        (err: unknown) =>
          err instanceof RoutineAuditApplyError &&
          err.statusCode === 400 &&
          /Unknown repository id/.test(err.message)
      );

      assert.throws(
        () =>
          applyRoutineAuditAction(
            queue,
            {
              type: 'update_routine',
              routineId: routine.id,
              patch: { cascade: [{ model: 'hallucinated-model', effort: 'high' }] },
            },
            { allowedModelIds: new Set(['gemini-4-argon']) }
          ),
        (err: unknown) =>
          err instanceof RoutineAuditApplyError &&
          err.statusCode === 400 &&
          /Unknown model id/.test(err.message)
      );
    } finally {
      db.close();
    }
  });

  it('aborts in-flight routine audit runner when the client disconnects', async () => {
    let seenSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | null = null;
    const runnerStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    await withAuditServer(
      {
        runner: async (invocation) => {
          seenSignal = (invocation as { signal?: AbortSignal }).signal;
          notifyStarted?.();
          return await new Promise<string>((_resolve, reject) => {
            seenSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        },
      },
      async ({ baseUrl }) => {
        const clientAbort = new AbortController();
        const reqPromise = fetch(`${baseUrl}/api/routines/audit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
          signal: clientAbort.signal,
        }).catch(() => null);

        await runnerStarted;
        assert.ok(seenSignal, 'audit runner should receive an AbortSignal');
        assert.equal(seenSignal.aborted, false);

        clientAbort.abort();
        await reqPromise;

        // Wait briefly for server socket close to propagate to the AbortController.
        for (let i = 0; i < 20 && !seenSignal.aborted; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(seenSignal.aborted, true);

        const afterRes = await fetch(`${baseUrl}/api/routines/audit`, { headers: authHeaders });
        const afterBody = (await afterRes.json()) as { inFlight: boolean };
        assert.equal(afterBody.inFlight, false);
      }
    );
  });
});
