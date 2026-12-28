import { type ResolvedConfig } from '../../config/types.js';
import type { DispatchRequest, DispatchResult, QuotaSnapshot } from '../types.js';
import { logger } from '../../logs/logger.js';
import {
  CANONICAL_AGY_MODELS,
  resolveConcreteModelId,
  resolveReasoningEffortForModel,
} from '../../coordinator/models.js';
import type { DiscordNotifierOptions } from './types.js';
import { TaskPromptSchema } from './commands.js';
import { renderBacklogEmbed, renderQuotaEmbed, renderStatusEmbed } from './embeds.js';
import { createBacklogModal, createDispatchModal, createRepoSelectMenu } from './components.js';

export interface DiscordInteractionDeps {
  config: ResolvedConfig;
  options: DiscordNotifierOptions;
  activeInteractions: Map<string, any>;
  activeSubmissions: Set<string>;
  readonly maxActiveInteractions: number;
  readonly interactionRetentionMs: number;
  verifyOwnerBinding(interaction: any): { allowed: boolean; reason?: string };
}

const NO_REPOSITORIES_NOTICE =
  '[Notice] No repositories are currently configured. Please configure repositories in settings.';

const isQueuedResult = (result: {
  status?: string;
  taskId?: string;
  branchName?: string;
}): boolean => result.status === 'queued' || Boolean(result.taskId && !result.branchName);

// Components V2 selects submit through getStringSelectValues, not getTextInputValue.
const readStringSelect = (interaction: any, customId: string): string => {
  try {
    return interaction.fields?.getStringSelectValues?.(customId)?.[0] ?? '';
  } catch {
    return '';
  }
};

/** Diagnostics only: expected, routine failures (e.g. expired interaction 10062). Never warn. */
const logSwallowedInteractionFailure = (action: string, interaction: any, err: unknown): void => {
  logger
    .child('notify:discord')
    .debug(
      'Interaction %s failed for %s (type %s): %s',
      action,
      interaction.customId ?? interaction.commandName ?? 'unknown',
      String(interaction.type ?? '?'),
      err instanceof Error ? err.message : String(err)
    );
};

const retainInteraction = (deps: DiscordInteractionDeps, key: string, interaction: any): void => {
  deps.activeInteractions.set(key, interaction);
  while (deps.activeInteractions.size > deps.maxActiveInteractions) {
    const oldest = deps.activeInteractions.keys().next().value;
    if (oldest === undefined) break;
    deps.activeInteractions.delete(oldest);
  }
  setTimeout(() => {
    if (deps.activeInteractions.get(key) === interaction) deps.activeInteractions.delete(key);
  }, deps.interactionRetentionMs).unref?.();
};

export const routeInteraction = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  if (interaction.isChatInputCommand && interaction.isChatInputCommand()) {
    if (interaction.commandName === 'quota') {
      await handleQuotaCommand(deps, interaction);
    } else if (interaction.commandName === 'dispatch') {
      await handleDispatchCommand(deps, interaction);
    } else if (interaction.commandName === 'status') {
      await handleStatusCommand(deps, interaction);
    } else if (interaction.commandName === 'backlog') {
      await handleBacklogCommand(deps, interaction);
    }
    return;
  }

  if (interaction.isButton && interaction.isButton()) {
    if (typeof interaction.customId === 'string') {
      if (interaction.customId.startsWith('task_abort:')) {
        await handleTaskAbortButton(deps, interaction);
      } else if (interaction.customId.startsWith('task_retry:')) {
        await handleTaskRetryButton(deps, interaction);
      }
    }
    return;
  }

  if (interaction.isAutocomplete && interaction.isAutocomplete()) {
    await handleAutocomplete(deps, interaction);
    return;
  }

  if (interaction.isStringSelectMenu && interaction.isStringSelectMenu()) {
    if (
      interaction.customId === 'repo_select' ||
      (typeof interaction.customId === 'string' && interaction.customId.startsWith('repo_select:'))
    ) {
      await handleRepoSelect(deps, interaction);
    }
    return;
  }

  if (interaction.isModalSubmit && interaction.isModalSubmit()) {
    if (typeof interaction.customId === 'string') {
      if (
        interaction.customId === 'modal_dispatch' ||
        interaction.customId.startsWith('modal_dispatch:')
      ) {
        await handleModalSubmit(deps, interaction);
      } else if (interaction.customId === 'modal_backlog') {
        await handleBacklogModalSubmit(deps, interaction);
      }
    }
    return;
  }
};

