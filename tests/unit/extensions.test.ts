import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppDatabase } from '../../src/storage/db.js';
import { ConfigStore } from '../../src/config/store.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { RunnerExtensionError, TaskQueue } from '../../src/coordinator/queue.js';
import { computeRunnerExtensionsHash } from '../../src/coordinator/queueExtensions.js';
import {
  buildExtensionsPromptSuffix,
  materializeRunnerExtensions,
  resolveRunnerExtensionsDir,
} from '../../src/runner/extensions.js';
import { buildPrompt } from '../../src/runner/prompt.js';
import { RemoteSwarmRunner } from '../../src/runner/remote.js';
import { runAgentWithCascade } from '../../src/runner/agentRun.js';
import { closeWebServer, startWebServer } from '../../src/web/server.js';
import { logger } from '../../src/logs/logger.js';
import { makeTempDir } from '../e2e/harness/index.js';
import type { SpawnFn } from '../../src/runner/exec.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const WEB_TOKEN = 'test-web-token-extensions';
const RUNNER_SECRET = 'test-runner-secret-extensions';

describe('Runner extensions queue CRUD & deterministic hash', () => {
  it('supports CRUD, rejects invalid slugs and duplicate (kind, name), and hashes enabled items deterministically', () => {
    const db = new AppDatabase(':memory:');
    try {
      const queue = new TaskQueue(db);

      const emptyHash = queue.getRunnerExtensionsHash();
      assert.equal(emptyHash, computeRunnerExtensionsHash([]));
      assert.equal(emptyHash.length, 64);

      assert.throws(
        () =>
          queue.createRunnerExtension({
            kind: 'rule',
            name: 'Invalid Name!',
            content: 'nope',
          }),
        (err: unknown) => err instanceof RunnerExtensionError && err.statusCode === 400
      );

      assert.throws(
        () =>
          queue.createRunnerExtension({
            kind: 'skill',
            name: '../escape',
            content: 'nope',
          }),
        (err: unknown) => err instanceof RunnerExtensionError && err.statusCode === 400
      );

      const ruleB = queue.createRunnerExtension({
        kind: 'rule',
        name: 'zeta-rule',
        description: 'Second rule',
        content: 'Do zeta things',
      });
      const skillA = queue.createRunnerExtension({
        kind: 'skill',
        name: 'alpha-skill',
        description: 'First skill',
        content: '# Alpha\nUse alpha.',
      });
      const sameNameRule = queue.createRunnerExtension({
        kind: 'rule',
        name: 'alpha-skill',
        content: 'Rule with same slug as skill is fine',
      });

      assert.throws(
        () =>
          queue.createRunnerExtension({
            kind: 'rule',
            name: 'zeta-rule',
            content: 'duplicate',
          }),
        (err: unknown) => err instanceof RunnerExtensionError && err.statusCode === 409
      );

      const bundle = queue.getRunnerExtensionsBundle();
      assert.deepEqual(
        bundle.extensions.map((ext) => `${ext.kind}:${ext.name}`),
        ['rule:alpha-skill', 'rule:zeta-rule', 'skill:alpha-skill']
      );

      // Hash is order-independent.
      assert.equal(
        bundle.hash,
        computeRunnerExtensionsHash([
          bundle.extensions[2]!,
          bundle.extensions[0]!,
          bundle.extensions[1]!,
        ])
      );

      // Adding a disabled extension does not alter the bundle hash.
      const disabled = queue.createRunnerExtension({
        kind: 'skill',
        name: 'disabled-skill',
        content: 'Hidden',
        enabled: false,
      });
      assert.equal(queue.getRunnerExtensionsHash(), bundle.hash);
      assert.equal(queue.listRunnerExtensions().length, 4);
      assert.equal(queue.listRunnerExtensions({ kind: 'skill' }).length, 2);

      // Enabling changes the hash.
      queue.updateRunnerExtension(disabled.id, { enabled: true });
      const withEnabledHash = queue.getRunnerExtensionsHash();
      assert.notEqual(withEnabledHash, bundle.hash);

      // Updating content changes the hash.
      queue.updateRunnerExtension(ruleB.id, { content: 'Updated zeta rule' });
      assert.notEqual(queue.getRunnerExtensionsHash(), withEnabledHash);

      // Duplicate rename fails with 409.
      assert.throws(
        () => queue.updateRunnerExtension(sameNameRule.id, { name: 'zeta-rule' }),
        (err: unknown) => err instanceof RunnerExtensionError && err.statusCode === 409
      );

      assert.equal(queue.deleteRunnerExtension(skillA.id), true);
      assert.equal(queue.deleteRunnerExtension(skillA.id), false);
      assert.equal(queue.getRunnerExtension(skillA.id), undefined);
    } finally {
      db.close();
    }
  });
});

