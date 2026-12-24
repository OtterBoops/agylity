import {
  ALL_EFFORTS,
  CANONICAL_AGY_MODELS,
  CATALOG_BY_ID,
  DEFAULT_MODEL_BY_POOL_GROUP,
  isOrchestratorModelId,
  type AgyModelCatalogEntry,
  type ReasoningEffort,
} from './models.js';
import { extractCliJsonPayload } from '../sentry/client.js';
import { defaultExecFileAsync, type ExecFileAsyncFn } from '../sentry/discovery.js';
import { poolGroupForModelConfig } from '../sentry/models.js';
import { logger, type Logger } from '../logs/logger.js';

interface AgyRawModel {
  id: string;
  label?: string;
}

const EFFORT_SUFFIX_RE = /-(xhigh|low|medium|high)$/i;
const LABEL_EFFORT_SUFFIX_RE = /\s*\((xhigh|low|medium|high)\)\s*$/i;

const isReasoningEffort = (value: string): value is ReasoningEffort =>
  (ALL_EFFORTS as readonly string[]).includes(value);

export const baseModelId = (id: string): string => id.trim().replace(EFFORT_SUFFIX_RE, '');

export const effortSuffixOf = (id: string): ReasoningEffort | undefined => {
  const match = EFFORT_SUFFIX_RE.exec(id.trim());
  const suffix = match?.[1]?.toLowerCase();
  return suffix && isReasoningEffort(suffix) ? suffix : undefined;
};

const baseModelLabel = (label: string | undefined, id: string): string => {
  const stripped = (label ?? '').trim().replace(LABEL_EFFORT_SUFFIX_RE, '').trim();
  return stripped !== '' ? stripped : baseModelId(id);
};

const defaultEffortFor = (id: string, supported: readonly ReasoningEffort[]): ReasoningEffort => {
  const declared = CATALOG_BY_ID.get(id)?.defaultEffort;
  if (declared && supported.includes(declared)) return declared;
  if (supported.includes('medium')) return 'medium';
  if (supported.includes('high')) return 'high';
  return supported[0] ?? 'medium';
};

interface GroupedModelCatalog {
  models: AgyModelCatalogEntry[];
  unattributed: string[];
}

export const groupAgyModels = (raw: readonly AgyRawModel[]): GroupedModelCatalog => {
  const groups = new Map<
    string,
    {
      label: string;
      poolGroup: ReturnType<typeof poolGroupForModelConfig>;
      efforts: Set<ReasoningEffort>;
    }
  >();
  const unattributed: string[] = [];

  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (id === '') continue;

    const base = baseModelId(id);
    const poolGroup = poolGroupForModelConfig({
      modelId: base,
      label: baseModelLabel(item.label, id),
    });
    if (!poolGroup) {
      if (!unattributed.includes(base)) unattributed.push(base);
      continue;
    }

    const effort = effortSuffixOf(id);
    const existing = groups.get(base);
    if (existing) {
      if (effort) existing.efforts.add(effort);
    } else {
      groups.set(base, {
        label: baseModelLabel(item.label, id),
        poolGroup,
        efforts: new Set(effort ? [effort] : []),
      });
    }
  }

  const models: AgyModelCatalogEntry[] = [];
  for (const [id, group] of groups) {
    const advertised = ALL_EFFORTS.filter((e) => group.efforts.has(e));
    // Only an advertised suffix set or a bundled declaration proves a model takes an effort;
    // a bare listing (orchestrator routes) must carry none so dispatch omits `--effort`.
    const supported =
      advertised.length > 0 ? advertised : [...(CATALOG_BY_ID.get(id)?.supportedEfforts ?? [])];
    models.push({
      id,
      label: group.label,
      poolGroup: group.poolGroup!.poolGroup,
      defaultEffort: defaultEffortFor(id, supported),
      supportedEfforts: supported,
    });
  }

  return { models: applyPoolGroupDefaults(models), unattributed };
};

const applyPoolGroupDefaults = (models: AgyModelCatalogEntry[]): AgyModelCatalogEntry[] => {
  const poolGroups = Object.keys(DEFAULT_MODEL_BY_POOL_GROUP) as Array<
    keyof typeof DEFAULT_MODEL_BY_POOL_GROUP
  >;

  for (const poolGroup of poolGroups) {
    const candidates = models.filter((m) => m.poolGroup === poolGroup);
    if (candidates.length === 0) continue;
    const concrete = candidates.filter((m) => !isOrchestratorModelId(m.id));
    const selectable = concrete.length > 0 ? concrete : candidates;
    const chosen = selectable.some((m) => m.id === DEFAULT_MODEL_BY_POOL_GROUP[poolGroup])
      ? DEFAULT_MODEL_BY_POOL_GROUP[poolGroup]
      : selectable[0]!.id;
    for (const candidate of candidates) {
      candidate.defaultForGroup = candidate.id === chosen;
    }
  }
  return models;
};

