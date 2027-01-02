import { ComponentType, TextInputStyle } from 'discord.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  DeliveryOutcome,
  Notifier,
  QuotaAlert,
  QuotaSnapshot,
  DispatchStatusUpdate,
  DispatchRequest,
  DispatchResult,
} from '../../src/notify/types.js';
import {
  createNotifier,
  createDaemonNotifier,
  CompositeNotifier,
} from '../../src/notify/factory.js';
import {
  WebhookNotifier,
  sanitizeWebhookUrl,
  sanitizeErrorMessage,
} from '../../src/notify/adapters/webhook.js';
import { shouldPingOwner } from '../../src/notify/pings.js';
import {
  DEFAULT_NOTIFICATION_TYPES,
  NOTIFICATION_KINDS,
  NOTIFICATION_KIND_VALUES,
  dispatchKind,
  normalizeNotificationPingEvents,
  notificationKindEnabled,
} from '../../src/shared/notificationKinds.js';
import { NotificationPingEventsSchema, NotificationTypesSchema } from '../../src/config/env.js';
import { createMemorySink } from '../e2e/harness/index.js';
import { logger } from '../../src/logs/logger.js';
import {
  buildDispatchStatusEmbed,
  buildInfoNoticeEmbed,
  buildQuotaAlertEmbed,
  buildTestAlertEmbed,
  formatDurationHuman,
  formatResetWindow,
} from '../../src/shared/embeds/index.js';
import {
  DiscordNotifier,
  renderQuotaEmbed,
  createRepoSelectMenu,
  createDispatchModal,
  TaskPromptSchema,
} from '../../src/notify/adapters/discord.js';
import { buildSlashCommandDefinitions } from '../../src/notify/discord/commands.js';
import { createTaskActionRow, createBacklogModal } from '../../src/notify/discord/components.js';
import { renderStatusEmbed, renderBacklogEmbed } from '../../src/notify/discord/embeds.js';
import type { StatusSnapshot } from '../../src/notify/types.js';
import type { BacklogTaskRecord } from '../../src/shared/contracts.js';
import { BUILTIN_DEFAULTS } from '../../src/config/registry.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const createMockInteraction = (
  options: {
    userId?: string;
    channelId?: string;
    commandName?: string;
    selectedRepo?: string;
    taskPrompt?: string;
    customId?: string;
    commandOptions?: Record<string, string>;
    stringSelects?: Record<string, string>;
  } = {}
) => {
  let deferred = false;
  let deferredAt: number | null = null;
  let replied = false;
  let replyData: any = null;
  let editedData: any = null;
  let modalShown: any = null;

  return {
    id: `interaction-${Date.now()}-${Math.random()}`,
    user: { id: options.userId ?? 'user-123', username: 'otter' },
    channelId: options.channelId ?? 'channel-sentry-1',
    commandName: options.commandName,
    customId:
      options.customId ??
      (options.selectedRepo
        ? 'repo_select'
        : options.taskPrompt !== undefined
          ? 'modal_dispatch:repo-1'
          : undefined),
    values: options.selectedRepo ? [options.selectedRepo] : [],
    options: {
      getString: (name: string) => options.commandOptions?.[name] ?? null,
    },
    fields: {
      getTextInputValue: (id: string) => (id === 'task_prompt' ? (options.taskPrompt ?? '') : ''),
      getStringSelectValues: (id: string) => {
        const value = options.stringSelects?.[id];
        return value === undefined ? [] : [value];
      },
    },
    isChatInputCommand: () => options.commandName !== undefined,
    isStringSelectMenu: () => options.selectedRepo !== undefined,
    isModalSubmit: () => options.taskPrompt !== undefined,
    async deferReply(opts?: { ephemeral?: boolean }) {
      deferred = true;
      deferredAt = Date.now();
      return { deferred: true, opts };
    },
    async reply(payload: unknown) {
      replied = true;
      replyData = payload;
      return payload;
    },
    async editReply(payload: unknown) {
      editedData = payload;
      return payload;
    },
    async showModal(modal: unknown) {
      modalShown = modal;
      return modal;
    },
    get state() {
      return { deferred, deferredAt, replied, replyData, editedData, modalShown };
    },
  };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sampleAlert: QuotaAlert = {
  pool: {
    poolId: 'claude',
    poolGroup: 'claude',
    displayName: 'Claude',
    remainingFraction: 0.2,
    resetTime: '2026-10-20T12:00:00Z',
    hoursUntilReset: 3,
    models: ['Claude'],
  },
  milestoneHours: 3,
  remainingPercentage: 20,
  triggeredAt: '2026-10-19T13:15:00.000Z',
};

const recordingNotifier = (): Notifier & { infos: number } => {
  const fake = {
    channelName: 'fake',
    infos: 0,
    initialize: async () => {},
    shutdown: async () => {},
    notifyQuotaAlert: async (): Promise<DeliveryOutcome> => ({ delivered: true, results: {} }),
    notifyDispatchStatus: async () => {},
    notifyInfo: async (): Promise<DeliveryOutcome> => {
      fake.infos += 1;
      return { delivered: true, results: { fake: { success: true } } };
    },
  };
  return fake;
};

describe('Milestone 3 Unit Tests: Pluggable Notification & Discord Architecture', () => {
  describe('2. Dynamic Import Factory & Channel Isolation', () => {
    it('creates the concrete notifier class that matches each remote channel', async () => {
      const channelCases = [
        ['webhook', WebhookNotifier],
        ['discord', DiscordNotifier],
      ] as const;

      for (const [channel, NotifierClass] of channelCases) {
        const notifier = await createNotifier(channel);
        assert.equal(notifier.channelName, channel);
        assert.ok(notifier instanceof NotifierClass);
      }
    });

    it('supports createNotifier(resolvedConfig) signature', async () => {
      const config = {
        ...BUILTIN_DEFAULTS,
        notificationChannel: 'webhook' as const,
      };
      const notifier = await createNotifier(config as any);
      assert.equal(notifier.channelName, 'webhook:webhook-seed');
    });

    it('rejects unsupported channel with typed error', async () => {
      await assert.rejects(() => createNotifier('slack'), /Unknown notification channel: slack/);
      await assert.rejects(
        () => createNotifier('telegram'),
        /Unknown notification channel: telegram/
      );
    });

    it('deduplicates channels case-insensitively instead of notifying twice', async () => {
      const composite = await createDaemonNotifier({
        ...BUILTIN_DEFAULTS,
        notificationChannels: ['Webhook', 'webhook', 'WEBHOOK'],
      } as any);

      assert.equal(composite.notifiers.length, 1);
      assert.equal(composite.notifiers[0]?.channelName, 'webhook:webhook-seed');
    });

    it('drops the retired console channel instead of leaving zero destinations', async () => {
      const onlyConsole = await createDaemonNotifier({
        ...BUILTIN_DEFAULTS,
        notificationChannels: ['console'],
      } as any);
      assert.equal(onlyConsole.notifiers.length, 0);

      const mixed = await createDaemonNotifier({
        ...BUILTIN_DEFAULTS,
        notificationChannels: ['console', 'webhook'],
      } as any);
      assert.deepEqual(
        mixed.notifiers.map((n) => n.channelName),
        ['webhook:webhook-seed']
      );
    });

    it('channel isolation: creating a webhook notifier does NOT evaluate discord.js in fresh process', async () => {
      const testCode = `
        import { createRequire } from 'node:module';
        const req = createRequire(import.meta.url);
        import { createNotifier } from './src/notify/factory.js';

        const notifier = await createNotifier('webhook');
        if (notifier.channelName !== 'webhook') {
          process.exit(1);
        }

        const discordModules = Object.keys(req.cache).filter((k) => k.toLowerCase().includes('discord'));
        if (discordModules.length > 0) {
          console.error('Channel isolation violation: discord modules loaded in memory:', discordModules);
          process.exit(1);
        }

        process.exit(0);
      `;

      const projectRoot = path.resolve(__dirname, '../..');
      const { stderr } = await execFileAsync(
        process.execPath,
        ['--no-warnings', '--import', 'tsx', '--input-type=module', '-e', testCode],
        { cwd: projectRoot, timeout: 5000 }
      );

      assert.equal(stderr, '');
    });
  });

  describe('4. Discord 3-Second Timeout Guardrail & Modal Lifecycle', () => {
    it('TaskPromptSchema validates character bounds and UTF-8 formatting', () => {
      const valid = 'Test prompt';
      assert.equal(TaskPromptSchema.parse(valid), valid);

      const exactly4000 = 'x'.repeat(4000);
      assert.equal(TaskPromptSchema.parse(exactly4000), exactly4000);

      assert.throws(
        () => TaskPromptSchema.parse('x'.repeat(4001)),
        /Prompt exceeds 4000 character limit/
      );
      assert.throws(() => TaskPromptSchema.parse(''), /Prompt is required/);
      assert.throws(() => TaskPromptSchema.parse('   \n\t   '), /Prompt is required/);

      const complex = '🚀 Antigravity continuation ⚡ 修复内存泄漏';
      assert.equal(TaskPromptSchema.parse(complex), complex);
    });

    it('synchronously calls deferReply() immediately upon modal submission', async () => {
      const interaction = createMockInteraction({
        taskPrompt: 'Execute continuation task',
        customId: 'modal_dispatch:repo-1',
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity', path: '/opt/agylity', defaultBranch: 'main' },
        ],
      });

      const startTime = Date.now();
      await notifier.handleInteraction(interaction);
      const deferElapsed = (interaction.state.deferredAt ?? 0) - startTime;

      assert.equal(interaction.state.deferred, true);
      assert.ok(deferElapsed < 100, `deferReply took ${deferElapsed}ms (must be <100ms)`);
      assert.ok(interaction.state.editedData);
    });

    it('executes onDispatchRequested callback and edits reply with continuation branch on success', async () => {
      let dispatchCalled = false;
      let receivedReq: DispatchRequest | null = null;

      const interaction = createMockInteraction({
        taskPrompt: 'Run unit test suite',
        customId: 'modal_dispatch:repo-1',
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Core', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async (req: DispatchRequest) => {
            dispatchCalled = true;
            receivedReq = req;
            return {
              success: true,
              branchName: 'antigravity/continuation-20261019-test',
              durationMs: 3500,
            };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal(dispatchCalled, true);
      assert.equal((receivedReq as any)?.repositoryId, 'repo-1');
      assert.equal((receivedReq as any)?.repositoryName, 'Agylity Core');
      assert.equal((receivedReq as any)?.prompt, 'Run unit test suite');

      assert.deepEqual(interaction.state.editedData, {
        content:
          '[Success] Antigravity continuation complete on branch `antigravity/continuation-20261019-test`',
      });
    });

    it('edits reply with Zero-Clobber guardrail message on dispatch failure', async () => {
      const interaction = createMockInteraction({
        taskPrompt: 'Deploy service',
        customId: 'modal_dispatch:repo-1',
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Backend API', path: '/opt/backend', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => ({
            success: false,
            error: 'Host node@worker failed to wake within 60s timeout. Aborted.',
            durationMs: 60000,
          }),
        }
      );

      await notifier.handleInteraction(interaction);

      assert.deepEqual(interaction.state.editedData, {
        content:
          '[Blocked] Task Dispatch: Host node@worker failed to wake within 60s timeout. Aborted.',
      });
    });

    it('handles rapid double-submission via debounce lock', async () => {
      let dispatchCount = 0;

      const interaction1 = createMockInteraction({
        userId: 'user-rapid',
        taskPrompt: 'Task A',
        customId: 'modal_dispatch:repo-rapid',
      });
      const interaction2 = createMockInteraction({
        userId: 'user-rapid',
        taskPrompt: 'Task A',
        customId: 'modal_dispatch:repo-rapid',
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-rapid', name: 'Rapid', path: '/opt/rapid', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => {
            dispatchCount++;
            await new Promise((r) => setTimeout(r, 50));
            return { success: true, branchName: 'main', durationMs: 50 };
          },
        }
      );

      await Promise.all([
        notifier.handleInteraction(interaction1),
        notifier.handleInteraction(interaction2),
      ]);

      assert.equal(dispatchCount, 1);
      const edit1 = interaction1.state.editedData?.content ?? '';
      const edit2 = interaction2.state.editedData?.content ?? '';
      assert.ok(edit1.includes('already in progress') || edit2.includes('already in progress'));
    });

    it('rejects invalid/empty prompt in modal with helpful error reply', async () => {
      const interaction = createMockInteraction({
        taskPrompt: '   \n   ',
        customId: 'modal_dispatch:repo-1',
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity', path: '/opt/agylity', defaultBranch: 'main' },
        ],
      });

      await notifier.handleInteraction(interaction);

      assert.ok((interaction.state.editedData?.content ?? '').includes('Prompt is required'));
    });

    it('truncates dispatch error messages exceeding 2000 chars to avoid DiscordAPIError[50035]', async () => {
      const interaction = createMockInteraction({
        taskPrompt: 'Trigger huge error',
        customId: 'modal_dispatch:repo-1',
      });

      const hugeError = 'Stack trace error details: ' + 'x'.repeat(2500);
      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Error Repo', path: '/opt/error', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => ({
            success: false,
            error: hugeError,
            durationMs: 100,
          }),
        }
      );

      await notifier.handleInteraction(interaction);

      const content = interaction.state.editedData?.content ?? '';
      assert.ok(content.length <= 2000);
      assert.ok(content.startsWith('[Blocked] Task Dispatch: Stack trace error details:'));
    });
  });

  describe('5. Discord UI Components, Embeds & Slash Command', () => {
    it('renderQuotaEmbed handles zero model pools gracefully', () => {
      const embed = renderQuotaEmbed([]);
      assert.equal(embed.data.title, '[Quota] Antigravity Model Pools');
      assert.equal(embed.data.description, 'No active quota pools currently monitored.');
      assert.equal(embed.data.fields, undefined);
    });

    it('renderQuotaEmbed renders progress bars and countdowns for active pools', () => {
      const snapshots: QuotaSnapshot[] = [
        {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 5.5 / Opus',
          remainingFraction: 0.494,
          resetTime: '2026-10-20T14:59:48Z',
          hoursUntilReset: 25.5,
          models: ['Claude Sonnet 5.5'],
        },
        {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini 4 Argon',
          remainingFraction: 0.17,
          resetTime: '2026-10-26T09:17:32Z',
          hoursUntilReset: 164.2,
          models: ['Gemini 4 Argon'],
        },
      ];

      const embed = renderQuotaEmbed(snapshots);
      assert.equal(embed.data.fields?.length, 2);

      // Discord does not render markdown in field names, so the progress bar lives in the value.
      assert.equal(embed.data.fields?.[0]?.name, 'Claude 5.5 / Opus · weekly');
      assert.ok(embed.data.fields?.[0]?.value.includes('**49%** remaining'));
      assert.ok(embed.data.fields?.[0]?.value.includes('▰'));
      assert.ok(embed.data.fields?.[0]?.value.includes('-# resets <t:'));
      assert.ok(embed.data.fields?.[0]?.value.includes('Claude Sonnet 5.5'));

      assert.equal(embed.data.fields?.[1]?.name, 'Gemini 4 Argon · weekly');
      assert.ok(embed.data.fields?.[1]?.value.includes('**17%** remaining'));
    });

    it('buildTestAlertEmbed matches the alert layout and honours options.version', () => {
      const embed = buildTestAlertEmbed(
        {
          displayName: 'Gemini Models',
          remainingFraction: 0.25,
          models: ['Gemini 4 Hydrogen', 'Gemini 4 Neon'],
        },
        { baseUrl: 'https://agylity.example', version: '0.8.8' }
      );

      assert.equal(embed.title, '[Test] Gemini Models');
      assert.equal(embed.fields?.length, 1);
      assert.equal(embed.fields?.[0]?.name, 'Remaining · weekly');
      assert.ok(embed.fields?.[0]?.value.includes('**25%** remaining'));
      assert.ok(embed.fields?.[0]?.value.includes('Gemini: 4 Hydrogen · 4 Neon'));
      assert.equal(embed.footer?.text, 'Agylity v0.8.8 • Test notification');
      assert.equal(embed.url, 'https://agylity.example/overview');
    });

    it('createRepoSelectMenu handles empty repository registry safely', () => {
      const row = createRepoSelectMenu([]);
      const menu = row.components[0]?.toJSON() as any;

      assert.equal(menu.type, 3);
      assert.equal(menu.custom_id, 'repo_select');
      assert.equal(menu.disabled, true);
      assert.equal(menu.placeholder, 'No repositories configured');
      assert.equal(menu.options?.length, 1);
      assert.equal(menu.options?.[0]?.value, 'none');
    });

    it('createRepoSelectMenu populates options from configured repositories', () => {
      const repos = [
        { id: 'repo-1', name: 'Frontend', path: '/opt/frontend', description: 'Web UI' },
        { id: 'repo-2', name: 'Backend', path: '/opt/backend' },
      ];
      const row = createRepoSelectMenu(repos);
      const menu = row.components[0]?.toJSON() as any;

      assert.equal(menu.disabled, undefined);
      assert.equal(menu.placeholder, 'Select target repository to dispatch task...');
      assert.equal(menu.options?.length, 2);
      assert.equal(menu.options?.[0]?.label, 'Frontend');
      assert.equal(menu.options?.[0]?.value, 'repo-1');
      assert.equal(menu.options?.[0]?.description, 'Web UI');
      assert.equal(menu.options?.[1]?.label, 'Backend');
      assert.equal(menu.options?.[1]?.value, 'repo-2');
      assert.equal(menu.options?.[1]?.description, '/opt/backend');
    });

    it('createDispatchModal builds a Components V2 modal wrapping the prompt in a label', () => {
      const modal = createDispatchModal('repo-1', 'Agylity Core');
      const data = modal.toJSON() as any;

      assert.equal(data.custom_id, 'modal_dispatch:repo-1');
      assert.equal(data.title, 'Dispatch Task: Agylity Core');
      assert.equal(data.components.length, 1);

      const label = data.components[0];
      assert.equal(label.type, ComponentType.Label);
      assert.equal(label.label, 'Task Prompt / Objectives');

      const textInput = label.component;
      assert.equal(textInput.type, ComponentType.TextInput);
      assert.equal(textInput.custom_id, 'task_prompt');
      assert.equal(textInput.style, TextInputStyle.Paragraph);
      assert.equal(textInput.required, true);
      assert.equal(textInput.max_length, 4000);
    });

    it('slash command /quota responds with quota embed and select menu', async () => {
      const interaction = createMockInteraction({
        commandName: 'quota',
        channelId: 'sentry-channel',
      });

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'sentry-channel',
          repositories: [
            { id: 'agylity', name: 'Agylity', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onQuotaRequested: async () => [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude 5.5 / Opus',
              remainingFraction: 0.82,
              resetTime: '2026-10-20T12:00:00Z',
              hoursUntilReset: 23.5,
              models: ['Claude Sonnet 5.5'],
            },
          ],
        }
      );

      await notifier.handleInteraction(interaction);

      const reply = interaction.state.editedData ?? interaction.state.replyData;
      assert.ok(reply.embeds);
      assert.equal(reply.embeds.length, 1);
      assert.ok(reply.components);
      assert.equal(reply.components.length, 1);
    });

    it('slash command /quota rejects execution outside designated channel with ephemeral reply', async () => {
      const interaction = createMockInteraction({
        commandName: 'quota',
        channelId: 'general-chat',
      });

      const notifier = new DiscordNotifier({
        discordNotificationChannelId: 'sentry-channel',
      });

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.replied, true);
      assert.deepEqual(interaction.state.replyData, {
        content: 'You do not have permission to run /quota in this channel.',
        ephemeral: true,
      });
    });

    it('repo_select opens the universal dispatch modal with the chosen repository pre-selected', async () => {
      const interaction = createMockInteraction({
        selectedRepo: 'repo-2',
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          { id: 'repo-2', name: 'Web UI', path: '/opt/web', defaultBranch: 'main' },
        ],
      });

      await notifier.handleInteraction(interaction);

      assert.ok(interaction.state.modalShown);
      const modalData = interaction.state.modalShown.toJSON();
      assert.equal(modalData.custom_id, 'modal_dispatch');
      assert.equal(modalData.title, 'Dispatch Task');

      const ids = modalData.components.map((component: any) => component.component?.custom_id);
      assert.deepEqual(ids, ['task_repository', 'task_prompt', 'task_model', 'task_effort']);

      const repoSelect = modalData.components[0].component;
      const preselected = repoSelect.options.filter((option: any) => option.default === true);
      assert.equal(preselected.length, 1);
      assert.equal(preselected[0].value, 'repo-2');
    });

    it('repo_select carrying a pool group preserves it through the universal modal submit', async () => {
      let received: DispatchRequest | null = null;

      const select = createMockInteraction({
        selectedRepo: 'repo-1',
        customId: 'repo_select:claude',
      });
      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
            { id: 'repo-2', name: 'Web UI', path: '/opt/web', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async (req: DispatchRequest) => {
            received = req;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(select);

      const modalData = select.state.modalShown.toJSON();
      assert.equal(modalData.custom_id, 'modal_dispatch::claude');

      const submit = createMockInteraction({
        customId: modalData.custom_id,
        taskPrompt: 'Tune the pool',
        stringSelects: { task_repository: 'repo-2' },
      });

      await notifier.handleInteraction(submit);

      assert.equal((received as any)?.repositoryId, 'repo-2');
      assert.equal((received as any)?.repositoryName, 'Web UI');
      assert.equal((received as any)?.poolGroup, 'claude');
    });

    it('defines every /dispatch option as optional so the modal can collect them', () => {
      const definitions = buildSlashCommandDefinitions() as any[];
      const dispatch = definitions.find((definition) => definition.name === 'dispatch');
      assert.ok(dispatch, '/dispatch must be registered');

      const byName = new Map(dispatch.options.map((option: any) => [option.name, option]));
      for (const name of ['repository', 'prompt', 'model', 'effort']) {
        const option = byName.get(name) as any;
        assert.ok(option, `/dispatch is missing the ${name} option`);
        assert.ok(!option.required, `${name} must be optional`);
      }
    });

    it('slash command /dispatch without prompt opens the dispatch modal with a repository select', async () => {
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: {},
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          { id: 'repo-2', name: 'Web UI', path: '/opt/web', defaultBranch: 'main' },
        ],
      });

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.deferred, false, 'the modal must be shown before any defer');
      assert.equal(interaction.state.replied, false);
      const modalData = interaction.state.modalShown.toJSON();
      assert.equal(modalData.custom_id, 'modal_dispatch');
      assert.equal(modalData.title, 'Dispatch Task');

      const ids = modalData.components.map((component: any) => component.component?.custom_id);
      assert.deepEqual(ids, ['task_repository', 'task_prompt', 'task_model', 'task_effort']);

      const repoSelect = modalData.components[0].component;
      assert.equal(repoSelect.type, ComponentType.StringSelect);
      assert.equal(repoSelect.options?.length, 2);
      assert.equal(repoSelect.options[0].value, 'repo-1');
      assert.equal(repoSelect.options[1].value, 'repo-2');
      assert.ok(
        repoSelect.options.every((option: any) => option.default !== true),
        'no repository is pre-selected when none is named'
      );

      for (const id of ['task_model', 'task_effort']) {
        const select = modalData.components.find(
          (component: any) => component.component?.custom_id === id
        ).component;
        assert.equal(
          select.options.filter((option: any) => option.default === true).length,
          1,
          `${id} must pre-select exactly one default`
        );
      }
    });

    it('slash command /dispatch pre-selects the repository and effort named on the command', async () => {
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-2', effort: 'high' },
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          { id: 'repo-2', name: 'Web UI', path: '/opt/web', defaultBranch: 'main' },
        ],
      });

      await notifier.handleInteraction(interaction);

      const modalData = interaction.state.modalShown.toJSON();
      const repoSelect = modalData.components[0].component;
      const preselected = repoSelect.options.filter((option: any) => option.default === true);
      assert.equal(preselected.length, 1);
      assert.equal(preselected[0].value, 'repo-2');

      const effortSelect = modalData.components.find(
        (component: any) => component.component?.custom_id === 'task_effort'
      ).component;
      const preselectedEffort = effortSelect.options.filter(
        (option: any) => option.default === true
      );
      assert.equal(preselectedEffort.length, 1);
      assert.equal(preselectedEffort[0].value, 'high');
    });

    it('slash command /dispatch replies ephemerally instead of opening a modal when no repositories exist', async () => {
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: {},
      });

      const notifier = new DiscordNotifier({ repositories: [] });

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.modalShown, null);
      assert.deepEqual(interaction.state.replyData, {
        content:
          '[Notice] No repositories are currently configured. Please configure repositories in settings.',
        ephemeral: true,
      });
    });

    it('slash command /dispatch with an inline prompt dispatches directly without a modal', async () => {
      let received: DispatchRequest | null = null;
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-1', prompt: 'Run inline task' },
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async (req: DispatchRequest) => {
            received = req;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.modalShown, null);
      assert.equal(interaction.state.deferred, true);
      assert.equal((received as any)?.repositoryId, 'repo-1');
      assert.equal((received as any)?.prompt, 'Run inline task');
      assert.ok((interaction.state.editedData?.content ?? '').includes('[Success]'));
    });

    it('slash command /dispatch rejects an inline prompt with no repository', async () => {
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { prompt: 'Run inline task' },
      });

      const notifier = new DiscordNotifier({
        repositories: [
          { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
        ],
      });

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.modalShown, null);
      assert.equal(interaction.state.deferred, false);
      assert.deepEqual(interaction.state.replyData, {
        content: '[Error] Repository is required when the prompt is given inline.',
        ephemeral: true,
      });
    });

    it('slash command /dispatch enforces discordNotificationChannelId in guild channels', async () => {
      let dispatched = false;
      const notifier = new DiscordNotifier(
        {
          discordOwnerUserId: 'owner-1',
          discordNotificationChannelId: 'chan-allowed',
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => {
            dispatched = true;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      const wrongChannelModal = createMockInteraction({
        userId: 'owner-1',
        channelId: 'chan-other',
        commandName: 'dispatch',
        commandOptions: {},
      });
      await notifier.handleInteraction(wrongChannelModal);
      assert.equal(wrongChannelModal.state.modalShown, null);
      assert.deepEqual(wrongChannelModal.state.replyData, {
        content: 'You do not have permission to run /dispatch in this channel.',
        ephemeral: true,
      });

      const wrongChannelInline = createMockInteraction({
        userId: 'owner-1',
        channelId: 'chan-other',
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-1', prompt: 'Run inline task' },
      });
      await notifier.handleInteraction(wrongChannelInline);
      assert.equal(dispatched, false);
      assert.equal(wrongChannelInline.state.deferred, false);
      assert.deepEqual(wrongChannelInline.state.replyData, {
        content: 'You do not have permission to run /dispatch in this channel.',
        ephemeral: true,
      });

      const allowedChannelInline = createMockInteraction({
        userId: 'owner-1',
        channelId: 'chan-allowed',
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-1', prompt: 'Run inline task' },
      });
      await notifier.handleInteraction(allowedChannelInline);
      assert.equal(dispatched, true);
      assert.equal(allowedChannelInline.state.deferred, true);
    });

    it('slash command /dispatch with an inline prompt resolves repository name to configured ID and name', async () => {
      let received: DispatchRequest | null = null;
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'Agylity Sentry', prompt: '  Run inline task  ' },
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async (req: DispatchRequest) => {
            received = req;
            return { success: true, status: 'queued', taskId: 'task-12345678', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.deferred, true);
      assert.equal((received as any)?.repositoryId, 'repo-1');
      assert.equal((received as any)?.repositoryName, 'Agylity Sentry');
      assert.equal((received as any)?.repositoryPath, '/opt/agylity');
      assert.equal((received as any)?.prompt, 'Run inline task');
      assert.ok(
        (interaction.state.editedData?.content ?? '').includes('queued for `Agylity Sentry`')
      );
    });

    it('slash command /dispatch rejects an unknown repository when repositories are configured', async () => {
      let dispatched = false;
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'nonexistent-repo', prompt: 'Run inline task' },
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => {
            dispatched = true;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal(dispatched, false);
      assert.equal(interaction.state.deferred, false);
      assert.deepEqual(interaction.state.replyData, {
        content: '[Error] Unknown repository: `nonexistent-repo`.',
        ephemeral: true,
      });
    });

    it('slash command /dispatch rejects an inline prompt exceeding 4000 characters', async () => {
      let dispatched = false;
      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-1', prompt: 'a'.repeat(4001) },
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => {
            dispatched = true;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal(dispatched, false);
      assert.equal(interaction.state.deferred, false);
      assert.equal(interaction.state.replyData?.ephemeral, true);
      assert.ok((interaction.state.replyData?.content ?? '').startsWith('[Error] Invalid prompt:'));
    });

    it('modal_dispatch submission reads the repository from the task_repository select', async () => {
      let received: DispatchRequest | null = null;
      const interaction = createMockInteraction({
        customId: 'modal_dispatch',
        taskPrompt: 'Run the full suite',
        stringSelects: { task_repository: 'repo-2', task_effort: 'high' },
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Agylity Sentry', path: '/opt/agylity', defaultBranch: 'main' },
            { id: 'repo-2', name: 'Web UI', path: '/opt/web', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async (req: DispatchRequest) => {
            received = req;
            return { success: true, branchName: 'main', durationMs: 5 };
          },
        }
      );

      await notifier.handleInteraction(interaction);

      assert.equal((received as any)?.repositoryId, 'repo-2');
      assert.equal((received as any)?.repositoryName, 'Web UI');
      assert.equal((received as any)?.repositoryPath, '/opt/web');
      assert.equal((received as any)?.prompt, 'Run the full suite');
      assert.ok((interaction.state.editedData?.content ?? '').includes('[Success]'));
    });

    it('createRepoSelectMenu gracefully truncates list > 25 repositories and labels/values to 100 chars', () => {
      const repos = Array.from({ length: 30 }, (_, i) => ({
        id: `repo-${i}-${'id-'.repeat(30)}`,
        name: `Repo Name ${i} ${'long-'.repeat(25)}`,
        path: `/opt/repo-${i}`,
      }));

      const row = createRepoSelectMenu(repos);
      const menu = row.components[0]?.toJSON() as any;

      assert.equal(menu.options?.length, 25);
      assert.equal(menu.placeholder, 'Select repository (showing 25 of 30)...');
      assert.ok(menu.options[0].label.length <= 100);
      assert.ok(menu.options[0].value.length <= 100);
    });

    it('createRepoSelectMenu omits description when empty or whitespace only', () => {
      const repos = [
        { id: 'repo-no-desc', name: 'No Desc' },
        { id: 'repo-ws-desc', name: 'Whitespace Desc', description: '   ', path: '   ' },
      ];

      const row = createRepoSelectMenu(repos);
      const menu = row.components[0]?.toJSON() as any;

      assert.equal(menu.options?.length, 2);
      assert.equal(menu.options[0].description, undefined);
      assert.equal(menu.options[1].description, undefined);
    });

    it('createDispatchModal truncates title to 45 chars and customId to 100 chars', () => {
      const longRepoId = 'x'.repeat(120);
      const longRepoName = 'y'.repeat(60);

      const modal = createDispatchModal(longRepoId, longRepoName);
      const data = modal.toJSON() as any;

      // Discord rejects an over-long title or custom_id, so both are clamped at the limit.
      assert.equal(data.title, `Dispatch Task: ${'y'.repeat(30)}`);
      assert.equal(data.custom_id, `modal_dispatch:${'x'.repeat(85)}`);
    });

    it('omits an effort the model never runs at from the status embed', () => {
      const description = (status: DispatchStatusUpdate): string =>
        buildDispatchStatusEmbed(status).description ?? '';

      assert.equal(
        description({ step: 'completed', model: 'gemini-pro-orchestrator-g1-pro', effort: 'high' }),
        '-# gemini-pro-orchestrator-g1-pro'
      );
      assert.equal(
        description({
          step: 'completed',
          model: 'gemini-4-hydrogen',
          effort: 'high',
          repositoryName: 'agylity',
        }),
        '-# agylity · gemini-4-hydrogen · high'
      );
    });

    it('handleRepoSelect replies ephemerally when selected repository is none or empty', async () => {
      const interaction = createMockInteraction({
        selectedRepo: 'none',
      });

      const notifier = new DiscordNotifier({
        repositories: [],
      });

      await notifier.handleInteraction(interaction);

      assert.equal(interaction.state.replied, true);
      assert.deepEqual(interaction.state.replyData, {
        content:
          '[Notice] No repositories are currently configured. Please configure repositories in settings.',
        ephemeral: true,
      });
    });

    it('renderQuotaEmbed guards field names to 256 chars and field values to 1024 chars', () => {
      const snapshots: QuotaSnapshot[] = [
        {
          poolId: 'claude-super-long-id-'.repeat(20),
          poolGroup: 'claude',
          displayName: 'Claude Model Name Super Long '.repeat(15),
          remainingFraction: 0.5,
          resetTime: '2026-10-20T12:00:00Z',
          hoursUntilReset: 24,
          models: ['Claude'],
        },
      ];

      const embed = renderQuotaEmbed(snapshots);
      assert.equal(embed.data.fields?.length, 1);
      const field = embed.data.fields?.[0];
      assert.ok((field?.name?.length ?? 0) <= 256);
      assert.ok((field?.value?.length ?? 0) <= 1024);
    });

    it('builds a quota alert embed from a junk timestamp and a 400-char pool name', () => {
      const alert: QuotaAlert = {
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'C'.repeat(400),
          remainingFraction: 0.2,
          resetTime: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
          hoursUntilReset: 3,
          models: ['Claude'],
        },
        milestoneHours: 3,
        remainingPercentage: 20,
        triggeredAt: 'bogus',
      };

      const embed = buildQuotaAlertEmbed(alert);

      // Discord rejects an unparsable timestamp and loses the whole message with it.
      assert.equal(Number.isNaN(Date.parse(embed.timestamp ?? 'bogus')), false);
      assert.ok((embed.title ?? '').length <= 256, `title was ${(embed.title ?? '').length} chars`);
    });

    it('renders a human duration without "1m 60s" or "NaN"', () => {
      assert.equal(formatDurationHuman(119_600), '2m');
      assert.equal(formatDurationHuman(Number.NaN), '0s');
    });
  });

  describe('6. Webhook Adapter Notifications', () => {
    it('posts webhook JSON with x-agylity-signature when webhook URL and secret are configured', async () => {
      let receivedHeaders: http.IncomingHttpHeaders = {};
      let receivedBody: any = null;

      const server = http.createServer((req, res) => {
        receivedHeaders = req.headers;
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          receivedBody = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      const previousSecret = process.env.WEBHOOK_SECRET;
      let notifier: WebhookNotifier | undefined;

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const webhookUrl = `http://127.0.0.1:${port}/hook`;

        process.env.WEBHOOK_SECRET = 'super-secret-key-123';

        notifier = new WebhookNotifier({
          notificationWebhookUrl: webhookUrl,
          webhookSecret: 'super-secret-key-123',
        });
        await notifier.initialize();

        const alert: QuotaAlert = {
          pool: {
            poolId: 'gemini',
            poolGroup: 'gemini',
            displayName: 'Gemini 4 Argon',
            remainingFraction: 0.17,
            resetTime: '2026-10-26T09:17:32Z',
            hoursUntilReset: 164.2,
            models: ['Gemini 4 Argon'],
          },
          milestoneHours: 12,
          remainingPercentage: 17,
          triggeredAt: '2026-10-19T13:15:00.000Z',
        };

        await notifier.notifyQuotaAlert(alert);

        assert.equal(receivedBody?.event, 'quota_alert');
        assert.equal(receivedBody?.poolId, 'gemini');
        assert.equal(receivedBody?.milestone, 12);
        assert.ok(receivedHeaders['x-agylity-signature']);
        assert.ok((receivedHeaders['x-agylity-signature'] as string).startsWith('sha256='));
      } finally {
        // The secret is restored here so a failed assertion cannot leak it into the rest of the file.
        if (previousSecret === undefined) delete process.env.WEBHOOK_SECRET;
        else process.env.WEBHOOK_SECRET = previousSecret;
        await notifier?.shutdown();
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('retries a POST once so a transient 503 does not lose the notification', async () => {
      let attempts = 0;
      let deliveredBody: any = null;

      const server = http.createServer((req, res) => {
        attempts++;
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          if (attempts === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'temporarily unavailable' }));
          } else {
            deliveredBody = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          }
        });
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const webhookUrl = `http://127.0.0.1:${port}/hook`;

        const notifier = new WebhookNotifier({ notificationWebhookUrl: webhookUrl });
        await notifier.initialize();

        const alert: QuotaAlert = {
          pool: {
            poolId: 'claude',
            poolGroup: 'claude',
            displayName: 'Claude',
            remainingFraction: 0.2,
            resetTime: '2026-10-20T12:00:00Z',
            hoursUntilReset: 3,
            models: ['Claude'],
          },
          milestoneHours: 3,
          remainingPercentage: 20,
          triggeredAt: '2026-10-19T13:15:00.000Z',
        };

        const outcome = await notifier.notifyQuotaAlert(alert);

        assert.equal(attempts, 2, 'a 503 on the first POST attempt must be retried');
        assert.equal(deliveredBody?.event, 'quota_alert');
        assert.equal(outcome.delivered, true);

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('delivers an info notice with no owner mention, even when owner pings are enabled', async () => {
      let deliveredBody: any = null;

      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          deliveredBody = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
          discordOwnerUserId: '1234567890',
          discordPingOwner: true,
        });
        await notifier.initialize();

        await notifier.notifyInfo({
          kind: 'burn_kick',
          title: 'Pre-reset burn started',
          message: 'Routine #1 entered the pre-reset window.',
          poolGroup: 'claude',
          poolName: 'Claude and GPT models',
          models: ['claude-sonnet-5-5'],
          resetTime: '2026-11-08T01:30:44Z',
        });

        assert.equal(deliveredBody?.event, 'info_notice');
        assert.equal(
          deliveredBody?.content,
          '[Notice] Pre-reset burn started — Routine #1 entered the pre-reset window.'
        );
        // An informational notice must never @mention the owner: no ping on a burn kick.
        assert.equal(deliveredBody?.allowed_mentions, undefined);

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('reports an unconfigured webhook as undelivered instead of a false success', async () => {
      const saved = {
        url: process.env.NOTIFICATION_WEBHOOK_URL,
      };
      delete process.env.NOTIFICATION_WEBHOOK_URL;

      try {
        const notifier = new WebhookNotifier({});
        await notifier.initialize();

        const outcome = await notifier.notifyQuotaAlert({
          pool: {
            poolId: 'claude',
            poolGroup: 'claude',
            displayName: 'Claude',
            remainingFraction: 0.2,
            resetTime: '2026-10-20T12:00:00Z',
            hoursUntilReset: 3,
            models: ['Claude'],
          },
          milestoneHours: 3,
          remainingPercentage: 20,
          triggeredAt: '2026-10-19T13:15:00.000Z',
        });

        assert.equal(outcome.delivered, false, 'a missing webhook URL is not a delivery');
        await notifier.shutdown();
      } finally {
        if (saved.url !== undefined) process.env.NOTIFICATION_WEBHOOK_URL = saved.url;
      }
    });

    it('testNotification reports success without echoing the webhook secret', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const secretToken = 'DISCORD_SUPER_SECRET_TOKEN_XYZ12345';
        const rawUrl = `http://127.0.0.1:${port}/api/webhooks/987654321/${secretToken}?auth=superSecretQuery`;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: rawUrl,
        });
        await notifier.initialize();

        const result = await notifier.testNotification();
        assert.equal(result.success, true);
        assert.ok(result.message.includes('delivered successfully'));
        // The success line is shown to operators, so it must not hand back the URL's secrets.
        assert.ok(!result.message.includes(secretToken));
        assert.ok(!result.message.includes('superSecretQuery'));

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('retries a 408 the receiver used to mean "try again"', async () => {
      let requests = 0;
      const server = http.createServer((_req, res) => {
        requests += 1;
        if (requests === 1) {
          res.writeHead(408, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'timeout' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
        });
        await notifier.initialize();

        const result = await notifier.testNotification();
        assert.equal(result.success, true);
        assert.equal(requests, 2);

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('does not edit another task message when only the repository name matches', async () => {
      const editsA: any[] = [];
      const sentToChannel: any[] = [];

      const notifier = new DiscordNotifier(
        { discordNotificationChannelId: 'chan-alerts' },
        {
          client: {
            channels: {
              fetch: async () => ({
                id: 'chan-alerts',
                isTextBased: () => true,
                send: async (payload: any) => {
                  sentToChannel.push(payload);
                  return { id: 'msg' };
                },
              }),
            },
          },
        }
      );
      notifier.initialized = true;

      const interactionA = {
        editReply: async (payload: any) => {
          editsA.push(payload);
        },
        lastMessageId: 'a',
      };
      notifier.activeInteractions.set('task-a', interactionA);
      notifier.activeInteractions.set('repo-x', interactionA);

      await notifier.notifyDispatchStatus({
        taskId: 'task-b',
        status: 'completed',
        repositoryName: 'repo-x',
        message: 'task-b finished with 3 commits',
      });

      assert.deepEqual(editsA, [], 'task-b must not reuse the message task-a owns');
      assert.equal(notifier.activeInteractions.has('task-a'), true);
      assert.equal(sentToChannel.length, 1, 'task-b falls through to its own channel embed');
    });

    it('names the run on an interaction edit when the relay carries no message', async () => {
      const edits: any[] = [];
      const notifier = new DiscordNotifier(
        { discordNotificationChannelId: 'chan-alerts' },
        {
          client: {
            channels: {
              fetch: async () => ({
                id: 'chan-alerts',
                isTextBased: () => true,
                send: async () => ({ id: 'msg' }),
              }),
            },
          },
        }
      );
      notifier.initialized = true;
      notifier.activeInteractions.set('task-a', {
        editReply: async (payload: any) => {
          edits.push(payload);
        },
        lastMessageId: 'a',
      });

      await notifier.notifyDispatchStatus({
        taskId: 'task-a',
        status: 'polling',
        title: 'Bug Hunt (Sonnet Low)',
        tier: 'routine',
        model: 'claude-sonnet-5-5',
      });

      assert.equal(edits.length, 1);
      const named = String(edits[0]?.content ?? '');
      assert.notEqual(named, 'Step: polling');
      assert.ok(named.includes('Bug Hunt (Sonnet Low)'), named);
      assert.ok(named.includes('Queued'), named);
      assert.ok(named.length > 0 && named.length < 2000);

      await notifier.notifyDispatchStatus({
        taskId: 'task-a',
        status: 'executing',
        tier: 'routine',
        model: 'claude-sonnet-5-5',
      });
      assert.equal(String(edits[1]?.content ?? ''), 'In progress');
    });

    it('reconnects on a later delivery instead of staying dead after a failed login', async () => {
      let loginAttempts = 0;
      const sent: any[] = [];
      const client = {
        on: () => {},
        user: { id: 'bot' },
        login: async () => {
          loginAttempts += 1;
          if (loginAttempts === 1) throw new Error('Gateway connection failed: 502');
        },
        channels: {
          fetch: async () => ({
            id: 'chan-alerts',
            isTextBased: () => true,
            send: async (payload: any) => {
              sent.push(payload);
              return { id: `msg-${sent.length}` };
            },
          }),
        },
      };

      const notifier = new DiscordNotifier(
        { discordToken: 'token', discordNotificationChannelId: 'chan-alerts' },
        { client }
      );

      await notifier.initialize();
      assert.equal(loginAttempts, 1);
      assert.equal(notifier.initialized, false);

      (notifier as any).loginRetryAt = 0;
      const outcome = await notifier.notifyInfo({
        kind: 'burn_kick',
        title: 'Quota watch resumed',
        message: 'The sentry is probing again.',
      });

      assert.equal(loginAttempts, 2, 'a delivery must retry the login the process already failed');
      assert.equal(notifier.initialized, true);
      assert.equal(outcome.delivered, true);
      assert.equal(sent.length, 1);
    });

    it('keeps the receiver body as the reason a delivery was rejected', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'payload rejected: unknown field embeds' }));
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
        });
        await notifier.initialize();

        const result = await notifier.testNotification();
        assert.equal(result.success, false);
        assert.match(result.message, /payload rejected: unknown field embeds/);

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('does not re-post an alert whose response was lost', async () => {
      let requests = 0;
      const server = http.createServer((req) => {
        requests += 1;
        req.resume();
        req.on('end', () => req.socket.destroy());
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
        });
        await notifier.initialize();

        const result = await notifier.testNotification();
        assert.equal(result.success, false);
        assert.equal(requests, 1, 'a receiver that never answered must not be posted to twice');

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('testNotification masks sensitive URL and secrets in error message on HTTP failure', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not found' }));
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const secretToken = 'SECRET_TOKEN_REDACT_TEST_12345';
        const rawUrl = `http://127.0.0.1:${port}/api/webhooks/55555/${secretToken}`;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: rawUrl,
        });
        await notifier.initialize();

        const result = await notifier.testNotification();
        assert.equal(result.success, false);
        assert.ok(result.message.includes('Webhook ping failed'));
        assert.ok(
          !result.message.includes(secretToken),
          'Error message must NOT contain raw secretToken'
        );
        assert.ok(
          result.message.includes('***'),
          'Error message must contain masked placeholder ***'
        );

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('sanitizeWebhookUrl masks Discord, Slack, query parameters, and basic auth credentials', async () => {
      assert.equal(
        sanitizeWebhookUrl('https://discord.com/api/webhooks/12345/abcdef_token_secret'),
        'https://discord.com/api/webhooks/12345/***'
      );

      assert.equal(
        sanitizeWebhookUrl('https://hooks.slack.com/services/T123/B456/token789'),
        'https://hooks.slack.com/services/T123/B456/***'
      );

      assert.equal(
        sanitizeWebhookUrl('https://example.com/hook?token=secret123&key=val456'),
        'https://example.com/***?token=***&key=***'
      );

      assert.equal(
        sanitizeWebhookUrl('https://user:password@example.com/hook'),
        'https://***:***@example.com/***'
      );

      assert.equal(
        sanitizeWebhookUrl('https://example.com/webhook#token=secret123'),
        'https://example.com/***'
      );
      assert.equal(
        sanitizeWebhookUrl(
          'https://webhook.example.com/api/notify?token=secret123#token=secret_fragment_abc'
        ),
        'https://webhook.example.com/api/***?token=***'
      );

      assert.equal(
        sanitizeWebhookUrl('https://webhook.example.org/webhook/shortkey123'),
        'https://webhook.example.org/webhook/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://hooks.example.com/alerts/token456'),
        'https://hooks.example.com/alerts/***'
      );

      assert.equal(sanitizeWebhookUrl('https://example.com/secret123'), 'https://example.com/***');

      assert.equal(
        sanitizeWebhookUrl('https://example.com/alerts/notify?token=superSecretQuery'),
        'https://example.com/alerts/***?token=***'
      );

      const raw =
        'Request failed with status code 404: POST https://discord.com/api/webhooks/12345/abcdef_secret';
      assert.equal(
        sanitizeErrorMessage(raw),
        'Request failed with status code 404: POST https://discord.com/api/webhooks/12345/***'
      );

      assert.equal(
        sanitizeErrorMessage(
          'Request failed: {"error":"bad token SECRET_TOKEN_REDACT_TEST_12345"}',
          'http://127.0.0.1:9000/api/webhooks/55555/SECRET_TOKEN_REDACT_TEST_12345'
        ),
        'Request failed: {"error":"bad token ***"}'
      );
    });

    it('sanitizeWebhookUrl rejects lookalike Discord and Slack hosts', () => {
      // Host classification is only reached on paths the /api/webhooks/ branch does not claim.
      assert.equal(
        sanitizeWebhookUrl('https://notdiscord.com/hook/secret'),
        'https://notdiscord.com/hook/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://notdiscord.com/api/webhooks/1/secret'),
        'https://notdiscord.com/api/webhooks/1/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://discord.com.evil.com/services/foo/secret'),
        'https://discord.com.evil.com/services/foo/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://evil.com/discord.com/hook/secret'),
        'https://evil.com/discord.com/hook/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://evil.com/?u=discord.com'),
        'https://evil.com/?u=***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://hooks.slack.com/services/T123/B456/secret'),
        'https://hooks.slack.com/services/T123/B456/***'
      );
      assert.equal(
        sanitizeWebhookUrl('https://ptb.discord.com/api/webhooks/9/tok'),
        'https://ptb.discord.com/api/webhooks/9/***'
      );
    });

    it('safely handles webhook network failures without throwing unhandled rejections', async () => {
      const notifier = new WebhookNotifier({
        notificationWebhookUrl: 'http://127.0.0.1:59999/dead-port',
      });
      await notifier.initialize();

      // A dead endpoint must resolve, not reject: an escaping rejection would take the daemon down.
      await assert.doesNotReject(async () => {
        await notifier.notifyDispatchStatus({
          status: 'executing',
          message: 'Testing dead webhook',
        });
      });

      const outcome = await notifier.notifyQuotaAlert({
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude',
          remainingFraction: 0.2,
          resetTime: '2026-10-20T12:00:00Z',
          hoursUntilReset: 3,
          models: ['Claude'],
        },
        milestoneHours: 3,
        remainingPercentage: 20,
        triggeredAt: '2026-10-19T13:15:00.000Z',
      });
      assert.equal(outcome.delivered, false, 'an unreachable endpoint is not a delivery');

      await notifier.shutdown();
    });

    it('escapes Slack mention tokens so a notice cannot ping a channel', async () => {
      let receivedBody: any = null;

      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          receivedBody = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;

        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
        });
        await notifier.initialize();

        await notifier.notifyInfo({
          kind: 'burn_kick',
          title: 'Rollout <!channel> started',
          message: 'Ping <@U12345> when done',
        });

        assert.equal(String(receivedBody?.content).includes('<!channel>'), false);
        assert.equal(String(receivedBody?.content).includes('<@U12345>'), false);
        assert.match(String(receivedBody?.content), /&lt;!channel>/);
        assert.equal(String(receivedBody?.text).includes('<!channel>'), false);

        await notifier.shutdown();
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });

  describe('7. Discord Status Updates & Live Interaction Relaying', () => {
    it('relays notifyDispatchStatus updates to active deferred modal interaction and cleans up on completion', async () => {
      const interaction = createMockInteraction({
        taskPrompt: 'Continuation run',
        customId: 'modal_dispatch:repo-1',
      });

      let resolveDispatch!: (res: DispatchResult) => void;
      const dispatchPromise = new Promise<DispatchResult>((resolve) => {
        resolveDispatch = resolve;
      });

      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Repo One', path: '/opt/repo1', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => {
            return dispatchPromise;
          },
        }
      );

      const handlePromise = notifier.handleInteraction(interaction);

      await new Promise((r) => setImmediate(r));

      await notifier.notifyDispatchStatus({
        status: 'waking',
        repositoryName: 'repo-1',
        message: 'Waking worker node at 00:11:22:33:44:55...',
      });

      assert.deepEqual(interaction.state.editedData, {
        content: 'Waking worker node at 00:11:22:33:44:55...',
      });

      await notifier.notifyDispatchStatus({
        status: 'completed',
        repositoryName: 'repo-1',
        message: 'Continuation ready on branch antigravity/continuation-42',
      });

      assert.deepEqual(interaction.state.editedData, {
        content: 'Continuation ready on branch antigravity/continuation-42',
      });

      resolveDispatch({
        success: true,
        branchName: 'antigravity/continuation-42',
        durationMs: 100,
      });

      await handlePromise;

      const finalReply = interaction.state.editedData;
      assert.ok(finalReply?.content);
      await notifier.notifyDispatchStatus({
        status: 'executing',
        repositoryName: 'repo-1',
        message: 'Late status after completion',
      });
      assert.deepEqual(interaction.state.editedData, finalReply);

      await notifier.shutdown();
    });

    it('releases slash-command interactions on terminal status and bounds retained entries', async () => {
      let seq = 0;
      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'repo-1', name: 'Repo One', path: '/opt/repo1', defaultBranch: 'main' },
          ],
        },
        {
          onDispatchRequested: async () => ({
            success: true,
            status: 'queued',
            taskId: `task-slash-${++seq}`,
            durationMs: 5,
          }),
        }
      );

      const submit = async (prompt: string) => {
        const interaction = createMockInteraction({
          commandName: 'dispatch',
          commandOptions: { repository: 'repo-1', prompt },
        });
        await notifier.handleInteraction(interaction);
        return interaction;
      };

      const first = await submit('Run continuation');
      await notifier.notifyDispatchStatus({
        status: 'completed',
        taskId: 'task-slash-1',
        repositoryName: 'repo-1',
        message: 'Continuation complete',
      });
      const terminalReply = first.state.editedData;
      assert.equal(terminalReply?.content, 'Continuation complete');

      await notifier.notifyDispatchStatus({
        status: 'executing',
        taskId: 'task-slash-1',
        message: 'Status after release',
      });
      assert.deepEqual(first.state.editedData, terminalReply);

      notifier.maxActiveInteractions = 2;
      const second = await submit('Run 1');
      const third = await submit('Run 2');
      const fourth = await submit('Run 3');
      const secondReply = second.state.editedData;
      const thirdReply = third.state.editedData;

      await notifier.notifyDispatchStatus({
        status: 'executing',
        taskId: 'task-slash-2',
        message: 'Evicted task status',
      });
      assert.deepEqual(second.state.editedData, secondReply, 'the oldest entry must be evicted');

      await notifier.notifyDispatchStatus({
        status: 'executing',
        taskId: 'task-slash-4',
        message: 'Retained task status',
      });
      assert.equal(fourth.state.editedData?.content, 'Retained task status');
      assert.deepEqual(third.state.editedData, thirdReply);

      await notifier.shutdown();
    });

    it('releases slash-command interactions via the bounded fallback timer when no status arrives', async () => {
      const notifier = new DiscordNotifier(
        {},
        {
          onDispatchRequested: async () => ({
            success: true,
            status: 'queued',
            taskId: 'task-orphan',
            durationMs: 5,
          }),
        }
      );
      notifier.interactionRetentionMs = 20;

      const interaction = createMockInteraction({
        commandName: 'dispatch',
        commandOptions: { repository: 'repo-x', prompt: 'Run orphan' },
      });
      await notifier.handleInteraction(interaction);
      const originalReply = interaction.state.editedData;
      assert.ok(originalReply?.content);

      await new Promise((r) => setTimeout(r, 80));

      // No terminal status ever arrives, so the retention timer must have released the entry.
      await notifier.notifyDispatchStatus({
        status: 'executing',
        taskId: 'task-orphan',
        message: 'Status after retention window',
      });
      assert.deepEqual(interaction.state.editedData, originalReply);

      await notifier.shutdown();
    });

    it('sends two discrete embeds to channel (Start and Finish) and suppresses intermediate heartbeat noise', async () => {
      const sentPayloads: any[] = [];

      const mockClient = {
        channels: {
          fetch: async () => ({
            id: 'chan-alerts',
            isTextBased: () => true,
            send: async (payload: any) => {
              sentPayloads.push(payload);
              return { id: `msg-${sentPayloads.length}`, ...payload };
            },
          }),
        },
      };

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-alerts',
        },
        { client: mockClient }
      );
      notifier.initialized = true;

      await notifier.notifyDispatchStatus({
        taskId: 'task-123',
        status: 'polling',
        repositoryName: 'test-repo',
        model: 'gemini-4-hydrogen',
        prompt: 'Fix memory leak',
        createdAt: new Date(Date.now() - 18200).toISOString(),
      });

      assert.equal(sentPayloads.length, 1);
      const queuedEmbed = sentPayloads[0].embeds[0];
      // The dispatch mode rides the header now, where it cannot be mistaken for the task id.
      assert.equal(queuedEmbed.data.title, '[Task: Queued] • Immediate');

      await notifier.notifyDispatchStatus({
        taskId: 'task-123',
        status: 'executing',
        repositoryName: 'test-repo',
        branchName: 'antigravity/task-123',
        message: 'Runner claimed task...',
      });

      await notifier.notifyDispatchStatus({
        taskId: 'task-123',
        status: 'executing',
        repositoryName: 'test-repo',
        branchName: 'antigravity/task-123',
        message: 'Checking out branch and launching agy...',
      });

      assert.equal(
        sentPayloads.length,
        1,
        'Should NOT send messages for intermediate progress heartbeats'
      );

      await notifier.notifyDispatchStatus({
        taskId: 'task-123',
        status: 'completed',
        repositoryName: 'test-repo',
        branchName: 'antigravity/task-123',
        durationMs: 18200,
        model: 'gemini-4-hydrogen',
        effort: 'medium',
        createdAt: new Date(Date.now() - 18200).toISOString(),
      });

      assert.equal(
        sentPayloads.length,
        2,
        'Should send exactly 2 discrete messages: Queued + Completed'
      );
      const completedEmbed = sentPayloads[1].embeds[0];
      assert.equal(completedEmbed.data.title, '[Task: Completed] • Took 18.2s');

      assert.equal(
        completedEmbed.data.fields.find((f: any) => f.name === 'Duration'),
        undefined
      );

      assert.equal(
        completedEmbed.data.fields.find((f: any) => f.name === 'Model'),
        undefined
      );
      assert.equal(
        completedEmbed.data.fields.find((f: any) => f.name === 'Repository'),
        undefined
      );
      assert.equal(completedEmbed.data.description, '-# test-repo · gemini-4-hydrogen · medium');

      const timelineField = completedEmbed.data.fields.find((f: any) => f.name === 'Timeline');
      assert.equal(timelineField, undefined);

      assert.ok(String(completedEmbed.data.footer?.text).startsWith('Agylity v'));

      await notifier.shutdown();
    });
  });
  describe('8. Discord & Webhook Owner Notification Mentions & Auto-Discovery', () => {
    const createMockDiscordClient = (
      options: {
        channelId?: string;
        guildId?: string;
        guildOwnerId?: string;
      } = {}
    ) => {
      let sentPayload: any = null;
      const channelId = options.channelId ?? 'chan-123';
      const guildId = options.guildId ?? 'guild-123';
      const mockChannel = {
        id: channelId,
        name: 'alerts',
        isTextBased: () => true,
        send: async (payload: any) => {
          sentPayload = payload;
          return { id: 'msg-1', ...payload };
        },
      };

      const mockGuild = {
        id: guildId,
        name: 'DevServer',
        ownerId: options.guildOwnerId ?? '141254861575553024',
      };

      return {
        client: {
          channels: {
            fetch: async (id: string) => (id === channelId ? mockChannel : null),
          },
          guilds: {
            fetch: async (id?: string) => (id === guildId || !id ? mockGuild : null),
            cache: new Map([[guildId, mockGuild]]),
          },
          destroy: async () => {},
        },
        getSentPayload: () => sentPayload,
      };
    };

    it('auto-discovers guild owner ID and pings it when discordOwnerUserId is unset', async () => {
      let discoveredOwner: string | null = null;
      const mock = createMockDiscordClient({
        channelId: 'chan-123',
        guildId: 'guild-123',
        guildOwnerId: '141254861575553024',
      });

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-123',
          discordGuildId: 'guild-123',
          discordOwnerUserId: undefined,
          discordPingOwner: true,
        },
        {
          client: mock.client,
          onOwnerDiscovered: (id) => {
            discoveredOwner = id;
          },
        }
      );
      notifier.initialized = true;

      await notifier.notifyQuotaAlert({
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 3.5 Sonnet',
          remainingFraction: 0.15,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
          models: ['Claude 3.5 Sonnet'],
        },
        milestoneHours: 1,
        remainingPercentage: 15,
        triggeredAt: new Date().toISOString(),
      });

      const payload = mock.getSentPayload();
      assert.ok(payload);
      assert.equal(payload.content, '<@141254861575553024>');
      assert.deepEqual(payload.allowedMentions, { users: ['141254861575553024'] });
      assert.equal(discoveredOwner, '141254861575553024');
    });

    it('notifyQuotaAlert delivers message content mention and allowedMentions when discordPingOwner is true', async () => {
      const mock = createMockDiscordClient({
        channelId: 'chan-123',
        guildId: 'guild-123',
        guildOwnerId: '141254861575553024',
      });

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-123',
          discordGuildId: 'guild-123',
          discordOwnerUserId: '141254861575553024',
          discordPingOwner: true,
        },
        { client: mock.client }
      );
      notifier.initialized = true;

      const sampleAlert: QuotaAlert = {
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 3.5 Sonnet',
          remainingFraction: 0.15,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
          models: ['Claude 3.5 Sonnet'],
        },
        milestoneHours: 1,
        remainingPercentage: 15,
        triggeredAt: new Date().toISOString(),
      };

      await notifier.notifyQuotaAlert(sampleAlert);

      const payload = mock.getSentPayload();
      assert.ok(payload);
      assert.equal(payload.content, '<@141254861575553024>');
      assert.deepEqual(payload.allowedMentions, {
        users: ['141254861575553024'],
      });
      assert.ok(payload.embeds?.length > 0);
    });

    it('notifyInfo sends a silent embed with no mention even when discordPingOwner is true', async () => {
      const mock = createMockDiscordClient({
        channelId: 'chan-123',
        guildId: 'guild-123',
        guildOwnerId: '141254861575553024',
      });

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-123',
          discordGuildId: 'guild-123',
          discordOwnerUserId: '141254861575553024',
          discordPingOwner: true,
        },
        { client: mock.client }
      );
      notifier.initialized = true;

      await notifier.notifyInfo({
        kind: 'burn_kick',
        title: 'Pre-reset burn started',
        message: 'Routine #1 entered the pre-reset window.',
        poolGroup: 'claude',
        poolName: 'Claude and GPT models',
      });

      const payload = mock.getSentPayload();
      assert.ok(payload);
      assert.equal(payload.content, undefined);
      assert.equal(payload.allowedMentions, undefined);
      assert.equal(payload.embeds?.length, 1);
    });

    it('notifyQuotaAlert omits mention content when discordPingOwner is false', async () => {
      const mock = createMockDiscordClient({
        channelId: 'chan-123',
        guildId: 'guild-123',
        guildOwnerId: '141254861575553024',
      });

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-123',
          discordGuildId: 'guild-123',
          discordOwnerUserId: '141254861575553024',
          discordPingOwner: false,
        },
        { client: mock.client }
      );
      notifier.initialized = true;

      const sampleAlert: QuotaAlert = {
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 3.5 Sonnet',
          remainingFraction: 0.15,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
          models: ['Claude 3.5 Sonnet'],
        },
        milestoneHours: 1,
        remainingPercentage: 15,
        triggeredAt: new Date().toISOString(),
      };

      await notifier.notifyQuotaAlert(sampleAlert);

      const payload = mock.getSentPayload();
      assert.ok(payload);
      assert.equal(payload.content, undefined);
      assert.equal(payload.allowedMentions, undefined);
    });
  });

  describe('9. Composite Resilience & Delivery Outcomes', () => {
    const buildNotifier = (name: string, impl: Partial<Notifier> = {}): Notifier => ({
      channelName: name,
      initialize: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: { [name]: { success: true } } }),
      notifyDispatchStatus: async () => {},
      notifyInfo: async () => {},
      shutdown: async () => {},
      ...impl,
    });

    const sampleAlert: QuotaAlert = {
      pool: {
        poolId: 'claude',
        poolGroup: 'claude',
        displayName: 'Claude',
        remainingFraction: 0.2,
        resetTime: '2026-10-20T12:00:00Z',
        hoursUntilReset: 3,
        models: ['Claude'],
      },
      milestoneHours: 3,
      remainingPercentage: 20,
      triggeredAt: '2026-10-19T13:15:00.000Z',
    };

    it('initialize() survives one adapter failing and continues with the rest', async () => {
      let okInitialized = false;
      const failing = buildNotifier('failing', {
        initialize: async () => {
          throw new Error('init boom');
        },
      });
      const ok = buildNotifier('ok', {
        initialize: async () => {
          okInitialized = true;
        },
      });

      const composite = new CompositeNotifier([failing, ok]);
      await composite.initialize();

      assert.equal(okInitialized, true, 'a failing adapter must not abort the whole composite');
    });

    it('notifyQuotaAlert reports a non-delivered outcome when the only channel rejects', async () => {
      const failing = buildNotifier('failing', {
        notifyQuotaAlert: async () => {
          throw new Error('delivery boom');
        },
      });
      const composite = new CompositeNotifier([failing]);

      const outcome = await composite.notifyQuotaAlert(sampleAlert);

      assert.equal(outcome.delivered, false);
      assert.equal(outcome.results.failing?.success, false);
      assert.equal(outcome.results.failing?.error, 'delivery boom');
    });

    it('notifyQuotaAlert reports delivered when at least one channel succeeds', async () => {
      const failing = buildNotifier('failing', {
        notifyQuotaAlert: async () => {
          throw new Error('delivery boom');
        },
      });
      const composite = new CompositeNotifier([failing, buildNotifier('ok')]);

      const outcome = await composite.notifyQuotaAlert(sampleAlert);

      assert.equal(outcome.delivered, true);
      assert.equal(outcome.results.ok?.success, true);
    });
  });
  describe('10. Dashboard links in embeds', () => {
    const baseUrl = 'https://agylity.example.com';
    const sampleAlert: QuotaAlert = {
      pool: {
        poolId: 'claude',
        poolGroup: 'claude',
        displayName: 'Claude',
        remainingFraction: 0.2,
        resetTime: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
        hoursUntilReset: 3,
        models: ['Claude'],
      },
      milestoneHours: 3,
      remainingPercentage: 20,
      triggeredAt: new Date().toISOString(),
    };

    it('links quota alerts to the overview and strips a trailing slash from the base', () => {
      const embed = buildQuotaAlertEmbed(sampleAlert, { baseUrl: `${baseUrl}/` });
      assert.equal(embed.url, `${baseUrl}/overview`);
    });

    it('links dispatch status to the task inspector and leaves other steps unlinked', () => {
      const linked = buildDispatchStatusEmbed(
        { step: 'completed', taskId: 'a4eb1c', timestamp: new Date().toISOString() },
        { baseUrl }
      );
      assert.equal(linked.url, `${baseUrl}/tasks?tab=executions&id=a4eb1c`);

      const unlinked = buildDispatchStatusEmbed(
        { step: 'completed', timestamp: new Date().toISOString() },
        { baseUrl }
      );
      assert.equal(unlinked.url, undefined);
    });

    it('drops an issue link that cannot fit instead of slicing it mid-markdown', () => {
      const deliverables = (issueUrls: string[]): string | undefined =>
        buildDispatchStatusEmbed({
          step: 'completed',
          taskId: 'x',
          issueUrls,
          timestamp: new Date().toISOString(),
        }).fields?.find((field) => field.name === 'Deliverables')?.value;

      const longUrl = `https://github.com/otterboops/an-extremely-long-repository-name-for-testing/issues/12345`;
      assert.equal(deliverables([longUrl]), undefined);

      const short = 'https://github.com/o/r/issues/7';
      const value = deliverables([short]);
      assert.equal(value, `[IS #7](${short})`);
    });

    it('omits the link entirely when no base URL is configured', () => {
      assert.equal(buildQuotaAlertEmbed(sampleAlert).url, undefined);
      assert.equal(buildDispatchStatusEmbed({ step: 'completed', taskId: 'x' }).url, undefined);
      assert.equal(renderQuotaEmbed([]).data.url, undefined);
    });

    it('sanitizes markdown headings, newlines, and truncated backticks in the prompt preview', () => {
      const prompt = [
        '## Summary',
        '',
        'Multiple task lifecycle paths (`POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/retry`, `POST /api/backlog/:id/dispatch`, and `POST /api/routines/:id/dispatch`) violate SQLite state invariants for `backlog_tasks` and `routine_tasks`, causing premature retries, permanently wedged `dispatched` rows, and stale `attemptCount` values across restarts.',
      ].join('\n');

      const embed = buildDispatchStatusEmbed({
        step: 'polling',
        taskId: 'fcd7d6',
        tier: 'immediate',
        prompt,
      });

      const desc = embed.description ?? '';
      assert.ok(desc.startsWith('**'));
      assert.ok(desc.endsWith('**'));
      assert.ok(!desc.includes('##'));
      assert.ok(!desc.includes('\n'));
      assert.ok(!desc.includes('`'));
      assert.ok(desc.includes('…'));
      const finished = buildDispatchStatusEmbed({
        step: 'completed',
        taskId: 'x',
        prompt,
      }).description;
      assert.ok(finished?.startsWith('**'));
      assert.equal(finished?.includes('**Prompt:**'), false);

      const titled = buildDispatchStatusEmbed({
        step: 'polling',
        taskId: 'fcd7d6',
        title: 'Fix the scheduler',
        tier: 'immediate',
        prompt,
      }).description;
      assert.ok(titled?.startsWith('**Fix the scheduler**\n**Prompt:** *'));
    });

    it('links info notices to /tasks by default and to their explicit dashboard path when set', () => {
      const fallback = buildInfoNoticeEmbed(
        { title: 'Task finished', message: 'The run produced no file changes.' },
        { baseUrl }
      );
      assert.equal(fallback.url, `${baseUrl}/tasks`);

      const routed = buildInfoNoticeEmbed(
        {
          title: 'Quota reset early',
          message: 'Claude Pool refilled ahead of schedule.',
          path: '/overview',
        },
        { baseUrl: `${baseUrl}/` }
      );
      assert.equal(routed.url, `${baseUrl}/overview`);
    });

    it('names the run and drops the duplicated task id and prompt boilerplate', () => {
      const queued = buildDispatchStatusEmbed({
        step: 'polling',
        taskId: 'task-abc',
        title: 'Restore the sidebar rail tooltip',
        tier: 'immediate',
        scheduleMode: 'pre_reset',
        repositoryName: 'OtterBoops/agylity',
        model: 'claude-sonnet-5-5',
        effort: 'low',
        prompt: 'Restore the sidebar rail tooltip when the drawer collapses',
      });

      assert.equal(queued.title, '[Task: Queued] • Pre-reset');
      const queuedFields = queued.fields?.map((field) => field.name) ?? [];
      assert.equal(queuedFields.includes('Task ID'), false);
      assert.equal(queuedFields.includes('Repository'), false);
      assert.equal(queuedFields.includes('Model'), false);
      assert.equal(queued.description?.startsWith('**Restore the sidebar rail tooltip**'), true);
      assert.equal(queued.description?.includes('**Prompt:** *'), true);
      assert.equal(
        queued.description?.endsWith('-# OtterBoops/agylity · claude-sonnet-5-5 · low'),
        true
      );

      const routine = buildDispatchStatusEmbed({
        step: 'polling',
        taskId: 'task-abc',
        title: 'Bug Hunt (Sonnet Low)',
        tier: 'routine',
        prompt:
          'Sweep the last twenty commits for regressions and file issues for anything broken.',
      });
      assert.equal(routine.description, '**Bug Hunt (Sonnet Low)**');
    });

    it('replaces the completed prompt with the run summary from the output tail', () => {
      const completed = buildDispatchStatusEmbed({
        step: 'completed',
        taskId: 'task-abc',
        title: 'Split coordinator settings',
        tier: 'backlog',
        repositoryName: 'OtterBoops/agylity',
        model: 'gemini-4-hydrogen',
        durationMs: 254000,
        prompt: 'Split the coordinator junk drawer into four focused cards.',
        output: [
          '[tool] run_command: npm run lint',
          '[tool] run_command done (12.0s)',
          'Split the sixteen-field form into four cards and moved runner auth next to the runners.',
        ].join('\n'),
      });

      assert.equal(completed.title, '[Task: Completed] • Took 4m 14s');
      assert.equal(
        completed.description,
        [
          '**Split coordinator settings**',
          'Split the sixteen-field form into four cards and moved runner auth next to the runners.',
          '-# OtterBoops/agylity · gemini-4-hydrogen',
        ].join('\n')
      );
      assert.equal(completed.description?.includes('**Prompt:**'), false);
    });

    it('keeps the pool name off the model pills so five of them fit on one line', () => {
      const alert = buildQuotaAlertEmbed({
        pool: {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini Models',
          remainingFraction: 0.26,
          resetTime: new Date(Date.now() + 3600 * 1000).toISOString(),
          hoursUntilReset: 1,
          models: [
            'Gemini 4 Hydrogen',
            'Gemini 4 Neon',
            'Gemini 4 Carbon',
            'Gemini 4 Argon',
            'Gemini 3.8 Flash',
          ],
        },
        milestoneHours: 3,
        remainingPercentage: 26,
        triggeredAt: new Date().toISOString(),
      });

      const value = alert.fields?.[0]?.value ?? '';
      // Discord renders markdown in the value, not the name, so the bar and weekly label split.
      assert.equal(alert.fields?.[0]?.name, 'Remaining · weekly');
      assert.equal(value.includes('**26%** remaining'), true);
      assert.equal(value.includes('-# resets <t:'), true);
      assert.equal(value.includes('weekly · resets'), false);
      assert.equal(
        value.endsWith('Gemini: 4 Hydrogen · 4 Neon · 4 Carbon · 4 Argon · 3.8 Flash'),
        true
      );
    });

    it('omits the info-notice link when no base URL is configured', () => {
      const notice = { title: 'Task finished', message: 'The run produced no file changes.' };
      assert.equal(buildInfoNoticeEmbed(notice).url, undefined);
      assert.equal(buildInfoNoticeEmbed(notice, { baseUrl: '   ' }).url, undefined);
    });

    it('renders the link through the Discord embed builder', () => {
      assert.equal(renderQuotaEmbed([], baseUrl).data.url, `${baseUrl}/overview`);
    });

    it('carries the link in webhook payloads for both events', async () => {
      const received: any[] = [];
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          received.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const notifier = new WebhookNotifier({
          notificationWebhookUrl: `http://127.0.0.1:${port}/hook`,
          baseUrl,
        });
        await notifier.initialize();

        await notifier.notifyQuotaAlert(sampleAlert);
        await notifier.notifyDispatchStatus({
          step: 'completed',
          taskId: 'a4eb1c',
          timestamp: new Date().toISOString(),
        });

        assert.equal(received[0]?.embeds?.[0]?.url, `${baseUrl}/overview`);
        assert.equal(received[1]?.embeds?.[0]?.url, `${baseUrl}/tasks?tab=executions&id=a4eb1c`);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });
});

