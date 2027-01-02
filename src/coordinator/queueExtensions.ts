import { createHash, randomBytes } from 'node:crypto';
import {
  RUNNER_EXTENSION_KIND_VALUES,
  RUNNER_EXTENSION_NAME_RE,
  type RunnerExtensionKind,
  type RunnerExtensionPayload,
  type RunnerExtensionRecord,
  type RunnerExtensionsBundle,
} from '../shared/contracts.js';
import { deleteRowById, type QueueContext } from './queueContext.js';
import { bitFlag } from './queueValues.js';

export const RUNNER_EXTENSION_NAME_MAX_LENGTH = 64;

const KIND_SET: ReadonlySet<string> = new Set(RUNNER_EXTENSION_KIND_VALUES);

export class RunnerExtensionError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 409 = 400
  ) {
    super(message);
    this.name = 'RunnerExtensionError';
  }
}

export interface CreateRunnerExtensionInput {
  id?: string;
  kind: RunnerExtensionKind;
  name: string;
  description?: string;
  content: string;
  enabled?: boolean;
}

export interface UpdateRunnerExtensionPatch {
  kind?: RunnerExtensionKind;
  name?: string;
  description?: string;
  content?: string;
  enabled?: boolean;
}

export interface ListRunnerExtensionsOptions {
  kind?: RunnerExtensionKind;
  enabledOnly?: boolean;
}

const normalizeKind = (raw: unknown): RunnerExtensionKind => {
  if (typeof raw !== 'string' || !KIND_SET.has(raw)) {
    throw new RunnerExtensionError("kind must be 'skill' or 'rule'", 400);
  }
  return raw as RunnerExtensionKind;
};

const normalizeName = (raw: unknown): string => {
  if (typeof raw !== 'string') {
    throw new RunnerExtensionError('name must be a non-empty slug', 400);
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > RUNNER_EXTENSION_NAME_MAX_LENGTH ||
    !RUNNER_EXTENSION_NAME_RE.test(trimmed)
  ) {
    throw new RunnerExtensionError(
      `name must match ${RUNNER_EXTENSION_NAME_RE.source} and be at most ${RUNNER_EXTENSION_NAME_MAX_LENGTH} characters`,
      400
    );
  }
  return trimmed;
};

const normalizeContent = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RunnerExtensionError('content must be a non-empty string', 400);
  }
  return raw;
};

const normalizeDescription = (raw: unknown): string => {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new RunnerExtensionError('description must be a string', 400);
  }
  return raw.trim();
};

const mapRowToRunnerExtension = (row: Record<string, any>): RunnerExtensionRecord => ({
  id: String(row.id),
  kind: row.kind === 'rule' ? 'rule' : 'skill',
  name: String(row.name),
  description: String(row.description ?? ''),
  content: String(row.content),
  enabled: row.enabled !== 0,
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const comparePayload = (a: RunnerExtensionPayload, b: RunnerExtensionPayload): number =>
  a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** Uses code-unit sorting so the digest never varies with the host locale. */
export const computeRunnerExtensionsHash = (
  extensions: readonly RunnerExtensionPayload[]
): string => {
  const canonical = [...extensions]
    .sort(comparePayload)
    .map(({ kind, name, description, content }) => ({ kind, name, description, content }));
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
};

const isUniqueConstraintError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
};

export const listRunnerExtensions = (
  ctx: QueueContext,
  options: ListRunnerExtensionsOptions = {}
): RunnerExtensionRecord[] => {
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (options.kind) {
    conditions.push('kind = ?');
    params.push(options.kind);
  }
  if (options.enabledOnly) {
    conditions.push('enabled = 1');
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = ctx.rawDb
    .prepare(`SELECT * FROM runner_extensions ${where} ORDER BY kind ASC, name ASC`)
    .all(...params) as Array<Record<string, any>>;
  return rows.map(mapRowToRunnerExtension);
};

export const getRunnerExtension = (
  ctx: QueueContext,
  id: string
): RunnerExtensionRecord | undefined => {
  const row = ctx.rawDb.prepare('SELECT * FROM runner_extensions WHERE id = ?').get(id) as
    Record<string, any> | undefined;
  return row ? mapRowToRunnerExtension(row) : undefined;
};

export const createRunnerExtension = (
  ctx: QueueContext,
  input: CreateRunnerExtensionInput
): RunnerExtensionRecord => {
  const id = input.id?.trim() || `ext-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const kind = normalizeKind(input.kind);
  const name = normalizeName(input.name);
  const description = normalizeDescription(input.description);
  const content = normalizeContent(input.content);
  const enabled = input.enabled !== false;
  const now = new Date().toISOString();

  try {
    ctx.rawDb
      .prepare(
        `INSERT INTO runner_extensions (id, kind, name, description, content, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, kind, name, description, content, bitFlag(enabled), now, now);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new RunnerExtensionError(`A ${kind} extension named '${name}' already exists`, 409);
    }
    throw err;
  }

  ctx.invalidateRunnerExtensionsCache();
  return getRunnerExtension(ctx, id)!;
};

export const updateRunnerExtension = (
  ctx: QueueContext,
  id: string,
  patch: UpdateRunnerExtensionPatch
): RunnerExtensionRecord | undefined => {
  const existing = getRunnerExtension(ctx, id);
  if (!existing) return undefined;

  const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : existing.kind;
  const name = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
  const description =
    patch.description !== undefined
      ? normalizeDescription(patch.description)
      : existing.description;
  const content = patch.content !== undefined ? normalizeContent(patch.content) : existing.content;
  const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled;
  const now = new Date().toISOString();

  try {
    ctx.rawDb
      .prepare(
        `UPDATE runner_extensions
         SET kind = ?, name = ?, description = ?, content = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(kind, name, description, content, bitFlag(enabled), now, id);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new RunnerExtensionError(`A ${kind} extension named '${name}' already exists`, 409);
    }
    throw err;
  }

  ctx.invalidateRunnerExtensionsCache();
  return getRunnerExtension(ctx, id);
};

export const deleteRunnerExtension = (ctx: QueueContext, id: string): boolean => {
  const deleted = deleteRowById(ctx.rawDb, 'runner_extensions', id);
  if (deleted) ctx.invalidateRunnerExtensionsCache();
  return deleted;
};

export const getRunnerExtensionsBundle = (ctx: QueueContext): RunnerExtensionsBundle => {
  if (ctx.runnerExtensionsBundleCache) {
    return ctx.runnerExtensionsBundleCache;
  }
  const extensions: RunnerExtensionPayload[] = listRunnerExtensions(ctx, { enabledOnly: true }).map(
    ({ kind, name, description, content }) => ({ kind, name, description, content })
  );
  const bundle: RunnerExtensionsBundle = {
    hash: computeRunnerExtensionsHash(extensions),
    extensions,
  };
  ctx.runnerExtensionsBundleCache = bundle;
  return bundle;
};

export const getRunnerExtensionsHash = (ctx: QueueContext): string =>
  getRunnerExtensionsBundle(ctx).hash;
