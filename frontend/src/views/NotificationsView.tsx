import {
  faChevronDown,
  faLink,
  faPlus,
  faRobot,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ConfigData, NotificationDestination, NotificationDestinationType } from '../types';
import { pushErrorToast, pushSuccessToast } from '../state/toastStore';
import { testDestination } from '../api';
import { DiscordChannelForm } from '../components/DiscordChannelForm';
import { SettingsForm } from '../components/SettingsForm';
import {
  DiscordEmbedSimulator,
  previewKind,
  type SimulatorPreview,
} from '../components/DiscordEmbedSimulator';
import { Icon } from '../components/Icon';
import { NotificationChannelCard } from '../components/NotificationChannelCard';
import { SettingsLayout } from '../components/SettingsLayout';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { WebhookChannelForm } from '../components/WebhookChannelForm';
import { DISCORD_OWNER_FIELDS } from '../config/fields';
import {
  configStore,
  customHeadersError,
  normalizeDestinations,
  setDraft,
} from '../state/configStore';
import { useStore } from '../state/store';
import {
  DEFAULT_NOTIFICATION_TYPES,
  NOTIFICATION_KINDS,
  NOTIFICATION_KIND_VALUES,
  normalizeNotificationPingEvents,
} from '../../../src/shared/notificationKinds.ts';

interface NotificationsViewProps {
  config: ConfigData;
  onSaved: () => void;
}

const TYPE_META: Record<
  NotificationDestinationType,
  { label: string; icon: IconDefinition; iconColor: string }
> = {
  discord: { label: 'Discord', icon: faRobot, iconColor: 'text-pine-iris' },
  webhook: { label: 'Webhook', icon: faLink, iconColor: 'text-pine-foam' },
};

const randomSuffix = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);

const newDestination = (type: NotificationDestinationType): NotificationDestination => ({
  id: `${type}-${randomSuffix()}`,
  type,
  label: type === 'discord' ? 'Discord Bot' : 'Webhook',
  enabled: true,
  pingOwner: true,
  config: {},
});

const stringField = (destination: NotificationDestination, field: string): string =>
  String(destination.config[field] ?? '');