describe('Reset-window formatting', () => {
  const EPOCH_ZERO = '1970-01-01T00:00:00Z';

  it('renders an unset or unparseable clock as Unknown, never as a 1970 date', () => {
    assert.equal(formatResetWindow(''), 'Unknown');
    assert.equal(formatResetWindow(undefined), 'Unknown');
    assert.equal(formatResetWindow(EPOCH_ZERO), 'Unknown');
    assert.equal(formatResetWindow('not-a-date'), 'Unknown');
  });

  it('renders a real deadline as a Discord relative timestamp with an absolute hint', () => {
    const raw = '2026-11-20T22:00:00Z';
    const unixSec = Math.floor(Date.parse(raw) / 1000);
    assert.equal(formatResetWindow(raw), `<t:${unixSec}:R> (<t:${unixSec}:t>)`);
  });
});

describe('DiscordNotifier: reconnect and concurrency', () => {
  it('reconnects via ensureConnected inside notifyDispatchStatus after a boot login failure', async () => {
    let loginCalls = 0;
    const sentPayloads: any[] = [];
    const mockClient = {
      on: () => {},
      login: async () => {
        loginCalls += 1;
        if (loginCalls === 1) {
          throw new Error('temporary gateway outage');
        }
        return 'ok';
      },
      channels: {
        fetch: async () => ({
          id: 'chan-dispatch',
          isTextBased: () => true,
          send: async (payload: any) => {
            sentPayloads.push(payload);
            return { id: 'msg-1' };
          },
        }),
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };

    const notifier = new DiscordNotifier(
      {
        discordToken: 'test-token',
        discordNotificationChannelId: 'chan-dispatch',
      },
      { client: mockClient as any }
    );

    try {
      await notifier.initialize();
      assert.equal(notifier.initialized, false);
      assert.equal(loginCalls, 1);

      // Advance past the 30s retry backoff so ensureConnected attempts login again.
      (notifier as any).loginRetryAt = 0;

      await notifier.notifyDispatchStatus({
        taskId: 'task-reconnect',
        status: 'completed',
        repositoryName: 'repo-1',
        durationMs: 1200,
      });

      assert.equal(loginCalls, 2);
      assert.equal(notifier.initialized, true);
      assert.equal(sentPayloads.length, 1);
    } finally {
      await notifier.shutdown();
    }
  });

  it('serializes concurrent reconnect attempts so client.login is invoked only once', async () => {
    let loginCalls = 0;
    let releaseLogin!: () => void;
    const loginGate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    const sentPayloads: any[] = [];
    const mockClient = {
      on: () => {},
      login: async () => {
        loginCalls += 1;
        await loginGate;
        return 'ok';
      },
      channels: {
        fetch: async () => ({
          id: 'chan-concurrent',
          isTextBased: () => true,
          send: async (payload: any) => {
            sentPayloads.push(payload);
            return { id: `msg-${sentPayloads.length}` };
          },
        }),
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };

    const notifier = new DiscordNotifier(
      {
        discordToken: 'test-token',
        discordNotificationChannelId: 'chan-concurrent',
      },
      { client: mockClient as any }
    );

    try {
      const p1 = notifier.notifyInfo({
        kind: 'burn_kick',
        title: 'Notice 1',
        message: 'First concurrent delivery',
      });
      const p2 = notifier.notifyDispatchStatus({
        taskId: 'task-concurrent',
        status: 'completed',
        repositoryName: 'repo-1',
        durationMs: 500,
      });
      const p3 = notifier.initialize();

      // Let all three reach the serialized login barrier before releasing it.
      await new Promise((r) => setImmediate(r));
      assert.equal(loginCalls, 1);

      releaseLogin();
      const [infoOutcome] = await Promise.all([p1, p2, p3]);

      assert.equal(loginCalls, 1);
      assert.equal(infoOutcome.delivered, true);
      assert.equal(sentPayloads.length, 2);
    } finally {
      releaseLogin();
      await notifier.shutdown();
    }
  });
});

describe('DiscordNotifier: diagnostic logging on delivery failure', () => {
  const repoConfig = {
    repositories: [{ id: 'repo-1', name: 'Repo One', path: '/opt/repo1', defaultBranch: 'main' }],
  };

  it('warns when interaction.editReply fails in notifyDispatchStatus', async () => {
    const sink = createMemorySink();
    const detach = logger.addSink(sink.sink);
    try {
      const interaction = createMockInteraction({
        taskPrompt: 'Continuation run',
        customId: 'modal_dispatch:repo-1',
      });
      interaction.editReply = async () => {
        throw new Error('Unknown interaction: 10062');
      };

      const notifier = new DiscordNotifier(repoConfig, {
        onDispatchRequested: async () => ({
          success: true,
          taskId: 'task-edit-fail',
          branchName: 'agy/x',
          durationMs: 5,
        }),
      });
      notifier.activeInteractions.set('task-edit-fail', interaction);

      await notifier.notifyDispatchStatus({
        taskId: 'task-edit-fail',
        status: 'completed',
        repositoryName: 'repo-1',
        message: 'done',
      });
      await notifier.shutdown();

      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('editReply') &&
            record.formatted.includes('task-edit-fail') &&
            record.formatted.includes('channel-sentry-1') &&
            record.formatted.includes('10062')
        ),
        'expected a warn naming editReply, the task id, the channel id, and a short error'
      );
    } finally {
      detach();
    }
  });

  it('warns when channel.send fails in notifyDispatchStatus', async () => {
    const sink = createMemorySink();
    const detach = logger.addSink(sink.sink);
    try {
      const mockClient = {
        on: () => {},
        channels: {
          fetch: async () => ({
            id: 'chan-alerts',
            isTextBased: () => true,
            send: async () => {
              throw new Error('403 Forbidden');
            },
          }),
        },
      } as unknown as never;

      const notifier = new DiscordNotifier(
        { discordToken: 'test-token', discordNotificationChannelId: 'chan-alerts' },
        { client: mockClient }
      );
      notifier.initialized = true;

      await notifier.notifyDispatchStatus({
        taskId: 'task-send-fail',
        status: 'completed',
        repositoryName: 'repo-1',
      });
      await notifier.shutdown();

      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('channel.send') &&
            record.formatted.includes('chan-alerts') &&
            record.formatted.includes('403 Forbidden')
        ),
        'expected a warn naming channel.send, the channel id, and a short error'
      );
      // The message body must never appear in a log record.
      assert.ok(
        !warns.some((record) => record.formatted.includes('Continuation ready')),
        'no message body logged'
      );
    } finally {
      detach();
    }
  });

  it('warns when Discord guild owner discovery fails', async () => {
    const sink = createMemorySink();
    const detach = logger.addSink(sink.sink);
    try {
      // A synchronous fetch() throw escapes the .catch(() => null) guards into owner discovery.
      const mockClient = {
        guilds: {
          fetch: () => {
            throw new Error('gateway unavailable');
          },
        },
      } as unknown as never;

      const notifier = new DiscordNotifier(
        { discordNotificationChannelId: 'chan-x' },
        { client: mockClient }
      );

      const owner = await notifier.resolveOwnerUserId();
      assert.equal(owner, undefined);

      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('Could not auto-discover Discord guild owner') &&
            record.formatted.includes('gateway unavailable')
        ),
        'expected a warn for the swallowed owner-discovery failure'
      );
    } finally {
      detach();
    }
  });

  it('warns when the onOwnerDiscovered callback fails but still returns the owner', async () => {
    const sink = createMemorySink();
    const detach = logger.addSink(sink.sink);
    try {
      const mockClient = {
        guilds: { fetch: async () => ({ first: () => ({ ownerId: 'owner-1' }) }) },
      } as unknown as never;
      const onOwnerDiscoveredCalls: string[] = [];
      const notifier = new DiscordNotifier(
        { discordNotificationChannelId: 'chan-x' },
        {
          client: mockClient,
          onOwnerDiscovered: async (ownerId: string) => {
            onOwnerDiscoveredCalls.push(ownerId);
            throw new Error('hook rejected');
          },
        }
      );

      const owner = await notifier.resolveOwnerUserId();
      assert.equal(owner, 'owner-1');
      assert.deepEqual(onOwnerDiscoveredCalls, ['owner-1']);

      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('onOwnerDiscovered callback failed') &&
            record.formatted.includes('hook rejected')
        ),
        'expected a warn for the swallowed onOwnerDiscovered failure'
      );
    } finally {
      detach();
    }
  });
});

