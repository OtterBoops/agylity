import type http from 'node:http';
import { sendJson, methodNotAllowed, readJsonBody } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { logger } from '../../logs/logger.js';
import { NotificationDestinationSchema } from '../../config/env.js';
import { type ResolvedConfig } from '../../config/types.js';
import { resolvedDestinations } from '../../notify/factory.js';
import { destinationChannelName, mergeDestinationSecrets } from '../../config/destinations.js';
import type { NotificationDestination } from '../../shared/contracts.js';

/** The four stored secrets/URLs a legacy test payload may override without saving. */
type OverridableStringKey =
  'notificationWebhookUrl' | 'webhookSecret' | 'discordToken' | 'discordNotificationChannelId';

type PreviewKind =
  'alert' | 'queued' | 'completed' | 'failed' | 'early_reset' | 'runner_health' | 'notice';

const PREVIEW_KINDS: ReadonlySet<string> = new Set([
  'alert',
  'queued',
  'completed',
  'failed',
  'early_reset',
  'runner_health',
  'notice',
]);

const parsePreviewKind = (raw: unknown): PreviewKind | undefined =>
  typeof raw === 'string' && PREVIEW_KINDS.has(raw) ? (raw as PreviewKind) : undefined;

const sampleAlert = () => ({
  pool: {
    poolId: 'test-pool',
    poolGroup: 'gemini' as const,
    displayName: 'Gemini Models',
    remainingFraction: 0.15,
    resetTime: new Date(Date.now() + 45 * 60 * 1000).toISOString(),
    hoursUntilReset: 0.75,
    models: [
      'Gemini Helium',
      'Gemini 4 Hydrogen',
      'Gemini 4 Neon',
      'Gemini 4 Carbon',
      'Gemini 4 Argon',
      'Gemini 3.8 Flash',
    ],
  },
  milestoneHours: 1,
  remainingPercentage: 15,
  triggeredAt: new Date().toISOString(),
});

const sampleDispatch = (kind: 'queued' | 'completed' | 'failed') => {
  const now = Date.now();
  const base = {
    taskId: `task-test-${kind}`,
    repositoryName: 'OtterBoops/agylity',
    model: 'gemini-helium',
    effort: 'high',
    timestamp: new Date(now).toISOString(),
  };
  if (kind === 'queued') {
    return {
      ...base,
      status: 'polling' as const,
      title: 'Split coordinator settings',
      tier: 'immediate' as const,
      scheduleMode: 'pre_reset' as const,
      prompt:
        'Split the settings form into focused cards and keep runner auth next to the runners.',
    };
  }
  if (kind === 'failed') {
    return {
      ...base,
      status: 'failed' as const,
      title: 'Split coordinator settings',
      tier: 'backlog' as const,
      durationMs: 96_000,
      runnerName: 'runner-2',
      createdAt: new Date(now - 2 * 60_000).toISOString(),
      error: 'npm run lint failed: prettier --check . (2 files)',
    };
  }
  return {
    ...base,
    status: 'completed' as const,
    title: 'Split coordinator settings',
    tier: 'backlog' as const,
    durationMs: 254_000,
    branchName: 'agy/preview-split-coordinator-settings',
    prUrl: 'https://github.com/OtterBoops/agylity/pull/142',
    originIssueNumber: 118,
    runnerName: 'runner-2',
    createdAt: new Date(now - 6 * 60_000).toISOString(),
    output:
      'Split the sixteen-field form into four cards and moved runner auth next to the runners.',
  };
};

const sampleNotice = () => ({
  kind: 'early_reset' as const,
  title: 'Quota reset early',
  message: 'Gemini Models refilled ahead of its advertised deadline.',
  path: '/overview',
  poolGroup: 'gemini',
  poolName: 'Gemini Models',
  models: [
    'Gemini Helium',
    'Gemini 4 Hydrogen',
    'Gemini 4 Neon',
    'Gemini 4 Carbon',
    'Gemini 4 Argon',
    'Gemini 3.8 Flash',
  ],
  resetTime: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
  timestamp: new Date().toISOString(),
});