const handleAutocomplete = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    try {
      await interaction.respond([]);
    } catch (err: any) {
      logSwallowedInteractionFailure('respond (autocomplete)', interaction, err);
    }
    return;
  }

  const focused = interaction.options?.getFocused?.(true);
  const query = String(focused?.value ?? '').toLowerCase();
  const optionName = focused?.name;

  let candidates: Array<{ name: string; value: string }> = [];
  if (optionName === 'repository') {
    candidates = deps.config.repositories.map((r) => ({ name: r.name || r.id, value: r.id }));
  } else if (optionName === 'model') {
    candidates = CANONICAL_AGY_MODELS.map((m) => ({ name: m.id, value: m.id }));
  }

  const filtered = candidates
    .filter((c) => c.name.toLowerCase().includes(query) || c.value.toLowerCase().includes(query))
    .slice(0, 25);

  try {
    await interaction.respond(filtered);
  } catch (err: any) {
    logSwallowedInteractionFailure('respond (autocomplete)', interaction, err);
  }
};

const resolveRepositoryInput = (
  deps: DiscordInteractionDeps,
  rawInput: string
):
  | { ok: true; repositoryId: string; repositoryName: string; repositoryPath?: string }
  | { ok: false; error: string } => {
  const wantedRepo = rawInput.trim();
  const repositories = deps.config.repositories ?? [];
  const matchedRepo = repositories.find((r) => r.id === wantedRepo || r.name === wantedRepo);
  if (repositories.length > 0 && !matchedRepo) {
    return {
      ok: false,
      error: `[Error] Unknown repository: \`${wantedRepo}\`.`.slice(0, 2000),
    };
  }
  return {
    ok: true,
    repositoryId: matchedRepo?.id ?? wantedRepo,
    repositoryName: matchedRepo?.name ?? wantedRepo,
    repositoryPath: matchedRepo?.path,
  };
};

const validateTaskPrompt = (
  rawPrompt: string
): { ok: true; prompt: string } | { ok: false; error: string } => {
  const parseResult = TaskPromptSchema.safeParse(rawPrompt);
  if (!parseResult.success) {
    return {
      ok: false,
      error:
        `[Error] Invalid prompt: ${parseResult.error.issues[0]?.message ?? 'Prompt is required'}`.slice(
          0,
          2000
        ),
    };
  }
  return { ok: true, prompt: parseResult.data };
};