describe('Owner ping gating', () => {
  const sampleAlert: QuotaAlert = {
    pool: {
      poolId: 'claude',
      poolGroup: 'claude',
      displayName: 'Claude',
      remainingFraction: 0.2,
      resetTime: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
      hoursUntilReset: 3,
      models: ['Claude'],
    },
    milestoneHours: 3,
    remainingPercentage: 20,
    triggeredAt: new Date().toISOString(),
  };

  it('needs the master switch, the destination flag and the kind list together', () => {
    const on = { notificationPingsEnabled: true, notificationPingEvents: ['quota_alert'] as const };

    assert.equal(shouldPingOwner(on, true, 'quota_alert'), true);
    assert.equal(shouldPingOwner(on, true, 'dispatch_completed'), false);
    assert.equal(
      shouldPingOwner({ ...on, notificationPingsEnabled: false }, true, 'quota_alert'),
      false
    );
    assert.equal(shouldPingOwner(on, false, 'quota_alert'), false);
    assert.equal(shouldPingOwner({ notificationPingsEnabled: true }, true, 'quota_alert'), true);
    assert.equal(shouldPingOwner({ notificationPingsEnabled: true }, true, 'burn_kick'), false);
  });

  it('pings task failures, expired CLI auth and runner health by default, never the plain feed', () => {
    const defaults = { notificationPingsEnabled: true };

    assert.equal(shouldPingOwner(defaults, true, 'dispatch_failed'), true);
    assert.equal(shouldPingOwner(defaults, true, 'auth_required'), true);
    assert.equal(shouldPingOwner(defaults, true, 'runner_health'), true);
    assert.equal(shouldPingOwner(defaults, true, 'credit_drop'), true);
    assert.equal(shouldPingOwner(defaults, true, 'dispatch_completed'), false);
  });

  it('controls burn kicks and early resets independently', () => {
    const burnOnly = {
      notificationPingsEnabled: true,
      notificationPingEvents: ['burn_kick'] as const,
    };
    assert.equal(shouldPingOwner(burnOnly, true, 'burn_kick'), true);
    assert.equal(shouldPingOwner(burnOnly, true, 'early_reset'), false);

    const resetOnly = {
      notificationPingsEnabled: true,
      notificationPingEvents: ['early_reset'] as const,
    };
    assert.equal(shouldPingOwner(resetOnly, true, 'early_reset'), true);
    assert.equal(shouldPingOwner(resetOnly, true, 'burn_kick'), false);
  });

  it('treats a test ping as the two switches only, ignoring the kind list', () => {
    const emptyEvents = { notificationPingsEnabled: true, notificationPingEvents: [] as const };

    assert.equal(shouldPingOwner(emptyEvents, true), true);
    assert.equal(shouldPingOwner(emptyEvents, false), false);
    assert.equal(shouldPingOwner({ ...emptyEvents, notificationPingsEnabled: false }, true), false);
  });

  it('normalises the v0.8.7 ping event names', () => {
    const both = ['dispatch_queued', 'dispatch_completed'];
    assert.deepEqual(normalizeNotificationPingEvents(['dispatch_status']), both);
    assert.deepEqual(normalizeNotificationPingEvents('info_notice'), ['burn_kick', 'early_reset']);
    assert.deepEqual(normalizeNotificationPingEvents(['quota_alert', 'info_notice', 'burn_kick']), [
      'quota_alert',
      'burn_kick',
      'early_reset',
    ]);
    // The pre-split `dispatch` gated both halves, so it still selects both and dedupes to one each.
    assert.deepEqual(normalizeNotificationPingEvents(['dispatch_status', 'dispatch']), both);
    assert.deepEqual(normalizeNotificationPingEvents(['dispatch', 'dispatch_completed']), both);
    assert.deepEqual(normalizeNotificationPingEvents(''), []);
    assert.deepEqual(normalizeNotificationPingEvents(['not_a_kind']), []);
  });

  it('parses a stored legacy override through the schema', () => {
    assert.deepEqual(NotificationPingEventsSchema.parse(['info_notice']), [
      'burn_kick',
      'early_reset',
    ]);
    assert.deepEqual(NotificationPingEventsSchema.parse('dispatch_status'), [
      'dispatch_queued',
      'dispatch_completed',
    ]);
    assert.deepEqual(NotificationPingEventsSchema.parse(undefined), [
      'quota_alert',
      'dispatch_failed',
      'auth_required',
      'runner_health',
      'credit_drop',
    ]);
  });

  describe('Discord adapter', () => {
    const captureDiscord = (sent: any[]) => ({
      channels: {
        fetch: async () => ({
          id: 'chan-alerts',
          isTextBased: () => true,
          send: async (payload: any) => {
            sent.push(payload);
            return { id: `msg-${sent.length}` };
          },
        }),
      },
    });

    const buildNotifier = (config: Record<string, unknown>, sent: any[]) => {
      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-alerts',
          discordOwnerUserId: '141254861575553024',
          ...config,
        },
        { client: captureDiscord(sent) }
      );
      notifier.initialized = true;
      return notifier;
    };

    it('mentions the owner on a completed task embed once its kind is opted in', async () => {
      const sent: any[] = [];
      const notifier = buildNotifier({ notificationPingEvents: ['dispatch_completed'] }, sent);

      await notifier.notifyDispatchStatus({
        taskId: 'task-ping',
        status: 'completed',
        repositoryName: 'repo-1',
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].content, '<@141254861575553024>');
      assert.deepEqual(sent[0].allowedMentions, { users: ['141254861575553024'] });
      assert.equal(sent[0].embeds?.length, 1);
    });

    it('pings a failed dispatch through dispatch_failed, not dispatch_completed', async () => {
      const dispatchOnly: any[] = [];
      await buildNotifier(
        { notificationPingEvents: ['dispatch_completed'] },
        dispatchOnly
      ).notifyDispatchStatus({
        taskId: 'task-failed',
        status: 'failed',
        repositoryName: 'repo-1',
        error: 'boom',
      });
      assert.equal(dispatchOnly[0].content, undefined);
      assert.equal(dispatchOnly[0].allowedMentions, undefined);

      const failuresOpted: any[] = [];
      await buildNotifier(
        { notificationPingEvents: ['dispatch_failed'] },
        failuresOpted
      ).notifyDispatchStatus({
        taskId: 'task-failed',
        status: 'failed',
        repositoryName: 'repo-1',
        error: 'boom',
      });
      assert.equal(failuresOpted[0].content, '<@141254861575553024>');

      const completed: any[] = [];
      await buildNotifier(
        { notificationPingEvents: ['dispatch_failed'] },
        completed
      ).notifyDispatchStatus({ taskId: 'task-ok', status: 'completed', repositoryName: 'repo-1' });
      assert.equal(completed[0].content, undefined);
    });

    it('leaves the dispatch embed silent by default and when the master switch is off', async () => {
      const byDefault: any[] = [];
      await buildNotifier({}, byDefault).notifyDispatchStatus({
        taskId: 'task-default',
        status: 'completed',
        repositoryName: 'repo-1',
      });
      assert.equal(byDefault[0].content, undefined);
      assert.equal(byDefault[0].allowedMentions, undefined);

      const muted: any[] = [];
      await buildNotifier(
        { notificationPingsEnabled: false, notificationPingEvents: ['dispatch_completed'] },
        muted
      ).notifyDispatchStatus({
        taskId: 'task-muted',
        status: 'completed',
        repositoryName: 'repo-1',
      });
      assert.equal(muted[0].content, undefined);
      assert.equal(muted[0].allowedMentions, undefined);
    });

    it('honours a per-destination pingOwner: false over an opted-in kind', async () => {
      const sent: any[] = [];
      await buildNotifier(
        { notificationPingEvents: ['dispatch_completed'], discordPingOwner: false },
        sent
      ).notifyDispatchStatus({
        taskId: 'task-dest',
        status: 'completed',
        repositoryName: 'repo-1',
      });

      assert.equal(sent[0].content, undefined);
      assert.equal(sent[0].allowedMentions, undefined);
    });

    it('mentions the owner on an info notice only when its own kind is opted in', async () => {
      const opted: any[] = [];
      await buildNotifier({ notificationPingEvents: ['burn_kick'] }, opted).notifyInfo({
        kind: 'burn_kick',
        title: 'Pre-reset burn started',
        message: 'Routine #1 entered the pre-reset window.',
      });
      assert.equal(opted[0].content, '<@141254861575553024>');

      const otherKind: any[] = [];
      await buildNotifier({ notificationPingEvents: ['burn_kick'] }, otherKind).notifyInfo({
        kind: 'early_reset',
        title: 'Quota reset early',
        message: 'Claude refilled ahead of schedule.',
      });
      assert.equal(otherKind[0].content, undefined);
      assert.equal(otherKind[0].allowedMentions, undefined);

      const byDefault: any[] = [];
      await buildNotifier({}, byDefault).notifyInfo({
        kind: 'early_reset',
        title: 'Quota reset early',
        message: 'Claude refilled ahead of schedule.',
      });
      assert.equal(byDefault[0].content, undefined);
      assert.equal(byDefault[0].allowedMentions, undefined);
    });

    it('suppresses a quota alert mention when the kind list is empty', async () => {
      const sent: any[] = [];
      await buildNotifier({ notificationPingEvents: [] }, sent).notifyQuotaAlert(sampleAlert);

      assert.equal(sent.length, 1);
      assert.equal(sent[0].content, undefined);
      assert.equal(sent[0].allowedMentions, undefined);
    });

    it('still pings a test notification with an empty kind list, and not when muted', async () => {
      const sent: any[] = [];
      const result = await buildNotifier({ notificationPingEvents: [] }, sent).testNotification();
      assert.equal(result.success, true);
      assert.equal(sent[0].content, '<@141254861575553024>');

      const muted: any[] = [];
      await buildNotifier({ notificationPingsEnabled: false }, muted).testNotification();
      assert.equal(muted[0].content, undefined);
      assert.equal(muted[0].allowedMentions, undefined);
    });
  });

  describe('Webhook adapter', () => {
    const DISCORD_WEBHOOK = 'https://discord.com/api/webhooks/123456789/«redacted-secret»';

    const captureFetch = () => {
      const bodies: any[] = [];
      const previous = globalThis.fetch;
      globalThis.fetch = (async (input: any) => {
        const request = input instanceof Request ? input : new Request(String(input));
        bodies.push(JSON.parse(await request.text()));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
      return { bodies, restore: () => (globalThis.fetch = previous) };
    };

    const notifyWith = async (
      config: Record<string, unknown>,
      run: (notifier: WebhookNotifier) => Promise<unknown>
    ) => {
      const capture = captureFetch();
      try {
        const notifier = new WebhookNotifier({
          notificationWebhookUrl: DISCORD_WEBHOOK,
          discordOwnerUserId: '141254861575553024',
          ...config,
        });
        await run(notifier);
        return capture.bodies;
      } finally {
        capture.restore();
      }
    };

    it('pings a quota alert by default and silences every kind when globally muted', async () => {
      const onByDefault = await notifyWith({}, (n) => n.notifyQuotaAlert(sampleAlert));
      assert.equal(onByDefault[0].content, '<@141254861575553024>');
      assert.deepEqual(onByDefault[0].allowed_mentions, { users: ['141254861575553024'] });

      const muted = await notifyWith({ notificationPingsEnabled: false }, (n) =>
        n.notifyQuotaAlert(sampleAlert)
      );
      assert.equal(muted[0].content, undefined);
      assert.equal(muted[0].allowed_mentions, undefined);
      assert.equal(muted[0].embeds?.length, 1);
    });

    it('pings a completed task embed only when dispatch_completed is opted in', async () => {
      const byDefault = await notifyWith({}, (n) =>
        n.notifyDispatchStatus({ status: 'completed', taskId: 'task-1' })
      );
      assert.equal(byDefault[0].content, undefined);
      assert.equal(byDefault[0].allowed_mentions, undefined);

      const opted = await notifyWith({ notificationPingEvents: ['dispatch_completed'] }, (n) =>
        n.notifyDispatchStatus({ status: 'completed', taskId: 'task-1' })
      );
      assert.equal(opted[0].content, '<@141254861575553024>');
      assert.deepEqual(opted[0].allowed_mentions, { users: ['141254861575553024'] });
    });

    it('keeps the queued and completed ping halves apart', async () => {
      const queuedOnly = await notifyWith({ notificationPingEvents: ['dispatch_queued'] }, (n) =>
        n.notifyDispatchStatus({ status: 'completed', taskId: 'task-1' })
      );
      assert.equal(queuedOnly[0].content, undefined);

      const completedOnly = await notifyWith(
        { notificationPingEvents: ['dispatch_completed'] },
        (n) => n.notifyDispatchStatus({ status: 'polling', taskId: 'task-1' })
      );
      assert.equal(completedOnly[0].content, undefined);

      const queuedOpted = await notifyWith({ notificationPingEvents: ['dispatch_queued'] }, (n) =>
        n.notifyDispatchStatus({ status: 'polling', taskId: 'task-1' })
      );
      assert.equal(queuedOpted[0].content, '<@141254861575553024>');
    });

    it('pings a failed dispatch only when dispatch_failed is opted in', async () => {
      const dispatchOnly = await notifyWith(
        { notificationPingEvents: ['dispatch_completed'] },
        (n) => n.notifyDispatchStatus({ status: 'failed', taskId: 'task-1', error: 'boom' })
      );
      assert.equal(dispatchOnly[0].content, undefined);

      const failuresOpted = await notifyWith({ notificationPingEvents: ['dispatch_failed'] }, (n) =>
        n.notifyDispatchStatus({ status: 'failed', taskId: 'task-1', error: 'boom' })
      );
      assert.equal(failuresOpted[0].content, '<@141254861575553024>');
    });

    it('mentions the owner on an info notice only when its own kind is opted in', async () => {
      const byDefault = await notifyWith({}, (n) =>
        n.notifyInfo({
          kind: 'burn_kick',
          title: 'Burn started',
          message: 'Routine #1 is running.',
        })
      );
      // Discord renders the embed too, so the plain-text content is dropped rather than doubled.
      assert.equal(byDefault[0].content, undefined);
      assert.equal(byDefault[0].allowed_mentions, undefined);
      assert.equal(byDefault[0].embeds?.length, 1);

      const opted = await notifyWith({ notificationPingEvents: ['early_reset'] }, (n) =>
        n.notifyInfo({
          kind: 'early_reset',
          title: 'Reset early',
          message: 'Claude refilled ahead of schedule.',
        })
      );
      assert.equal(opted[0].content, '<@141254861575553024>');

      const otherKind = await notifyWith({ notificationPingEvents: ['early_reset'] }, (n) =>
        n.notifyInfo({
          kind: 'burn_kick',
          title: 'Burn started',
          message: 'Routine #1 is running.',
        })
      );
      assert.equal(otherKind[0].content, undefined);
    });

    it('honours a per-destination pingOwner: false over an opted-in kind', async () => {
      const bodies = await notifyWith(
        {
          notificationPingsEnabled: true,
          notificationPingEvents: ['quota_alert'],
          destinations: [
            {
              id: 'hook-1',
              type: 'webhook',
              label: 'Hook',
              enabled: true,
              pingOwner: false,
              config: {},
            },
          ],
        },
        (n) => n.notifyQuotaAlert(sampleAlert)
      );

      assert.equal(bodies[0].content, undefined);
      assert.equal(bodies[0].allowed_mentions, undefined);
    });

    it('pings a test notification regardless of the kind list, but not when muted', async () => {
      const byDefault = await notifyWith({ notificationPingEvents: [] }, (n) =>
        n.testNotification()
      );
      assert.equal(byDefault[0].content, '<@141254861575553024>');

      const muted = await notifyWith({ notificationPingsEnabled: false }, (n) =>
        n.testNotification()
      );
      assert.equal(muted[0].content, undefined);
      assert.equal(muted[0].allowed_mentions, undefined);
    });
  });
});

