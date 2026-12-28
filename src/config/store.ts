import { EventEmitter } from 'node:events';
import { FORBIDDEN_CONFIG_KEYS } from './registry.js';
import {
  DestinationsSchema,
  NotificationPingEventsSchema,
  NotificationTypesSchema,
} from './env.js';
import { AppDatabase } from '../storage/db.js';
import {
  decryptDestinationSecrets,
  encryptDestinationSecrets,
  seedNotificationDestinations,
} from './destinations.js';
import {
  BUILTIN_DEFAULTS,
  CONFIG_KEY_ENV_NAMES,
  ENV_TO_CONFIG_KEY,
  parseRawEnv,
} from './registry.js';
import { type AppConfig, type ResolvedConfig } from './types.js';

interface IConfigStore {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): void;
  delete(key: string): void;
  getAll(): Record<string, unknown>;
  resolveConfig(): ResolvedConfig;
}

const normalizeKey = (key: string): keyof AppConfig | string => {
  if (typeof key !== 'string' || FORBIDDEN_CONFIG_KEYS.has(key)) {
    throw new Error(`Invalid or dangerous configuration key: ${String(key)}`);
  }
  return ENV_TO_CONFIG_KEY[key] ?? key;
};

const envSpellingOf = (key: keyof AppConfig | string): string | undefined =>
  CONFIG_KEY_ENV_NAMES[key as keyof AppConfig];

export class ConfigStore extends EventEmitter implements IConfigStore {
  private database: AppDatabase;
  private envConfig: Partial<AppConfig>;
  private defaults: AppConfig;

  constructor(dbOrPath?: string | AppDatabase, envOverride?: Partial<AppConfig>) {
    super();
    this.envConfig = envOverride ?? parseRawEnv(process.env);
    this.defaults = { ...BUILTIN_DEFAULTS };

    if (dbOrPath instanceof AppDatabase) {
      this.database = dbOrPath;
    } else {
      const activeDbPath = dbOrPath ?? process.env.DATABASE_PATH ?? 'data/agylity.db';
      this.database = new AppDatabase(activeDbPath);
    }
  }

  public getDatabase(): AppDatabase {
    return this.database;
  }

  public getAllOverrides(): Partial<AppConfig> {
    return Object.fromEntries(
      Object.entries(this.database.getAll()).map(([k, v]) => [normalizeKey(k), v])
    );
  }

  public getAll(): Record<string, unknown> {
    return this.getAllOverrides();
  }

  public isEnvControlled(key: string): boolean {
    const normKey = normalizeKey(key) as keyof AppConfig;
    if (normKey === 'notificationChannel' || normKey === 'notificationChannels') {
      return (
        this.envConfig.notificationChannels !== undefined ||
        this.envConfig.notificationChannel !== undefined
      );
    }
    return this.envConfig[normKey] !== undefined;
  }

  public resolveConfig(): ResolvedConfig {
    const overrides = this.getAllOverrides();
    const resolved: Partial<AppConfig> = {};

    for (const key of Object.keys(this.defaults) as Array<keyof AppConfig>) {
      (resolved as Record<string, unknown>)[key] =
        this.envConfig[key] ?? overrides[key] ?? this.defaults[key];
    }

    // Overrides written before the unified ping kinds carry the retired names, so every load normalises.
    resolved.notificationPingEvents = NotificationPingEventsSchema.parse(
      resolved.notificationPingEvents
    );

    // A stored `dispatch` switch predates the queued/completed split and gated both halves.
    resolved.notificationTypes = NotificationTypesSchema.parse(resolved.notificationTypes);

    // Environment variables win over SQLite overrides; within each layer plural wins over singular.
    if (this.envConfig.notificationChannels !== undefined) {
      resolved.notificationChannels = this.envConfig.notificationChannels.filter(
        (c) => c !== 'none'
      );
      resolved.notificationChannel = resolved.notificationChannels[0] ?? 'none';
    } else if (this.envConfig.notificationChannel !== undefined) {
      resolved.notificationChannel = this.envConfig.notificationChannel;
      resolved.notificationChannels =
        this.envConfig.notificationChannel !== 'none' ? [this.envConfig.notificationChannel] : [];
    } else if (overrides.notificationChannels !== undefined) {
      resolved.notificationChannels = overrides.notificationChannels.filter((c) => c !== 'none');
      resolved.notificationChannel = resolved.notificationChannels[0] ?? 'none';
    } else if (overrides.notificationChannel !== undefined) {
      resolved.notificationChannel = overrides.notificationChannel;
      resolved.notificationChannels =
        overrides.notificationChannel !== 'none' ? [overrides.notificationChannel] : [];
    }

    // An explicit array is authoritative even when empty: clearing every instance must not be
    // silently re-seeded from the legacy fields.
    const explicitDestinations =
      this.envConfig.destinations !== undefined
        ? this.envConfig.destinations
        : overrides.destinations;
    const channelsExplicitlyConfigured =
      this.envConfig.notificationChannels !== undefined ||
      this.envConfig.notificationChannel !== undefined ||
      overrides.notificationChannels !== undefined ||
      overrides.notificationChannel !== undefined;
    if (explicitDestinations !== undefined) {
      resolved.destinations = decryptDestinationSecrets(
        DestinationsSchema.parse(explicitDestinations),
        this.database.getMasterKey()
      );
    } else if (channelsExplicitlyConfigured && (resolved.notificationChannels ?? []).length === 0) {
      // An operator who set the channel list to none must not get legacy seeds back.
      resolved.destinations = [];
    } else {
      resolved.destinations = seedNotificationDestinations(resolved);
    }

    return resolved as ResolvedConfig;
  }