const sampleRunnerHealth = () => ({
  kind: 'runner_health' as const,
  title: 'Swarm runner offline',
  message: 'runner-2 missed heartbeats for 2 minutes and was marked offline.',
  path: '/settings/runners',
  timestamp: new Date().toISOString(),
});

type TestNotifier = {
  channelName: string;
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
  testNotification?: (
    target?: string
  ) => Promise<{ success: boolean; message: string; channel?: string }>;
  notifyQuotaAlert?: (alert: any) => Promise<unknown>;
  notifyDispatchStatus?: (status: any) => Promise<unknown>;
  notifyInfo?: (notice: any) => Promise<unknown>;
};

type TestResult = { success: boolean; message: string; channel: string };

const dispatchPreview = async (
  notifier: TestNotifier,
  preview: PreviewKind,
  channel: string
): Promise<TestResult> => {
  if (preview === 'alert' && notifier.notifyQuotaAlert) {
    await notifier.notifyQuotaAlert(sampleAlert());
  } else if ((preview === 'notice' || preview === 'early_reset') && notifier.notifyInfo) {
    await notifier.notifyInfo(sampleNotice());
  } else if (preview === 'runner_health' && notifier.notifyInfo) {
    await notifier.notifyInfo(sampleRunnerHealth());
  } else if (
    (preview === 'queued' || preview === 'completed' || preview === 'failed') &&
    notifier.notifyDispatchStatus
  ) {
    await notifier.notifyDispatchStatus(sampleDispatch(preview));
  } else if (notifier.testNotification) {
    const res = await notifier.testNotification();
    return { success: res.success, message: res.message, channel };
  }
  return { success: true, message: `Sent ${preview} preview via ${channel}`, channel };
};

const deliverTest = async (
  notifier: TestNotifier,
  channel: string,
  preview?: PreviewKind
): Promise<TestResult> => {
  await notifier.initialize();
  try {
    if (preview) {
      return await dispatchPreview(notifier, preview, channel);
    }
    if (notifier.testNotification) {
      const res = await notifier.testNotification();
      return { success: res.success, message: res.message, channel };
    }
    await notifier.notifyQuotaAlert?.(sampleAlert());
    return { success: true, message: `Test notification sent via ${channel}`, channel };
  } finally {
    await notifier.shutdown().catch(() => {});
  }
};

