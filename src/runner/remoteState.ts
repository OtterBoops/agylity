import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logs/logger.js';

export interface PersistedRunnerState {
  runnerId: string;
  runnerName: string;
  labels: string[];
  repositories: string[];
  runnerToken: string;
  coordinatorUrl: string;
  registeredAt: string;
}

export interface RunnerStateFsOps {
  mkdirSync: typeof mkdirSync;
  writeFileSync: typeof writeFileSync;
  chmodSync: typeof chmodSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const defaultRunnerStateFsOps: RunnerStateFsOps = {
  mkdirSync,
  writeFileSync,
  chmodSync,
  renameSync,
  unlinkSync,
};

export const writeRunnerStateAtomic = (
  statePath: string,
  state: PersistedRunnerState,
  fsOps: RunnerStateFsOps = defaultRunnerStateFsOps
): void => {
  fsOps.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fsOps.writeFileSync(tmpPath, JSON.stringify(state, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fsOps.chmodSync(tmpPath, 0o600);
    fsOps.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      fsOps.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
};

export const loadPersistedRunnerState = (
  statePath: string,
  log: Logger
): Partial<PersistedRunnerState> | null => {
  if (!existsSync(statePath)) return null;

  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedRunnerState> | null;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('runner state file does not contain a JSON object');
    }
    return parsed;
  } catch (err: any) {
    log.warn('Failed to load persisted runner state from %s: %s', statePath, err?.message ?? err);
    return null;
  }
};

export const savePersistedRunnerState = (
  statePath: string | undefined,
  state: PersistedRunnerState,
  log: Logger
): void => {
  if (!statePath) return;

  try {
    writeRunnerStateAtomic(statePath, state);
  } catch (err: any) {
    log.warn('Failed to persist runner state to %s: %s', statePath, err?.message ?? err);
  }
};

export interface PersistedRunnerIdentity {
  runnerId: string;
  runnerName: string;
  labels: string[];
  repositories?: string[];
  runnerToken?: string;
}

export interface RunnerIdentityOverrides {
  runnerId?: string;
  runnerName?: string;
  labels?: string[];
  repositories?: string[];
}

export const applyPersistedRunnerState = (
  current: PersistedRunnerIdentity,
  overrides: RunnerIdentityOverrides,
  statePath: string | undefined,
  log: Logger
): PersistedRunnerIdentity => {
  if (!statePath) return current;
  const parsed = loadPersistedRunnerState(statePath, log);
  if (!parsed) return current;

  const next: PersistedRunnerIdentity = { ...current };
  // An explicit flag or env var must outrank the file, or a rotated credential can never take effect.
  if (!next.runnerToken && typeof parsed.runnerToken === 'string' && parsed.runnerToken) {
    next.runnerToken = parsed.runnerToken;
  }
  if (!overrides.runnerId?.trim() && typeof parsed.runnerId === 'string' && parsed.runnerId) {
    next.runnerId = parsed.runnerId;
  }
  if (!overrides.runnerName?.trim() && typeof parsed.runnerName === 'string' && parsed.runnerName) {
    next.runnerName = parsed.runnerName;
  }
  if (Array.isArray(parsed.labels) && (!overrides.labels || overrides.labels.length === 0)) {
    next.labels = parsed.labels.map(String);
  }
  if (
    Array.isArray(parsed.repositories) &&
    (!overrides.repositories || overrides.repositories.length === 0)
  ) {
    next.repositories = parsed.repositories.map(String);
  }
  return next;
};