  public getResolvedConfig(): ResolvedConfig {
    return this.resolveConfig();
  }

  public getSources(): Record<string, 'override' | 'env' | 'default'> {
    const overrides = this.getAllOverrides();
    const sources: Record<string, 'override' | 'env' | 'default'> = {};
    const channelSource = (): 'override' | 'env' | 'default' => {
      if (
        this.envConfig.notificationChannels !== undefined ||
        this.envConfig.notificationChannel !== undefined
      ) {
        return 'env';
      }
      if (
        overrides.notificationChannels !== undefined ||
        overrides.notificationChannel !== undefined
      ) {
        return 'override';
      }
      return 'default';
    };
    for (const key of Object.keys(this.defaults) as Array<keyof AppConfig>) {
      if (key === 'notificationChannel' || key === 'notificationChannels') {
        sources[key] = channelSource();
      } else if (this.envConfig[key] !== undefined) {
        sources[key] = 'env';
      } else if (overrides[key] !== undefined) {
        sources[key] = 'override';
      } else {
        sources[key] = 'default';
      }
    }
    return sources;
  }

  public get<T = unknown>(key: string): T | undefined {
    const normKey = normalizeKey(key) as keyof AppConfig;

    if (
      normKey === 'notificationChannel' ||
      normKey === 'notificationChannels' ||
      normKey === 'destinations'
    ) {
      return this.resolveConfig()[normKey] as unknown as T;
    }

    const envVal = this.envConfig[normKey];
    if (envVal !== undefined && envVal !== null) {
      return envVal as unknown as T;
    }

    const envSpelling = envSpellingOf(normKey);
    const sqliteVal =
      this.database.get(normKey) ??
      (envSpelling && envSpelling !== normKey ? this.database.get(envSpelling) : undefined) ??
      (normKey !== key ? this.database.get(key) : undefined);
    if (sqliteVal !== undefined && sqliteVal !== null) {
      return sqliteVal as T;
    }

    if (normKey in this.defaults) {
      return this.defaults[normKey] as unknown as T;
    }

    return undefined;
  }

  public setOverride<K extends keyof AppConfig>(key: K | string, value: unknown): void {
    const normKey = normalizeKey(key);
    const prev = this.get(normKey);
    // A destination instance carries its own secrets, so they are encrypted here rather than by the
    // whole-value `isSecretKey` path that covers a single string knob.
    const storedValue =
      normKey === 'destinations' && Array.isArray(value)
        ? encryptDestinationSecrets(DestinationsSchema.parse(value), this.database.getMasterKey())
        : value;
    this.database.set(normKey, storedValue);
    const envSpelling = envSpellingOf(normKey);
    if (envSpelling && envSpelling !== normKey) {
      this.database.delete(envSpelling);
    }

    const resolved = this.resolveConfig();
    this.emit('change', {
      key: normKey,
      previousValue: prev,
      newValue: value,
      resolvedConfig: resolved,
    });
    this.emit(`change:${normKey}`, value, resolved);
  }

  public set<T>(key: string, value: T): void {
    this.setOverride(key, value);
  }

  public removeOverride<K extends keyof AppConfig>(key: K | string): void {
    const normKey = normalizeKey(key);
    const prev = this.get(normKey);
    this.database.delete(normKey);
    const envSpelling = envSpellingOf(normKey);
    if (envSpelling && envSpelling !== normKey) {
      this.database.delete(envSpelling);
    }
    if (normKey !== key) {
      this.database.delete(key);
    }

    const resolved = this.resolveConfig();
    const currentVal = this.get(normKey);
    this.emit('change', {
      key: normKey,
      previousValue: prev,
      newValue: currentVal,
      resolvedConfig: resolved,
    });
    this.emit(`change:${normKey}`, currentVal, resolved);
  }

  public deleteOverride<K extends keyof AppConfig>(key: K | string): void {
    this.removeOverride(key);
  }

  public delete(key: string): void {
    this.removeOverride(key);
  }

  public clearAllOverrides(): void {
    this.database.clear();
    const resolved = this.resolveConfig();
    this.emit('change', {
      key: '*',
      previousValue: null,
      newValue: null,
      resolvedConfig: resolved,
    });
  }

  public close(): void {
    this.database.close();
  }
}
