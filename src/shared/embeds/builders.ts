import type { StandardEmbed, EmbedField } from './types.js';
import {
  formatCompactModelPills,
  formatModelPills,
  formatPromptPreview,
  formatResetWindow,
  isTerminalStep,
  normalizeStep,
  renderSquareProgressBar,
} from './formatters.js';
import type { DispatchStatusUpdate, InfoNotice, QuotaAlert } from '../notificationPayloads.js';
import type { QuotaSnapshot } from '../contracts.js';
import {
  POOL_GROUP_DEFAULT_MODELS,
  POOL_GROUP_DISPLAY_NAMES,
  modelSupportsEffort,
} from '../models.js';
import { summarizeRunOutput } from '../titles.js';

interface EmbedBuildOptions {
  ownerUserId?: string;
  pingOwner?: boolean;
  baseUrl?: string;
  /** Supplied by the server: `version.ts` reads package.json, which a browser bundle cannot do. */
  version?: string;
}

const embedFooter = (version?: string): { text: string } => ({
  text: version ? `Agylity v${version}` : 'Agylity',
});

const buildDashboardLink = (baseUrl: string | undefined, path: string): string | undefined => {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  return base ? `${base}${path}` : undefined;
};

// Discord rejects an embed timestamp it cannot parse, and the rejection loses the whole message.
const embedTimestamp = (value?: string): string => {
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime())
    ? parsed.toISOString()
    : new Date().toISOString();
};

const renderPoolFieldName = (pool: QuotaSnapshot, includePoolName = true): string => {
  const weekly = pool.weekly ?? pool;
  const label = includePoolName ? `${pool.displayName || pool.poolId || 'Quota Pool'} ` : '';
  return `${label}${renderSquareProgressBar(weekly.remainingFraction)}`.slice(0, 256);
};

const renderPoolFieldValue = (pool: QuotaSnapshot): string => {
  const weekly = pool.weekly ?? pool;
  const lines = [`-# weekly · resets ${formatResetWindow(weekly.resetTime)}`];
  if (pool.models && pool.models.length > 0) {
    lines.push(formatModelPills(pool.models));
  }
  return lines.join('\n');
};

export const buildQuotaAlertEmbed = (
  alert: QuotaAlert,
  options?: EmbedBuildOptions
): StandardEmbed => {
  const poolName = (alert.pool.displayName || alert.pool.poolId || 'Quota Pool').slice(0, 256);
  const hours = alert.milestoneHours;
  const fraction = alert.pool.remainingFraction ?? alert.remainingPercentage / 100;
  const resetTimestamp = formatResetWindow(alert.pool.resetTime);
  const weekly = alert.pool.weekly ?? alert.pool;

  const valueLines = [`${renderSquareProgressBar(weekly.remainingFraction ?? fraction)} remaining`];
  valueLines.push(`-# resets ${resetTimestamp}`);
  if (alert.pool.models && alert.pool.models.length > 0) {
    valueLines.push(formatCompactModelPills(alert.pool.models));
  }

  return {
    title: `[Alert] ${poolName}`.slice(0, 256),
    description: `Crossed the **${hours}h** milestone before reset.`,
    color: 0xf6c177,
    fields: [
      {
        // Discord renders markdown in a field value but not in its name, so the bar lives here.
        name: 'Remaining · weekly'.slice(0, 256),
        value: valueLines.join('\n').slice(0, 1024),
        inline: false,
      },
    ],
    url: buildDashboardLink(options?.baseUrl, '/overview'),
    footer: embedFooter(options?.version),
    timestamp: embedTimestamp(alert.triggeredAt),
  };
};

export const buildInfoNoticeEmbed = (
  notice: Omit<InfoNotice, 'kind'>,
  options?: EmbedBuildOptions
): StandardEmbed => {
  const fields: EmbedField[] = [];

  if (notice.poolName) {
    fields.push({
      name: 'Pool',
      value: notice.poolName.slice(0, 100),
      inline: true,
    });
  }

  if (notice.models && notice.models.length > 0) {
    fields.push({
      name: 'Models',
      value: formatModelPills(notice.models).slice(0, 1024),
      inline: true,
    });
  }

  if (notice.resetTime) {
    fields.push({
      name: 'Reset',
      value: formatResetWindow(notice.resetTime),
      inline: true,
    });
  }

  return {
    title: `[Notice] ${notice.title}`.slice(0, 256),
    description: notice.message.slice(0, 4096),
    color: 0x9ccfd8,
    fields: fields.length > 0 ? fields : undefined,
    url: buildDashboardLink(options?.baseUrl, notice.path || '/tasks'),
    footer: embedFooter(options?.version),
    timestamp: embedTimestamp(notice.timestamp),
  };
};