describe('Runner extensions HTTP API & hash-gated runner sync', () => {
  it('enforces auth tiers, serves CRUD and bundle endpoints, and skips bundle fetch when poll hash matches', async (t) => {
    const db = new AppDatabase(':memory:');
    const configStore = new ConfigStore(db, {
      webUiAuthToken: WEB_TOKEN,
      webUiAuthExemptLocalhost: false,
      coordinatorEnabled: true,
      runnerSharedSecret: RUNNER_SECRET,
    });
    const coordinator = new Coordinator({ configStore });
    const started = await startWebServer({
      port: 0,
      host: '127.0.0.1',
      configStore,
      coordinator,
      logger: logger.child('test-ext-web'),
    });
    const baseUrl = `http://127.0.0.1:${started.port}`;
    t.after(async () => {
      await closeWebServer(started.server);
      db.close();
    });

    const bearerHeaders = {
      Authorization: `Bearer ${WEB_TOKEN}`,
      'Content-Type': 'application/json',
    };
    const runnerHeaders = {
      Authorization: `Bearer ${RUNNER_SECRET}`,
      'Content-Type': 'application/json',
    };

    // Unauthenticated & wrong-tier requests rejected.
    const unauth = await fetch(`${baseUrl}/api/extensions`);
    assert.equal(unauth.status, 401);

    const wrongTier = await fetch(`${baseUrl}/api/runners/extensions`, { headers: bearerHeaders });
    assert.equal(wrongTier.status, 401);

    // Create via control plane.
    const createRes = await fetch(`${baseUrl}/api/extensions`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({
        kind: 'rule',
        name: 'no-force-push',
        description: 'Safety rule',
        content: 'Never run git push --force.',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string; enabled: boolean };
    assert.equal(created.enabled, true);

    // Duplicate returns 409.
    const dupRes = await fetch(`${baseUrl}/api/extensions`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({
        kind: 'rule',
        name: 'no-force-push',
        content: 'dup',
      }),
    });
    assert.equal(dupRes.status, 409);

    // List returns extension and hash.
    const listRes = await fetch(`${baseUrl}/api/extensions`, { headers: bearerHeaders });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { extensions: unknown[]; hash: string };
    assert.equal(listBody.extensions.length, 1);

    // Poll returns matching extensionsHash.
    const pollRes = await fetch(`${baseUrl}/api/tasks/poll`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ runnerId: 'r-ext-1', timeoutMs: 0 }),
    });
    assert.equal(pollRes.status, 200);
    const pollBody = (await pollRes.json()) as { extensionsHash: string };
    assert.equal(pollBody.extensionsHash, listBody.hash);

    // Runner bundle endpoint returns full bundle.
    const bundleRes = await fetch(`${baseUrl}/api/runners/extensions`, { headers: runnerHeaders });
    assert.equal(bundleRes.status, 200);
    const bundleBody = (await bundleRes.json()) as {
      hash: string;
      extensions: Array<{ kind: string; name: string; content: string }>;
    };
    assert.equal(bundleBody.hash, listBody.hash);
    assert.equal(bundleBody.extensions.length, 1);
    assert.equal(bundleBody.extensions[0]?.name, 'no-force-push');

    // Patch and verify hash changes.
    const patchRes = await fetch(`${baseUrl}/api/extensions/${created.id}`, {
      method: 'PATCH',
      headers: bearerHeaders,
      body: JSON.stringify({ content: 'Never run git push --force or reset --hard.' }),
    });
    assert.equal(patchRes.status, 200);

    const missingPatch = await fetch(`${baseUrl}/api/extensions/does-not-exist`, {
      method: 'PATCH',
      headers: bearerHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(missingPatch.status, 404);

    // RemoteSwarmRunner fetches bundle once, skips on unchanged hash, re-fetches on change.
    const { dir, cleanup } = makeTempDir('runner_ext_sync_');
    t.after(cleanup);
    const extDir = path.join(dir, 'extensions');

    let bundleFetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/runners/extensions')) {
        bundleFetches += 1;
      }
      return origFetch(input, init);
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const runner = new RemoteSwarmRunner({
      coordinatorUrl: baseUrl,
      runnerId: 'r-sync-test',
      sharedSecret: RUNNER_SECRET,
      extensionsDir: extDir,
      pollTimeoutMs: 0,
      execFileFn: async () => ({ stdout: '{"models":[]}', stderr: '' }),
    });

    await runner.pollOnce();
    assert.equal(bundleFetches, 1, 'initial poll fetches the extensions bundle');
    assert.ok(existsSync(path.join(extDir, 'rules', 'no-force-push.md')));

    await runner.pollOnce();
    assert.equal(bundleFetches, 1, 'unchanged hash must skip fetching the bundle');

    // Add a skill on the coordinator so extensionsHash changes.
    await fetch(`${baseUrl}/api/extensions`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({
        kind: 'skill',
        name: 'audit-deps',
        description: 'Dependency audit guide',
        content: '# Audit\nRun npm audit.',
      }),
    });

    await runner.pollOnce();
    assert.equal(bundleFetches, 2, 'changed hash must trigger a fresh bundle fetch');
    assert.ok(existsSync(path.join(extDir, 'skills', 'audit-deps', 'SKILL.md')));

    // Delete the rule; next poll must prune the stale file.
    const delRes = await fetch(`${baseUrl}/api/extensions/${created.id}`, {
      method: 'DELETE',
      headers: bearerHeaders,
    });
    assert.equal(delRes.status, 200);

    await runner.pollOnce();
    assert.equal(bundleFetches, 3);
    assert.equal(existsSync(path.join(extDir, 'rules', 'no-force-push.md')), false);
    assert.ok(existsSync(path.join(extDir, 'skills', 'audit-deps', 'SKILL.md')));
  });
});

