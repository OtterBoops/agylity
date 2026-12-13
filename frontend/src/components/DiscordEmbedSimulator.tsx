import { faEye } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';
import {
  buildDispatchStatusEmbed,
  buildInfoNoticeEmbed,
  buildQuotaAlertEmbed,
} from '../../../src/shared/embeds/builders.ts';
import type { StandardEmbed } from '../../../src/shared/embeds/types.ts';
import { POOL_GROUP_DEFAULT_MODELS, POOL_GROUP_LABELS } from '../../../src/shared/models.ts';
import type { NotificationKind } from '../../../src/shared/notificationKinds.ts';
import { APP_VERSION } from '../utils/version';

export type SimulatorPreview =
  'alert' | 'queued' | 'completed' | 'failed' | 'early_reset' | 'runner_health';

const PREVIEW_KIND: Record<SimulatorPreview, NotificationKind> = {
  alert: 'quota_alert',
  queued: 'dispatch_queued',
  completed: 'dispatch_completed',
  failed: 'dispatch_failed',
  early_reset: 'early_reset',
  runner_health: 'runner_health',
};

export const previewKind = (preview: SimulatorPreview): NotificationKind => PREVIEW_KIND[preview];

const PREVIEWS: { id: SimulatorPreview; label: string }[] = [
  { id: 'alert', label: 'Alert' },
  { id: 'queued', label: 'Queued' },
  { id: 'completed', label: 'Completed' },
  { id: 'failed', label: 'Failed' },
  { id: 'early_reset', label: 'Early Reset' },
  { id: 'runner_health', label: 'Runner Health' },
];

interface DiscordEmbedSimulatorProps {
  preview: SimulatorPreview;
  onPreviewChange: (preview: SimulatorPreview) => void;
  pingOwner: boolean;
  ownerUserId: string;
}

const EMBED_OPTIONS = { baseUrl: 'https://agylity.example', version: APP_VERSION };
const minutesAgo = (minutes: number, now: number): string =>
  new Date(now - minutes * 60_000).toISOString();

// One sample per preview, built by the same builders the daemon posts, so the sheet cannot drift
// from what Discord actually receives.
const buildPreview = (preview: SimulatorPreview): StandardEmbed => {
  const now = Date.now();
  if (preview === 'alert') {
    return buildQuotaAlertEmbed(
      {
        pool: {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: POOL_GROUP_LABELS.gemini,
          remainingFraction: 0.15,
          resetTime: new Date(now + 45 * 60_000).toISOString(),
          hoursUntilReset: 0.75,
          models: POOL_GROUP_DEFAULT_MODELS.gemini,
        },
        milestoneHours: 1,
        remainingPercentage: 15,
        triggeredAt: new Date(now).toISOString(),
      },
      EMBED_OPTIONS
    );
  }
  if (preview === 'early_reset') {
    return buildInfoNoticeEmbed(
      {
        title: 'Quota reset early',
        message: 'Gemini Models refilled ahead of its advertised deadline.',
        poolName: POOL_GROUP_LABELS.gemini,
        models: POOL_GROUP_DEFAULT_MODELS.gemini,
        resetTime: new Date(now + 6 * 3600_000).toISOString(),
      },
      EMBED_OPTIONS
    );
  }
  if (preview === 'runner_health') {
    return buildInfoNoticeEmbed(
      {
        title: 'Runner offline',
        message: 'Runner runner-2 stopped reporting and its executing lease expired.',
        timestamp: new Date(now).toISOString(),
      },
      EMBED_OPTIONS
    );
  }
  if (preview === 'queued') {
    return buildDispatchStatusEmbed(
      {
        status: 'polling',
        taskId: 'task-preview-queued',
        title: 'Bug Hunt (Sonnet Low)',
        tier: 'routine',
        scheduleMode: 'immediate',
        repositoryName: 'OtterBoops/agylity',
        model: 'claude-sonnet-5-5',
        effort: 'low',
        branchName: 'agy/preview-bug-hunt',
        prompt: 'Sweep the last twenty commits for regressions and file one issue per defect.',
        createdAt: minutesAgo(1, now),
        timestamp: new Date(now).toISOString(),
      },
      EMBED_OPTIONS
    );
  }
  if (preview === 'failed') {
    return buildDispatchStatusEmbed(
      {
        status: 'failed',
        taskId: 'task-preview-failed',
        title: 'Reorganize Settings views',
        tier: 'immediate',
        repositoryName: 'OtterBoops/agylity',
        model: 'gemini-4-hydrogen',
        effort: 'high',
        durationMs: 96_000,
        createdAt: minutesAgo(2, now),
        timestamp: new Date(now).toISOString(),
        error: 'npm run lint failed: prettier --check . (2 files)',
      },
      EMBED_OPTIONS
    );
  }
  return buildDispatchStatusEmbed(
    {
      status: 'completed',
      taskId: 'task-preview-completed',
      title: 'Split coordinator settings',
      tier: 'backlog',
      repositoryName: 'OtterBoops/agylity',
      model: 'gemini-4-hydrogen',
      effort: 'high',
      durationMs: 254_000,
      branchName: 'agy/preview-split-coordinator-settings',
      runnerName: 'runner-2',
      createdAt: minutesAgo(6, now),
      timestamp: new Date(now).toISOString(),
      output: [
        '[tool] run_command: npm run lint',
        '[tool] run_command done (12.0s)',
        'Split the sixteen-field form into four cards and moved runner auth next to the runners.',
      ].join('\n'),
    },
    EMBED_OPTIONS
  );
};

