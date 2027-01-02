import {
  DEFAULT_NOTIFICATION_PING_EVENTS,
  type NotificationKind,
} from '../shared/notificationKinds.js';

interface PingSettings {
  notificationPingsEnabled?: boolean;
  notificationPingEvents?: readonly NotificationKind[];
}

/** Only the info notices an operator can opt into carry a ping; any other kind stays silent. */
const INFO_PING_KINDS: readonly NotificationKind[] = [
  'burn_kick',
  'early_reset',
  'auth_required',
  'runner_health',
  'credit_drop',
];

export const infoPingKind = (kind: NotificationKind): NotificationKind | undefined =>
  INFO_PING_KINDS.includes(kind) ? kind : undefined;

/** An absent `kind` is a test ping: the operator asked for one now, so only the two switches apply. */
export const shouldPingOwner = (
  settings: PingSettings,
  destinationPingOwner: boolean | undefined,
  kind?: NotificationKind
): boolean => {
  if (settings.notificationPingsEnabled === false) return false;
  if (destinationPingOwner === false) return false;
  if (kind === undefined) return true;
  const events = settings.notificationPingEvents ?? DEFAULT_NOTIFICATION_PING_EVENTS;
  return events.includes(kind);
};
