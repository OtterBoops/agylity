import { useEffect, useState } from 'preact/hooks';
import type {
  ReasoningEffort,
  RoutineAuditAction,
  RoutineAuditFinding,
  RoutineAuditResponse,
  RoutineAuditSeverity,
  RoutineTaskRecord,
} from '../../types';
import { applyRoutineAuditAction, getRoutineAudit, runRoutineAudit } from '../../api';
import { useModelCatalog } from '../../state/modelCatalogStore';
import { pushErrorToast, pushSuccessToast } from '../../state/toastStore';
import { toneBadgeClass } from '../../utils/status';
import { formatDateTime, formatDuration, formatRelativeTime } from '../../utils/time';
import { Card } from '../Card';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { TableHeadRow, TableShell, TH } from '../TableShell';
import { STATUS_PILL_CLASS } from './badges';
import { fieldClass, labelClass } from './composer/composerFields';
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

const severityBadgeClass = (severity: RoutineAuditSeverity): string =>
  severity === 'critical'
    ? toneBadgeClass('bad')
    : severity === 'warning'
      ? toneBadgeClass('busy')
      : toneBadgeClass('neutral');

interface RoutineAuditDrawerProps {
  routines: RoutineTaskRecord[];
  onClose: () => void;
  onRoutinesChanged?: () => void;
}

