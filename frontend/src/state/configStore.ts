import { createStore } from './store';
import { getConfig, writeConfigEnvelope } from '../api';
import { ALL_SETTINGS_FIELDS, normalizeModelId, toDisplay } from '../config/fields';
import type { ConfigData, NotificationDestination, PoolGroup } from '../types';
import { duplicateDiscordBotError } from '../../../src/shared/destinations.ts';
import {
  adoptLegacyNotificationTypes,
  DEFAULT_NOTIFICATION_TYPES,
  NOTIFICATION_KIND_VALUES,
  normalizeNotificationPingEvents,
} from '../../../src/shared/notificationKinds.ts';

export interface ConfigState {
  config: ConfigData;
  loading: boolean;
  saving: boolean;
  error: string | null;
  drafts: Record<string, unknown>;
}

const initialState: ConfigState = {
  config: { resolved: {}, overrides: {} },
  loading: false,
  saving: false,
  error: null,
  drafts: {},
};

export const configStore = createStore<ConfigState>(initialState);

export interface ConfigWriteResult extends ConfigData {
  success: boolean;
  cleared?: string[];
}

export interface PoolPolicy {
  alertsEnabled: boolean;
  dispatchEnabled: boolean;
}

const FIELD_INDEX = new Map(ALL_SETTINGS_FIELDS.map((field) => [field.key, field]));

const SECRET_MASKS = new Set(['••••••••', '********']);

/** A stored secret arrives as the mask; the input stays empty and the placeholder says so. */
export const editableSecretValue = (value: string): string =>
  SECRET_MASKS.has(value.trim()) ? '' : value;

const POOL_GROUPS: readonly PoolGroup[] = ['gemini', 'claude'];

// Gemini ships on out of the box; the Claude bucket stays off so it cannot drain credits unattended.
export const POOL_POLICY_DEFAULTS: Record<PoolGroup, PoolPolicy> = {
  gemini: { alertsEnabled: true, dispatchEnabled: true },
  claude: { alertsEnabled: false, dispatchEnabled: false },
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asBool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

const normalizeDestinationConfig = (
  config: Record<string, unknown> | undefined
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(config ?? {}).map(([field, value]) => [
      field,
      typeof value === 'string' || value == null ? (value ?? '') : String(value),
    ])
  );

export const normalizeDestinations = (raw: unknown): NotificationDestination[] =>
  Array.isArray(raw)
    ? raw.map((entry: any) => ({
        id: String(entry?.id ?? ''),
        type: entry?.type === 'webhook' ? 'webhook' : 'discord',
        label: String(entry?.label ?? ''),
        enabled: entry?.enabled !== false,
        pingOwner: entry?.pingOwner !== false,
        config: normalizeDestinationConfig(entry?.config),
      }))
    : [];

// The backend parses this string as a flat header map, so a typo has to fail here, not on delivery.
export const customHeadersError = (destination: NotificationDestination): string | null => {
  if (destination.type !== 'webhook') return null;
  const raw = String(destination.config.customHeaders ?? '').trim();
  if (raw === '' || SECRET_MASKS.has(raw)) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'Custom headers must be a JSON object';
    }
    return null;
  } catch {
    return 'Custom headers must be valid JSON';
  }
};

const destinationProblem = (destinations: NotificationDestination[]): string | null =>
  destinations.map(customHeadersError).find((problem) => problem !== null) ??
  duplicateDiscordBotError(destinations);

const canonicalPoolPolicies = (raw: unknown): Record<PoolGroup, PoolPolicy> => {
  const record = asRecord(raw);
  return Object.fromEntries(
    POOL_GROUPS.map((group) => {
      const policy = asRecord(record[group]);
      const defaults = POOL_POLICY_DEFAULTS[group];
      return [
        group,
        {
          alertsEnabled: asBool(policy.alertsEnabled, defaults.alertsEnabled),
          dispatchEnabled: asBool(policy.dispatchEnabled, defaults.dispatchEnabled),
        },
      ];
    })
  ) as Record<PoolGroup, PoolPolicy>;
};

const canonicalNotificationTypes = (raw: unknown): Record<string, boolean> => {
  const merged = {
    ...DEFAULT_NOTIFICATION_TYPES,
    ...asRecord(adoptLegacyNotificationTypes(raw)),
  } as Record<string, unknown>;
  const kinds: Record<string, boolean> = {};
  for (const kind of NOTIFICATION_KIND_VALUES) {
    kinds[kind] = asBool(merged[kind], DEFAULT_NOTIFICATION_TYPES[kind]);
  }
  return kinds;
};

// A switch flipped on and back off leaves the canonical form equal to the server's, so it drops out of the dirty set.
const STRUCTURED_KEYS: Record<string, (raw: unknown) => unknown> = {
  coordinatorEnabled: (raw) => raw === true,
  poolGroupPolicies: canonicalPoolPolicies,
  notificationTypes: canonicalNotificationTypes,
  notificationSendEnabled: (raw) => raw !== false,
  notificationPingsEnabled: (raw) => raw !== false,
  notificationPingEvents: (raw) => normalizeNotificationPingEvents(raw),
  destinations: (raw) => normalizeDestinations(raw),
};

const sameValue = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const isSecretField = (config: ConfigData, key: string): boolean => {
  if (config.secretsMeta && Object.hasOwn(config.secretsMeta, key)) return true;
  const lower = key.toLowerCase();
  return (
    lower.endsWith('token') ||
    lower.endsWith('secret') ||
    lower.endsWith('password') ||
    lower.endsWith('key') ||
    lower.includes('csrf') ||
    lower.includes('webhookurl')
  );
};