describe('Dispatch failure kind gating', () => {
  it('suppresses a failed update under dispatch_failed while other steps stay on dispatch', async () => {
    const delivered: string[] = [];
    const fake: Notifier = {
      channelName: 'fake',
      initialize: async () => {},
      shutdown: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
      notifyDispatchStatus: async (status) => {
        delivered.push(status.status ?? 'unknown');
      },
      notifyInfo: async () => ({ delivered: true, results: {} }),
    };
    const composite = new CompositeNotifier([fake], undefined, {
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, dispatch_failed: false },
    });

    await composite.notifyDispatchStatus({ status: 'failed', taskId: 't1' });
    assert.deepEqual(delivered, []);

    await composite.notifyDispatchStatus({ status: 'completed', taskId: 't1' });
    assert.deepEqual(delivered, ['completed']);
  });
});

describe('Webhook delivery retry policy', () => {
  it('retries a POST once when the connection fails before reaching the receiver', async () => {
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw new TypeError('fetch failed', { cause });
    };

    try {
      const notifier = new WebhookNotifier({
        notificationWebhookUrl: 'http://127.0.0.1:9/hook',
      });
      await assert.rejects(
        notifier.postWebhook(
          {
            event: 'quota_alert',
            timestamp: new Date().toISOString(),
            data: {},
          },
          false
        )
      );
      assert.equal(attempts, 2, 'a connect failure must be retried exactly once');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Notify hardening', () => {
  it('returns an empty autocomplete list for an unauthorized Discord user', async () => {
    const notifier = new DiscordNotifier({
      discordOwnerUserId: 'owner-1',
      repositories: [
        { id: 'agylity', name: 'Agylity', path: '/repos/agylity', defaultBranch: 'main' },
      ],
    });

    let intruderChoices: unknown = null;
    await notifier.handleInteraction({
      user: { id: 'intruder-2', username: 'intruder' },
      isChatInputCommand: () => false,
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: 'repository', value: '' }) },
      respond: async (choices: unknown) => {
        intruderChoices = choices;
      },
    });
    assert.deepEqual(intruderChoices, []);

    let ownerChoices: Array<{ name: string; value: string }> | null = null;
    await notifier.handleInteraction({
      user: { id: 'owner-1', username: 'otter' },
      isChatInputCommand: () => false,
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: 'repository', value: '' }) },
      respond: async (choices: Array<{ name: string; value: string }>) => {
        ownerChoices = choices;
      },
    });
    assert.deepEqual(ownerChoices, [{ name: 'Agylity', value: 'agylity' }]);
  });

  it('waits for startup owner discovery before TOFU pinning an interaction', async () => {
    let releaseGuild: () => void = () => {};
    const guildGate = new Promise<void>((resolve) => {
      releaseGuild = resolve;
    });
    let discoveryStarted = false;
    const client = {
      on: () => {},
      login: async () => 'ok',
      guilds: {
        fetch: async () => {
          discoveryStarted = true;
          await guildGate;
          return { id: 'guild-1', name: 'Guild', ownerId: 'real-owner' };
        },
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier(
      { discordToken: 'token', discordGuildId: 'guild-1' },
      { client: client as any }
    );

    try {
      const initPromise = notifier.initialize();
      while (!discoveryStarted) await sleep(5);

      let reply: any = null;
      const interactionPromise = notifier.handleInteraction({
        user: { id: 'intruder-9', username: 'intruder' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async (payload: any) => {
          reply = payload;
        },
      });
      await sleep(10);
      releaseGuild();
      await interactionPromise;
      await initPromise;

      assert.equal(notifier.getBoundOwnerUserId(), 'real-owner');
      assert.equal(reply?.ephemeral, true);
      assert.match(String(reply?.content), /Single-User Binding/);
    } finally {
      releaseGuild();
      await notifier.shutdown();
    }
  });

  it('ignores a login that completes after shutdown', async () => {
    let releaseLogin: () => void = () => {};
    const loginGate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    let loginStarted = false;
    const client = {
      on: () => {},
      login: async () => {
        loginStarted = true;
        await loginGate;
        return 'ok';
      },
      guilds: { fetch: async () => null },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier({ discordToken: 'token' }, { client: client as any });

    try {
      const initPromise = notifier.initialize();
      while (!loginStarted) await sleep(5);
      await notifier.shutdown();
      assert.equal(notifier.initialized, false);

      releaseLogin();
      await initPromise;
      assert.equal(notifier.initialized, false);
      assert.equal(notifier.client, null);
    } finally {
      releaseLogin();
      await notifier.shutdown();
    }
  });

  it('ignores a stale owner-discovery callback after shutdown', async () => {
    let releaseGuild: () => void = () => {};
    const guildGate = new Promise<void>((resolve) => {
      releaseGuild = resolve;
    });
    let discoveryStarted = false;
    const discovered: string[] = [];
    const client = {
      on: () => {},
      login: async () => 'ok',
      guilds: {
        fetch: async () => {
          discoveryStarted = true;
          await guildGate;
          return { id: 'guild-1', name: 'Guild', ownerId: 'late-owner' };
        },
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier(
      { discordToken: 'token', discordGuildId: 'guild-1' },
      {
        client: client as any,
        onOwnerDiscovered: (ownerId) => {
          discovered.push(ownerId);
        },
      }
    );

    try {
      const initPromise = notifier.initialize();
      while (!discoveryStarted) await sleep(5);
      await notifier.shutdown();

      releaseGuild();
      await initPromise;
      assert.deepEqual(discovered, []);
      assert.equal(notifier.getBoundOwnerUserId(), undefined);
      assert.equal(notifier.initialized, false);
    } finally {
      releaseGuild();
      await notifier.shutdown();
    }
  });

  it('snapshots notifiers during CompositeNotifier fan-out', async () => {
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let started = false;
    const slow: Notifier = {
      channelName: 'slow',
      initialize: async () => {},
      shutdown: async () => {},
      notifyDispatchStatus: async () => {},
      notifyInfo: async () => {},
      notifyQuotaAlert: async () => {
        started = true;
        await slowGate;
        return { delivered: true, results: { slow: { success: true } } };
      },
    };
    const composite = new CompositeNotifier([slow]);
    try {
      const pending = composite.notifyQuotaAlert(sampleAlert);
      while (!started) await sleep(5);
      composite.notifiers.length = 0;
      releaseSlow();
      const outcome = await pending;
      assert.equal(outcome.delivered, true);
      assert.equal(outcome.results.slow?.success, true);
    } finally {
      releaseSlow();
    }
  });

  it('does not follow webhook redirects while still delivering to plain HTTP URLs', async () => {
    let redirectedHits = 0;
    const sink = http.createServer((_req, res) => {
      redirectedHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const redirector = http.createServer((_req, res) => {
      const sinkPort = (sink.address() as { port: number }).port;
      res.writeHead(302, { Location: `http://127.0.0.1:${sinkPort}/stolen` });
      res.end();
    });

    try {
      await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', () => resolve()));
      await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', () => resolve()));
      const sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}/hook`;
      const redirectUrl = `http://127.0.0.1:${(redirector.address() as { port: number }).port}/hook`;

      const redirected = new WebhookNotifier({ notificationWebhookUrl: redirectUrl });
      const redirectResult = await redirected.testNotification();
      assert.equal(redirectResult.success, false);
      assert.equal(redirectedHits, 0, 'a redirect target must never receive the signed POST');

      const direct = new WebhookNotifier({ notificationWebhookUrl: sinkUrl });
      const directResult = await direct.testNotification();
      assert.equal(directResult.success, true);
      assert.equal(redirectedHits, 1);
    } finally {
      redirector.closeAllConnections?.();
      sink.closeAllConnections?.();
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  });
});

describe('Notifications: type registry and per-type switches', () => {
  it('gives every kind a label, a description and an enabled default', () => {
    assert.equal(new Set(NOTIFICATION_KIND_VALUES).size, NOTIFICATION_KIND_VALUES.length);
    for (const entry of NOTIFICATION_KINDS) {
      assert.ok(entry.label.length > 0, entry.kind);
      assert.ok(entry.description.length > 0, entry.kind);
      assert.equal(DEFAULT_NOTIFICATION_TYPES[entry.kind], entry.defaultEnabled);
    }
  });

  it('treats a missing switch as the registry default', () => {
    assert.equal(notificationKindEnabled(undefined, 'burn_kick'), true);
    assert.equal(notificationKindEnabled({}, 'burn_kick'), true);
    assert.equal(notificationKindEnabled({ burn_kick: false }, 'burn_kick'), false);
    assert.equal(notificationKindEnabled(undefined, 'credit_drop'), false);
    assert.equal(notificationKindEnabled({}, 'credit_drop'), false);
    assert.equal(notificationKindEnabled({ credit_drop: true }, 'credit_drop'), true);
  });

  it('accepts a partial map from a settings override', () => {
    assert.deepEqual(NotificationTypesSchema.parse({ burn_kick: false }), {
      ...DEFAULT_NOTIFICATION_TYPES,
      burn_kick: false,
    });
  });

  it('carries a pre-split dispatch switch onto both halves', () => {
    assert.deepEqual(NotificationTypesSchema.parse({ dispatch: false }), {
      ...DEFAULT_NOTIFICATION_TYPES,
      dispatch_queued: false,
      dispatch_completed: false,
    });
    // A half that is already set keeps its own value; the retired key only fills silence.
    assert.deepEqual(NotificationTypesSchema.parse({ dispatch: false, dispatch_completed: true }), {
      ...DEFAULT_NOTIFICATION_TYPES,
      dispatch_queued: false,
    });
  });

  it('routes each dispatch step to its own kind', () => {
    assert.equal(dispatchKind({ status: 'polling' }), 'dispatch_queued');
    assert.equal(dispatchKind({ step: 'waking' }), 'dispatch_queued');
    assert.equal(dispatchKind({ status: 'completed' }), 'dispatch_completed');
    assert.equal(dispatchKind({ status: 'no_changes' }), 'dispatch_completed');
    assert.equal(dispatchKind({ status: 'aborted' }), 'dispatch_completed');
    assert.equal(dispatchKind({ status: 'failed' }), 'dispatch_failed');
  });

  it('silences every kind from the send master, logs once per mute, and re-arms on resume', async () => {
    const sink = createMemorySink();
    const detach = logger.addSink(sink.sink);
    try {
      const fake = recordingNotifier();
      const types = { ...DEFAULT_NOTIFICATION_TYPES };
      const composite = new CompositeNotifier([fake], undefined, {
        notificationSendEnabled: false,
        notificationTypes: types,
      });
      const muteLines = () =>
        sink.records.filter((record) => record.formatted.includes('switched off')).length;
      const info = { kind: 'burn_kick' as const, title: 'Burn started', message: 'Routine #1.' };

      const outcome = await composite.notifyInfo(info);
      await composite.notifyDispatchStatus({ status: 'completed', taskId: 't1' });
      assert.equal(outcome.delivered, false);
      assert.equal(outcome.suppressed, true);
      assert.equal(muteLines(), 1);
      assert.equal(fake.infos, 0);
      assert.deepEqual(types, DEFAULT_NOTIFICATION_TYPES);

      await composite.updateConfig({ notificationSendEnabled: true });
      await composite.notifyInfo(info);
      assert.equal(fake.infos, 1, 'delivery resumes once the master switch is back on');

      await composite.updateConfig({ notificationSendEnabled: false });
      await composite.notifyInfo(info);
      await composite.notifyInfo(info);
      assert.equal(muteLines(), 2, 'the second mute logs again, and only once');
    } finally {
      detach();
    }
  });

  it('skips delivery of a switched-off kind without dropping the other kinds', async () => {
    const fake = recordingNotifier();
    const composite = new CompositeNotifier([fake], undefined, {
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, early_reset: false },
    });

    const suppressed = await composite.notifyInfo({
      kind: 'early_reset',
      title: 'Quota reset early',
      message: 'Claude refilled ahead of schedule.',
    });
    assert.equal(suppressed.delivered, false);
    assert.equal(suppressed.suppressed, true);
    assert.deepEqual(suppressed.results, { fake: { success: false, suppressed: true } });
    assert.equal(fake.infos, 0);

    await composite.notifyInfo({ kind: 'burn_kick', title: 'Burn', message: 'Started.' });
    assert.equal(fake.infos, 1);
  });

  it('marks a suppressed quota alert with suppressed: true so callers do not retry it as a delivery failure', async () => {
    let alertCalls = 0;
    const fake: Notifier = {
      channelName: 'fake',
      initialize: async () => {},
      shutdown: async () => {},
      notifyQuotaAlert: async () => {
        alertCalls += 1;
        return { delivered: true, results: { fake: { success: true } } };
      },
      notifyDispatchStatus: async () => {},
      notifyInfo: async () => ({ delivered: true, results: {} }),
    };
    const composite = new CompositeNotifier([fake], undefined, {
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, quota_alert: false },
    });

    const outcome = await composite.notifyQuotaAlert({
      pool: {
        poolId: 'claude',
        poolGroup: 'claude',
        displayName: 'Claude',
        remainingFraction: 0.6,
        resetTime: new Date(Date.now() + 6 * 3600_000).toISOString(),
        hoursUntilReset: 6,
        models: ['Claude'],
      },
      milestoneHours: 12,
      remainingPercentage: 60,
      triggeredAt: new Date().toISOString(),
    });

    assert.equal(outcome.delivered, false);
    assert.equal(outcome.suppressed, true);
    assert.deepEqual(outcome.results, { fake: { success: false, suppressed: true } });
    assert.equal(alertCalls, 0);
  });

  it('suppresses a dispatch embed the same way as an info notice', async () => {
    let dispatched = 0;
    const fake: Notifier = {
      channelName: 'fake',
      initialize: async () => {},
      shutdown: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
      notifyDispatchStatus: async () => {
        dispatched += 1;
      },
      notifyInfo: async () => ({ delivered: true, results: {} }),
    };
    const composite = new CompositeNotifier([fake], undefined, {
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, dispatch_completed: false },
    });

    await composite.notifyDispatchStatus({ status: 'completed', taskId: 't1' });
    assert.equal(dispatched, 0);
  });

  it('gates the queued and completed halves independently', async () => {
    const dispatched: string[] = [];
    const fake: Notifier = {
      channelName: 'fake',
      initialize: async () => {},
      shutdown: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
      notifyDispatchStatus: async (status) => {
        dispatched.push(String(status.status ?? status.step));
      },
      notifyInfo: async () => ({ delivered: true, results: {} }),
    };
    const composite = new CompositeNotifier([fake], undefined, {
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, dispatch_queued: false },
    });

    await composite.notifyDispatchStatus({ status: 'polling', taskId: 't1' });
    await composite.notifyDispatchStatus({ status: 'completed', taskId: 't1' });

    assert.deepEqual(dispatched, ['completed']);
  });

  it('still relays interactive replies when channel dispatch broadcasts are muted', async () => {
    const channelBroadcasts: string[] = [];
    const interactionRelays: string[] = [];
    const fake: Notifier = {
      channelName: 'discord:main',
      initialize: async () => {},
      shutdown: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
      notifyDispatchStatus: async (status) => {
        channelBroadcasts.push(String(status.status ?? status.step));
      },
      relayInteractionStatus: async (status) => {
        interactionRelays.push(String(status.status ?? status.step));
      },
      notifyInfo: async () => ({ delivered: true, results: {} }),
    };
    const composite = new CompositeNotifier([fake], undefined, {
      notificationSendEnabled: false,
      notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, dispatch_queued: false },
    });

    await composite.notifyDispatchStatus({ status: 'polling', taskId: 't1' });
    await composite.notifyDispatchStatus({ status: 'completed', taskId: 't1' });

    assert.deepEqual(channelBroadcasts, []);
    assert.deepEqual(interactionRelays, ['polling', 'completed']);
  });
});

describe('Discord operational controls (/status, /backlog, Abort/Retry)', () => {
  const sampleStatusSnapshot = (overrides: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
    forecast: {
      evaluatedAt: '2026-12-25T12:00:00.000Z',
      headline: 'Ready to dispatch',
      state: 'armed',
      tone: 'ready',
      pool: 'gemini',
      gates: {
        manual: { status: 'ready', reason: 'Pool healthy' },
        backlog: { status: 'ready', reason: '2 pending items' },
        routines: { status: 'holding', reason: 'No routines due' },
      },
      overageAllowed: false,
      warnings: ['Runner #2 is idle'],
      live: {
        runnersOnline: 1,
        activeCount: 1,
        pendingBacklogCount: 2,
        readyRoutineCount: 0,
        activeRun: {
          id: 'task-12345678-abcd',
          title: 'Fix login bug',
          poolGroup: 'gemini',
          startedAt: '2026-12-25T11:55:00.000Z',
          runnerName: 'runner-a',
        },
        nextUp: {
          kind: 'backlog',
          title: 'Add metrics endpoint',
          poolGroup: 'gemini',
          detail: 'repo-1',
        },
        window: null,
      },
    },
    activeRuns: [
      {
        id: 'task-12345678-abcd',
        title: 'Fix login bug',
        poolGroup: 'gemini',
        startedAt: '2026-12-25T11:55:00.000Z',
        runnerName: 'runner-a',
      },
    ],
    runnersOnline: 1,
    runnersTotal: 2,
    ...overrides,
  });

  const sampleBacklogItem = (overrides: Partial<BacklogTaskRecord> = {}): BacklogTaskRecord => ({
    id: 'backlog-1',
    taskNumber: 42,
    title: 'Add metrics endpoint',
    prompt: 'Expose Prometheus metrics on /metrics',
    repositoryId: 'repo-1',
    cascade: [],
    autoCreatePr: true,
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    blockedBy: [],
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  });

  it('registers /status and /backlog slash commands with list and add subcommands', () => {
    const definitions = buildSlashCommandDefinitions() as any[];
    const names = definitions.map((d) => d.name);
    assert.ok(names.includes('status'));
    assert.ok(names.includes('backlog'));

    const backlog = definitions.find((d) => d.name === 'backlog');
    const subNames = backlog.options.map((o: any) => o.name);
    assert.deepEqual(subNames, ['list', 'add']);

    const add = backlog.options.find((o: any) => o.name === 'add');
    const addOptions = new Map(add.options.map((o: any) => [o.name, o]));
    for (const optName of ['repository', 'prompt', 'title']) {
      const opt = addOptions.get(optName) as any;
      assert.ok(opt, `/backlog add missing ${optName}`);
      assert.ok(!opt.required, `/backlog add ${optName} must be optional`);
    }
  });

  it('createTaskActionRow builds Abort for queued/active, Retry for failed, and null otherwise', () => {
    for (const step of ['polling', 'waking', 'executing']) {
      const row = createTaskActionRow('task-abc', step);
      assert.ok(row, `expected row for ${step}`);
      const button = row.components[0]?.toJSON() as any;
      assert.equal(button.custom_id, 'task_abort:task-abc');
      assert.equal(button.label, 'Abort');
    }

    const failedRow = createTaskActionRow('task-xyz', 'failed');
    assert.ok(failedRow);
    const retryButton = failedRow.components[0]?.toJSON() as any;
    assert.equal(retryButton.custom_id, 'task_retry:task-xyz');
    assert.equal(retryButton.label, 'Retry');

    for (const step of ['completed', 'no_changes', 'aborted']) {
      assert.equal(createTaskActionRow('task-done', step), null);
    }
  });

  it('renderStatusEmbed renders forecast headline, runner counts, active runs, and gates', () => {
    const embed = renderStatusEmbed(sampleStatusSnapshot(), 'https://agylity.example').toJSON();
    assert.equal(embed.title, '[Status] Ready to dispatch');
    assert.equal(embed.url, 'https://agylity.example/tasks');
    assert.ok(embed.description?.includes('1/2'));
    assert.ok(embed.description?.includes('armed'));
    assert.ok(embed.fields?.some((f) => f.name === 'Gates' && f.value.includes('Manual')));
    assert.ok(
      embed.fields?.some((f) => f.name === 'Active Runs (1)' && f.value.includes('Fix login bug'))
    );
    assert.ok(embed.fields?.some((f) => f.name === 'Next Up'));
  });

  it('renderBacklogEmbed renders empty state and pending items', () => {
    const empty = renderBacklogEmbed([], 'https://agylity.example').toJSON();
    assert.equal(empty.description, 'No pending backlog items.');

    const populated = renderBacklogEmbed([sampleBacklogItem()]).toJSON();
    assert.ok(populated.description?.includes('#42'));
    assert.ok(populated.description?.includes('repo-1'));
    assert.ok(populated.description?.includes('Add metrics endpoint'));
  });

  it('createBacklogModal builds a Components V2 modal with repo select, optional title, and required prompt', () => {
    const modal = createBacklogModal({
      repositories: [{ id: 'repo-1', name: 'Core' }],
      selectedRepoId: 'repo-1',
      defaultTitle: 'Quick item',
    });
    const data = modal.toJSON() as any;
    assert.equal(data.custom_id, 'modal_backlog');
    const ids = data.components.map((c: any) => c.component?.custom_id);
    assert.deepEqual(ids, ['backlog_repository', 'backlog_title', 'backlog_prompt']);
  });

  it('handles /status command and enforces owner binding', async () => {
    const notifier = new DiscordNotifier(
      { discordOwnerUserId: 'owner-1', discordNotificationChannelId: 'channel-1' },
      { onStatusRequested: async () => sampleStatusSnapshot() }
    );

    const blocked = createMockInteraction({
      userId: 'intruder',
      channelId: 'channel-1',
      commandName: 'status',
    });
    await notifier.handleInteraction(blocked);
    assert.equal(blocked.state.replied, true);
    assert.ok(String(blocked.state.replyData?.content).includes('[Blocked]'));

    const allowed = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'status',
    });
    await notifier.handleInteraction(allowed);
    assert.equal(allowed.state.deferred, true);
    assert.equal(allowed.state.editedData?.embeds?.length, 1);
    assert.equal(allowed.state.editedData.embeds[0].toJSON().title, '[Status] Ready to dispatch');
  });

  it('handles /backlog list and /backlog add (inline and modal)', async () => {
    const added: Array<{ repositoryId: string; title?: string; prompt: string }> = [];
    const notifier = new DiscordNotifier(
      {
        discordOwnerUserId: 'owner-1',
        discordNotificationChannelId: 'channel-1',
        repositories: [{ id: 'repo-1', name: 'Core', path: '/repo', defaultBranch: 'main' }],
      },
      {
        onBacklogListRequested: async () => [sampleBacklogItem()],
        onBacklogAddRequested: async (req) => {
          added.push(req);
          return {
            success: true,
            item: sampleBacklogItem({
              repositoryId: req.repositoryId,
              title: req.title ?? 'Derived title',
              prompt: req.prompt,
            }),
          };
        },
      }
    );

    const listInteraction = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'backlog',
    }) as any;
    listInteraction.options = {
      getSubcommand: () => 'list',
      getString: () => null,
    };
    await notifier.handleInteraction(listInteraction);
    assert.equal(listInteraction.state.editedData?.embeds?.length, 1);
    assert.ok(listInteraction.state.editedData.embeds[0].toJSON().description.includes('#42'));

    const modalTrigger = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'backlog',
    }) as any;
    modalTrigger.options = {
      getSubcommand: () => 'add',
      getString: (name: string) => (name === 'repository' ? 'repo-1' : null),
    };
    await notifier.handleInteraction(modalTrigger);
    assert.equal(modalTrigger.state.modalShown?.toJSON().custom_id, 'modal_backlog');

    const inlineAdd = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'backlog',
    }) as any;
    inlineAdd.options = {
      getSubcommand: () => 'add',
      getString: (name: string) => {
        if (name === 'repository') return 'repo-1';
        if (name === 'prompt') return 'Add health checks';
        if (name === 'title') return 'Health checks';
        return null;
      },
    };
    await notifier.handleInteraction(inlineAdd);
    assert.equal(added.length, 1);
    assert.equal(added[0]!.repositoryId, 'repo-1');
    assert.equal(added[0]!.title, 'Health checks');
    assert.ok(String(inlineAdd.state.editedData?.content).includes('[Success]'));

    const inlineByName = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'backlog',
    }) as any;
    inlineByName.options = {
      getSubcommand: () => 'add',
      getString: (name: string) => {
        if (name === 'repository') return 'Core';
        if (name === 'prompt') return 'Resolve repo by name';
        return null;
      },
    };
    await notifier.handleInteraction(inlineByName);
    assert.equal(added.length, 2);
    assert.equal(added[1]!.repositoryId, 'repo-1');

    const inlineUnknown = createMockInteraction({
      userId: 'owner-1',
      channelId: 'channel-1',
      commandName: 'backlog',
    }) as any;
    inlineUnknown.options = {
      getSubcommand: () => 'add',
      getString: (name: string) => {
        if (name === 'repository') return 'does-not-exist';
        if (name === 'prompt') return 'Should fail';
        return null;
      },
    };
    await notifier.handleInteraction(inlineUnknown);
    assert.equal(added.length, 2);
    assert.ok(String(inlineUnknown.state.editedData?.content).includes('Unknown repository'));
  });

  it('handles modal_backlog submission and blocks unauthorized users', async () => {
    const added: Array<{ repositoryId: string; title?: string; prompt: string }> = [];
    const notifier = new DiscordNotifier(
      { discordOwnerUserId: 'owner-1' },
      {
        onBacklogAddRequested: async (req) => {
          added.push(req);
          return {
            success: true,
            item: sampleBacklogItem({
              repositoryId: req.repositoryId,
              title: req.title ?? 'From modal',
              prompt: req.prompt,
            }),
          };
        },
      }
    );

    const makeSubmit = (userId: string) => {
      const mock = createMockInteraction({ userId, customId: 'modal_backlog' }) as any;
      mock.isChatInputCommand = () => false;
      mock.isModalSubmit = () => true;
      mock.fields = {
        getTextInputValue: (id: string) => {
          if (id === 'backlog_title') return 'Modal title';
          if (id === 'backlog_prompt') return 'Implement modal submission';
          return '';
        },
        getStringSelectValues: (id: string) => (id === 'backlog_repository' ? ['repo-1'] : []),
      };
      return mock;
    };

    const blocked = makeSubmit('intruder');
    await notifier.handleInteraction(blocked);
    assert.equal(added.length, 0);
    assert.ok(String(blocked.state.editedData?.content).includes('[Blocked]'));

    const allowed = makeSubmit('owner-1');
    await notifier.handleInteraction(allowed);
    assert.equal(added.length, 1);
    assert.equal(added[0]!.title, 'Modal title');
    assert.ok(String(allowed.state.editedData?.content).includes('[Success]'));
  });

  it('handles Abort and Retry button interactions with owner verification', async () => {
    const aborted: string[] = [];
    const retried: string[] = [];
    const notifier = new DiscordNotifier(
      { discordOwnerUserId: 'owner-1' },
      {
        onTaskAbortRequested: async (taskId) => {
          aborted.push(taskId);
          return { success: true, taskId, status: 'aborted' };
        },
        onTaskRetryRequested: async (taskId) => {
          retried.push(taskId);
          return { success: true, taskId: 'task-new-99', status: 'queued' };
        },
      }
    );

    const makeButton = (userId: string, customId: string) => {
      const mock = createMockInteraction({ userId, customId }) as any;
      mock.isChatInputCommand = () => false;
      mock.isButton = () => true;
      return mock;
    };

    const deniedAbort = makeButton('intruder', 'task_abort:task-1');
    await notifier.handleInteraction(deniedAbort);
    assert.deepEqual(aborted, []);
    assert.ok(String(deniedAbort.state.replyData?.content).includes('[Blocked]'));

    const allowedAbort = makeButton('owner-1', 'task_abort:task-1');
    await notifier.handleInteraction(allowedAbort);
    assert.deepEqual(aborted, ['task-1']);
    assert.ok(String(allowedAbort.state.editedData?.content).includes('[Success]'));

    const allowedRetry = makeButton('owner-1', 'task_retry:task-2');
    await notifier.handleInteraction(allowedRetry);
    assert.deepEqual(retried, ['task-2']);
    assert.ok(String(allowedRetry.state.editedData?.content).includes('task-new'));
  });

  it('attaches Abort button on queued and Retry button on failed dispatch embeds', async () => {
    const sent: any[] = [];
    const fakeClient = {
      channels: {
        fetch: async () => ({
          send: async (payload: any) => {
            sent.push(payload);
          },
        }),
      },
    };
    const notifier = new DiscordNotifier(
      { discordNotificationChannelId: 'channel-1', discordOwnerUserId: 'owner-1' },
      { client: fakeClient }
    );
    notifier.initialized = true;

    await notifier.notifyDispatchStatus({ status: 'polling', taskId: 'task-q1' });
    await notifier.notifyDispatchStatus({ status: 'failed', taskId: 'task-f1', error: 'Boom' });
    await notifier.notifyDispatchStatus({ status: 'completed', taskId: 'task-c1' });

    assert.equal(sent.length, 3);
    assert.equal(
      sent[0].components?.[0]?.components?.[0]?.toJSON().custom_id,
      'task_abort:task-q1'
    );
    assert.equal(
      sent[1].components?.[0]?.components?.[0]?.toJSON().custom_id,
      'task_retry:task-f1'
    );
    assert.equal(sent[2].components, undefined);
  });
});