const handleDispatchCommand = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({
        content: ownerCheck.reason,
        ephemeral: true,
      });
    }
    return;
  }

  const rawRepository = String(interaction.options?.getString?.('repository') ?? '');
  const rawPrompt = String(interaction.options?.getString?.('prompt') ?? '');
  const model = interaction.options?.getString?.('model') || undefined;
  const effort = interaction.options?.getString?.('effort') || undefined;

  const ephemeralReply = async (content: string): Promise<void> => {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  };

  // showModal has to land before any deferReply; an interaction can only be acknowledged once.
  if (!rawPrompt.trim()) {
    const repositories = deps.config.repositories ?? [];
    if (repositories.length === 0) {
      await ephemeralReply(NO_REPOSITORIES_NOTICE);
      return;
    }

    const wantedRepo = rawRepository.trim();
    const preselected = repositories.find((r) => r.id === wantedRepo || r.name === wantedRepo);
    await interaction.showModal(
      createDispatchModal(null, null, {
        includeModelInput: true,
        defaultModel: model || deps.config.defaultDispatchModel,
        defaultEffort: effort || deps.config.defaultDispatchEffort,
        repositories,
        selectedRepoId: preselected?.id ?? '',
      })
    );
    return;
  }

  if (!rawRepository.trim()) {
    await ephemeralReply('[Error] Repository is required when the prompt is given inline.');
    return;
  }

  const repoResolution = resolveRepositoryInput(deps, rawRepository);
  if (!repoResolution.ok) {
    await ephemeralReply(repoResolution.error);
    return;
  }
  const { repositoryId, repositoryName, repositoryPath } = repoResolution;

  const promptValidation = validateTaskPrompt(rawPrompt);
  if (!promptValidation.ok) {
    await ephemeralReply(promptValidation.error);
    return;
  }
  const prompt = promptValidation.prompt;

  const canDefer = typeof interaction.deferReply === 'function';
  if (canDefer) {
    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (err: any) {
      logSwallowedInteractionFailure('deferReply (slash dispatch)', interaction, err);
    }
  }

  const onDispatch = deps.options.onDispatchRequested || deps.options.onContinueRequested;
  if (!onDispatch) {
    const errReply = { content: '[Error] Coordinator dispatch callback is not registered.' };
    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply(errReply);
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({ ...errReply, ephemeral: true });
    }
    return;
  }

  const requestedBy = interaction.user?.tag || interaction.user?.username || 'Discord User';
  const requestedByUserId = interaction.user?.id;
  try {
    const result = await onDispatch({
      repositoryId,
      repositoryName,
      repositoryPath,
      prompt,
      requestedBy,
      requestedByUserId,
      cascade: model
        ? [{ model, effort: resolveReasoningEffortForModel(model, effort) }]
        : undefined,
    });

    if (result.taskId) {
      retainInteraction(deps, result.taskId, interaction);
    }

    let content = '';
    const isQueued = isQueuedResult(result);
    if (!result.success) {
      content = `[Error] Dispatch failed: ${result.error ?? 'Unknown error'}`;
    } else if (isQueued) {
      content = `[Notice] Continuation task \`#${(result.taskId || '').slice(0, 8)}\` queued for \`${repositoryName || repositoryId}\` — waiting for swarm runner...`;
    } else {
      const branch = result.branchName ? ` on branch \`${result.branchName}\`` : '';
      content = `[Success] Antigravity continuation complete${branch}.`;
    }

    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply({ content });
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  } catch (err: any) {
    const content = `[Error] Dispatch invocation failed: ${err.message}`;
    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply({ content });
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  }
};

const handleQuotaCommand = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({
        content: ownerCheck.reason,
        ephemeral: true,
      });
    }
    return;
  }

  const allowedChannelId = deps.config.discordNotificationChannelId;
  const inGuild = typeof interaction.inGuild === 'function' ? interaction.inGuild() : true;
  if (
    inGuild &&
    allowedChannelId &&
    interaction.channelId &&
    interaction.channelId !== allowedChannelId
  ) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({
        content: 'You do not have permission to run /quota in this channel.',
        ephemeral: true,
      });
    }
    return;
  }

  const canDefer = typeof interaction.deferReply === 'function';
  if (canDefer) {
    try {
      await interaction.deferReply();
    } catch (err: any) {
      logSwallowedInteractionFailure('deferReply (slash quota)', interaction, err);
    }
  }

  let snapshots: QuotaSnapshot[] = [];
  if (deps.options.onQuotaRequested) {
    try {
      snapshots = await deps.options.onQuotaRequested();
    } catch {
      snapshots = [];
    }
  }

  const embed = renderQuotaEmbed(snapshots, deps.config.baseUrl);
  const actionRow = createRepoSelectMenu(deps.config.repositories);

  if (canDefer && typeof interaction.editReply === 'function') {
    await interaction.editReply({
      embeds: [embed],
      components: [actionRow],
    });
  } else if (typeof interaction.reply === 'function') {
    await interaction.reply({
      embeds: [embed],
      components: [actionRow],
    });
  }
};

