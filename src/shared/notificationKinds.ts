export interface NotificationKindDescriptor {
  kind: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export const NOTIFICATION_KINDS = [
  {
    kind: 'quota_alert',
    label: 'Quota milestones',
    description: 'Headroom alerts fired at the milestone hours before a pool resets.',
    defaultEnabled: true,
  },
  {
    kind: 'dispatch_queued',
    label: 'Tasks queued',
    description: 'A task was accepted and queued for a runner.',
    defaultEnabled: true,
  },
  {
    kind: 'dispatch_completed',
    label: 'Tasks completed',
    description: 'Finished task embeds, including runs that changed nothing.',
    defaultEnabled: true,
  },
  {
    kind: 'dispatch_failed',
    label: 'Task failures',
    description: 'Failed tasks, policy rejections, and exhausted cascades.',
    defaultEnabled: true,
  },
  {
    kind: 'burn_kick',
    label: 'Pre-reset burn kicks',
    description: 'One notice when a pool enters its pre-reset window and burning starts.',
    defaultEnabled: true,
  },
  {
    kind: 'early_reset',
    label: 'Early reset notices',
    description: 'A pool that reset ahead of its advertised deadline.',
    defaultEnabled: true,
  },
  {
    kind: 'auth_required',
    label: 'CLI auth expired',
    description: 'One-shot alert when the Antigravity CLI session expires and needs sign-in.',
    defaultEnabled: true,
  },
  {
    kind: 'runner_health',
    label: 'Runner health',
    description: 'Alerts when an online runner goes offline or an executing lease expires.',
    defaultEnabled: true,
  },
  {
    kind: 'credit_drop',
    label: 'AI credit drops',
    description: 'Alerts when the purchased AI credits balance drops between quota polls.',
    defaultEnabled: true,
  },
] as const satisfies readonly NotificationKindDescriptor[];

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]['kind'];

export const NOTIFICATION_KIND_VALUES: readonly NotificationKind[] = NOTIFICATION_KINDS.map(
  (entry) => entry.kind
);

export const DEFAULT_NOTIFICATION_PING_EVENTS: readonly NotificationKind[] = [
  'quota_alert',
  'dispatch_failed',
  'auth_required',
  'runner_health',
  'credit_drop',
];

/** A queued notice is the dispatch; every finished step is the result, failures have their own switch. */
export const dispatchKind = (update: { status?: string; step?: string }): NotificationKind => {
  const step = update.status ?? update.step;
  if (step === 'failed') return 'dispatch_failed';
  return step === 'polling' || step === 'waking' ? 'dispatch_queued' : 'dispatch_completed';
};

// v0.8.7 spelled dispatch as `dispatch_status`; before the split `dispatch` gated both halves, so a
// stored value keeps pinging and sending exactly what it did.
const DISPATCH_HALVES: readonly NotificationKind[] = ['dispatch_queued', 'dispatch_completed'];
const LEGACY_PING_EVENT_ALIASES: Record<string, readonly NotificationKind[]> = {
  dispatch_status: DISPATCH_HALVES,
  dispatch: DISPATCH_HALVES,
  info_notice: ['burn_kick', 'early_reset'],
};

/** Copies a retired `dispatch` switch onto both halves, so one mute survives the split unchanged. */
export const adoptLegacyNotificationTypes = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = { ...(raw as Record<string, unknown>) };
  const legacy = record.dispatch;
  if (typeof legacy !== 'boolean') return record;
  for (const kind of DISPATCH_HALVES) {
    if (typeof record[kind] !== 'boolean') record[kind] = legacy;
  }
  delete record.dispatch;
  return record;
};

/** Accepts the stored array or the env string, maps retired names, drops the unknown and dedupes. */
export const normalizeNotificationPingEvents = (raw: unknown): NotificationKind[] => {
  const entries = Array.isArray(raw)
    ? raw.map((entry) => String(entry).trim().toLowerCase())
    : String(raw)
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);

  const picked = new Set<NotificationKind>();
  for (const entry of entries) {
    if ((NOTIFICATION_KIND_VALUES as readonly string[]).includes(entry)) {
      picked.add(entry as NotificationKind);
    } else {
      for (const kind of LEGACY_PING_EVENT_ALIASES[entry] ?? []) picked.add(kind);
    }
  }
  return NOTIFICATION_KIND_VALUES.filter((kind) => picked.has(kind));
};

export const DEFAULT_NOTIFICATION_TYPES: Record<NotificationKind, boolean> = Object.fromEntries(
  NOTIFICATION_KINDS.map((entry) => [entry.kind, entry.defaultEnabled])
) as Record<NotificationKind, boolean>;

/** An unset entry inherits the registry default, so a new kind ships enabled. */
export const notificationKindEnabled = (
  types: Partial<Record<NotificationKind, boolean>> | undefined,
  kind: NotificationKind
): boolean => types?.[kind] ?? DEFAULT_NOTIFICATION_TYPES[kind];
