import type { NotificationPingEvent } from '../shared/pingEvents.js';

interface PingSettings {
  notificationPingsEnabled?: boolean;
  notificationPingEvents?: readonly NotificationPingEvent[];
}

const DEFAULT_EVENTS: readonly NotificationPingEvent[] = ['quota_alert'];

/** An absent `event` is a test ping: the operator asked for one now, so only the two switches apply. */
export const shouldPingOwner = (
  settings: PingSettings,
  destinationPingOwner: boolean | undefined,
  event?: NotificationPingEvent
): boolean => {
  if (settings.notificationPingsEnabled === false) return false;
  if (destinationPingOwner === false) return false;
  if (event === undefined) return true;
  const events = settings.notificationPingEvents ?? DEFAULT_EVENTS;
  return events.includes(event);
};