const handleRepoSelect = async (deps: DiscordInteractionDeps, interaction: any): Promise<void> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    if (typeof interaction.reply === 'function' && !interaction.replied && !interaction.deferred) {
      try {
        await interaction.reply({
          content: ownerCheck.reason,
          ephemeral: true,
        });
      } catch (err: any) {
        logSwallowedInteractionFailure('reply (repo select)', interaction, err);
      }
    }
    return;
  }

  const selectedRepoId = interaction.values?.[0];
  if (!selectedRepoId || selectedRepoId === 'none') {
    if (typeof interaction.reply === 'function' && !interaction.replied && !interaction.deferred) {
      try {
        await interaction.reply({
          content: NO_REPOSITORIES_NOTICE,
          ephemeral: true,
        });
      } catch (err: any) {
        logSwallowedInteractionFailure('reply (repo select)', interaction, err);
      }
    }
    return;
  }

  const poolGroup =
    typeof interaction.customId === 'string' && interaction.customId.startsWith('repo_select:')
      ? interaction.customId.slice('repo_select:'.length)
      : undefined;

  // Every dispatch entry point opens the same 4-field modal; the selected repo is only a default.
  const modal = createDispatchModal(null, null, {
    includeModelInput: true,
    defaultModel: deps.config.defaultDispatchModel,
    defaultEffort: deps.config.defaultDispatchEffort,
    poolGroup,
    repositories: deps.config.repositories,
    selectedRepoId,
  });
  await interaction.showModal(modal);
};

const handleModalSubmit = async (deps: DiscordInteractionDeps, interaction: any): Promise<void> => {
  try {
    await interaction.deferReply({ ephemeral: false });
  } catch (err: any) {
    logger
      .child('notify:discord')
      .debug('Modal deferReply failed or already acknowledged: %s', err.message);
  }

  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    await interaction.editReply({
      content: ownerCheck.reason,
    });
    return;
  }

  const rawCustomSuffix =
    typeof interaction.customId === 'string' && interaction.customId.startsWith('modal_dispatch:')
      ? interaction.customId.slice('modal_dispatch:'.length)
      : '';

  const lastColonIdx = rawCustomSuffix.lastIndexOf(':');
  let rawRepoId = lastColonIdx !== -1 ? rawCustomSuffix.slice(0, lastColonIdx) : rawCustomSuffix;
  const alertPoolPoolGroup =
    lastColonIdx !== -1 ? rawCustomSuffix.slice(lastColonIdx + 1) : undefined;

  // An empty repo slot (`modal_dispatch`, `modal_dispatch::<poolGroup>`) means the universal modal,
  // whose repository arrives as a select field.
  if (!rawRepoId) {
    rawRepoId = readStringSelect(interaction, 'task_repository');
  }
  if (rawRepoId === 'none') rawRepoId = '';

  const repo = deps.config.repositories.find(
    (r) => r.id === rawRepoId || r.name === rawRepoId || (rawRepoId && r.id.startsWith(rawRepoId))
  );
  const repoId = rawRepoId;
  const repoName = repo?.name ?? rawRepoId;
  const repoPath = repo?.path ?? '';

  if (!repoId) {
    await interaction.editReply({ content: '[Error] Task repository is required.' });
    return;
  }

  const userId = interaction.user?.id ?? 'user';
  const submissionKey = `${userId}_${interaction.customId}`;
  if (deps.activeSubmissions.has(submissionKey)) {
    await interaction.editReply({
      content: '[Warning] A task is already in progress. Please wait for it to complete.',
    });
    return;
  }
  deps.activeSubmissions.add(submissionKey);

  let result: DispatchResult | undefined;
  try {
    const rawPrompt = interaction.fields?.getTextInputValue?.('task_prompt') ?? '';
    const selectedModel = readStringSelect(interaction, 'task_model');
    const selectedEffort = readStringSelect(interaction, 'task_effort');
    const promptValidation = validateTaskPrompt(rawPrompt);
    if (!promptValidation.ok) {
      await interaction.editReply({
        content: promptValidation.error,
      });
      return;
    }
    const prompt = promptValidation.prompt;

    if (repoId) deps.activeInteractions.set(repoId, interaction);
    if (repoName) deps.activeInteractions.set(repoName, interaction);

    if (deps.options.onDispatchRequested) {
      const dispatchPayload: DispatchRequest = {
        repositoryId: repoId,
        repositoryName: repoName,
        repositoryPath: repoPath,
        prompt,
        requestedBy: interaction.user?.username ?? 'Discord User',
        requestedByUserId: interaction.user?.id,
      };

      if (selectedModel) {
        const concrete = resolveConcreteModelId(selectedModel, deps.config.defaultDispatchModel);
        dispatchPayload.cascade = [
          { model: concrete, effort: resolveReasoningEffortForModel(concrete, selectedEffort) },
        ];
      }
      if (alertPoolPoolGroup) {
        dispatchPayload.poolGroup = alertPoolPoolGroup;
      }

      result = await deps.options.onDispatchRequested(dispatchPayload);

      const isQueued = isQueuedResult(result);
      if (result.success) {
        if (isQueued) {
          const msg = `[Notice] Continuation task \`#${(result.taskId || '').slice(0, 8)}\` queued for \`${repoName || repoId}\` — waiting for swarm runner...`;
          await interaction.editReply({
            content: msg,
          });
        } else {
          const branch = result.branchName ? ` on branch \`${result.branchName}\`` : '';
          const msg = `[Success] Antigravity continuation complete${branch}`.slice(0, 2000);
          await interaction.editReply({
            content: msg,
          });
        }
      } else {
        const errMsg = result.error ? `: ${result.error}` : ': Execution aborted.';
        const prefix =
          result.code === 'OVERAGE_PROTECTION_TRIGGERED'
            ? '[Blocked] Safety Floor'
            : '[Blocked] Task Dispatch';
        const msg = `${prefix}${errMsg}`.slice(0, 2000);
        await interaction.editReply({
          content: msg,
        });
      }
    } else {
      const msg =
        `[Notice] Agylity is operating in alerting-first mode. Task dispatch is inactive while swarm runner architecture is finalized.`.slice(
          0,
          2000
        );
      await interaction.editReply({
        content: msg,
      });
    }
  } catch (err: any) {
    try {
      const msg = `[Error] Task dispatch failed: ${err.message}`.slice(0, 2000);
      await interaction.editReply({
        content: msg,
      });
    } catch (editErr: any) {
      logSwallowedInteractionFailure('editReply (modal dispatch)', interaction, editErr);
    }
  } finally {
    deps.activeSubmissions.delete(submissionKey);
    const isQueuedTask = result !== undefined && isQueuedResult(result);
    if (isQueuedTask && result?.taskId) {
      retainInteraction(deps, result.taskId, interaction);
      if (repoId) retainInteraction(deps, repoId, interaction);
      if (repoName) retainInteraction(deps, repoName, interaction);
    } else {
      if (repoId) deps.activeInteractions.delete(repoId);
      if (repoName) deps.activeInteractions.delete(repoName);
    }
  }
};