export const handleTestNotify = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  const log = options.logger ?? logger.child('web');
  if (method !== 'POST') return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res, { emptyBody: 'allow' });
  if (!parsed.ok) return;

  try {
    const baseResolved = options.configStore.resolveConfig();
    let payload: Record<string, any> = {};
    if (parsed.body && typeof parsed.body === 'object') {
      payload = parsed.body as Record<string, any>;
    }

    const { createNotifierForDestination } = await import('../../notify/factory.js');

    // A draft instance and a stored one take the same path: build a throwaway adapter, touch no config.
    let draft: NotificationDestination | undefined;
    if (payload.destination !== undefined) {
      const parsedDraft = NotificationDestinationSchema.safeParse(payload.destination);
      if (!parsedDraft.success) {
        const reason = parsedDraft.error.issues[0]?.message ?? 'invalid destination payload';
        return sendJson(res, 400, {
          success: false,
          channel: 'draft',
          message: `Invalid notification destination: ${reason}`,
        });
      }
      draft = parsedDraft.data;
    }
    const preview = parsePreviewKind(payload.preview);
    const destinationId =
      typeof payload.destinationId === 'string' ? payload.destinationId.trim() : '';
    const masterKey = options.configStore.getDatabase().getMasterKey();

    if (draft || destinationId) {
      const stored = resolvedDestinations(baseResolved, masterKey);
      // A draft that still carries a mask stands for the secret of the instance it came from.
      const destination: NotificationDestination | undefined = draft
        ? mergeDestinationSecrets([draft], stored)[0]
        : stored.find((entry) => entry.id === destinationId);
      if (!destination) {
        return sendJson(res, 400, {
          success: false,
          channel: destinationId || 'unknown',
          message: `Notification destination "${destinationId}" is not configured.`,
        });
      }
      const channel = destinationChannelName(destination);
      const notifier = await createNotifierForDestination(destination, baseResolved, {});
      const result = await deliverTest(notifier, channel, preview);
      log.info(
        'Test notification executed via Web API (destination: %s, success: %s)',
        channel,
        result.success
      );
      return sendJson(res, result.success ? 200 : 400, result);
    }

    // Legacy shape: per-field overrides for one channel, still never persisted.
    let targetChannel: string | undefined;
    if (payload.channel && typeof payload.channel === 'string') {
      targetChannel = payload.channel.trim().toLowerCase();
    }
    const resolved: ResolvedConfig = { ...baseResolved };
    let hasOverrides = false;

    const rawWebhook = payload.notificationWebhookUrl ?? payload.webhookUrl;
    const rawDiscordChan = payload.discordNotificationChannelId ?? payload.discordChannelId;

    const applyStringOverride = (key: OverridableStringKey, raw: unknown): void => {
      if (typeof raw !== 'string' || raw.trim() === '') return;
      const clean = raw.trim();
      if (clean === baseResolved[key]) return;
      resolved[key] = clean;
      hasOverrides = true;
    };

    applyStringOverride('notificationWebhookUrl', rawWebhook);
    applyStringOverride('webhookSecret', payload.webhookSecret);
    applyStringOverride('discordToken', payload.discordToken);
    applyStringOverride('discordNotificationChannelId', rawDiscordChan);

    if (typeof payload.discordOwnerUserId === 'string') {
      const clean = payload.discordOwnerUserId.trim() || undefined;
      if (clean !== baseResolved.discordOwnerUserId) {
        resolved.discordOwnerUserId = clean;
        hasOverrides = true;
      }
    }

    if (typeof payload.discordPingOwner === 'boolean') {
      if (payload.discordPingOwner !== baseResolved.discordPingOwner) {
        resolved.discordPingOwner = payload.discordPingOwner;
        hasOverrides = true;
      }
    }

    if (!targetChannel && hasOverrides) {
      if (payload.discordToken || rawDiscordChan) {
        targetChannel = 'discord';
      } else if (rawWebhook || payload.webhookSecret) {
        targetChannel = 'webhook';
      }
    }

    const channel =
      targetChannel ??
      (resolved.notificationChannels.length > 0
        ? resolved.notificationChannels.join(', ')
        : resolved.notificationChannel);

    let activeNotifier: any;
    if (!hasOverrides && options.notifier) {
      if (targetChannel) {
        if (options.notifier.channelName === targetChannel) {
          activeNotifier = options.notifier;
        } else if (
          'getNotifier' in options.notifier &&
          typeof (options.notifier as any).getNotifier === 'function'
        ) {
          activeNotifier = (options.notifier as any).getNotifier(targetChannel);
        }
      } else if (options.notifier.channelName !== 'none') {
        activeNotifier = options.notifier;
      }
    }

    let shouldShutdown = false;
    if (!activeNotifier) {
      const { createNotifier } = await import('../../notify/factory.js');
      activeNotifier = await createNotifier(targetChannel ?? resolved, resolved, {});
      shouldShutdown = true;
    }

    let isSuccess = true;
    let resultMessage = `Test notification sent via ${channel}!`;
    try {
      if (shouldShutdown) await activeNotifier.initialize();
      if (preview) {
        const previewRes = await dispatchPreview(activeNotifier, preview, channel);
        isSuccess = previewRes.success;
        resultMessage = previewRes.message;
      } else if (activeNotifier.testNotification) {
        const testRes = await activeNotifier.testNotification(targetChannel);
        isSuccess = testRes.success;
        resultMessage = testRes.message;
      } else {
        await activeNotifier.notifyQuotaAlert(sampleAlert());
      }
    } finally {
      if (shouldShutdown) await activeNotifier.shutdown().catch(() => {});
    }

    log.info(
      'Test notification executed via Web API (channel: %s, success: %s)',
      channel,
      isSuccess
    );
    return sendJson(res, isSuccess ? 200 : 400, {
      success: isSuccess,
      channel,
      message: resultMessage,
    });
  } catch (err: any) {
    log.error('Test notification failed: %s', err?.stack ?? err);
    return sendJson(res, 500, {
      success: false,
      error: 'Failed to send test notification',
    });
  }
};