export const parseAgyModelsOutput = (stdout: string): AgyRawModel[] => {
  let payload: any;
  try {
    payload = extractCliJsonPayload(stdout);
  } catch {
    return [];
  }
  const list = payload?.command?.data?.models ?? payload?.models;
  if (!Array.isArray(list)) return [];
  // A disabled entry is offered for display only, so cataloguing it would dispatch a model that cannot run.
  return list
    .filter(
      (m: any): m is AgyRawModel =>
        typeof m?.id === 'string' && m.id.trim() !== '' && m.disabled !== true
    )
    .map((m: any) => ({ id: m.id, label: typeof m.label === 'string' ? m.label : undefined }));
};

export interface ModelCatalogProvider {
  getModels(): AgyModelCatalogEntry[];
  refreshModels(): Promise<AgyModelCatalogEntry[]>;
  getUnattributedModels(): string[];
}

interface DynamicModelCatalogOptions {
  agyBinPath?: string;
  execFileFn?: ExecFileAsyncFn;
  ttlMs?: number;
  timeoutMs?: number;
  logger?: Logger;
  initialCatalog?: readonly AgyModelCatalogEntry[];
  isUpdateInFlight?: () => boolean;
}

export class DynamicModelCatalog implements ModelCatalogProvider {
  private static readonly DEFAULT_TTL_MS = 5 * 60 * 1000;
  private static readonly DEFAULT_TIMEOUT_MS = 15000;
  private static readonly FAILURE_BACKOFF_MS = 60 * 1000;

  private readonly agyBinPath: string;
  private readonly execFileFn: ExecFileAsyncFn;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly log: Logger;
  private readonly isUpdateInFlight: () => boolean;
  private cached: AgyModelCatalogEntry[];
  private unattributed: string[] = [];
  private lastFetchedAt = 0;
  private nextAttemptAt = 0;
  private inFlight: Promise<AgyModelCatalogEntry[]> | null = null;

  constructor(options: DynamicModelCatalogOptions = {}) {
    this.agyBinPath =
      options.agyBinPath ?? process.env.REMOTE_AGY_BIN_PATH ?? process.env.AGY_BIN_PATH ?? 'agy';
    this.execFileFn = options.execFileFn ?? defaultExecFileAsync;
    this.ttlMs = options.ttlMs ?? DynamicModelCatalog.DEFAULT_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DynamicModelCatalog.DEFAULT_TIMEOUT_MS;
    this.log = options.logger ?? logger.child('catalog');
    this.isUpdateInFlight = options.isUpdateInFlight ?? (() => false);
    this.cached = [...(options.initialCatalog ?? CANONICAL_AGY_MODELS)];
  }

  public getModels(): AgyModelCatalogEntry[] {
    const now = Date.now();
    if (
      !this.isUpdateInFlight() &&
      now >= this.nextAttemptAt &&
      now - this.lastFetchedAt >= this.ttlMs
    ) {
      void this.refreshModels();
    }
    return this.cached;
  }

  public getUnattributedModels(): string[] {
    return this.unattributed;
  }

  public async refreshModels(): Promise<AgyModelCatalogEntry[]> {
    if (this.inFlight) return this.inFlight;
    if (this.isUpdateInFlight()) return this.cached;

    this.inFlight = this.query()
      .catch((err: unknown) => {
        this.nextAttemptAt = Date.now() + DynamicModelCatalog.FAILURE_BACKOFF_MS;
        this.log.debug(
          'Model catalog refresh failed, serving %d cached entries: %s',
          this.cached.length,
          err instanceof Error ? err.message : String(err)
        );
        return this.cached;
      })
      .finally(() => {
        this.inFlight = null;
      });

    return this.inFlight;
  }

  private async query(): Promise<AgyModelCatalogEntry[]> {
    const startedAt = Date.now();
    const { stdout } = await this.execFileFn(
      this.agyBinPath,
      ['--output-format', 'json', 'models'],
      { timeout: this.timeoutMs, windowsHide: true }
    );

    const grouped = groupAgyModels(parseAgyModelsOutput(stdout));
    this.lastFetchedAt = Date.now();
    this.nextAttemptAt = 0;
    this.unattributed = grouped.unattributed;

    if (grouped.unattributed.length > 0) {
      this.log.warn(
        'Model catalog: no quota pool for %s; excluded so dispatch stays locked',
        grouped.unattributed.join(', ')
      );
    }

    if (grouped.models.length === 0) {
      return this.cached;
    }

    this.cached = grouped.models;
    this.log.debug(
      'Model catalog refreshed from agy models: %d models in %dms',
      this.cached.length,
      Date.now() - startedAt
    );
    return this.cached;
  }
}
