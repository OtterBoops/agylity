import type http from 'node:http';
import { sendJson } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { DEFAULT_DISPATCH_MODEL } from '../../shared/models.js';
import { extractClientIp } from '../../net/ip.js';
import { clearAuthFailures, recordAuthFailure } from '../authFailures.js';
import { logger } from '../../logs/logger.js';
import { BUILTIN_DEFAULTS } from '../../config/registry.js';
import { Coordinator } from '../../coordinator/coordinator.js';
import {
  CANONICAL_AGY_MODELS,
  normalizeCascade,
  resolveConcreteModelId,
  type CascadeHop,
  type ReasoningEffort,
} from '../../coordinator/models.js';

const coordinatorCache = new WeakMap<WebServerOptions, Coordinator>();

const knownModelIds = (options: WebServerOptions): readonly string[] => [
  ...CANONICAL_AGY_MODELS.map((m) => m.id),
  ...(options.modelCatalog?.getModels() ?? []).map((m) => m.id),
];

interface CascadeRequestOptions {
  fallbackModel?: string;
  fallbackEffort?: ReasoningEffort;
  knownModels?: readonly string[];
}

type CascadeParseResult = { ok: true; cascade: CascadeHop[] } | { ok: false; error: string };

const parseCascadeRequest = (
  raw: unknown,
  options: CascadeRequestOptions = {}
): CascadeParseResult => {
  const fallbackModel = options.fallbackModel?.trim() || DEFAULT_DISPATCH_MODEL;

  if (raw === undefined || raw === null) {
    const seeded = options.fallbackEffort
      ? [{ model: fallbackModel, effort: options.fallbackEffort }]
      : [{ model: fallbackModel }];
    return { ok: true, cascade: normalizeCascade(seeded, fallbackModel) };
  }

  if (!Array.isArray(raw)) {
    return { ok: false, error: 'cascade must be an array of { model, effort } hops' };
  }
  if (raw.length === 0) {
    return { ok: false, error: 'cascade must contain at least one hop' };
  }

  const known = new Set<string>([
    ...CANONICAL_AGY_MODELS.map((m) => m.id),
    ...(options.knownModels ?? []),
  ]);

  for (let index = 0; index < raw.length; index += 1) {
    const hop: unknown = raw[index];
    if (hop === null || typeof hop !== 'object' || Array.isArray(hop)) {
      return {
        ok: false,
        error: `cascade[${index}] must be an object with a model and an effort`,
      };
    }
    const model = (hop as { model?: unknown }).model;
    if (typeof model !== 'string' || model.trim() === '') {
      return { ok: false, error: `cascade[${index}].model must be a non-empty string` };
    }
    const concrete = resolveConcreteModelId(model, fallbackModel);
    if (!known.has(concrete)) {
      return { ok: false, error: `cascade[${index}].model '${model}' is not a known model` };
    }
    const effort = (hop as { effort?: unknown }).effort;
    if (effort !== undefined && effort !== null && typeof effort !== 'string') {
      return { ok: false, error: `cascade[${index}].effort must be a string` };
    }
  }

  return { ok: true, cascade: normalizeCascade(raw, fallbackModel) };
};

/** Every write path validates a cascade against the same catalog and dispatch default. */
const cascadeOptions = (options: WebServerOptions): CascadeRequestOptions => {
  const resolved = options.configStore.resolveConfig();
  return {
    fallbackModel: resolved.defaultDispatchModel || BUILTIN_DEFAULTS.defaultDispatchModel,
    fallbackEffort: resolved.defaultDispatchEffort || BUILTIN_DEFAULTS.defaultDispatchEffort,
    knownModels: knownModelIds(options),
  };
};

export const cascadeFromBody = (raw: unknown, options: WebServerOptions): CascadeParseResult =>
  parseCascadeRequest(raw, cascadeOptions(options));

/** A body with no cascade takes the configured default rather than an implicit model. */
export const configuredCascade = (options: WebServerOptions): CascadeHop[] => {
  const parsed = cascadeFromBody(undefined, options);
  return parsed.ok ? parsed.cascade : [];
};

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export const resolveCoordinator = (options: WebServerOptions): Coordinator => {
  if (options.coordinator) {
    return options.coordinator;
  }
  let cached = coordinatorCache.get(options);
  if (!cached) {
    cached = new Coordinator({
      configStore: options.configStore,
      sentryState: options.sentryState,
      notifier: options.notifier,
      logger: options.logger ? options.logger.child('coordinator') : logger.child('coordinator'),
    });
    coordinatorCache.set(options, cached);
  }
  return cached;
};

const extractRunnerToken = (req: http.IncomingMessage): string | undefined => {
  const headerToken = req.headers['x-agylity-runner-token'];
  if (typeof headerToken === 'string' && headerToken.trim() !== '') {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token !== '') return token;
  }
  return undefined;
};

const runnerRequestPathname = (req: http.IncomingMessage): string => {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
};

/** A runner 401 and a 200 are recorded synchronously, so the counter never lags the verdict. */
export const noteRunnerAuth = (
  req: http.IncomingMessage,
  options: WebServerOptions,
  authenticated: boolean
): { clientIp: string; lockedOut: boolean } => {
  const resolved = options.configStore?.resolveConfig();
  const clientIp = extractClientIp(
    req,
    resolved?.trustedProxies ?? false,
    resolved?.trustedProxyRanges ?? [],
    resolved?.trustedProxyHeader ?? 'xff'
  );
  if (authenticated) {
    clearAuthFailures(clientIp, 'runner');
    return { clientIp, lockedOut: false };
  }
  const lockedOut = recordAuthFailure(clientIp, 'runner');
  if (lockedOut) {
    (options.logger ?? logger.child('web')).warn(
      'Runner auth lockout engaged for IP: %s (10 failed attempts)',
      clientIp
    );
  }
  return { clientIp, lockedOut };
};

/** One 401 path for every runner-authenticated route, so the failure counter cannot be skipped. */
export const requireRunnerAuth = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  coordinator: Coordinator
): ReturnType<Coordinator['authenticateRunner']> | null => {
  const auth = coordinator.authenticateRunner(extractRunnerToken(req));
  if (!auth.authenticated) {
    const { clientIp } = noteRunnerAuth(req, options, false);
    // The presented token never reaches a log: only the peer and the route it tried.
    (options.logger ?? logger.child('web')).warn(
      'Rejected unauthorized runner token from IP: %s (path: %s)',
      clientIp,
      runnerRequestPathname(req)
    );
    sendJson(res, 401, { error: 'Unauthorized runner token' });
    return null;
  }
  noteRunnerAuth(req, options, true);
  return auth;
};