describe('Runner extension materialization & agent prompt/env wiring', () => {
  it('writes skills and rules atomically, prunes stale entries, preserves repo .agents/, and rejects unsafe names', () => {
    const { dir, cleanup } = makeTempDir('ext_materialize_');
    try {
      const repoDir = path.join(dir, 'repo');
      mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
      const extDir = path.join(dir, 'extensions');

      assert.equal(
        resolveRunnerExtensionsDir(undefined, path.join(dir, 'state', 'runner.json')),
        path.join(dir, 'state', 'extensions')
      );

      // Seed stale files to prove cleanup runs.
      mkdirSync(path.join(extDir, 'skills', 'old-skill'), { recursive: true });
      writeFileSync(path.join(extDir, 'skills', 'old-skill', 'SKILL.md'), 'stale');
      mkdirSync(path.join(extDir, 'rules'), { recursive: true });
      writeFileSync(path.join(extDir, 'rules', 'old-rule.md'), 'stale');

      const materialized = materializeRunnerExtensions(extDir, {
        hash: 'abc123',
        extensions: [
          {
            kind: 'skill',
            name: 'plain-skill',
            description: 'Needs frontmatter',
            content: '# Plain\nStep 1.',
          },
          {
            kind: 'skill',
            name: 'frontmatter-skill',
            description: 'Already has frontmatter',
            content: '---\nname: frontmatter-skill\ndescription: Custom\n---\n\nBody.',
          },
          {
            kind: 'rule',
            name: 'zero-em-dash',
            description: 'Punctuation rule',
            content: 'Never emit U+2014.',
          },
        ],
      });

      assert.equal(existsSync(path.join(extDir, 'skills', 'old-skill')), false);
      assert.equal(existsSync(path.join(extDir, 'rules', 'old-rule.md')), false);
      assert.deepEqual(readdirSync(path.join(repoDir, '.agents')), []);

      const plainSkill = readFileSync(
        path.join(extDir, 'skills', 'plain-skill', 'SKILL.md'),
        'utf8'
      );
      assert.match(plainSkill, /^---\nname: plain-skill\ndescription: "Needs frontmatter"\n---/);
      assert.match(plainSkill, /# Plain\nStep 1\./);

      const fmSkill = readFileSync(
        path.join(extDir, 'skills', 'frontmatter-skill', 'SKILL.md'),
        'utf8'
      );
      assert.equal(fmSkill, '---\nname: frontmatter-skill\ndescription: Custom\n---\n\nBody.');

      assert.equal(
        readFileSync(path.join(extDir, 'rules', 'zero-em-dash.md'), 'utf8'),
        'Never emit U+2014.'
      );

      assert.throws(() =>
        materializeRunnerExtensions(extDir, {
          hash: 'bad',
          extensions: [{ kind: 'rule', name: '../evil', description: '', content: 'boom' }],
        })
      );

      const suffix = buildExtensionsPromptSuffix(materialized);
      assert.match(suffix, /\[Coordinator Extensions\]/);
      assert.match(suffix, /### Rule: zero-em-dash \(Punctuation rule\)/);
      assert.match(suffix, /Never emit U\+2014\./);
      assert.match(suffix, /- plain-skill \(.*SKILL\.md\): Needs frontmatter/);

      assert.equal(buildExtensionsPromptSuffix(undefined), '');
      assert.equal(
        buildExtensionsPromptSuffix({ dir: extDir, hash: 'e', skills: [], rules: [] }),
        ''
      );
    } finally {
      cleanup();
    }
  });

  it('passes AGYLITY_EXTENSIONS_DIR and keeps extensions suffix across capacity failover', async () => {
    const { dir, cleanup } = makeTempDir('ext_agent_run_');
    try {
      const extDir = path.join(dir, 'extensions');
      const materialized = materializeRunnerExtensions(extDir, {
        hash: 'h1',
        extensions: [
          { kind: 'rule', name: 'strict-checks', description: '', content: 'Run all tests.' },
        ],
      });

      const task = {
        id: 't-ext-1',
        taskNumber: 1,
        title: 'Test',
        tier: 'immediate' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        repositoryId: 'r1',
        repositoryName: 'owner/repo',
        repositoryPath: dir,
        defaultBranch: 'main',
        prompt: 'Do work',
        requestedBy: 'web-ui',
        scheduleMode: 'immediate' as const,
        requiredLabels: [],
        model: 'gemini-4-argon',
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' as const },
          { model: 'gemini-4-neon', effort: 'high' as const },
        ],
        poolGroup: 'gemini' as const,
        effort: 'high' as const,
        allowOverage: false,
        pushBranch: false,
        autoCreatePr: false,
        status: 'executing' as const,
        durationMs: 0,
      };

      const built = buildPrompt(task, 'all', 'high', true, materialized);
      assert.ok(built.extensionsSuffix.includes('[Coordinator Extensions]'));
      assert.ok(built.prompt.endsWith(built.extensionsSuffix));

      const calls: Array<{ env: NodeJS.ProcessEnv; prompt: string }> = [];
      const fakeSpawn: SpawnFn = (_cmd, args, opts) => {
        const promptIndex = args.indexOf('-p');
        calls.push({
          env: opts.env ?? {},
          prompt: promptIndex >= 0 ? String(args[promptIndex + 1]) : '',
        });
        const child = new EventEmitter() as any;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 4242;
        child.exitCode = null;
        queueMicrotask(() => {
          if (calls.length === 1) {
            child.stderr.write('429 model capacity exhausted');
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 1, null);
          } else {
            child.stdout.write(JSON.stringify({ type: 'result', response: 'ok' }) + '\n');
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 0, null);
          }
        });
        return child;
      };

      const result = await runAgentWithCascade(
        task,
        {
          cwd: dir,
          branchName: 'agy/t-ext-1-test',
          baseRef: 'HEAD',
          prompt: built.prompt,
          policySuffix: built.policySuffix,
          attributionSuffix: built.attributionSuffix,
          extensionsSuffix: built.extensionsSuffix,
          extensionsDir: materialized.dir,
          primaryHop: { model: 'gemini-4-argon', effort: 'high' },
          gitIdentityEnv: {},
        },
        {
          agyBinPath: 'agy',
          timeoutMs: 5000,
          log: logger.child('test-ext-agent'),
          execDeps: {
            spawn: fakeSpawn,
            log: logger.child('test-ext-exec'),
            killProcessTree: async () => {},
          },
          inspectPartialWork: async () => ({
            dirty: true,
            statusShort: 'M file.ts',
            diffStat: ' file.ts | 1 +',
          }),
        }
      );

      assert.equal(result.failure, null);
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.env.AGYLITY_EXTENSIONS_DIR, materialized.dir);
      assert.equal(calls[1]?.env.AGYLITY_EXTENSIONS_DIR, materialized.dir);
      assert.match(calls[0]?.prompt ?? '', /\[Coordinator Extensions\]/);
      assert.match(calls[1]?.prompt ?? '', /\[Coordinator Extensions\]/);
      assert.match(calls[1]?.prompt ?? '', /Run all tests\./);
    } finally {
      cleanup();
    }
  });
});
