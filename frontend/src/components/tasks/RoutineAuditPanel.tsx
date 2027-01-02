import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  faChevronRight,
  faClipboardCheck,
  faTimes,
  faTrash,
} from '@fortawesome/free-solid-svg-icons';
import type {
  ReasoningEffort,
  RoutineAuditAction,
  RoutineAuditFinding,
  RoutineAuditResponse,
  RoutineTaskRecord,
} from '../../types';
import {
  applyRoutineAuditAction,
  deleteRoutineAudit,
  getRoutineAudit,
  getRoutines,
  runRoutineAudit,
} from '../../api';
import { useModelCatalog } from '../../state/modelCatalogStore';
import { pushErrorToast, pushSuccessToast } from '../../state/toastStore';
import { toneBadgeClass } from '../../utils/status';
import { formatDateTime, formatDuration, formatRelativeTime } from '../../utils/time';
import { Button } from '../Button';
import { Card } from '../Card';
import { ConfirmDialog } from '../ConfirmDialog';
import { Icon } from '../Icon';
import { ModalDialog } from '../ModalDialog';
import { TableHeadRow, TableShell, TH } from '../TableShell';
import { STATUS_PILL_CLASS } from './badges';
import { fieldClass } from './composer/composerFields';
import { EFFORT_OPTIONS, MODEL_OPTIONS, resolveModelEffort } from '../../config/fields';

const ACTION_TOAST_TITLE: Record<RoutineAuditAction['type'], string> = {
  update_routine: 'Routine updated',
  disable_routine: 'Routine disabled',
  merge_routines: 'Routines merged',
};

const formatPercent = (value: number): string =>
  Number.isFinite(value) ? `${Number.isInteger(value) ? value : value.toFixed(1)}%` : '-';

const formatDurationValue = (ms: number): string =>
  ms > 0 && Number.isFinite(ms) ? formatDuration(ms) : '-';

const formatTokens = (tokens: number): string =>
  tokens > 0 && Number.isFinite(tokens) ? Math.round(tokens).toLocaleString() : '-';