const checkCommandAccess = async (
  deps: DiscordInteractionDeps,
  interaction: any,
  commandName: string
): Promise<boolean> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({ content: ownerCheck.reason, ephemeral: true });
    }
    return false;
  }

  const allowedChannelId = deps.config.discordNotificationChannelId;
  const inGuild = typeof interaction.inGuild === 'function' ? interaction.inGuild() : true;
  if (
    inGuild &&
    allowedChannelId &&
    interaction.channelId &&
    interaction.channelId !== allowedChannelId
  ) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({
        content: `You do not have permission to run /${commandName} in this channel.`,
        ephemeral: true,
      });
    }
    return false;
  }
  return true;
};

const handleStatusCommand = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  if (!(await checkCommandAccess(deps, interaction, 'status'))) return;

  const canDefer = typeof interaction.deferReply === 'function';
  if (canDefer) {
    try {
      await interaction.deferReply();
    } catch (err: any) {
      logSwallowedInteractionFailure('deferReply (slash status)', interaction, err);
    }
  }

  const sendReply = async (payload: Record<string, unknown>): Promise<void> => {
    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply(payload);
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply(payload);
    }
  };

  if (!deps.options.onStatusRequested) {
    await sendReply({ content: '[Notice] Coordinator status callback is not registered.' });
    return;
  }

  try {
    const snapshot = await deps.options.onStatusRequested();
    const embed = renderStatusEmbed(snapshot, deps.config.baseUrl);
    await sendReply({ embeds: [embed] });
  } catch (err: any) {
    await sendReply({
      content: `[Error] Failed to read status: ${err?.message ?? String(err)}`.slice(0, 2000),
    });
  }
};