export const buildTestAlertEmbed = (
  samplePool?: Partial<QuotaSnapshot>,
  options?: EmbedBuildOptions
): StandardEmbed => {
  const poolName = (samplePool?.displayName || POOL_GROUP_DISPLAY_NAMES.claude).slice(0, 256);
  const modelsList =
    samplePool?.models && samplePool.models.length > 0
      ? samplePool.models
      : POOL_GROUP_DEFAULT_MODELS.claude;

  const resetIso = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const resetTimestamp = formatResetWindow(resetIso);
  const fraction = samplePool?.remainingFraction ?? 0.25;

  return {
    title: `[Alert] Quota Milestone: ${poolName}`.slice(0, 256),
    description: `Milestone threshold: **3h** before quota reset.`,
    color: 0xffa500,
    fields: [
      {
        name: 'Remaining Quota',
        value: renderSquareProgressBar(fraction),
        inline: true,
      },
      {
        name: 'Reset Window',
        value: resetTimestamp,
        inline: true,
      },
      {
        name: 'Monitored Models',
        value: formatModelPills(modelsList).slice(0, 1024),
        inline: false,
      },
    ],
    url: buildDashboardLink(options?.baseUrl, '/overview'),
    footer: { text: 'Agylity Quota Sentry • Test Notification Simulation' },
    timestamp: new Date().toISOString(),
  };
};

interface StepVisualConfig {
  title: string;
  color: number;
}

const STEP_VISUALS: Record<string, StepVisualConfig> = {
  completed: { title: '[Task: Completed]', color: 0x31748f },
  no_changes: { title: '[Task: No Changes]', color: 0x908caa },
  failed: { title: '[Task: Failed]', color: 0xeb6f92 },
  aborted: { title: '[Task: Aborted]', color: 0xf6c177 },
  polling: { title: '[Task: Queued]', color: 0x908caa },
  waking: { title: '[Task: Queued]', color: 0x908caa },
  executing: { title: '[Task: In Progress]', color: 0x9ccfd8 },
};

const DEFAULT_STEP_VISUAL: StepVisualConfig = {
  title: '[Task: In Progress]',
  color: 0x9ccfd8,
};

export const formatDurationHuman = (durationMs?: number): string => {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0)
    return '0s';
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const wholeSec = Math.round(sec);
  const mins = Math.floor(wholeSec / 60);
  const remSec = wholeSec % 60;
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
};

/** The run's own name, falling back to its prompt only where the prompt is not routine boilerplate. */
export const formatDispatchTitle = (status: DispatchStatusUpdate): string => {
  const explicit = status.title?.trim();
  if (explicit) return explicit.slice(0, 100);
  if (status.tier === 'routine') return '';
  return formatPromptPreview(status.prompt ?? '', 100);
};

/** Repository and model as one subtext pill line, replacing the two separate inline fields. */
export const formatDispatchMeta = (status: DispatchStatusUpdate): string => {
  const pills: string[] = [];
  const repository = status.repositoryName?.trim();
  if (repository) pills.push(`\`${repository.slice(0, 100)}\``);
  if (status.model) {
    // A model with no effort variants never ran at one, so the line must not claim it did.
    const effort = status.effort && modelSupportsEffort(status.model) ? ` · ${status.effort}` : '';
    pills.push(`\`${status.model}${effort}\``);
  }
  return pills.length > 0 ? `-# ${pills.join(' · ')}` : '';
};

// One labelled link per issue, fitted to the 100-char value budget the other dispatch fields use;
// a link that does not fit is dropped whole so the markdown never ends mid-link.
const renderIssueLinks = (urls: readonly string[]): string => {
  const links = urls.map((url) => {
    const number = /\/issues\/(\d+)/.exec(url)?.[1];
    return number ? `[Issue #${number}](${url})` : `[Issue](${url})`;
  });
  const fitted: string[] = [];
  for (const link of links) {
    const candidate = fitted.length > 0 ? `${fitted.join(' · ')} · ${link}` : link;
    if (candidate.length > 100) break;
    fitted.push(link);
  }
  return fitted.join(' · ');
};

