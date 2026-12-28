import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { route } from 'preact-router';
import {
  faCheck,
  faCopy,
  faExternalLinkAlt,
  faTriangleExclamation,
} from '@fortawesome/free-solid-svg-icons';
import type { SwarmTask, TrackedPrRecord } from '../../types';
import { modelSupportsEffort } from '../../../../src/shared/models.ts';
import { PR_POLICY_SHORT_LABELS } from '../../../../src/shared/policies.ts';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { resolveTaskTitle, UNTITLED_TASK_TITLE } from '../../../../src/shared/titles.ts';
import { getTask } from '../../api';
import { formatDateTime, formatDuration, useTimeFormat } from '../../utils/time';
import { Button } from '../Button';
import { Icon } from '../Icon';
import { isActiveTaskStatus, isLiveTaskStatus } from './badges';
import {
  githubIssueLabel,
  githubPrLabel,
  stripGhTitlePrefix,
  taskSourceIssue,
} from './executionRow';
import { taskDisplayBadgeClass, taskDisplayStatusLabel } from './statusLabels';
import { PrStatusBadge } from './PrStatusBadge';

const POLL_INTERVAL_MS = 3000;

const AUTOSCROLL_SLACK_PX = 24;

const OVERLAP_SEARCH_LIMIT = 4096;

const formatTokenCount = (value: number): string => value.toLocaleString();

const mergeOutput = (previous: string, next: string): string => {
  if (previous === '' || previous === next || !next.includes(previous)) return next;
  if (next.startsWith(previous)) return previous + next.slice(previous.length);
  const maxOverlap = Math.min(previous.length, next.length, OVERLAP_SEARCH_LIMIT);
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (previous.endsWith(next.slice(0, length))) return previous + next.slice(length);
  }
  return next;
};

interface DetailItemProps {
  label: string;
  span?: boolean;
  children: ComponentChildren;
}

const DetailItem = ({ label, span, children }: DetailItemProps) => (
  <div class={span ? 'sm:col-span-2' : undefined}>
    <span class="text-pine-subtle">{label}</span>
    <div class="mt-0.5 font-mono text-xs wrap-break-word text-pine-text">{children}</div>
  </div>
);

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'no_changes',
  'failed',
  'aborted',
]);

interface ExecutionInspectorProps {
  task: SwarmTask;
  trackedPr?: TrackedPrRecord;
  onAbort?: (taskId: string) => void;
  abortArmed?: boolean;
  onRetry?: (taskId: string) => void;
  onFollowUp?: (task: SwarmTask) => void;
  onDelete?: (taskId: string) => void;
  deleteArmed?: boolean;
  actionLoading?: boolean;
  noRunnerOnline?: boolean;
  renderOrigin: (task: SwarmTask) => ComponentChildren;
}