const handleBacklogCommand = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  if (!(await checkCommandAccess(deps, interaction, 'backlog'))) return;

  const subcommand = interaction.options?.getSubcommand?.(false) || 'list';
  if (subcommand === 'list') {
    const canDefer = typeof interaction.deferReply === 'function';
    if (canDefer) {
      try {
        await interaction.deferReply();
      } catch (err: any) {
        logSwallowedInteractionFailure('deferReply (slash backlog list)', interaction, err);
      }
    }

    const sendReply = async (payload: Record<string, unknown>): Promise<void> => {
      if (canDefer && typeof interaction.editReply === 'function') {
        await interaction.editReply(payload);
      } else if (typeof interaction.reply === 'function') {
        await interaction.reply(payload);
      }
    };

    if (!deps.options.onBacklogListRequested) {
      await sendReply({ content: '[Notice] Backlog list callback is not registered.' });
      return;
    }

    try {
      const items = await deps.options.onBacklogListRequested(10);
      const embed = renderBacklogEmbed(items, deps.config.baseUrl);
      await sendReply({ embeds: [embed] });
    } catch (err: any) {
      await sendReply({
        content: `[Error] Failed to list backlog: ${err?.message ?? String(err)}`.slice(0, 2000),
      });
    }
    return;
  }

  const repositoryInput = String(interaction.options?.getString?.('repository') ?? '').trim();
  const promptInput = String(interaction.options?.getString?.('prompt') ?? '');
  const titleInput = String(interaction.options?.getString?.('title') ?? '').trim();

  const ephemeralReply = async (content: string): Promise<void> => {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  };

  if (!promptInput.trim()) {
    const repositories = deps.config.repositories ?? [];
    if (repositories.length === 0) {
      await ephemeralReply(NO_REPOSITORIES_NOTICE);
      return;
    }
    const preselected = repositories.find(
      (r) => r.id === repositoryInput || r.name === repositoryInput
    );
    await interaction.showModal(
      createBacklogModal({
        repositories,
        selectedRepoId: preselected?.id ?? '',
        defaultTitle: titleInput || undefined,
      })
    );
    return;
  }

  if (!repositoryInput) {
    await ephemeralReply('[Error] Repository is required when the prompt is given inline.');
    return;
  }

  const canDefer = typeof interaction.deferReply === 'function';
  if (canDefer) {
    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (err: any) {
      logSwallowedInteractionFailure('deferReply (slash backlog add)', interaction, err);
    }
  }

  const sendReply = async (content: string): Promise<void> => {
    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply({ content });
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  };

  await submitBacklogItem(deps, {
    repositoryInput,
    title: titleInput || undefined,
    rawPrompt: promptInput,
    sendReply,
  });
};

const handleBacklogModalSubmit = async (
  deps: DiscordInteractionDeps,
  interaction: any
): Promise<void> => {
  try {
    await interaction.deferReply({ ephemeral: true });
  } catch (err: any) {
    logSwallowedInteractionFailure('deferReply (modal backlog)', interaction, err);
  }

  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    await interaction.editReply({ content: ownerCheck.reason });
    return;
  }

  const rawRepoId = readStringSelect(interaction, 'backlog_repository');
  const rawTitle = String(interaction.fields?.getTextInputValue?.('backlog_title') ?? '').trim();
  const rawPrompt = String(interaction.fields?.getTextInputValue?.('backlog_prompt') ?? '');

  await submitBacklogItem(deps, {
    repositoryInput: rawRepoId === 'none' ? '' : rawRepoId,
    title: rawTitle || undefined,
    rawPrompt,
    sendReply: async (content) => {
      await interaction.editReply({ content });
    },
  });
};