export const buildDispatchStatusEmbed = (
  status: DispatchStatusUpdate,
  options?: EmbedBuildOptions
): StandardEmbed => {
  const step = normalizeStep(status);
  const visual = STEP_VISUALS[step] ?? DEFAULT_STEP_VISUAL;
  const isTerminal = isTerminalStep(step);
  const isQueued = step === 'polling' || step === 'waking';

  let title = visual.title;
  if (isQueued) {
    title = `${visual.title} • ${status.scheduleMode === 'pre_reset' ? 'Pre-reset' : 'Immediate'}`;
  } else if (isTerminal && typeof status.durationMs === 'number' && status.durationMs > 0) {
    title = `${visual.title} • Took ${formatDurationHuman(status.durationMs)}`;
  }
  const color = visual.color;

  const fields: EmbedField[] = [];

  if (status.createdAt && isTerminal) {
    const startEpoch = Math.floor(new Date(status.createdAt).getTime() / 1000);
    const endEpoch = Math.floor(new Date(status.timestamp || Date.now()).getTime() / 1000);
    if (!Number.isNaN(startEpoch) && !Number.isNaN(endEpoch)) {
      fields.push({
        name: 'Timeline',
        value: `<t:${startEpoch}:T> → <t:${endEpoch}:T>`,
        inline: true,
      });
    }
  }

  if (status.runnerName) {
    fields.push({
      name: 'Runner',
      value: status.runnerName.slice(0, 100),
      inline: true,
    });
  }

  // A branch name is long enough to fracture into three lines beside two other fields, so it takes
  // the full width instead of a third of it.
  if (status.branchName) {
    fields.push({
      name: 'Branch',
      value: `\`${status.branchName.slice(0, 100)}\``,
      inline: false,
    });
  }

  // Issues are a deliverable even when the run produced no commits, so an empty list renders nothing.
  const issueLinks = status.issueUrls?.length ? renderIssueLinks(status.issueUrls) : '';
  if (issueLinks !== '') {
    fields.push({ name: 'Deliverables', value: issueLinks, inline: false });
  }

  const summary = isTerminal ? summarizeRunOutput(status.output) : undefined;
  const lines: string[] = [];
  const explicitTitle = status.title?.trim();
  const taskTitle = formatDispatchTitle(status);
  if (taskTitle) lines.push(`**${taskTitle}**`);
  if (summary) lines.push(summary);
  // Routine prompts are identical boilerplate every run, so only a hand-written or issue-derived
  // prompt earns the space, and only when the title did not already come from it.
  if (isQueued && explicitTitle && status.tier !== 'routine' && status.prompt) {
    const cleanPrompt = formatPromptPreview(status.prompt);
    if (cleanPrompt && cleanPrompt !== taskTitle) lines.push(`**Prompt:** *${cleanPrompt}*`);
  }
  const meta = formatDispatchMeta(status);
  if (meta) lines.push(meta);

  let description = lines.join('\n');
  if (step === 'failed' && status.error) {
    const cleanError = status.error.trim().slice(0, 800);
    description += `${description ? '\n\n' : ''}**Error Details:**\n\`\`\`bash\n${cleanError}\n\`\`\``;
  }

  return {
    title,
    description: description.trim() || undefined,
    color,
    fields: fields.length > 0 ? fields : undefined,
    url: status.taskId
      ? buildDashboardLink(
          options?.baseUrl,
          `/tasks?tab=executions&id=${encodeURIComponent(status.taskId)}`
        )
      : undefined,
    timestamp: embedTimestamp(status.timestamp),
    footer: embedFooter(options?.version),
  };
};

export const buildQuotaStatusEmbed = (
  pools: QuotaSnapshot[],
  options?: EmbedBuildOptions
): StandardEmbed => {
  const embed: StandardEmbed = {
    title: '[Quota] Antigravity Model Pools',
    color: 0x31748f,
    url: buildDashboardLink(options?.baseUrl, '/overview'),
  };

  if (pools.length === 0) {
    embed.description = 'No active quota pools currently monitored.';
    return embed;
  }

  embed.description = `-# ${pools.length} pool${pools.length === 1 ? '' : 's'} monitored · figures are remaining allowance`;
  embed.fields = pools.map((pool) => ({
    name: renderPoolFieldName(pool),
    value: renderPoolFieldValue(pool).slice(0, 1024),
  }));
  embed.footer = embedFooter(options?.version);
  embed.timestamp = new Date().toISOString();

  return embed;
};
