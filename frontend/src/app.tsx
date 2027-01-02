import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'preact/hooks';
import Router, { route, type RouterOnChangeArgs } from 'preact-router';
import { faArrowUp } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './components/Icon';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { ControlPlaneGate } from './components/ControlPlaneGate';
import { SessionModal } from './components/SessionModal';
import { CommandPalette } from './components/CommandPalette';
import { ToastStack } from './components/ToastStack';
import type { PendingTaskInspection } from './components/TasksView';
import { OverviewView } from './views/OverviewView';
import { SlideOverDrawer, type SlideOverDrawerHandle } from './components/SlideOverDrawer';
import type { ComposerPayload } from './components/tasks/UnifiedTaskComposer';
import { lazyView } from './utils/lazy';
import {
  createBacklogTask,
  createRoutine,
  setAutonomyQuench,
  updateBacklogTask,
  updateRoutine,
  triggerDispatch,
} from './api';
import { pushToast } from './state/toastStore';
import { SECTION_BY_PATH, settingsSectionLabel } from './utils/settingsHash';
import { NotFoundView } from './views/NotFoundView';
import { DEFAULT_DISPATCH_MODEL } from '../../src/shared/models.ts';
import type { RoutineTemplate } from './config/routineTemplates';
import type { SwarmTask } from './types';
import { checkHealth, getAuthToken } from './api';
import {
  useStore,
  quotaStore,
  configStore,
  refreshQuota,
  refreshAlerts,
  refreshConfig,
  startQuotaPolling,
  loadModelCatalog,
  clearOverviewUiCache,
} from './state';
import { HEADROOM_CACHE_KEY, readUiCache, writeUiCache } from './state/quotaStore';
import { dirtyKeys } from './state/configStore';

const TasksView = lazyView(() => import('./components/TasksView').then((mod) => mod.TasksView));
const LogsView = lazyView(() => import('./views/LogsView').then((mod) => mod.LogsView));
const AlertsView = lazyView(() => import('./views/AlertsView').then((mod) => mod.AlertsView));
const NotificationsView = lazyView(() =>
  import('./views/NotificationsView').then((mod) => mod.NotificationsView)
);
const UnifiedSettingsView = lazyView(() =>
  import('./views/settings/UnifiedSettingsView').then((mod) => mod.UnifiedSettingsView)
);
const UnifiedTaskComposer = lazyView(() =>
  import('./components/tasks/UnifiedTaskComposer').then((mod) => mod.UnifiedTaskComposer)
);

const COORDINATOR_CACHE_KEY = 'agylity.coordinatorEnabled';

const readCachedCoordinatorEnabled = (): boolean => {
  try {
    return (
      typeof localStorage !== 'undefined' && localStorage.getItem(COORDINATOR_CACHE_KEY) === 'true'
    );
  } catch {
    return false;
  }
};

const SETTINGS_PATHS = [
  '/settings',
  '/settings/general',
  '/settings/coordinator',
  '/settings/runners',
  '/settings/repositories',
  '/settings/extensions',
];

const TITLES: Record<string, string> = {
  '/': 'Overview',
  '/overview': 'Overview',
  '/tasks': 'Tasks',
  '/logs': 'Logs',
  '/alerts': 'Alerts',
  '/settings': 'General',
  '/settings/general': 'General',
  '/settings/notifications': 'Notifications',
  '/settings/coordinator': 'Coordinator',
  '/settings/runners': 'Runners',
  '/settings/repositories': 'Repositories',
  '/settings/extensions': 'Skills & Rules',
};