/** Discord markdown, in the two flavours the builders emit: bold/italic/code inline, `-#` subtext. */
const stampText = (token: string): string => {
  const match = /^<t:(\d+):([RTFtdf])>$/.exec(token);
  if (!match) return token;
  const seconds = Number(match[1]);
  const date = new Date(seconds * 1000);
  if (match[2] === 'R') {
    const minutes = Math.round((seconds * 1000 - Date.now()) / 60_000);
    const hours = Math.round(minutes / 60);
    const label = Math.abs(minutes) < 60 ? `${Math.abs(minutes)}m` : `${Math.abs(hours)}h`;
    return minutes >= 0 ? `in ${label}` : `${label} ago`;
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

const renderInline = (text: string) => {
  const nodes: (string | preact.JSX.Element)[] = [];
  const pattern = /(<t:\d+:[RTFtdf]>|\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    const key = `${match.index}-${token}`;
    if (token.startsWith('<t:')) {
      nodes.push(stampText(token));
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`')) {
      nodes.push(
        <code
          key={key}
          class="rounded-sm bg-[#1e1f22] px-1 py-0.5 font-mono text-[12px] text-[#dbdee1]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
};

const renderDescription = (description: string) => {
  const rows: preact.JSX.Element[] = [];
  let fence: string[] | null = null;
  description.split('\n').forEach((line, index) => {
    if (line.startsWith('```')) {
      if (fence) {
        rows.push(
          <pre
            key={index}
            class="mt-2 overflow-x-auto rounded-sm bg-[#1e1f22] p-2 font-mono text-[12px]"
          >
            <code>{fence.join('\n')}</code>
          </pre>
        );
        fence = null;
      } else {
        fence = [];
      }
      return;
    }
    if (fence) {
      fence.push(line);
      return;
    }
    if (line.trim() === '') return;
    if (line.startsWith('-# ')) {
      rows.push(
        <div key={index} class="mt-0.5 text-[12px] text-[#949ba4]">
          {renderInline(line.slice(3))}
        </div>
      );
      return;
    }
    rows.push(
      <div key={index} class="mt-1">
        {renderInline(line)}
      </div>
    );
  });
  return rows;
};

export const DiscordEmbedSimulator = ({
  preview,
  onPreviewChange,
  pingOwner,
  ownerUserId,
}: DiscordEmbedSimulatorProps) => {
  const embed = buildPreview(preview);
  const accent = `#${(embed.color ?? 0x5865f2).toString(16).padStart(6, '0')}`;
  const fields = embed.fields ?? [];

  return (
    <div class="flex flex-col gap-3 rounded-xl border border-pine-highlight bg-pine-surface p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <Icon icon={faEye} class="size-4.5 text-pine-iris" />
          <h2 class="text-lg font-semibold text-pine-text">Live Embed Simulator</h2>
        </div>
        <div class="flex flex-wrap items-center gap-1">
          {PREVIEWS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => onPreviewChange(entry.id)}
              aria-pressed={preview === entry.id}
              class={`cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors ${
                preview === entry.id
                  ? 'border-pine-iris bg-pine-overlay font-semibold text-pine-text'
                  : 'border-pine-highlight text-pine-subtle hover:bg-pine-overlay hover:text-pine-text'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      <p class="text-xs text-pine-subtle">
        Rendered by the same builders the daemon posts with, so a shape change shows up here first.
      </p>

      <div class="rounded-lg bg-[#313338] p-4 font-sans text-xs text-[#dbdee1] select-none">
        <div class="mb-2 flex items-center gap-2">
          <span class="text-[12px] text-[#949ba4]">15:31</span>
          {pingOwner && (
            <span class="rounded-sm bg-[#5865f2]/20 px-1 py-0.5 font-semibold text-[#c9cdfb]">
              @{ownerUserId.trim() || 'Otter'}
            </span>
          )}
        </div>

        <div
          class="w-full max-w-[520px] rounded-[4px] bg-[#2b2d31] px-4 py-3"
          style={{ borderLeft: `4px solid ${accent}` }}
        >
          {embed.url ? (
            <span
              title={embed.url}
              class="mb-1 block cursor-default text-sm font-bold text-[#00a8fc]"
            >
              {embed.title}
            </span>
          ) : (
            <div class="mb-1 text-sm font-bold text-white">{embed.title}</div>
          )}

          {embed.description && (
            <div class="text-[#dbdee1]">{renderDescription(embed.description)}</div>
          )}

          {fields.length > 0 && (
            <div class="mt-2 flex flex-wrap gap-3">
              {fields.map((field) => (
                <div
                  key={field.name}
                  class={field.inline === false ? 'min-w-0 basis-full' : 'min-w-0 flex-1'}
                >
                  <div class="text-[13px] font-semibold text-white">{field.name}</div>
                  <div class="text-[13px] text-[#dbdee1]">{renderDescription(field.value)}</div>
                </div>
              ))}
            </div>
          )}

          <div class="mt-3 flex items-center justify-between text-[12px] text-[#949ba4]">
            <span>{embed.footer?.text ?? ''}</span>
            <span>Today</span>
          </div>
        </div>
      </div>
    </div>
  );
};