export const RoutineAuditPanel = () => {
  const catalog = useModelCatalog();
  const [routines, setRoutines] = useState<RoutineTaskRecord[]>([]);
  const [data, setData] = useState<RoutineAuditResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem('agylity:routineAuditModel');
    } catch {
      return null;
    }
  });
  const [effort, setEffort] = useState<ReasoningEffort | null>(() => {
    try {
      return window.localStorage.getItem('agylity:routineAuditEffort') as ReasoningEffort | null;
    } catch {
      return null;
    }
  });
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [dismissFinding, setDismissFinding] = useState<RoutineAuditFinding | null>(null);
  const [inspectedFinding, setInspectedFinding] = useState<RoutineAuditFinding | null>(null);
  const [applyErrors, setApplyErrors] = useState<Record<string, string>>({});

  const isBusy = running || clearing || (data?.inFlight ?? false);

  const loadRoutines = useCallback(async () => {
    try {
      setRoutines(await getRoutines());
    } catch {
      // Audit fetch error surface covers connectivity failures.
    }
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void loadRoutines();
    void getRoutineAudit()
      .then((next) => {
        if (!active) return;
        setData(next);
        setLoadError(null);
      })
      .catch((err) => {
        if (!active) return;
        const message = err instanceof Error ? err.message : String(err);
        setLoadError(message);
        pushErrorToast('Could not load routine audit', message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadRoutines]);

  // If an audit was already running when this view mounted (or after a tab switch), poll until it settles.
  useEffect(() => {
    if (!data?.inFlight || running) return;
    let active = true;
    const timer = window.setInterval(() => {
      void getRoutineAudit()
        .then((next) => {
          if (!active) return;
          setData(next);
          setLoadError(null);
        })
        .catch(() => {});
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [data?.inFlight, running]);

  const refreshAudit = async (): Promise<void> => {
    const next = await getRoutineAudit();
    setData(next);
    setLoadError(null);
  };

  const modelChoices =
    catalog.models.length > 0
      ? catalog.models.map((entry) => ({ value: entry.id, label: entry.label }))
      : MODEL_OPTIONS;
  const selectedModel =
    model ?? data?.report?.model ?? catalog.defaultModel ?? MODEL_OPTIONS[0]?.value ?? '';
  const preferredEffort =
    effort ?? data?.report?.effort ?? (catalog.defaultEffort as ReasoningEffort | null);
  const effortResolution = resolveModelEffort(catalog.models, selectedModel, preferredEffort);
  const supportedEfforts = effortResolution.supported;
  const selectedEffort = effortResolution.defaultEffort;
  const effortChoices = EFFORT_OPTIONS.filter((option) => supportedEfforts.includes(option.value));

  const modelLabel = (id: string): string =>
    catalog.models.find((entry) => entry.id === id)?.label ??
    MODEL_OPTIONS.find((option) => option.value === id)?.label ??
    id;

  const routineTitle = (id: string): string =>
    routines.find((routine) => routine.id === id)?.title ||
    data?.stats.routines.find((routine) => routine.routineId === id)?.title ||
    id;

  const handleRun = async () => {
    if (isBusy || loading) return;
    setRunning(true);
    setRunError(null);
    try {
      const payload =
        supportedEfforts.length > 0
          ? { model: selectedModel, effort: selectedEffort }
          : { model: selectedModel };
      const next = await runRoutineAudit(payload);
      setData(next);
      setLoadError(null);
      const findings = next.report?.findings.length;
      pushSuccessToast(
        'Routine audit complete',
        findings === undefined ? undefined : `${findings} finding${findings === 1 ? '' : 's'}.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRunError(message);
      pushErrorToast('Routine audit failed', message);
    } finally {
      setRunning(false);
    }
  };

  const handleClear = async () => {
    if (isBusy || !data?.report) return;
    setClearing(true);
    try {
      const next = await deleteRoutineAudit();
      setData(next);
      setLoadError(null);
      setConfirmClear(false);
      pushSuccessToast('Audit report cleared');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      pushErrorToast('Could not clear audit report', message);
    } finally {
      setClearing(false);
    }
  };

  const handleDismissFinding = async (finding: RoutineAuditFinding) => {
    if (isBusy) return;
    setClearing(true);
    try {
      const next = await deleteRoutineAudit(finding.id);
      setData(next);
      setLoadError(null);
      setDismissFinding(null);
      setInspectedFinding((current) => (current?.id === finding.id ? null : current));
      pushSuccessToast('Finding dismissed');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      pushErrorToast('Could not dismiss finding', message);
    } finally {
      setClearing(false);
    }
  };

  const handleApply = async (finding: RoutineAuditFinding) => {
    const action = finding.action;
    if (!action || applyingId !== null) return;
    setApplyingId(finding.id);
    setApplyErrors((prev) => {
      if (!(finding.id in prev)) return prev;
      const next = { ...prev };
      delete next[finding.id];
      return next;
    });
    try {
      const result = await applyRoutineAuditAction(action, finding.id);
      if (!result.success) {
        throw new Error('The routine action was not applied.');
      }
      setInspectedFinding((current) => (current?.id === finding.id ? null : current));
      const titles = result.updated.map((routine) => routine.title).filter(Boolean);
      pushSuccessToast(
        ACTION_TOAST_TITLE[action.type],
        titles.length > 0 ? titles.join(', ') : undefined
      );
      void loadRoutines();
      try {
        await refreshAudit();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLoadError(message);
        pushErrorToast('Could not refresh routine audit', message);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setApplyErrors((prev) => ({ ...prev, [finding.id]: message }));
      pushErrorToast('Could not apply routine audit action', message);
    } finally {
      setApplyingId(null);
    }
  };

  return (
    <section aria-labelledby="routine-audit-heading" class="flex flex-col gap-6">
      <Card class="flex flex-col gap-3 p-6">
        <div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div class="flex min-w-0 flex-col gap-1">
            <div class="flex flex-wrap items-center gap-2">
              <Icon icon={faClipboardCheck} class="size-4.5 text-pine-iris" />
              <h2 id="routine-audit-heading" class="text-lg font-semibold text-pine-text">
                Routine Audit
              </h2>
              {data?.stale && (
                <span class={`${STATUS_PILL_CLASS} ${toneBadgeClass('busy')}`}>Stale</span>
              )}
            </div>
            <p class="text-xs text-pine-subtle">
              Runs an on-demand LLM audit on your routine history; uses quota from the selected
              model.
            </p>
          </div>

          <div class="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
            <select
              aria-label="Audit model"
              value={selectedModel}
              disabled={isBusy}
              onChange={(event) => {
                const nextModel = (event.target as HTMLSelectElement).value;
                setModel(nextModel);
                setEffort(null);
                try {
                  window.localStorage.setItem('agylity:routineAuditModel', nextModel);
                  window.localStorage.removeItem('agylity:routineAuditEffort');
                } catch {}
              }}
              class={`cursor-pointer sm:w-52 ${fieldClass} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {modelChoices.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Audit reasoning effort"
              value={effortChoices.length > 0 ? selectedEffort : ''}
              disabled={isBusy || effortChoices.length === 0}
              onChange={(event) => {
                const nextEffort = (event.target as HTMLSelectElement).value as ReasoningEffort;
                setEffort(nextEffort);
                try {
                  window.localStorage.setItem('agylity:routineAuditEffort', nextEffort);
                } catch {}
              }}
              class={`cursor-pointer sm:w-32 ${fieldClass} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {effortChoices.length > 0 ? (
                effortChoices.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))
              ) : (
                <option value="">No effort</option>
              )}
            </select>
            <Button
              tone="iris"
              variant="solid"
              size="md"
              onClick={() => void handleRun()}
              disabled={isBusy || loading}
            >
              {isBusy ? 'Running...' : 'Run Audit'}
            </Button>
          </div>
        </div>

        {runError && <p class="text-xs wrap-break-word text-pine-love">{runError}</p>}
        {loadError && data && <p class="text-xs wrap-break-word text-pine-love">{loadError}</p>}
      </Card>

      <div class="flex flex-col gap-2">
        <h3 class="text-xs font-semibold tracking-wide text-pine-subtle uppercase">
          Run statistics
        </h3>

        {loading && !data ? (
          <Card as="p" class="p-4 text-xs text-pine-subtle">
            Loading routine audit...
          </Card>
        ) : !data ? (
          <Card as="p" class="p-6 text-center text-xs text-pine-subtle">
            {loadError ? `Could not load routine audit: ${loadError}` : 'No routine audit data.'}
          </Card>
        ) : data.stats.routines.length === 0 ? (
          <Card as="p" class="p-4 text-center text-xs text-pine-subtle">
            No routine run statistics yet.
          </Card>
        ) : (
          <TableShell>
            <table class="w-full border-collapse text-left text-xs">
              <thead>
                <TableHeadRow>
                  <TH>Routine</TH>
                  <TH>Status</TH>
                  <TH class="text-right">Runs</TH>
                  <TH class="text-right">No-op</TH>
                  <TH class="text-right">Fail</TH>
                  <TH class="text-right">PRs</TH>
                  <TH class="text-right">Merged</TH>
                  <TH class="text-right">Closed</TH>
                  <TH class="text-right">Avg time</TH>
                  <TH class="text-right">Avg tokens</TH>
                </TableHeadRow>
              </thead>
              <tbody>
                {data.stats.routines.map((row) => (
                  <tr
                    key={row.routineId}
                    class="border-b border-pine-highlight/50 last:border-0 hover:bg-pine-overlay/40"
                  >
                    <td class="min-w-44 px-3 py-2.5 align-middle">
                      <p class="text-xs font-semibold wrap-break-word text-pine-text">
                        {row.title || row.routineId}
                      </p>
                    </td>
                    <td class="px-3 py-2.5 align-middle">
                      <span
                        class={`${STATUS_PILL_CLASS} ${
                          row.enabled ? toneBadgeClass('good') : toneBadgeClass('neutral')
                        }`}
                      >
                        {row.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {row.runs}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {formatPercent(row.noOpPercent)}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {formatPercent(row.failPercent)}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {row.prsOpened}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {row.prsMerged}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {row.prsClosed}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {formatDurationValue(row.avgDurationMs)}
                    </td>
                    <td class="px-3 py-2.5 text-right align-middle font-mono whitespace-nowrap text-pine-text tabular-nums">
                      {formatTokens(row.avgTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
      </div>

      {data?.report && (
        <Card as="section" class="p-6">
          <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-col gap-0.5">
              <h3 class="text-lg font-semibold text-pine-text">
                Audit Report ({data.report.findings.length})
              </h3>
              <span
                class="text-xs text-pine-subtle"
                title={formatDateTime(data.report.generatedAt)}
              >
                {formatRelativeTime(data.report.generatedAt)} &middot;{' '}
                {modelLabel(data.report.model)}
                {data.report.effort ? ` (${data.report.effort})` : ''}
              </span>
            </div>
            <Button
              tone="danger"
              variant="soft"
              size="sm"
              icon={faTrash}
              onClick={() => setConfirmClear(true)}
              disabled={isBusy}
            >
              Clear
            </Button>
          </div>

          <div class="divide-y divide-pine-highlight/40 border-t border-pine-highlight/40">
            <div class="-mx-6 flex flex-col gap-1.5 px-6 py-4">
              <div class="flex items-center gap-2">
                <span class={`${STATUS_PILL_CLASS} ${toneBadgeClass('issue')}`}>Summary</span>
              </div>
              <p class="text-sm/relaxed wrap-break-word text-pine-text">{data.report.summary}</p>
            </div>

            {data.report.findings.length === 0 ? (
              <p class="pt-4 text-xs text-pine-subtle">No findings in this report.</p>
            ) : (
              data.report.findings.map((finding) => {
                const applyError = applyErrors[finding.id];
                const applying = applyingId === finding.id;
                return (
                  <article
                    key={finding.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setInspectedFinding(finding)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setInspectedFinding(finding);
                      }
                    }}
                    class="-mx-6 flex cursor-pointer flex-col gap-3 px-6 py-4 transition-colors last:pb-0 hover:bg-pine-overlay/40 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class={`${STATUS_PILL_CLASS} ${toneBadgeClass('neutral')}`}>
                          {finding.category}
                        </span>
                        <h4 class="text-sm font-semibold wrap-break-word text-pine-text">
                          {finding.title}
                        </h4>
                      </div>
                      <p class="line-clamp-2 text-xs/relaxed wrap-break-word text-pine-subtle">
                        {finding.detail}
                      </p>
                      {finding.routineIds.length > 0 && (
                        <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {finding.routineIds.map((id) => (
                            <span
                              key={id}
                              class="inline-flex shrink-0 items-center rounded-sm border border-pine-highlight/70 bg-pine-overlay/50 px-1.5 py-0.5 text-[11px] whitespace-nowrap text-pine-text"
                            >
                              {routineTitle(id)}
                            </span>
                          ))}
                        </div>
                      )}
                      {applyError && (
                        <p class="text-xs wrap-break-word text-pine-love">{applyError}</p>
                      )}
                    </div>

                    <div class="flex shrink-0 items-center gap-2">
                      {finding.action && (
                        <Button
                          tone="iris"
                          variant="soft"
                          size="sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleApply(finding);
                          }}
                          disabled={applyingId !== null || isBusy}
                        >
                          {applying ? 'Applying...' : 'Apply fix'}
                        </Button>
                      )}
                      <Button
                        tone="danger"
                        variant="soft"
                        size="icon-sm"
                        icon={faTrash}
                        onClick={(event) => {
                          event.stopPropagation();
                          setDismissFinding(finding);
                        }}
                        disabled={applyingId !== null || isBusy}
                        title="Dismiss finding"
                        aria-label={`Dismiss ${finding.title}`}
                      />
                      {!finding.action && (
                        <Icon icon={faChevronRight} class="size-3.5 text-pine-muted" />
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </Card>
      )}

      <ConfirmDialog
        isOpen={confirmClear}
        title="Clear audit report?"
        description="Removes the saved routine audit findings. Per-routine run statistics are unaffected."
        confirmLabel={clearing ? 'Clearing...' : 'Clear report'}
        busy={clearing}
        onConfirm={() => void handleClear()}
        onCancel={() => setConfirmClear(false)}
      />

      <ConfirmDialog
        isOpen={dismissFinding !== null}
        title="Dismiss finding?"
        description={
          dismissFinding ? (
            <>
              Remove <span class="font-medium text-pine-text">{dismissFinding.title}</span> from
              this audit report without changing any routine.
            </>
          ) : null
        }
        confirmLabel={clearing ? 'Dismissing...' : 'Dismiss'}
        busy={clearing}
        onConfirm={() => {
          if (dismissFinding) void handleDismissFinding(dismissFinding);
        }}
        onCancel={() => setDismissFinding(null)}
      />

      <ModalDialog
        isOpen={inspectedFinding !== null}
        onClose={() => setInspectedFinding(null)}
        ariaLabel="Routine audit finding details"
        class="m-auto w-[calc(100%-2rem)] max-w-2xl p-0"
      >
        {inspectedFinding && (
          <div class="flex flex-col gap-4 p-5 sm:p-6">
            <div class="flex items-start justify-between gap-3 border-b border-pine-highlight/60 pb-3">
              <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class={`${STATUS_PILL_CLASS} ${toneBadgeClass('neutral')}`}>
                    {inspectedFinding.category}
                  </span>
                </div>
                <h3 class="text-base font-semibold wrap-break-word text-pine-text">
                  {inspectedFinding.title}
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close finding details"
                onClick={() => setInspectedFinding(null)}
                class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay text-pine-subtle transition-colors hover:text-pine-text"
              >
                <Icon icon={faTimes} class="size-3.5" />
              </button>
            </div>

            <p class="text-xs/relaxed wrap-break-word text-pine-text">{inspectedFinding.detail}</p>

            {inspectedFinding.routineIds.length > 0 && (
              <div class="flex flex-wrap items-center gap-1.5">
                {inspectedFinding.routineIds.map((id) => (
                  <span
                    key={id}
                    class="inline-flex shrink-0 items-center rounded-sm border border-pine-highlight/70 bg-pine-overlay/50 px-1.5 py-0.5 text-[11px] whitespace-nowrap text-pine-text"
                  >
                    {routineTitle(id)}
                  </span>
                ))}
              </div>
            )}

            {inspectedFinding.evidence && (
              <div class="overflow-hidden rounded-lg border border-pine-highlight bg-pine-base">
                <div class="border-b border-pine-highlight/70 bg-pine-overlay/60 px-3 py-1.5 font-mono text-[11px] font-semibold text-pine-subtle">
                  Evidence
                </div>
                <pre class="overflow-x-auto px-3.5 py-2.5 font-mono text-xs/relaxed wrap-break-word whitespace-pre-wrap text-pine-subtle">
                  {inspectedFinding.evidence}
                </pre>
              </div>
            )}

            {inspectedFinding.action && (
              <div class="overflow-hidden rounded-lg border border-pine-highlight bg-pine-base">
                <div class="border-b border-pine-highlight/70 bg-pine-overlay/60 px-3 py-1.5 font-mono text-[11px] font-semibold text-pine-subtle">
                  Proposed fix ({inspectedFinding.action.type})
                </div>
                <pre class="overflow-x-auto px-3.5 py-2.5 font-mono text-xs/relaxed whitespace-pre text-pine-text">
                  <code>{JSON.stringify(inspectedFinding.action, null, 2)}</code>
                </pre>
              </div>
            )}

            <div class="flex items-center justify-end gap-2 pt-1">
              <Button
                tone="neutral"
                variant="soft"
                size="sm"
                onClick={() => setInspectedFinding(null)}
              >
                Close
              </Button>
              {inspectedFinding.action && (
                <Button
                  tone="iris"
                  variant="solid"
                  size="sm"
                  disabled={applyingId !== null || isBusy}
                  onClick={() => {
                    const target = inspectedFinding;
                    setInspectedFinding(null);
                    void handleApply(target);
                  }}
                >
                  {applyingId === inspectedFinding.id ? 'Applying...' : 'Apply fix'}
                </Button>
              )}
            </div>
          </div>
        )}
      </ModalDialog>
    </section>
  );
};
