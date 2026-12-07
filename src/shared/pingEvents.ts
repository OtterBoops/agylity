export interface NotificationPingEventDescriptor {
  event: string;
  label: string;
  description: string;
}

export const NOTIFICATION_PING_EVENTS = [
  {
    event: 'quota_alert',
    label: 'Quota alerts',
    description: 'Milestone and early-reset alerts fired by the quota sentry.',
  },
  {
    event: 'dispatch_status',
    label: 'Dispatch updates',
    description: 'Queued, completed and failed task embeds.',
  },
  {
    event: 'info_notice',
    label: 'Info notices',
    description: 'Burn kicks and other informational notices.',
  },
] as const satisfies readonly NotificationPingEventDescriptor[];

export type NotificationPingEvent = (typeof NOTIFICATION_PING_EVENTS)[number]['event'];

export const NOTIFICATION_PING_EVENT_VALUES: readonly NotificationPingEvent[] =
  NOTIFICATION_PING_EVENTS.map((entry) => entry.event);

/** Only quota alerts mention the owner until an event is opted in. */
export const DEFAULT_NOTIFICATION_PING_EVENTS: readonly NotificationPingEvent[] = ['quota_alert'];