const canonical = (key: string, raw: string): string =>
  key === 'defaultDispatchModel' ? normalizeModelId(raw) : raw;

const parseDraftValue = (key: string, raw: string): unknown => {
  const field = FIELD_INDEX.get(key);
  if (!field) return raw;
  if (field.type === 'number') {
    if (raw.trim() === '') return undefined;
    const num = Number(raw);
    return Number.isFinite(num) ? num : undefined;
  }
  if (field.type === 'list') {
    const entries = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (field.itemType !== 'number') return entries;
    return entries.map((entry) => {
      const num = Number(entry);
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error(
          `${field.label} must be a list of positive numbers; "${entry}" is not one.`
        );
      }
      return num;
    });
  }
  if (field.type === 'select' && (raw === 'true' || raw === 'false')) return raw === 'true';
  if (field.type === 'boolean') return raw === 'true';
  return raw;
};

export const setDraft = (key: string, value: unknown): void => {
  configStore.setState((prev) => ({ ...prev, drafts: { ...prev.drafts, [key]: value } }));
};

export const clearDraft = (key: string): void => {
  configStore.setState((prev) => {
    if (!Object.hasOwn(prev.drafts, key)) return prev;
    const drafts = { ...prev.drafts };
    delete drafts[key];
    return { ...prev, drafts };
  });
};

export const clearAllDrafts = (): void => {
  configStore.setState((prev) => ({ ...prev, drafts: {}, error: null }));
};

export const dirtyKeys = (config: ConfigData): string[] => {
  const drafts = configStore.getState().drafts;
  const overrides = config.overrides ?? {};
  const resolved = config.resolved ?? {};
  const dirty: string[] = [];

  for (const [key, draft] of Object.entries(drafts)) {
    const canonicalize = STRUCTURED_KEYS[key];
    if (canonicalize) {
      if (!sameValue(canonicalize(draft), canonicalize(resolved[key]))) dirty.push(key);
      continue;
    }
    if (isSecretField(config, key)) {
      if (String(draft).trim() !== '') dirty.push(key);
      continue;
    }
    const raw = String(draft);
    const current = toDisplay(overrides[key] ?? resolved[key]);
    if (canonical(key, raw) === canonical(key, current)) continue;
    // Blank only counts as dirty when an override exists behind it: saving it is a clear, not a no-op.
    if (raw === '' && !Object.hasOwn(overrides, key)) continue;
    dirty.push(key);
  }

  return dirty;
};

export const refreshConfig = async (): Promise<ConfigData> => {
  configStore.setState((prev) => ({ ...prev, loading: true, error: null }));
  try {
    const data = await getConfig();
    configStore.setState((prev) => ({ ...prev, config: data, loading: false, error: null }));
    return data;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    configStore.setState((prev) => ({ ...prev, loading: false, error: message }));
    return configStore.getState().config;
  }
};

const submitWrite = async (
  set: Record<string, unknown>,
  clear: string[],
  savedKeys: string[]
): Promise<ConfigWriteResult> => {
  configStore.setState((prev) => ({ ...prev, saving: true, error: null }));
  try {
    const res = await writeConfigEnvelope({ set, clear });
    const hasConfig = Boolean(res.resolved && res.overrides);
    configStore.setState((prev) => {
      const drafts = { ...prev.drafts };
      for (const key of savedKeys) delete drafts[key];
      return {
        config: hasConfig
          ? {
              resolved: res.resolved,
              overrides: res.overrides,
              sources: res.sources ?? prev.config.sources,
              secretsMeta: res.secretsMeta,
              destinationsMeta: res.destinationsMeta ?? prev.config.destinationsMeta,
            }
          : prev.config,
        drafts,
        loading: false,
        saving: false,
        error: null,
      };
    });
    if (!hasConfig) await refreshConfig();
    return res;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    configStore.setState((prev) => ({ ...prev, saving: false, error: message }));
    throw err;
  }
};

export const saveDrafts = async (): Promise<ConfigWriteResult> => {
  const state = configStore.getState();
  const scope = dirtyKeys(state.config);

  if (scope.length === 0) {
    return { success: true, cleared: [], ...state.config };
  }

  if (scope.includes('destinations')) {
    const problem = destinationProblem(normalizeDestinations(state.drafts.destinations));
    if (problem) {
      configStore.setState((prev) => ({ ...prev, error: problem }));
      throw new Error(problem);
    }
  }

  const set: Record<string, unknown> = {};
  const clear: string[] = [];
  const savedKeys: string[] = [];

  for (const key of scope) {
    const canonicalize = STRUCTURED_KEYS[key];
    if (canonicalize) {
      set[key] = canonicalize(state.drafts[key]);
      savedKeys.push(key);
      continue;
    }
    const raw = String(state.drafts[key]);
    if (isSecretField(state.config, key)) {
      set[key] = raw.trim();
      savedKeys.push(key);
      continue;
    }
    if (raw === '') {
      // Clear, never set '': an empty override would pin the field instead of falling back to its default.
      clear.push(key);
      savedKeys.push(key);
      continue;
    }
    let value: unknown;
    try {
      value = parseDraftValue(key, raw);
    } catch (err: unknown) {
      configStore.setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
      }));
      throw err;
    }
    if (value === undefined) continue; // an unparsable row stays dirty rather than vanishing
    set[key] = value;
    savedKeys.push(key);
  }

  if (Object.keys(set).length === 0 && clear.length === 0) {
    return { success: true, cleared: [], ...state.config };
  }
  return submitWrite(set, clear, savedKeys);
};
