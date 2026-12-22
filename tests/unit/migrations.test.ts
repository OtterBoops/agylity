import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from '../../src/storage/migrations.js';

const LEGACY_ROUTINE_TASKS = `
  CREATE TABLE routine_tasks (
    id TEXT PRIMARY KEY,
    task_number INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    models_json TEXT NOT NULL DEFAULT '[]',
    auto_create_pr INTEGER NOT NULL DEFAULT 1,
    pr_policy TEXT NOT NULL DEFAULT 'inherit',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    trigger_before_reset_hours REAL NOT NULL DEFAULT 12,
    min_headroom_percent REAL NOT NULL DEFAULT 10,
    last_triggered_reset_time TEXT,
    last_triggered_cycles_json TEXT NOT NULL DEFAULT '{}',
    last_task_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`;

const columnsOf = (raw: DatabaseSync, table: string) =>
  raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
    dflt_value: string | null;
  }>;

const routineNumberIndex = (raw: DatabaseSync) =>
  (
    raw.prepare('PRAGMA index_list(routine_tasks)').all() as Array<{
      name?: string;
      unique?: number;
    }>
  ).find((index) => index.name === 'idx_routine_tasks_number');

test('migration v11 seeds repository_ids_json from the legacy repository_id and defaults the strategy', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'schema_v11_routine_multi_repo_'));
  const raw = new DatabaseSync(path.join(dir, 'legacy.db'));
  try {
    raw.exec(LEGACY_ROUTINE_TASKS);
    // Versions 1..10 are recorded so this boot replays only the v11 tail against the old shape.
    raw.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
    const record = raw.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
    );
    for (let version = 1; version <= 10; version += 1) {
      record.run(version, `legacy_${version}`, '2026-01-01T00:00:00.000Z');
    }

    const insert = raw.prepare(
      `INSERT INTO routine_tasks (id, task_number, title, prompt, repository_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(
      'rt-a',
      1,
      'Routine A',
      'Sweep repo a',
      'agylity',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z'
    );
    insert.run(
      'rt-b',
      2,
      'Routine B',
      'Sweep repo b',
      'OtterBoops/other',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z'
    );

    applyMigrations(raw);

    const versions = (
      raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
        version: number;
      }>
    ).map((row) => Number(row.version));
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

    const columns = new Map(columnsOf(raw, 'routine_tasks').map((column) => [column.name, column]));
    assert.ok(columns.has('repository_ids_json'), 'routine_tasks.repository_ids_json must exist');
    assert.equal(columns.get('repo_strategy')?.notnull, 1);
    assert.equal(columns.get('repo_strategy')?.dflt_value, "'first_only'");
    assert.equal(columns.get('repo_cursor')?.notnull, 1);
    assert.equal(columns.get('repo_cursor')?.dflt_value, '0');
    assert.ok(columns.has('trigger_mode'), 'routine_tasks.trigger_mode must exist');
    assert.equal(columns.get('trigger_mode')?.dflt_value, "'pre_reset'");

    const rows = raw
      .prepare(
        `SELECT id, repository_id, repository_ids_json, repo_strategy, repo_cursor
         FROM routine_tasks ORDER BY id`
      )
      .all() as Array<{
      id: string;
      repository_id: string;
      repository_ids_json: string;
      repo_strategy: string;
      repo_cursor: number;
    }>;

    for (const row of rows) {
      assert.equal(
        row.repository_ids_json,
        JSON.stringify([row.repository_id]),
        `routine ${row.id} must seed its id list from repository_id`
      );
      assert.equal(row.repo_strategy, 'first_only');
      assert.equal(Number(row.repo_cursor), 0);
    }
    assert.deepEqual(
      rows.map((row) => JSON.parse(row.repository_ids_json)),
      [['agylity'], ['OtterBoops/other']]
    );
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration v12 restores the unique routine task number index after the legacy table rebuild', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'schema_v12_routine_index_'));
  const raw = new DatabaseSync(path.join(dir, 'legacy.db'));
  try {
    raw.exec(LEGACY_ROUTINE_TASKS);
    raw.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
    const record = raw.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
    );
    for (let version = 1; version <= 10; version += 1) {
      record.run(version, `legacy_${version}`, '2026-01-01T00:00:00.000Z');
    }
    // Record 13 and 14 so the v12 rebuild is the only migration that can create the index here.
    record.run(13, 'legacy_13', '2026-01-01T00:00:00.000Z');
    record.run(14, 'legacy_14', '2026-01-01T00:00:00.000Z');
    raw
      .prepare(
        `INSERT INTO routine_tasks (id, task_number, title, prompt, repository_id, created_at, updated_at)
         VALUES ('rt-legacy', 1, 'Legacy', 'Run', 'agylity', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      )
      .run();
    assert.equal(routineNumberIndex(raw), undefined, 'the legacy fixture starts without the index');

    applyMigrations(raw);

    const index = routineNumberIndex(raw);
    assert.ok(index, 'v12 must recreate idx_routine_tasks_number after dropping the old table');
    assert.equal(Number(index.unique), 1);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration v14 restores a missing routine task number index on a head database and is idempotent', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'schema_v14_routine_index_'));
  const raw = new DatabaseSync(path.join(dir, 'head.db'));
  try {
    applyMigrations(raw);
    assert.ok(routineNumberIndex(raw), 'a head database must carry the routine task number index');

    raw.exec('DROP INDEX idx_routine_tasks_number');
    raw.prepare('DELETE FROM schema_migrations WHERE version = 14').run();
    assert.equal(routineNumberIndex(raw), undefined);

    applyMigrations(raw);
    const restored = routineNumberIndex(raw);
    assert.ok(restored, 'v14 must recreate a missing routine task number index');
    assert.equal(Number(restored.unique), 1);

    raw.prepare('DELETE FROM schema_migrations WHERE version = 14').run();
    assert.doesNotThrow(() => applyMigrations(raw));
    assert.ok(routineNumberIndex(raw), 'replaying v14 over an existing index must stay idempotent');
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