const submitBacklogItem = async (
  deps: DiscordInteractionDeps,
  params: {
    repositoryInput: string;
    title?: string;
    rawPrompt: string;
    sendReply: (content: string) => Promise<void>;
  }
): Promise<void> => {
  const rawRepo = params.repositoryInput.trim();
  if (!rawRepo) {
    await params.sendReply('[Error] Repository is required.');
    return;
  }

  const repoResolution = resolveRepositoryInput(deps, rawRepo);
  if (!repoResolution.ok) {
    await params.sendReply(repoResolution.error);
    return;
  }
  const repoId = repoResolution.repositoryId;

  const promptValidation = validateTaskPrompt(params.rawPrompt);
  if (!promptValidation.ok) {
    await params.sendReply(promptValidation.error);
    return;
  }

  if (!deps.options.onBacklogAddRequested) {
    await params.sendReply('[Error] Backlog add callback is not registered.');
    return;
  }

  try {
    const result = await deps.options.onBacklogAddRequested({
      repositoryId: repoId,
      title: params.title,
      prompt: promptValidation.prompt,
    });
    if (!result.success || !result.item) {
      await params.sendReply(
        `[Error] Failed to add backlog item: ${result.error ?? 'Unknown error'}`.slice(0, 2000)
      );
      return;
    }
    const item = result.item;
    await params.sendReply(
      `[Success] Backlog item \`#${item.taskNumber}\` added for \`${item.repositoryId}\`: **${item.title}**`.slice(
        0,
        2000
      )
    );
  } catch (err: any) {
    await params.sendReply(
      `[Error] Failed to add backlog item: ${err?.message ?? String(err)}`.slice(0, 2000)
    );
  }
};

const handleTaskActionButton = async (
  deps: DiscordInteractionDeps,
  interaction: any,
  action: 'abort' | 'retry'
): Promise<void> => {
  const ownerCheck = deps.verifyOwnerBinding(interaction);
  if (!ownerCheck.allowed) {
    if (typeof interaction.reply === 'function') {
      await interaction.reply({ content: ownerCheck.reason, ephemeral: true });
    }
    return;
  }

  const prefix = action === 'abort' ? 'task_abort:' : 'task_retry:';
  const taskId = String(interaction.customId ?? '')
    .slice(prefix.length)
    .trim();
  const canDefer = typeof interaction.deferReply === 'function';
  if (canDefer) {
    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (err: any) {
      logSwallowedInteractionFailure(`deferReply (button ${action})`, interaction, err);
    }
  }

  const sendReply = async (content: string): Promise<void> => {
    if (canDefer && typeof interaction.editReply === 'function') {
      await interaction.editReply({ content });
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({ content, ephemeral: true });
    }
  };

  if (!taskId) {
    await sendReply('[Error] Missing task ID.');
    return;
  }

  const callback =
    action === 'abort' ? deps.options.onTaskAbortRequested : deps.options.onTaskRetryRequested;
  if (!callback) {
    await sendReply(`[Error] Coordinator ${action} callback is not registered.`);
    return;
  }

  try {
    const result = await callback(taskId);
    const shortId = taskId.slice(0, 8);
    if (!result.success) {
      await sendReply(
        `[Error] Could not ${action} task \`#${shortId}\`: ${result.error ?? 'Unknown error'}`.slice(
          0,
          2000
        )
      );
      return;
    }

    if (action === 'abort') {
      await sendReply(
        `[Success] Abort requested for task \`#${(result.taskId || taskId).slice(0, 8)}\`.`
      );
    } else {
      const nextId = (result.taskId || taskId).slice(0, 8);
      await sendReply(
        `[Success] Retried task \`#${shortId}\`${nextId !== shortId ? ` as \`#${nextId}\`` : ''}.`
      );
    }
  } catch (err: any) {
    await sendReply(
      `[Error] Failed to ${action} task: ${err?.message ?? String(err)}`.slice(0, 2000)
    );
  }
};

const handleTaskAbortButton = (deps: DiscordInteractionDeps, interaction: any): Promise<void> =>
  handleTaskActionButton(deps, interaction, 'abort');

const handleTaskRetryButton = (deps: DiscordInteractionDeps, interaction: any): Promise<void> =>
  handleTaskActionButton(deps, interaction, 'retry');