export const App = () => {
  const [currentUrl, setCurrentUrl] = useState(() => {
    if (typeof window === 'undefined') return '/';
    if (window.location.pathname === '/settings') {
      window.history.replaceState(null, '', '/settings/general');
      return '/settings/general';
    }
    return window.location.pathname;
  });
  const [fullUrl, setFullUrl] = useState(() =>
    typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}`
  );

  const scrollToTop = () => {
    const el = scrollContainerRef.current;
    const startEl = el?.scrollTop ?? 0;
    const startWin = window.scrollY;
    if (startEl <= 0 && startWin <= 0) return;
    const durationMs = 220;
    const startedAt = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startedAt) / durationMs);
      const factor = 1 - (1 - (1 - t) ** 3);
      if (el && startEl > 0) el.scrollTop = startEl * factor;
      if (startWin > 0) window.scrollTo(0, startWin * factor);
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  const handleRouteChange = (e: RouterOnChangeArgs) => {
    setFullUrl(e.url);
    const path = e.url.split(/[?#]/)[0] || '/';
    if (path === '/settings') {
      setCurrentUrl('/settings/general');
      route('/settings/general', true);
      return;
    }
    setCurrentUrl(path);
  };
  const { quota, alerts, lastUpdated: quotaUpdatedAt, error: quotaError } = useStore(quotaStore);
  const { config } = useStore(configStore);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshCooldown, setRefreshCooldown] = useState(0);
  // One composer for every create/edit entry point: TopBar, Alt+D, the palette and TasksView.
  const [composer, setComposer] = useState<{
    backlog?: any;
    routine?: any;
    routineTemplate?: RoutineTemplate;
    followUp?: SwarmTask;
  } | null>(null);
  const [composerBusy, setComposerBusy] = useState(false);
  const [composerDirty, setComposerDirty] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  // The keymap reads the refresh handler through a ref; depending on cooldown re-bound the listener per refresh.
  const manualRefreshRef = useRef<() => void>(() => {});
  const composerDrawerApi = useRef<SlideOverDrawerHandle | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [pendingInspection, setPendingInspection] = useState<PendingTaskInspection | null>(null);

  useLayoutEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    window.scrollTo(0, 0);
    setShowBackToTop(false);
  }, [currentUrl]);

  useEffect(() => {
    if (isCheckingAuth || isLocked) return;
    const update = () => {
      const containerTop = scrollContainerRef.current?.scrollTop ?? 0;
      setShowBackToTop(containerTop > 300 || window.scrollY > 300);
    };
    const el = scrollContainerRef.current;
    update();
    el?.addEventListener('scroll', update, { passive: true });
    window.addEventListener('scroll', update, { passive: true });
    return () => {
      el?.removeEventListener('scroll', update);
      window.removeEventListener('scroll', update);
    };
  }, [isCheckingAuth, isLocked]);

  const openComposer = useCallback(
    (
      initial: {
        backlog?: any;
        routine?: any;
        routineTemplate?: RoutineTemplate;
        followUp?: SwarmTask;
      } = {}
    ) => {
      setComposerError(null);
      setComposerDirty(false);
      setComposer(initial);
    },
    []
  );

  useEffect(() => {
    let mounted = true;
    checkHealth()
      .then((health) => {
        if (!mounted) return;
        if (health.authRequired && !getAuthToken()) {
          setIsLocked(true);
        } else {
          void fetchAll();
        }
      })
      .catch(() => {
        if (!mounted) return;
        void fetchAll();
      })
      .finally(() => {
        if (mounted) setIsCheckingAuth(false);
      });

    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const handleUnauthorized = () => {
      clearOverviewUiCache();
      setIsLocked(true);
      setSessionModalOpen(false);
    };
    window.addEventListener('agylity:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('agylity:unauthorized', handleUnauthorized);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const anyDialogOpen = document.querySelector('dialog[open]') !== null;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (commandPaletteOpen || !anyDialogOpen) setCommandPaletteOpen((prev) => !prev);
        return;
      }

      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.altKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (!anyDialogOpen) openComposer({});
        return;
      }

      if (
        !isInput &&
        !anyDialogOpen &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'r'
      ) {
        e.preventDefault();
        manualRefreshRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commandPaletteOpen, openComposer]);

  const fetchAll = (force = false) =>
    Promise.all([
      refreshQuota({ force }),
      refreshConfig(),
      loadModelCatalog(force).catch(() => []),
    ]).catch((err) => {
      console.error('[agylity] Fetch error:', err);
    });

  const checkIntervalMs =
    Math.max(15, Number(config.resolved?.quotaCheckIntervalSeconds) || 60) * 1000;

  useEffect(() => {
    if (isLocked || isCheckingAuth) return;
    // The mount fetch already filled the store; polling only owns the interval.
    const stopPolling = startQuotaPolling(checkIntervalMs, false);
    return () => stopPolling();
  }, [checkIntervalMs, isLocked, isCheckingAuth]);

  const handleManualRefresh = () => {
    if (refreshCooldown > 0 || isRefreshing) return;
    setIsRefreshing(true);
    void fetchAll(true).finally(() => {
      setIsRefreshing(false);
      setRefreshCooldown(2);
    });
  };
  manualRefreshRef.current = handleManualRefresh;

  useEffect(() => {
    if (refreshCooldown <= 0) return;
    const timer = setInterval(() => setRefreshCooldown((c) => c - 1), 1000);
    return () => clearInterval(timer);
  }, [refreshCooldown]);

  const [pausingAutonomy, setPausingAutonomy] = useState(false);

  const handlePauseAutonomy = async (durationMinutes: number) => {
    setPausingAutonomy(true);
    try {
      await setAutonomyQuench(durationMinutes);
      const label =
        durationMinutes >= 60 && durationMinutes % 60 === 0
          ? `${durationMinutes / 60}h`
          : `${durationMinutes}m`;
      pushToast({
        tone: 'success',
        title: `Autonomy paused for ${label}`,
        message: 'Manual dispatches still run immediately.',
      });
      handleManualRefresh();
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Failed to pause autonomy',
        message: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setPausingAutonomy(false);
    }
  };

  const onSettings = currentUrl.startsWith('/settings');

  const submitComposer = async (payload: ComposerPayload) => {
    setComposerBusy(true);
    setComposerError(null);
    try {
      if (payload.mode === 'run') {
        const res = await triggerDispatch({
          repositoryId: payload.repositoryId,
          repositoryName: payload.repositoryName,
          title: payload.title,
          prompt: payload.prompt,
          cascade: payload.cascade,
          prPolicy: payload.prPolicy,
          autoCreatePr: payload.autoCreatePr,
          continueBranch: payload.continueBranch,
          existingPrUrl: payload.existingPrUrl,
          scheduleMode: payload.scheduleMode,
        });
        if (!res.success) throw new Error(res.error || 'Dispatch refused');
      } else if (payload.mode === 'backlog') {
        const body = {
          title: payload.title,
          prompt: payload.prompt,
          repositoryId: payload.repositoryId,
          cascade: payload.cascade,
          autoCreatePr: payload.autoCreatePr,
        };
        if (payload.id) await updateBacklogTask(payload.id, body);
        else await createBacklogTask(body);
      } else {
        const body = {
          title: payload.title,
          prompt: payload.prompt,
          repositoryId: payload.repositoryId,
          repositoryIds: payload.repositoryIds,
          repoStrategy: payload.repoStrategy,
          triggerMode: payload.triggerMode,
          cascade: payload.cascade,
          prPolicy: payload.prPolicy,
          prMode: payload.prMode,
          autoCreatePr: payload.autoCreatePr,
          triggerBeforeResetHours: payload.triggerBeforeResetHours,
          minHeadroomPercent: payload.minHeadroomPercent,
        };
        if (payload.id) await updateRoutine(payload.id, body);
        else await createRoutine(body);
      }
      setComposerDirty(false);
      setComposer(null);
      await fetchAll(true);
    } catch (err: any) {
      setComposerError(err?.message || 'Could not save');
    } finally {
      setComposerBusy(false);
    }
  };

  const title =
    (onSettings ? settingsSectionLabel(SECTION_BY_PATH[currentUrl] ?? null) : null) ??
    (TITLES[currentUrl] || 'Not Found');
  const coordinatorReady = typeof config.resolved?.coordinatorEnabled === 'boolean';
  const isCoordinatorEnabled = coordinatorReady
    ? Boolean(config.resolved?.coordinatorEnabled)
    : readCachedCoordinatorEnabled();

  useEffect(() => {
    if (!coordinatorReady) return;
    try {
      localStorage.setItem(COORDINATOR_CACHE_KEY, String(isCoordinatorEnabled));
    } catch {}
  }, [coordinatorReady, isCoordinatorEnabled]);

  const resolvedHeadroom = config.resolved?.minDispatchHeadroomPercent;
  const headroomReady = typeof resolvedHeadroom === 'number';
  const minHeadroomPercent = headroomReady
    ? resolvedHeadroom
    : (readUiCache<number>(HEADROOM_CACHE_KEY) ?? 10);

  useEffect(() => {
    if (!headroomReady) return;
    writeUiCache(HEADROOM_CACHE_KEY, minHeadroomPercent);
  }, [headroomReady, minHeadroomPercent]);

  const remainingCredits =
    quota.find((q) => typeof q.remainingCredits === 'number')?.remainingCredits ?? null;

  if (isCheckingAuth) {
    return (
      <div class="fixed inset-0 flex items-center justify-center bg-pine-base text-pine-muted">
        <div class="flex items-center gap-3">
          <div class="size-4 animate-spin rounded-full border-2 border-pine-iris border-t-transparent" />
          <span class="font-mono text-xs">Connecting to Agylity...</span>
        </div>
      </div>
    );
  }

  if (isLocked) {
    return (
      <ControlPlaneGate
        onAuthenticated={() => {
          setIsLocked(false);
          void fetchAll();
        }}
      />
    );
  }

  return (
    <div class="min-h-full bg-pine-base text-sm text-pine-text md:flex md:h-full md:overflow-hidden">
      <Sidebar
        coordinatorEnabled={isCoordinatorEnabled}
        coordinatorReady={coordinatorReady}
        lastProbeSource={alerts?.lastProbeSource}
        lastProbeAt={alerts?.lastProbeAt}
        minHeadroomPercent={minHeadroomPercent}
        pageTitle={title}
        isRefreshing={isRefreshing}
        refreshCooldown={refreshCooldown}
        remainingCredits={remainingCredits}
        onRefresh={handleManualRefresh}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onOpenAuthModal={() => setSessionModalOpen(true)}
      />

      <div class="min-w-0 flex-1 md:flex md:h-full md:flex-col md:overflow-hidden">
        <header class="hidden shrink-0 scrollbar-gutter-stable border-b border-pine-highlight bg-pine-base/95 px-4 py-2.5 sm:px-6 md:block md:px-6 2xl:px-8">
          <div class="mx-auto max-w-7xl 2xl:max-w-none">
            <TopBar
              title={title}
              isRefreshing={isRefreshing}
              refreshCooldown={refreshCooldown}
              pausingAutonomy={pausingAutonomy}
              onRefresh={handleManualRefresh}
              onPauseAutonomy={
                isCoordinatorEnabled ? (minutes) => void handlePauseAutonomy(minutes) : undefined
              }
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
            />
          </div>
        </header>

        <div
          ref={scrollContainerRef}
          class="flex min-h-0 min-w-0 flex-1 scrollbar-gutter-stable flex-col p-4 max-md:pb-20 sm:p-6 md:overflow-y-auto md:p-6 2xl:p-8"
        >
          <div class="mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col 2xl:max-w-none">
            <main key={currentUrl} class="flex min-h-0 flex-1 flex-col pb-6">
              <Router onChange={handleRouteChange}>
                {['/', '/overview'].map((path) => (
                  <OverviewView
                    key={path}
                    path={path}
                    quota={quota}
                    quotaUpdatedAt={quotaUpdatedAt}
                    alerts={alerts}
                    minHeadroomPercent={minHeadroomPercent}
                    error={quotaError}
                    onRetry={() => fetchAll(true)}
                    onAlertsChanged={refreshAlerts}
                    coordinatorEnabled={isCoordinatorEnabled}
                  />
                ))}
                <TasksView
                  path="/tasks"
                  routeUrl={fullUrl}
                  pendingInspection={pendingInspection}
                  onClearPendingInspection={() => setPendingInspection(null)}
                  onRefresh={fetchAll}
                  onOpenComposer={openComposer}
                />
                <LogsView path="/logs" />
                <AlertsView path="/alerts" alerts={alerts} />
                <NotificationsView
                  path="/settings/notifications"
                  config={config}
                  onSaved={fetchAll}
                />
                {SETTINGS_PATHS.map((path) => (
                  <UnifiedSettingsView
                    key={path}
                    path={path}
                    section={SECTION_BY_PATH[path] ?? 'general'}
                    config={config}
                    onChanged={fetchAll}
                  />
                ))}
                <NotFoundView default />
              </Router>
            </main>
          </div>
        </div>
      </div>

      {showBackToTop && currentUrl !== '/logs' && (
        <button
          type="button"
          onClick={scrollToTop}
          title="Back to top"
          aria-label="Back to top"
          class={`fixed right-6 z-20 inline-flex size-9 cursor-pointer items-center justify-center rounded-full border border-pine-iris/50 bg-pine-surface text-pine-iris shadow-lg transition-colors hover:bg-pine-iris hover:text-pine-base ${
            onSettings && dirtyKeys(config).length > 0 ? 'bottom-20' : 'bottom-6'
          }`}
        >
          <Icon icon={faArrowUp} class="size-3.5" />
        </button>
      )}

      {composer && (
        <SlideOverDrawer
          token={`composer-${composer.backlog?.id ?? composer.routine?.id ?? (composer.routineTemplate ? `template-${composer.routineTemplate.id}` : composer.followUp ? `follow-up-${composer.followUp.id}` : 'new')}`}
          label="Task"
          ariaLabel="Task composer"
          width="composer"
          dirty={composerDirty}
          api={composerDrawerApi}
          onClosed={() => {
            setComposer(null);
            setComposerError(null);
            setComposerDirty(false);
          }}
        >
          <UnifiedTaskComposer
            initial={
              composer.backlog
                ? { mode: 'backlog', backlog: composer.backlog }
                : composer.routine
                  ? { mode: 'routine', routine: composer.routine }
                  : composer.routineTemplate
                    ? { mode: 'routine', routineTemplate: composer.routineTemplate }
                    : composer.followUp
                      ? { mode: 'run', followUp: composer.followUp }
                      : { mode: 'run' }
            }
            repositories={(config.resolved?.repositories ?? []).map((repo: any) => ({
              id: repo.id,
              name: repo.name,
            }))}
            defaultModel={config.resolved?.defaultDispatchModel || DEFAULT_DISPATCH_MODEL}
            submitting={composerBusy}
            error={composerError}
            onSubmit={submitComposer}
            onCancel={() => composerDrawerApi.current?.requestClose()}
            onDirtyChange={setComposerDirty}
          />
        </SlideOverDrawer>
      )}

      <SessionModal
        isOpen={sessionModalOpen}
        onClose={() => setSessionModalOpen(false)}
        onLock={() => {
          clearOverviewUiCache();
          setIsLocked(true);
          setSessionModalOpen(false);
        }}
        onTokenUpdated={fetchAll}
      />

      <CommandPalette
        isOpen={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onRefresh={handleManualRefresh}
        onOpenDispatch={() => openComposer({})}
        onOpenAuthModal={() => setSessionModalOpen(true)}
        onInspectTask={(task) => {
          setPendingInspection({ task });
          if (currentUrl !== '/tasks') route('/tasks');
        }}
        onFocusTask={(targetId) => {
          setPendingInspection({ targetId });
          if (currentUrl !== '/tasks') route('/tasks');
        }}
        coordinatorEnabled={isCoordinatorEnabled}
      />

      <ToastStack />
    </div>
  );
};