export const RoutineAuditDrawer = ({
  routines,
  onClose,
  onRoutinesChanged,
}: RoutineAuditDrawerProps) => {
  const catalog = useModelCatalog();
  const [data, setData] = useState<RoutineAuditResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<ReasoningEffort | null>(null);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [applyErrors, setApplyErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    setLoading(true);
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
  }, []);

  const refreshAudit = async (): Promise<void> => {
    const next = await getRoutineAudit();
    setData(next);
    setLoadError(null);
  };

  const modelChoices =
    catalog.models.length > 0
      ? catalog.models.map((entry) => ({ value: entry.id, label: entry.label }))
      : MODEL_OPTIONS;
  const selectedModel = model ?? catalog.defaultModel ?? MODEL_OPTIONS[0]?.value ?? '';
  const preferredEffort = effort ?? (catalog.defaultEffort as ReasoningEffort | null);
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
    if (running || loading || data?.inFlight) return;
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
      const result = await applyRoutineAuditAction(action);
      if (!result.success) {
        throw new Error('The routine action was not applied.');
      }
      const titles = result.updated.map((routine) => routine.title).filter(Boolean);
      pushSuccessToast(
        ACTION_TOAST_TITLE[action.type],
        titles.length > 0 ? titles.join(', ') : undefined
      );
      onRoutinesChanged?.();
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
    <SlideOverDrawer
      token="routine-audit"
      label="Routine Audit"
      width="inspector"
      onClosed={onClose}
    >
      <section aria-labelledby="routine-audit-stats-heading" class="flex flex-col gap-2">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3
            id="routine-audit-stats-heading"
            class="text-xs font-semibold tracking-wide text-pine-subtle uppercase"
          >
            Run statistics
          </h3>
          {data && (
            <span
              class="font-mono text-[11px] whitespace-nowrap text-pine-muted"
              title={formatDateTime(data.stats.generatedAt)}
            >
              {formatRelativeTime(data.stats.generatedAt)}
            </span>
          )}
        </div>

        {loading && !data ? (
          <p class="text-xs text-pine-subtle">Loading routine audit...</p>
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
                  <TH>Enabled</TH>
                  <TH>Runs</TH>
                  <TH>No-op %</TH>
                  <TH>Fail %</TH>
                  <TH>PRs opened</TH>
                  <TH>PRs merged</TH>
                  <TH>PRs closed</TH>
                  <TH>Avg duration</TH>
                  <TH>Avg tokens</TH>
                </TableHeadRow>
              </thead>
              <tbody>
                {data.stats.routines.map((row) => (
                  <tr
                    key={row.routineId}
                    class="border-b border-pine-highlight/50 last:border-0 hover:bg-pine-overlay/40"
                  >
                    <td class="min-w-40 px-2.5 py-2 align-top">
                      <p class="text-xs font-semibold wrap-break-word text-pine-text">
                        {row.title || row.routineId}
                      </p>
                    </td>
                    <td class="px-2.5 py-2 align-top">
                      <span
                        class={`${STATUS_PILL_CLASS} ${
                          row.enabled ? toneBadgeClass('good') : toneBadgeClass('neutral')
                        }`}
                      >
                        {row.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {row.runs}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {formatPercent(row.noOpPercent)}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {formatPercent(row.failPercent)}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {row.prsOpened}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {row.prsMerged}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {row.prsClosed}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {formatDurationValue(row.avgDurationMs)}
                    </td>
                    <td class="px-2.5 py-2 align-top font-mono whitespace-nowrap text-pine-text">
                      {formatTokens(row.avgTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}

        {data && data.stats.repoOverlap.length > 0 && (
          <div class="flex flex-col gap-1.5">
            <h4 class="text-xs font-semibold tracking-wide text-pine-subtle uppercase">
              Shared repositories
            </h4>
            <Card class="divide-y divide-pine-highlight/40">
              {data.stats.repoOverlap.map((overlap) => (
                <div key={overlap.repositoryId} class="flex flex-col gap-1.5 px-3 py-2">
                  <span class="font-mono text-xs font-semibold break-all text-pine-text">
                    {overlap.repositoryId}
                  </span>
                  <div class="flex flex-wrap gap-1.5">
                    {overlap.routineIds.map((id) => (
                      <span
                        key={id}
                        class="inline-flex shrink-0 items-center rounded-sm border border-pine-highlight bg-pine-overlay/60 px-1.5 py-0.5 text-[11px] whitespace-nowrap text-pine-subtle"
                      >
                        {routineTitle(id)}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </Card>
          </div>
        )}
      </section>

      {loadError && data && <p class="text-xs wrap-break-word text-pine-love">{loadError}</p>}

      <section aria-label="Run routine audit" class="flex flex-col gap-2">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
          <label class="flex min-w-0 flex-1 flex-col gap-1">
            <span class={labelClass}>Model</span>
            <select
              value={selectedModel}
              disabled={running}
              onChange={(event) => {
                setModel((event.target as HTMLSelectElement).value);
                setEffort(null);
              }}
              class={`cursor-pointer ${fieldClass} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {modelChoices.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label class="flex min-w-0 flex-col gap-1 sm:w-32">
            <span class={labelClass}>Effort</span>
            <select
              value={effortChoices.length > 0 ? selectedEffort : ''}
              disabled={running || effortChoices.length === 0}
              onChange={(event) =>
                setEffort((event.target as HTMLSelectElement).value as ReasoningEffort)
              }
              class={`cursor-pointer ${fieldClass} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {effortChoices.length > 0 ? (
                effortChoices.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))
              ) : (
                <option value="">None</option>
              )}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void handleRun()}
            disabled={running || loading || (data?.inFlight ?? false)}
            class="flex min-h-11 cursor-pointer items-center justify-center rounded-lg bg-pine-iris px-3.5 text-xs font-semibold whitespace-nowrap text-pine-base transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
          >
            {running || data?.inFlight ? 'Running...' : 'Run Audit'}
          </button>
        </div>
        {runError && <p class="text-xs wrap-break-word text-pine-love">{runError}</p>}
      </section>

      {data && (
        <>
          <section aria-labelledby="routine-audit-report-heading" class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <h3
                id="routine-audit-report-heading"
                class="text-xs font-semibold tracking-wide text-pine-subtle uppercase"
              >
                Persisted report
              </h3>
              {data.stale && (
                <span class={`${STATUS_PILL_CLASS} ${toneBadgeClass('busy')}`}>Stale</span>
              )}
            </div>
            {data.report ? (
              <Card class="flex flex-col gap-2 p-3">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-pine-subtle">
                  <span title={formatDateTime(data.report.generatedAt)}>
                    {formatRelativeTime(data.report.generatedAt)}
                  </span>
                  <span aria-hidden="true">&middot;</span>
                  <span class="break-all">{modelLabel(data.report.model)}</span>
                  <span class="inline-flex shrink-0 items-center rounded-sm border border-pine-iris/40 bg-pine-iris/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-iris">
                    {data.report.effort}
                  </span>
                </div>
                <p class="text-sm wrap-break-word text-pine-text">{data.report.summary}</p>
              </Card>
            ) : (
              <p class="text-xs text-pine-subtle">No audit report yet.</p>
            )}
          </section>

          {data.report && (
            <section aria-labelledby="routine-audit-findings-heading" class="flex flex-col gap-2">
              <h3
                id="routine-audit-findings-heading"
                class="text-xs font-semibold tracking-wide text-pine-subtle uppercase"
              >
                Findings ({data.report.findings.length})
              </h3>
              {data.report.findings.length === 0 ? (
                <p class="text-xs text-pine-subtle">No findings in this report.</p>
              ) : (
                data.report.findings.map((finding) => {
                  const applyError = applyErrors[finding.id];
                  const applying = applyingId === finding.id;
                  return (
                    <Card key={finding.id} as="article" class="flex flex-col gap-2 p-3">
                      <div class="flex flex-wrap items-center gap-2">
                        <span
                          class={`${STATUS_PILL_CLASS} ${severityBadgeClass(finding.severity)}`}
                        >
                          {finding.severity}
                        </span>
                        <span class="inline-flex shrink-0 items-center rounded-sm border border-pine-highlight bg-pine-overlay/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap text-pine-subtle">
                          {finding.category}
                        </span>
                      </div>
                      <h4 class="text-sm font-semibold wrap-break-word text-pine-text">
                        {finding.title}
                      </h4>
                      <p class="text-xs wrap-break-word text-pine-subtle">{finding.detail}</p>
                      {finding.routineIds.length > 0 && (
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class="text-[11px] font-semibold text-pine-subtle">Routines</span>
                          {finding.routineIds.map((id) => (
                            <span
                              key={id}
                              class="inline-flex shrink-0 items-center rounded-sm bg-pine-overlay/60 px-1.5 py-0.5 text-[11px] whitespace-nowrap text-pine-text"
                            >
                              {routineTitle(id)}
                            </span>
                          ))}
                        </div>
                      )}
                      <pre class="overflow-x-auto rounded-lg border border-pine-highlight/60 bg-pine-overlay/40 p-2 font-mono text-[11px] wrap-break-word whitespace-pre-wrap text-pine-subtle">
                        {finding.evidence}
                      </pre>
                      {finding.action && (
                        <div class="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleApply(finding)}
                            disabled={applyingId !== null}
                            class="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border border-pine-iris/40 bg-pine-iris/10 px-3 text-xs font-semibold whitespace-nowrap text-pine-iris transition-colors hover:bg-pine-iris hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                          >
                            {applying ? 'Applying...' : 'Apply'}
                          </button>
                          {applyError && (
                            <p class="min-w-0 text-xs wrap-break-word text-pine-love">
                              {applyError}
                            </p>
                          )}
                        </div>
                      )}
                    </Card>
                  );
                })
              )}
            </section>
          )}
        </>
      )}
    </SlideOverDrawer>
  );
};
