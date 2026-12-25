import {
  faAnglesDown,
  faArrowDown,
  faCheck,
  faCopy,
  faDownload,
  faPause,
  faPlay,
} from '@fortawesome/free-solid-svg-icons';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LogEntry, LogLevel } from '../types';
import { getLogs } from '../api';
import { Icon } from '../components/Icon';
import { formatTime, useTimeFormat, type TimeFormat } from '../utils/time';

const MAX_LINES = 1000;

const formatLogTimestamp = (ts: number | string, timeFormat: TimeFormat): string => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${formatTime(d, { includeSeconds: true, timeFormat })}`;
};

const LEVEL_STYLE: Record<LogLevel, string> = {
  debug: 'text-pine-subtle',
  info: 'text-pine-foam',
  warn: 'text-pine-gold',
  error: 'text-pine-love',
};

export const LogsView = () => {
  const [timeFormat] = useTimeFormat();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState(false);
  const [autoscroll, setAutoscroll] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const [copied, setCopied] = useState(false);
  const lastId = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const rearmAutoscroll = useRef(false);

  useEffect(() => {
    if (paused) return;
    let cancelled = false;

    const poll = () => {
      if (document.hidden) return;
      getLogs(lastId.current, 'debug')
        .then((data) => {
          if (cancelled) return;
          setFetchError(null);
          setEnabled(data.enabled);
          if (data.latestId !== undefined && data.latestId < lastId.current) {
            lastId.current = 0;
            setEntries(data.entries.slice(-MAX_LINES));
            if (data.entries.length > 0) {
              lastId.current = data.entries[data.entries.length - 1].id;
            }
            return;
          }
          if (data.entries.length > 0) {
            lastId.current = data.entries[data.entries.length - 1].id;
            setEntries((prev) => {
              const existingIds = new Set(prev.map((e) => e.id));
              const newEntries = data.entries.filter((e) => !existingIds.has(e.id));
              return [...prev, ...newEntries].slice(-MAX_LINES);
            });
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setFetchError(err instanceof Error ? err.message : 'Backend unreachable');
        });
    };

    poll();
    const timer = setInterval(poll, 2000);
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [paused, retryTick]);

  const q = query.trim().toLowerCase();

  const visible = useMemo(() => {
    return entries.filter((e) => !q || e.message.toLowerCase().includes(q));
  }, [entries, q]);

  // entries caps at MAX_LINES, so entries.length stops changing; latest visible id still changes
  // when new lines replace old ones, and non-matching lines under a filter do not trigger a scroll.
  const latestVisible = visible[visible.length - 1];

  useEffect(() => {
    if (!autoscroll || !scroller.current) return;
    scroller.current.scrollTop = scroller.current.scrollHeight;
    setAtBottom(true);
  }, [latestVisible?.id, visible.length, autoscroll]);

  const jumpToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    rearmAutoscroll.current = true;
    const start = el.scrollTop;
    const distance = el.scrollHeight - el.clientHeight - start;
    if (distance <= 0) {
      handleScrollerScroll();
      return;
    }
    const durationMs = 220;
    const startedAt = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startedAt) / durationMs);
      const eased = 1 - (1 - t) ** 3;
      el.scrollTop = start + distance * eased;
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  const handleScrollerScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
    setAtBottom(nearBottom);
    if (nearBottom && rearmAutoscroll.current) {
      rearmAutoscroll.current = false;
      setAutoscroll(true);
    } else if (!nearBottom && autoscroll) {
      setAutoscroll(false);
    }
  };

  const handleCopyLogs = async () => {
    if (visible.length === 0) return;
    const formatted = visible
      .map(
        (e) => `[${new Date(e.ts).toISOString()}] [${e.level.toUpperCase().padEnd(5)}] ${e.message}`
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(formatted);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleDownloadLogs = () => {
    if (visible.length === 0) return;
    const formatted = visible
      .map(
        (e) => `[${new Date(e.ts).toISOString()}] [${e.level.toUpperCase().padEnd(5)}] ${e.message}`
      )
      .join('\n');
    const blob = new Blob([formatted], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agylity-${new Date().toISOString().slice(0, 10)}.log`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-4">
      <div class="relative flex max-h-[calc(100dvh-9.5rem)] min-h-96 flex-1 flex-col overflow-hidden rounded-xl border border-pine-highlight md:max-h-none">
        <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-pine-highlight bg-pine-surface px-3 py-2">
          <input
            type="search"
            aria-label="Filter log lines"
            autoComplete="off"
            data-1p-ignore="true"
            data-lpignore="true"
            class="min-w-40 flex-1 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-sm text-pine-text placeholder-pine-subtle outline-none focus:border-pine-iris"
            placeholder="Filter log lines..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium text-pine-text transition-colors hover:bg-pine-highlight"
              onClick={() => setPaused(!paused)}
            >
              <Icon icon={paused ? faPlay : faPause} class="size-3 text-pine-iris" />
              <span>{paused ? 'Resume' : 'Pause'}</span>
            </button>

            <button
              type="button"
              aria-pressed={autoscroll}
              class={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                autoscroll
                  ? 'border-pine-iris/50 bg-pine-iris/10 text-pine-text'
                  : 'border-pine-highlight bg-pine-overlay text-pine-subtle hover:bg-pine-highlight hover:text-pine-text'
              }`}
              onClick={() => setAutoscroll((current) => !current)}
              title="Automatically follow new log lines"
            >
              <Icon
                icon={faAnglesDown}
                class={`size-3 ${autoscroll ? 'text-pine-iris' : 'text-pine-muted'}`}
              />
              <span>Autoscroll</span>
            </button>

            <button
              type="button"
              class="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium text-pine-text transition-colors hover:bg-pine-highlight disabled:cursor-not-allowed disabled:opacity-50"
              onClick={handleCopyLogs}
              disabled={visible.length === 0}
              title="Copy visible log lines to clipboard"
            >
              <Icon icon={copied ? faCheck : faCopy} class="size-3 text-pine-foam" />
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>

            <button
              type="button"
              class="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium text-pine-text transition-colors hover:bg-pine-highlight disabled:cursor-not-allowed disabled:opacity-50"
              onClick={handleDownloadLogs}
              disabled={visible.length === 0}
              title="Download visible logs as .log file"
            >
              <Icon icon={faDownload} class="size-3 text-pine-iris" />
              <span>Export</span>
            </button>

            <button
              type="button"
              class="min-h-9 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium whitespace-nowrap text-pine-subtle transition-colors hover:bg-pine-highlight hover:text-pine-text"
              onClick={() => setEntries([])}
            >
              Clear view
            </button>
          </div>

          <span class="font-mono text-xs whitespace-nowrap text-pine-subtle">
            {visible.length} lines
          </span>
        </div>

        <div
          ref={scroller}
          onScroll={handleScrollerScroll}
          class="min-h-0 flex-1 overflow-y-auto bg-pine-sunken p-4 font-mono text-xs/relaxed"
        >
          {!enabled ? (
            <p class="text-pine-subtle">
              Log capture isn't active in this process. It starts with the daemon entrypoint (
              <code>npm start</code>).
            </p>
          ) : fetchError && entries.length === 0 ? (
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-pine-love/40 bg-pine-love/10 px-3 py-2 text-xs text-pine-love">
              <span>Could not load logs: {fetchError}</span>
              <button
                type="button"
                onClick={() => setRetryTick((tick) => tick + 1)}
                class="cursor-pointer rounded-md border border-pine-love/40 bg-pine-love/20 px-2.5 py-0.5 text-[11px] font-semibold text-pine-love hover:bg-pine-love hover:text-pine-base"
              >
                Retry
              </button>
            </div>
          ) : visible.length === 0 ? (
            <p class="text-pine-subtle">
              {q ? 'No log lines match current filters.' : 'No log lines yet.'}
            </p>
          ) : (
            visible.map((e) => (
              <div
                key={`${e.id}-${e.ts}`}
                class="flex flex-col gap-0.5 py-0.5 hover:bg-pine-overlay/30 sm:flex-row sm:gap-3 sm:py-0"
              >
                <span class="flex shrink-0 items-center gap-2">
                  <span class="font-mono text-xs text-pine-subtle">
                    {formatLogTimestamp(e.ts, timeFormat)}
                  </span>
                  <span class={`font-bold uppercase ${LEVEL_STYLE[e.level]}`}>{e.level}</span>
                </span>
                <span class="min-w-0 wrap-break-word whitespace-pre-wrap text-pine-text">
                  {e.message}
                </span>
              </div>
            ))
          )}
        </div>

        {!atBottom && visible.length > 0 && (
          <button
            type="button"
            onClick={jumpToBottom}
            title="Scroll to bottom"
            aria-label="Scroll to bottom"
            class="absolute right-6 bottom-5 z-10 inline-flex size-9 cursor-pointer items-center justify-center rounded-full border border-pine-iris/50 bg-pine-surface text-pine-iris shadow-lg transition-colors hover:bg-pine-iris hover:text-pine-base"
          >
            <Icon icon={faArrowDown} class="size-3.5" />
          </button>
        )}
      </div>

      <p class="text-xs text-pine-subtle">
        Last {MAX_LINES} lines are kept in memory only and cleared on restart. Tokens and secrets
        are redacted server-side.
      </p>
    </div>
  );
};