export const NotificationsView = ({ config, onSaved }: NotificationsViewProps) => {
  const { drafts } = useStore(configStore);

  const serverDestinations = normalizeDestinations(config.resolved?.destinations);
  const destinations = normalizeDestinations(drafts.destinations ?? config.resolved?.destinations);

  const types: Record<string, boolean> = {
    ...DEFAULT_NOTIFICATION_TYPES,
    ...((drafts.notificationTypes ?? config.resolved?.notificationTypes ?? {}) as Record<
      string,
      boolean
    >),
  };

  const pingsEnabled =
    (drafts.notificationPingsEnabled ?? config.resolved?.notificationPingsEnabled) !== false;
  const sendsEnabled =
    (drafts.notificationSendEnabled ?? config.resolved?.notificationSendEnabled) !== false;
  const pingEvents = normalizeNotificationPingEvents(
    drafts.notificationPingEvents ?? config.resolved?.notificationPingEvents
  );
  const ownerUserId = String(
    drafts.discordOwnerUserId ?? config.resolved?.discordOwnerUserId ?? ''
  );

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<
    Record<string, { success: boolean; message: string } | null>
  >({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<SimulatorPreview>('alert');
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(event.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAddMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [addMenuOpen]);

  const updateDestination = (id: string, patch: Partial<NotificationDestination>) =>
    setDraft(
      'destinations',
      destinations.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
    );

  const updateConfigField = (id: string, field: string, value: string) =>
    setDraft(
      'destinations',
      destinations.map((entry) =>
        entry.id === id ? { ...entry, config: { ...entry.config, [field]: value } } : entry
      )
    );

  const handleAdd = (type: NotificationDestinationType) => {
    const destination = newDestination(type);
    setDraft('destinations', [...destinations, destination]);
    setExpanded((prev) => ({ ...prev, [destination.id]: true }));
  };

  const handleRemove = (id: string) => {
    setDraft(
      'destinations',
      destinations.filter((entry) => entry.id !== id)
    );
    setTestResults((prev) => {
      if (!Object.hasOwn(prev, id)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleTest = async (destination: NotificationDestination) => {
    const problem = customHeadersError(destination);
    if (problem) {
      setTestResults((prev) => ({
        ...prev,
        [destination.id]: { success: false, message: problem },
      }));
      pushErrorToast('Test notification failed', problem);
      return;
    }

    // A destination the draft differs from the stored entry must be tested as-is, not by id.
    const serverEntry = serverDestinations.find((entry) => entry.id === destination.id);
    const unchanged =
      Boolean(serverEntry) && JSON.stringify(destination) === JSON.stringify(serverEntry);
    setTestingId(destination.id);
    setTestResults((prev) => ({ ...prev, [destination.id]: null }));
    try {
      const result = unchanged
        ? await testDestination({ destinationId: destination.id })
        : await testDestination({ destination });
      setTestResults((prev) => ({
        ...prev,
        [destination.id]: { success: true, message: result.message },
      }));
      pushSuccessToast('Test notification sent', result.message);
    } catch (err: any) {
      const message = err?.message || 'Delivery failed or target unreachable';
      setTestResults((prev) => ({ ...prev, [destination.id]: { success: false, message } }));
      pushErrorToast('Test notification failed', message);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <SettingsLayout>
      <section class="flex flex-col gap-4">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div class="min-w-0">
            <h2 class="text-lg font-semibold text-pine-text">Where to send</h2>
            <p class="mt-0.5 text-xs text-pine-subtle">
              Every enabled destination receives each event independently.
            </p>
          </div>
          <div ref={addMenuRef} class="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              onClick={() => setAddMenuOpen((open) => !open)}
              class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium whitespace-nowrap text-pine-text transition-colors hover:border-pine-iris"
            >
              <Icon icon={faPlus} class="size-3" />
              <span>Add destination</span>
              <Icon icon={faChevronDown} class="size-2.5 text-pine-subtle" />
            </button>

            {addMenuOpen && (
              <div
                role="menu"
                class="absolute right-0 z-20 mt-1.5 w-44 overflow-hidden rounded-lg border border-pine-highlight bg-pine-surface py-1 shadow-lg"
              >
                {(['discord', 'webhook'] as const).map((type) => {
                  const meta = TYPE_META[type];
                  return (
                    <button
                      key={type}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAddMenuOpen(false);
                        handleAdd(type);
                      }}
                      class="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-xs font-medium text-pine-text transition-colors hover:bg-pine-overlay"
                    >
                      <Icon icon={meta.icon} class={`size-3.5 shrink-0 ${meta.iconColor}`} />
                      <span>{type === 'discord' ? 'Discord Bot' : 'Webhook'}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {destinations.length === 0 ? (
          <div class="rounded-xl border border-dashed border-pine-highlight bg-pine-surface/50 p-6 text-center text-xs text-pine-subtle">
            No destinations configured. Alerts are recorded but never delivered.
          </div>
        ) : (
          destinations.map((destination) => {
            const meta = config.destinationsMeta?.[destination.id] ?? {};
            const typeMeta = TYPE_META[destination.type];
            return (
              <NotificationChannelCard
                key={destination.id}
                destination={destination}
                typeLabel={typeMeta.label}
                icon={typeMeta.icon}
                iconColor={typeMeta.iconColor}
                isExpanded={expanded[destination.id] !== false}
                onToggleExpand={() =>
                  setExpanded((prev) => ({
                    ...prev,
                    [destination.id]: prev[destination.id] === false,
                  }))
                }
                onLabelChange={(label) => updateDestination(destination.id, { label })}
                onToggleEnabled={() =>
                  updateDestination(destination.id, { enabled: !destination.enabled })
                }
                onSendTest={() => void handleTest(destination)}
                isTesting={testingId === destination.id}
                onRemove={() => handleRemove(destination.id)}
                testResult={testResults[destination.id] ?? null}
              >
                {destination.type === 'discord' ? (
                  <DiscordChannelForm
                    destinationId={destination.id}
                    token={stringField(destination, 'token')}
                    onTokenChange={(value) => updateConfigField(destination.id, 'token', value)}
                    isTokenSet={Boolean(meta.token?.isSet)}
                    channelId={stringField(destination, 'channelId')}
                    onChannelIdChange={(value) =>
                      updateConfigField(destination.id, 'channelId', value)
                    }
                    clientId={stringField(destination, 'clientId')}
                    onClientIdChange={(value) =>
                      updateConfigField(destination.id, 'clientId', value)
                    }
                    guildId={stringField(destination, 'guildId')}
                    onGuildIdChange={(value) => updateConfigField(destination.id, 'guildId', value)}
                  />
                ) : (
                  <WebhookChannelForm
                    destinationId={destination.id}
                    url={stringField(destination, 'url')}
                    onUrlChange={(value) => updateConfigField(destination.id, 'url', value)}
                    isUrlSet={Boolean(meta.url?.isSet)}
                    secret={stringField(destination, 'secret')}
                    onSecretChange={(value) => updateConfigField(destination.id, 'secret', value)}
                    isSecretSet={Boolean(meta.secret?.isSet)}
                    customHeaders={stringField(destination, 'customHeaders')}
                    onCustomHeadersChange={(value) =>
                      updateConfigField(destination.id, 'customHeaders', value)
                    }
                    isHeadersSet={Boolean(meta.customHeaders?.isSet)}
                    ownerUserId={ownerUserId}
                  />
                )}
              </NotificationChannelCard>
            );
          })
        )}
      </section>

      <section class="flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <h2 class="text-lg font-semibold text-pine-text">What to send</h2>
            <p class="mt-0.5 text-xs text-pine-subtle">
              A muted type is still recorded in the delivery history, just never pushed. A ping adds
              an owner mention and never changes whether the notification is sent.
            </p>
          </div>
        </div>

        <div class="overflow-hidden rounded-xl border border-pine-highlight bg-pine-surface">
          <div class="flex items-center justify-end gap-4 border-b border-pine-highlight px-4 py-2">
            <div class="flex w-11 flex-col items-center gap-1">
              <span class="text-xs font-semibold tracking-wider text-pine-subtle uppercase">
                Ping
              </span>
              <ToggleSwitch
                checked={pingsEnabled}
                onChange={(next) => setDraft('notificationPingsEnabled', next)}
                label="Owner pings master switch"
              />
            </div>
            <div class="flex w-11 flex-col items-center gap-1">
              <span class="text-xs font-semibold tracking-wider text-pine-subtle uppercase">
                Send
              </span>
              <ToggleSwitch
                checked={sendsEnabled}
                onChange={(next) => setDraft('notificationSendEnabled', next)}
                label="Notification delivery master switch"
              />
            </div>
          </div>
          {NOTIFICATION_KINDS.map((entry) => {
            const enabled = types[entry.kind] !== false;
            const pinged = pingEvents.includes(entry.kind);
            return (
              <div
                key={entry.kind}
                class="flex items-center justify-between gap-4 border-t border-pine-highlight p-4 first:border-t-0"
              >
                <div class="min-w-0">
                  <h3 class="text-sm font-semibold text-pine-text">{entry.label}</h3>
                  <p class="text-xs text-pine-subtle">{entry.description}</p>
                </div>
                <div class="flex shrink-0 items-center gap-4">
                  <div class={`flex w-11 justify-center ${pingsEnabled ? '' : 'opacity-40'}`}>
                    <ToggleSwitch
                      checked={pinged}
                      disabled={!pingsEnabled}
                      onChange={(next) =>
                        setDraft(
                          'notificationPingEvents',
                          NOTIFICATION_KIND_VALUES.filter((value) =>
                            value === entry.kind ? next : pingEvents.includes(value)
                          )
                        )
                      }
                      label={`${entry.label} owner pings`}
                    />
                  </div>
                  <div class={`flex w-11 justify-center ${sendsEnabled ? '' : 'opacity-40'}`}>
                    <ToggleSwitch
                      checked={enabled}
                      disabled={!sendsEnabled}
                      onChange={(next) =>
                        setDraft('notificationTypes', { ...types, [entry.kind]: next })
                      }
                      label={`${entry.label} notifications`}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <SettingsForm
        title="Owner"
        description="The Discord identity that owner pings mention, and the only user allowed to query quotas from Discord."
        fields={DISCORD_OWNER_FIELDS}
        config={config}
        onSaved={onSaved}
      />

      <DiscordEmbedSimulator
        preview={preview}
        onPreviewChange={setPreview}
        pingOwner={pingsEnabled && pingEvents.includes(previewKind(preview))}
        ownerUserId={ownerUserId}
      />
    </SettingsLayout>
  );
};