export const ExecutionInspectorContent = ({
  task,
  trackedPr,
  onAbort,
  abortArmed = false,
  onRetry,
  onFollowUp,
  onDelete,
  deleteArmed = false,
  actionLoading,
  noRunnerOnline,
  renderOrigin,
}: ExecutionInspectorProps) => {
  const [timeFormat] = useTimeFormat();
  const outputRef = useRef<HTMLPreElement>(null);
  const stickToBottom = useRef(true);
  const lastFingerprint = useRef<string | null>(null);
  const [live, setLive] = useState<SwarmTask>(task);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outputUnavailable, setOutputUnavailable] = useState(false);

  useEffect(() => {
    setLive((prev) => {
      if (prev.id !== task.id) return task;
      const prevAt = Date.parse(prev.updatedAt);
      const nextAt = Date.parse(task.updatedAt);
      if (Number.isFinite(prevAt) && Number.isFinite(nextAt) && prevAt > nextAt) return prev;
      // The list projection omits output; a refresh must not blank the hydrated log.
      return { ...prev, ...task, output: task.output ?? prev.output };
    });
  }, [task]);

  const polling = isActiveTaskStatus(live.status);
  const taskId = task.id;

  useEffect(() => {
    setOutputUnavailable(false);
    setError(null);
    if (task.output !== undefined) return;
    let cancelled = false;
    getTask(taskId)
      .then(({ task: fresh, fingerprint }) => {
        if (cancelled) return;
        lastFingerprint.current = fingerprint ?? null;
        setOutputUnavailable(false);
        setError(null);
        setLive((prev) => (prev.id === fresh.id ? { ...prev, ...fresh } : fresh));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error('[agylity] output hydration failed', err);
        setOutputUnavailable(true);
        setError(`Model output unavailable: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, task.output]);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    const poll = () => {
      if (document.hidden) return;
      getTask(taskId)
        .then(({ task: fresh, fingerprint }) => {
          if (cancelled) return;
          setOutputUnavailable(false);
          // Equal digests mean nothing rendered moved; skipping setLive skips the re-render and autoscroll pass.
          if (fingerprint !== undefined && fingerprint === lastFingerprint.current) {
            setError(null);
            return;
          }
          lastFingerprint.current = fingerprint ?? null;
          setLive((prev) => ({
            ...fresh,
            output:
              prev.output === fresh.output
                ? prev.output
                : mergeOutput(prev.output ?? '', fresh.output ?? ''),
          }));
          setError(null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          console.error('[agylity] live refresh failed', err);
          setError(`Live refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    };
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', poll);

    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [polling, taskId]);

  // Follow the tail while output streams, but never yank the view back once the user scrolls up.
  useEffect(() => {
    const el = outputRef.current;
    if (!el || !stickToBottom.current) return;
    el.scrollTop = el.scrollHeight;
  }, [live.output]);

  const liveStatus = isLiveTaskStatus(live.status);
  const canAbort = isActiveTaskStatus(live.status);
  const canRetry = TERMINAL_STATUSES.has(live.status);
  const canFollowUp =
    canRetry &&
    Boolean(live.branchName && live.branchName !== 'main' && live.branchName !== 'master');
  // resolveTaskTitle owns the prompt fallback, so the ID heading is only for a task with neither.
  const title = stripGhTitlePrefix(resolveTaskTitle(live.title, live.prompt));
  const heading =
    title === UNTITLED_TASK_TITLE
      ? live.taskNumber
        ? `Task #${live.taskNumber}`
        : 'Task details'
      : title;
  const sourceIssue = taskSourceIssue(live);

  return (
    <>
      <div class="flex items-start justify-between gap-3 border-b border-pine-highlight pb-3">
        <div class="min-w-0 flex-1">
          <h2
            id="execution-inspector-title"
            tabIndex={-1}
            data-drawer-focus
            class="text-base/snug font-bold wrap-break-word text-pine-text focus:outline-hidden"
          >
            {heading}
          </h2>
          <div class="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-xs text-pine-subtle">
            <span
              class={`rounded-sm border px-2 py-0.5 font-sans text-xs font-bold whitespace-nowrap uppercase ${taskDisplayBadgeClass(live)}`}
            >
              {taskDisplayStatusLabel(live)}
            </span>
            <span>
              #{live.taskNumber ?? 0} &bull; {live.repositoryName} &bull; {live.model}
              {modelSupportsEffort(live.model) ? ` (${live.effort})` : ''}
            </span>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {canAbort && onAbort && (
            <Button
              tone="danger"
              variant="soft"
              size="md"
              onClick={() => onAbort(live.id)}
              disabled={actionLoading}
            >
              {abortArmed ? 'Confirm abort' : 'Abort'}
            </Button>
          )}
          {canFollowUp && onFollowUp && (
            <Button
              tone="iris"
              variant="soft"
              size="md"
              onClick={() => onFollowUp(live)}
              disabled={actionLoading}
            >
              Follow up
            </Button>
          )}
          {canRetry && onRetry && (
            <Button
              tone="neutral"
              variant="soft"
              size="md"
              onClick={() => onRetry(live.id)}
              disabled={actionLoading}
            >
              Retry
            </Button>
          )}
          {!canAbort && onDelete && (
            <Button
              tone="danger"
              variant={deleteArmed ? 'solid' : 'soft'}
              size="md"
              onClick={() => onDelete(live.id)}
              disabled={actionLoading}
            >
              {deleteArmed ? 'Confirm delete' : 'Delete'}
            </Button>
          )}
        </div>
      </div>

      {live.status === 'queued' && noRunnerOnline && (
        <a
          href="/settings/runners"
          onClick={(e) => {
            e.preventDefault();
            void route('/settings/runners');
          }}
          class="mt-3 flex items-center gap-1.5 rounded-lg border border-pine-gold/40 bg-pine-gold/10 px-3 py-2 text-xs font-semibold text-pine-gold transition-colors hover:bg-pine-gold/20"
        >
          <Icon icon={faTriangleExclamation} class="size-3 shrink-0" />
          <span class="whitespace-nowrap">No active runner online</span>
        </a>
      )}

      {error && (
        <p
          role="alert"
          aria-live="assertive"
          class="mt-3 rounded-lg border border-pine-love/40 bg-pine-love/10 px-3 py-2 text-xs text-pine-love"
        >
          {error}
        </p>
      )}

      <div class="mt-4 flex flex-col gap-4 text-xs">
        {(live.totalTokens !== undefined ||
          live.thinkingTokens !== undefined ||
          live.numTurns !== undefined) && (
          <div>
            <h3 class="mb-1 text-xs font-semibold text-pine-subtle uppercase">Token Usage</h3>
            <div class="grid grid-cols-1 divide-y divide-pine-highlight/60 rounded-lg border border-pine-highlight bg-pine-overlay/30 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div class="flex flex-col items-center justify-center px-3 py-2.5 text-center">
                <span class="text-pine-subtle">Turns</span>
                <span class="mt-0.5 font-mono text-sm font-semibold text-pine-text tabular-nums">
                  {live.numTurns !== undefined ? live.numTurns : '\u2014'}
                </span>
              </div>
              <div class="flex flex-col items-center justify-center px-3 py-2.5 text-center">
                <span class="text-pine-subtle">Total Tokens</span>
                <span class="mt-0.5 font-mono text-sm font-semibold text-pine-text tabular-nums">
                  {live.totalTokens !== undefined ? formatTokenCount(live.totalTokens) : '\u2014'}
                </span>
              </div>
              <div class="flex flex-col items-center justify-center px-3 py-2.5 text-center">
                <span class="text-pine-subtle">Thinking Tokens</span>
                <span class="mt-0.5 font-mono text-sm font-semibold text-pine-text tabular-nums">
                  {live.thinkingTokens !== undefined
                    ? formatTokenCount(live.thinkingTokens)
                    : '\u2014'}
                </span>
              </div>
            </div>
          </div>
        )}

        <div>
          <h3 class="mb-1 text-xs font-semibold text-pine-subtle uppercase">Run Metadata</h3>
          <div class="grid grid-cols-1 gap-3 rounded-lg border border-pine-highlight bg-pine-overlay/30 p-3 sm:grid-cols-2">
            <DetailItem label="Initiated By">{renderOrigin(live)}</DetailItem>
            <DetailItem label="Created">
              {formatDateTime(live.createdAt, { timeFormat })}
            </DetailItem>
            <DetailItem label="Runner">{live.runnerId || '\u2014'}</DetailItem>
            <DetailItem label="Duration">{formatDuration(live.durationMs)}</DetailItem>
            <DetailItem label="Claimed">
              {formatDateTime(live.claimedAt, { timeFormat }) || '\u2014'}
            </DetailItem>
            <DetailItem label={liveStatus ? 'Last Heartbeat' : 'Completed'}>
              {formatDateTime(liveStatus ? live.heartbeatAt : live.completedAt, { timeFormat }) ||
                '\u2014'}
            </DetailItem>
            <DetailItem label="Branch" span>
              {live.branchName || '\u2014'}
            </DetailItem>
            {sourceIssue && (
              <DetailItem label="Source Issue">
                {sourceIssue.url && isHttpUrl(sourceIssue.url) ? (
                  <a
                    href={sourceIssue.url}
                    target="_blank"
                    rel="noreferrer"
                    class="inline-flex items-center gap-1 text-pine-iris hover:underline"
                  >
                    <span>{sourceIssue.label}</span>
                    <Icon icon={faExternalLinkAlt} class="size-2.5" />
                  </a>
                ) : (
                  <span>{sourceIssue.label}</span>
                )}
              </DetailItem>
            )}
            <DetailItem label="Pull Request">
              {live.prUrl ? (
                <span class="flex flex-wrap items-center gap-2">
                  <a
                    href={isHttpUrl(live.prUrl) ? live.prUrl : undefined}
                    target="_blank"
                    rel="noreferrer"
                    class="inline-flex items-center gap-1 text-pine-iris hover:underline"
                  >
                    <span>{githubPrLabel(live.prUrl)}</span>
                    <Icon icon={faExternalLinkAlt} class="size-2.5" />
                  </a>
                  {trackedPr && <PrStatusBadge pr={trackedPr} />}
                </span>
              ) : (
                <span class="text-pine-subtle">
                  {live.autoCreatePr === false ? 'Off' : '\u2014'}
                </span>
              )}
            </DetailItem>
            <DetailItem label="Filed Issues">
              {live.issueUrls && live.issueUrls.length > 0 ? (
                <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {live.issueUrls.map((url) => (
                    <a
                      key={url}
                      href={isHttpUrl(url) ? url : undefined}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Open issue ${githubIssueLabel(url)}`}
                      class="inline-flex items-center gap-1 text-pine-iris hover:underline"
                    >
                      <span>{githubIssueLabel(url)}</span>
                      <Icon icon={faExternalLinkAlt} class="size-2.5" />
                    </a>
                  ))}
                </span>
              ) : (
                <span class="text-pine-subtle">{'\u2014'}</span>
              )}
            </DetailItem>
            <DetailItem label="PR Policy">
              {live.prPolicy ? PR_POLICY_SHORT_LABELS[live.prPolicy] : 'Inherited'}
            </DetailItem>
          </div>
        </div>

        <div>
          <div class="mb-1 flex items-center justify-between">
            <h3 class="text-xs font-semibold text-pine-subtle uppercase">Prompt</h3>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(live.prompt).catch(() => {
                  // Clipboard access can be blocked; the copy just does not happen.
                });
                setCopiedPrompt(true);
                setTimeout(() => setCopiedPrompt(false), 2000);
              }}
              class="cursor-pointer rounded-sm bg-pine-overlay px-1.5 py-0.5 text-xs text-pine-subtle hover:text-pine-text"
            >
              <Icon icon={copiedPrompt ? faCheck : faCopy} class="mr-1 inline size-2.5" />
              {copiedPrompt ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div class="max-h-40 overflow-y-auto overscroll-contain rounded-lg border border-pine-highlight bg-pine-overlay p-3 font-mono wrap-break-word break-all whitespace-pre-wrap">
            {live.prompt}
          </div>
        </div>

        {live.error && (
          <div>
            <h4 class="mb-1 text-xs font-semibold text-pine-love uppercase">Failure Diagnostic</h4>
            <div class="max-h-36 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg border border-pine-love/40 bg-pine-love/15 p-3 font-mono text-xs wrap-break-word break-all whitespace-pre-wrap text-pine-love">
              {live.error}
            </div>
          </div>
        )}

        {(live.output || polling || outputUnavailable) && (
          <div>
            <div class="mb-1 flex items-center gap-2">
              <h3 class="text-xs font-semibold text-pine-subtle uppercase">Model Output Log</h3>
              {polling && (
                <span class="animate-pulse font-mono text-xs text-pine-gold normal-case">
                  streaming
                </span>
              )}
            </div>
            <pre
              ref={outputRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottom.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight <= AUTOSCROLL_SLACK_PX;
              }}
              class="m-0 max-h-48 overflow-y-auto overscroll-contain rounded-lg border border-pine-highlight bg-pine-base p-3 font-mono text-xs wrap-break-word break-all whitespace-pre-wrap text-pine-foam"
            >
              {live.output ||
                (outputUnavailable
                  ? 'Model output could not be loaded for this run.'
                  : 'Waiting for the first heartbeat…')}
            </pre>
          </div>
        )}
      </div>
    </>
  );
};
