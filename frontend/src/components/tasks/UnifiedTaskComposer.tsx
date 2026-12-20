import {
  faArrowDown,
  faArrowUp,
  faChevronDown,
  faPlus,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { useEffect, useRef, useState } from 'preact/hooks';
import { PR_POLICY_HINTS } from '../../../../src/shared/policies.ts';
import { PR_POLICY_OPTIONS, resolveModelEffort } from '../../config/fields';
import { useModelCatalog } from '../../state/modelCatalogStore';
import type {
  BacklogTaskRecord,
  CascadeHop,
  PrPolicy,
  RoutineRepoStrategy,
  RoutineTaskRecord,
  RoutineTriggerMode,
  SwarmTask,
} from '../../types';
import { Icon } from '../Icon';
import { ModelCascadeField } from './ModelCascadeField';

type ComposerMode = 'run' | 'backlog' | 'routine';

const INHERIT_PR_POLICY_HINT = 'inherit — the PR policy in Settings applies at dispatch time';

export type ComposerPayload =
  | {
      mode: 'run';
      repositoryId: string;
      repositoryName: string;
      title: string;
      prompt: string;
      cascade: CascadeHop[];
      prPolicy: PrPolicy;
      autoCreatePr: boolean;
      scheduleMode: 'immediate';
    }
  | {
      mode: 'backlog';
      id?: string;
      repositoryId: string;
      title: string;
      prompt: string;
      cascade: CascadeHop[];
      autoCreatePr: boolean;
      priorityOrder: number;
    }
  | {
      mode: 'routine';
      id?: string;
      repositoryId: string;
      repositoryIds: string[];
      repoStrategy: RoutineRepoStrategy;
      title: string;
      prompt: string;
      cascade: CascadeHop[];
      prPolicy: PrPolicy | null;
      autoCreatePr: boolean;
      triggerMode: RoutineTriggerMode;
      triggerBeforeResetHours: number | null;
      minHeadroomPercent: number;
    };

interface ComposerInitial {
  mode: ComposerMode;
  task?: SwarmTask;
  backlog?: BacklogTaskRecord;
  routine?: RoutineTaskRecord;
}

interface UnifiedTaskComposerProps {
  initial?: ComposerInitial;
  repositories: Array<{ id: string; name: string }>;
  defaultModel: string;
  headroomPercent?: number | null;
  submitting: boolean;
  error: string | null;
  onSubmit: (payload: ComposerPayload) => void;
  onCancel: () => void;
  /** Lets the drawer arm its discard guard: Esc must not silently drop a draft. */
  onDirtyChange?: (dirty: boolean) => void;
}

const MODE_LABELS: Record<ComposerMode, string> = {
  run: 'Run Now',
  backlog: 'Backlog',
  routine: 'Routine',
};

const MODES: ComposerMode[] = ['run', 'backlog', 'routine'];

const REPO_STRATEGY_OPTIONS: Array<{ value: RoutineRepoStrategy; label: string; hint: string }> = [
  { value: 'first_only', label: 'First only', hint: 'Every run targets the first repository.' },
  { value: 'round_robin', label: 'Round robin', hint: 'Each run advances to the next repository.' },
  { value: 'parallel', label: 'Parallel', hint: 'One run per repository, all at once.' },
];

const TRIGGER_MODE_OPTIONS: Array<{ value: RoutineTriggerMode; label: string; hint: string }> = [
  {
    value: 'pre_reset',
    label: 'Before reset',
    hint: 'Fires once the pool enters the trigger window before its weekly reset.',
  },
  {
    value: 'on_reset',
    label: 'On reset',
    hint: 'Fires once on a fresh pool (unopened or after the weekly reset).',
  },
];

const fieldClass =
  'w-full rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text transition-colors outline-none focus:border-pine-iris';
const labelClass = 'text-xs font-medium text-pine-subtle';
const hintClass = 'text-xs text-pine-subtle';
const chipButtonClass =
  'inline-flex min-h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-pine-muted transition-colors hover:bg-pine-highlight/40 hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-30';

const parseBounded = (raw: string, min: number, max: number): number | null => {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < min || value > max) return null;
  return value;
};

export const UnifiedTaskComposer = ({
  initial,
  repositories,
  defaultModel,
  headroomPercent,
  submitting,
  error,
  onSubmit,
  onCancel,
  onDirtyChange,
}: UnifiedTaskComposerProps) => {
  const catalog = useModelCatalog();
  // Both the seeded draft and an emptied cascade fall back to the configured default model.
  const defaultChain = (): CascadeHop[] => [
    { model: defaultModel, effort: resolveModelEffort(catalog.models, defaultModel).defaultEffort },
  ];
  const { task, backlog, routine } = initial ?? {};
  const lockedMode: ComposerMode | null = backlog
    ? 'backlog'
    : routine
      ? 'routine'
      : task
        ? 'run'
        : null;

  const singleRepoId = repositories.length === 1 ? repositories[0].id : '';
  const seedCascade: CascadeHop[] = backlog?.cascade?.length
    ? backlog.cascade
    : routine?.cascade?.length
      ? routine.cascade
      : task?.cascade?.length
        ? task.cascade
        : task?.model
          ? [{ model: task.model, effort: task.effort }]
          : defaultChain();
  const startMode: ComposerMode = lockedMode ?? initial?.mode ?? 'run';
  // A backlog row has no PR policy column: its stored autoCreatePr is the whole intent, and a new
  // routine starts on inherit so it follows the Settings policy at dispatch time.
  const seedPrPolicy: PrPolicy | null = routine
    ? (routine.prPolicy ?? null)
    : (task?.prPolicy ??
      (backlog
        ? backlog.autoCreatePr === false
          ? 'none'
          : 'docs_only'
        : startMode === 'routine'
          ? null
          : 'docs_only'));
  const seedPriority = backlog?.priorityOrder ?? 0;
  const seedRepo = backlog?.repositoryId ?? routine?.repositoryId ?? task?.repositoryId ?? '';
  // Checkbox order is the target order, so the array is seeded whole rather than filtered later.
  const seedRepositoryIds: string[] = routine?.repositoryIds?.length
    ? [...routine.repositoryIds]
    : routine?.repositoryId
      ? [routine.repositoryId]
      : singleRepoId
        ? [singleRepoId]
        : [];
  const seedRepoStrategy: RoutineRepoStrategy = routine?.repoStrategy ?? 'first_only';
  const seedTriggerMode: RoutineTriggerMode = routine?.triggerMode ?? 'pre_reset';
  const seedTitle = backlog?.title ?? routine?.title ?? task?.title ?? '';
  const seedPrompt = backlog?.prompt ?? routine?.prompt ?? task?.prompt ?? '';
  const seedTriggerHours = String(routine?.triggerBeforeResetHours ?? 4);
  const seedMinHeadroom = String(routine?.minHeadroomPercent ?? 10);

  const [mode, setMode] = useState<ComposerMode>(startMode);
  const [repositoryId, setRepositoryId] = useState(seedRepo || singleRepoId);
  const [repositoryIds, setRepositoryIds] = useState<string[]>(seedRepositoryIds);
  const [repoStrategy, setRepoStrategy] = useState<RoutineRepoStrategy>(seedRepoStrategy);
  const [triggerMode, setTriggerMode] = useState<RoutineTriggerMode>(seedTriggerMode);
  const [title, setTitle] = useState(seedTitle);
  const [prompt, setPrompt] = useState(seedPrompt);
  const [cascade, setCascade] = useState<CascadeHop[]>(seedCascade);
  const [prPolicy, setPrPolicy] = useState<PrPolicy | null>(seedPrPolicy);
  const [priority, setPriority] = useState(String(seedPriority));
  const [triggerHours, setTriggerHours] = useState(seedTriggerHours);
  const [minHeadroom, setMinHeadroom] = useState(seedMinHeadroom);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(initial && seedPriority !== 0));
  const [addRepoMenuOpen, setAddRepoMenuOpen] = useState(false);
  const addRepoMenuRef = useRef<HTMLDivElement>(null);

  const isLocked = lockedMode !== null;
  const isEditing = Boolean(backlog || routine);

  // Compared as a fingerprint so a re-created cascade array does not read as an edit.
  const draftFingerprint = JSON.stringify([
    repositoryId,
    repositoryIds,
    repoStrategy,
    triggerMode,
    title,
    prompt,
    cascade,
    prPolicy,
    priority,
    triggerHours,
    minHeadroom,
  ]);
  // Frozen on mount: draft state is seeded once, so late catalog/repo arrival is not an edit.
  const [seedFingerprint] = useState(() =>
    JSON.stringify([
      seedRepo || singleRepoId,
      seedRepositoryIds,
      seedRepoStrategy,
      seedTriggerMode,
      seedTitle,
      seedPrompt,
      seedCascade,
      seedPrPolicy,
      String(seedPriority),
      seedTriggerHours,
      seedMinHeadroom,
    ])
  );
  const draftDirty = draftFingerprint !== seedFingerprint;

  useEffect(() => {
    onDirtyChange?.(draftDirty);
  }, [draftDirty, onDirtyChange]);
  const repoOptions =
    repositoryId === '' || repositories.some((repo) => repo.id === repositoryId)
      ? repositories
      : [...repositories, { id: repositoryId, name: `${repositoryId} (not in config)` }];
  // A remembered target that has since left the config must stay checkable, or saving silently drops it.
  const routineRepoOptions = [
    ...repositories,
    ...repositoryIds
      .filter((id) => !repositories.some((repo) => repo.id === id))
      .map((id) => ({ id, name: `${id} (not in config)` })),
  ];

  const triggerHoursValue = parseBounded(triggerHours, 1, 24);
  const minHeadroomValue = parseBounded(minHeadroom, 1, 90);
  const triggerHoursValid = triggerMode === 'on_reset' || triggerHoursValue !== null;
  const routineBoundsValid = triggerHoursValid && minHeadroomValue !== null;
  const primaryRepoId = repositoryIds[0] ?? '';
  const unaddedRepositories = routineRepoOptions.filter((repo) => !repositoryIds.includes(repo.id));
  const repositorySelected = mode === 'routine' ? primaryRepoId !== '' : repositoryId !== '';
  const ready = repositorySelected && title.trim() !== '' && prompt.trim() !== '';
  const priorityValid = parseBounded(priority, 0, 9999) !== null;
  const submitDisabled =
    submitting ||
    !ready ||
    (mode === 'routine' && !routineBoundsValid) ||
    (mode === 'backlog' && !priorityValid);

  const removeRepository = (id: string) =>
    setRepositoryIds((current) => current.filter((entry) => entry !== id));

  const addRepository = (id: string) =>
    setRepositoryIds((current) => (current.includes(id) ? current : [...current, id]));

  const addAllRepositories = () => {
    setRepositoryIds((current) => {
      const next = [...current];
      for (const repo of routineRepoOptions) {
        if (!next.includes(repo.id)) next.push(repo.id);
      }
      return next;
    });
    setAddRepoMenuOpen(false);
  };

  const moveRepository = (index: number, delta: number) => {
    setRepositoryIds((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  useEffect(() => {
    if (!addRepoMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (addRepoMenuRef.current && !addRepoMenuRef.current.contains(event.target as Node)) {
        setAddRepoMenuOpen(false);
      }
    };
    // Capture phase so Escape closes the menu without also closing the parent drawer.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setAddRepoMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [addRepoMenuOpen]);

  const submitLabel = submitting
    ? 'Saving...'
    : isEditing
      ? 'Save Changes'
      : mode === 'run'
        ? 'Run Task'
        : mode === 'backlog'
          ? 'Add to Backlog'
          : 'Create Routine';

  const handleSubmit = (event: Event) => {
    event.preventDefault();
    if (submitDisabled) return;
    const cleanTitle = title.trim();
    const cleanPrompt = prompt.trim();
    const chain: CascadeHop[] = cascade.length > 0 ? cascade : defaultChain();
    const repositoryName =
      repoOptions.find((repo) => repo.id === repositoryId)?.name ?? repositoryId;

    if (mode === 'run') {
      onSubmit({
        mode: 'run',
        repositoryId,
        repositoryName,
        title: cleanTitle,
        prompt: cleanPrompt,
        cascade: chain,
        prPolicy: prPolicy ?? 'docs_only',
        autoCreatePr: prPolicy !== 'none',
        scheduleMode: 'immediate',
      });
      return;
    }

    if (mode === 'backlog') {
      onSubmit({
        mode: 'backlog',
        id: backlog?.id,
        repositoryId,
        title: cleanTitle,
        prompt: cleanPrompt,
        cascade: chain,
        autoCreatePr: prPolicy !== 'none',
        priorityOrder: parseBounded(priority, 0, 9999) ?? 0,
      });
      return;
    }

    onSubmit({
      mode: 'routine',
      id: routine?.id,
      repositoryId: primaryRepoId,
      repositoryIds,
      repoStrategy,
      title: cleanTitle,
      prompt: cleanPrompt,
      cascade: chain,
      prPolicy,
      autoCreatePr: prPolicy !== 'none',
      triggerMode,
      triggerBeforeResetHours:
        triggerMode === 'on_reset'
          ? (routine?.triggerBeforeResetHours ?? null)
          : (triggerHoursValue ?? 4),
      minHeadroomPercent: minHeadroomValue ?? 10,
    });
  };

  return (
    <form class="flex min-h-full flex-col gap-4" onSubmit={handleSubmit}>
      <div class="flex flex-wrap items-center gap-3">
        <div
          role="group"
          aria-label="Task type"
          class="flex gap-1 rounded-lg border border-pine-highlight bg-pine-overlay/40 p-1"
        >
          {MODES.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={mode === option}
              disabled={isLocked}
              onClick={() => {
                setMode(option);
                if (option !== 'routine') {
                  setPrPolicy((current) => current ?? 'docs_only');
                }
              }}
              class={`flex-1 cursor-pointer rounded-md px-3 py-1.5 text-xs font-bold whitespace-nowrap uppercase transition-colors disabled:cursor-not-allowed ${
                mode === option
                  ? 'bg-pine-iris text-pine-base'
                  : 'text-pine-subtle hover:text-pine-text disabled:hover:text-pine-subtle'
              }`}
            >
              {MODE_LABELS[option]}
            </button>
          ))}
        </div>
        {isLocked && (
          <span class={hintClass}>Tier: {MODE_LABELS[mode]} — fixed for an existing record.</span>
        )}
        {!isLocked &&
          mode === 'run' &&
          headroomPercent !== null &&
          headroomPercent !== undefined && (
            <span class={`ml-auto font-mono ${hintClass}`}>Pool headroom {headroomPercent}%</span>
          )}
      </div>

      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        {mode === 'routine' ? (
          <div class="flex flex-col gap-1.5">
            <label for="composer-repo-strategy" class={labelClass}>
              Repository Strategy
            </label>
            <div class="relative">
              <select
                id="composer-repo-strategy"
                name="repoStrategy"
                class={`cursor-pointer appearance-none pr-9 ${fieldClass}`}
                value={repoStrategy}
                onChange={(event) =>
                  setRepoStrategy((event.target as HTMLSelectElement).value as RoutineRepoStrategy)
                }
              >
                {REPO_STRATEGY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <Icon
                icon={faChevronDown}
                class="pointer-events-none absolute top-1/2 right-3 size-3 -translate-y-1/2 text-pine-subtle"
              />
            </div>
            <p class={hintClass}>
              {REPO_STRATEGY_OPTIONS.find((option) => option.value === repoStrategy)?.hint}
            </p>
          </div>
        ) : (
          <div class="flex flex-col gap-1.5">
            <label for="composer-repository" class={labelClass}>
              Repository
            </label>
            <div class="relative">
              <select
                id="composer-repository"
                name="repositoryId"
                class={`cursor-pointer appearance-none pr-9 ${fieldClass}`}
                value={repositoryId}
                onChange={(event) => setRepositoryId((event.target as HTMLSelectElement).value)}
                required
              >
                <option value="">Select a repository</option>
                {repoOptions.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.name}
                  </option>
                ))}
              </select>
              <Icon
                icon={faChevronDown}
                class="pointer-events-none absolute top-1/2 right-3 size-3 -translate-y-1/2 text-pine-subtle"
              />
            </div>
          </div>
        )}

        <div class="flex flex-col gap-1.5">
          <label for="composer-title" class={labelClass}>
            Title
          </label>
          <input
            id="composer-title"
            name="title"
            type="text"
            autoComplete="off"
            class={fieldClass}
            placeholder="e.g. Harden quota reset detection"
            value={title}
            onInput={(event) => setTitle((event.target as HTMLInputElement).value)}
            required
          />
        </div>

        {mode === 'routine' && (
          <fieldset class="flex flex-col gap-1.5 md:col-span-2">
            <legend class={labelClass}>Target Repositories</legend>
            <div class="flex flex-col gap-1 rounded-lg border border-pine-highlight bg-pine-base/40 p-1">
              {repositoryIds.length === 0 ? (
                <p class="p-2 text-xs text-pine-subtle">
                  No target repositories yet. Add at least one repository.
                </p>
              ) : (
                <ol class="flex flex-col gap-1">
                  {repositoryIds.map((id, index) => {
                    const name = routineRepoOptions.find((repo) => repo.id === id)?.name ?? id;
                    return (
                      <li
                        key={id}
                        class="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-pine-overlay px-2 py-1"
                      >
                        <span class="w-6 shrink-0 font-mono text-xs text-pine-subtle">
                          #{index + 1}
                        </span>
                        <span class="min-w-0 flex-1 truncate text-xs font-medium text-pine-text">
                          {name}
                        </span>
                        <span class="ml-auto flex shrink-0 items-center">
                          <button
                            type="button"
                            class={chipButtonClass}
                            onClick={() => moveRepository(index, -1)}
                            disabled={index === 0}
                            aria-label={`Move ${name} up`}
                          >
                            <Icon icon={faArrowUp} class="size-3" />
                          </button>
                          <button
                            type="button"
                            class={chipButtonClass}
                            onClick={() => moveRepository(index, 1)}
                            disabled={index === repositoryIds.length - 1}
                            aria-label={`Move ${name} down`}
                          >
                            <Icon icon={faArrowDown} class="size-3" />
                          </button>
                          <button
                            type="button"
                            class={chipButtonClass}
                            onClick={() => removeRepository(id)}
                            aria-label={`Remove ${name} from the targets`}
                          >
                            <Icon icon={faXmark} class="size-3" />
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <div ref={addRepoMenuRef} class="relative">
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={addRepoMenuOpen}
                  disabled={unaddedRepositories.length === 0}
                  title={
                    unaddedRepositories.length === 0
                      ? 'All configured repositories are already added'
                      : undefined
                  }
                  onClick={() => setAddRepoMenuOpen((open) => !open)}
                  class="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium whitespace-nowrap text-pine-text transition-colors hover:border-pine-iris focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Icon icon={faPlus} class="size-3" />
                  <span>Add repository</span>
                  <Icon icon={faChevronDown} class="size-2.5 text-pine-subtle" />
                </button>

                {addRepoMenuOpen && unaddedRepositories.length > 0 && (
                  <div
                    role="menu"
                    class="absolute left-0 z-20 mt-1.5 w-56 overflow-hidden rounded-lg border border-pine-highlight bg-pine-surface py-1 shadow-lg"
                  >
                    {unaddedRepositories.length > 1 && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={addAllRepositories}
                        class="flex w-full cursor-pointer items-center gap-2 border-b border-pine-highlight/40 px-3 py-2 text-left text-xs font-medium text-pine-iris transition-colors hover:bg-pine-overlay"
                      >
                        <Icon icon={faPlus} class="size-3" />
                        <span>Add all ({unaddedRepositories.length})</span>
                      </button>
                    )}
                    {unaddedRepositories.map((repo) => (
                      <button
                        key={repo.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          addRepository(repo.id);
                          setAddRepoMenuOpen(false);
                        }}
                        class="flex w-full cursor-pointer items-center px-3 py-2 text-left text-xs font-medium text-pine-text transition-colors hover:bg-pine-overlay"
                      >
                        <span class="min-w-0 truncate">{repo.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {routineRepoOptions.length === 0 ? (
                <span class={hintClass}>No repositories configured.</span>
              ) : (
                unaddedRepositories.length === 0 && (
                  <span class={hintClass}>All repositories added.</span>
                )
              )}
            </div>
          </fieldset>
        )}

        <div class="md:col-span-2">
          <ModelCascadeField
            id="composer-models"
            label="Model cascade"
            value={cascade}
            onChange={setCascade}
          />
        </div>

        <div class="flex flex-col gap-1.5">
          <label for="composer-pr-policy" class={labelClass}>
            PR Policy
          </label>
          <div class="relative">
            <select
              id="composer-pr-policy"
              name="prPolicy"
              class={`cursor-pointer appearance-none pr-9 ${fieldClass}`}
              value={prPolicy ?? ''}
              onChange={(event) => {
                const next = (event.target as HTMLSelectElement).value;
                setPrPolicy(next === '' ? null : (next as PrPolicy));
              }}
            >
              {mode === 'routine' && <option value="">Inherit from Settings</option>}
              {PR_POLICY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <Icon
              icon={faChevronDown}
              class="pointer-events-none absolute top-1/2 right-3 size-3 -translate-y-1/2 text-pine-subtle"
            />
          </div>
          <p class={hintClass}>{prPolicy ? PR_POLICY_HINTS[prPolicy] : INHERIT_PR_POLICY_HINT}</p>
        </div>

        {mode === 'routine' && (
          <>
            <div class="flex flex-col gap-1.5">
              <label for="composer-trigger-mode" class={labelClass}>
                Trigger
              </label>
              <div class="relative">
                <select
                  id="composer-trigger-mode"
                  name="triggerMode"
                  class={`cursor-pointer appearance-none pr-9 ${fieldClass}`}
                  value={triggerMode}
                  onChange={(event) =>
                    setTriggerMode((event.target as HTMLSelectElement).value as RoutineTriggerMode)
                  }
                >
                  {TRIGGER_MODE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <Icon
                  icon={faChevronDown}
                  class="pointer-events-none absolute top-1/2 right-3 size-3 -translate-y-1/2 text-pine-subtle"
                />
              </div>
              <p class={hintClass}>
                {TRIGGER_MODE_OPTIONS.find((option) => option.value === triggerMode)?.hint}
              </p>
            </div>
            {triggerMode === 'pre_reset' && (
              <div class="flex flex-col gap-1.5">
                <label for="composer-trigger-hours" class={labelClass}>
                  Trigger Before Reset (hours)
                </label>
                <input
                  id="composer-trigger-hours"
                  name="triggerBeforeResetHours"
                  type="number"
                  min={1}
                  max={24}
                  step={1}
                  class={`font-mono ${fieldClass}`}
                  value={triggerHours}
                  aria-invalid={triggerHoursValue === null}
                  onInput={(event) => setTriggerHours((event.target as HTMLInputElement).value)}
                />
              </div>
            )}
            <div class="flex flex-col gap-1.5">
              <label for="composer-min-headroom" class={labelClass}>
                Min Headroom Floor (%)
              </label>
              <input
                id="composer-min-headroom"
                name="minHeadroomPercent"
                type="number"
                min={1}
                max={90}
                step={1}
                class={`font-mono ${fieldClass}`}
                value={minHeadroom}
                aria-invalid={minHeadroomValue === null}
                onInput={(event) => setMinHeadroom((event.target as HTMLInputElement).value)}
              />
              {!routineBoundsValid && (
                <p class="text-xs text-pine-love">
                  {triggerMode === 'on_reset'
                    ? 'Floor is 1-90%.'
                    : 'Trigger window is 1-24h and the floor is 1-90%.'}
                </p>
              )}
            </div>
          </>
        )}
      </div>

      <div class="flex flex-col gap-1.5">
        <label for="composer-prompt" class={labelClass}>
          Prompt
        </label>
        <textarea
          id="composer-prompt"
          name="prompt"
          class={`min-h-56 ${fieldClass}`}
          placeholder="Detailed instructions for the autonomous coding agent..."
          value={prompt}
          onInput={(event) => setPrompt((event.target as HTMLTextAreaElement).value)}
          required
        />
        <p class={hintClass}>
          The runner has no other context: state the objective and the check that proves it done.
        </p>
      </div>

      {mode === 'backlog' && (
        <details
          class="rounded-lg border border-pine-highlight bg-pine-base/40"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary class="cursor-pointer px-3 py-2 text-xs font-medium text-pine-subtle transition-colors hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden">
            Advanced Overrides
          </summary>
          <div class="grid grid-cols-1 gap-4 border-t border-pine-highlight p-3">
            <div class="flex flex-col gap-1.5">
              <label for="composer-priority" class={labelClass}>
                Priority (lower runs first)
              </label>
              <input
                id="composer-priority"
                name="priorityOrder"
                type="number"
                min={0}
                max={9999}
                step={1}
                class={`font-mono ${fieldClass}`}
                value={priority}
                aria-invalid={parseBounded(priority, 0, 9999) === null}
                onInput={(event) => setPriority((event.target as HTMLInputElement).value)}
              />
            </div>
          </div>
        </details>
      )}

      {error && (
        <p
          role="alert"
          aria-live="assertive"
          class="rounded-lg border border-pine-love/40 bg-pine-love/10 px-3 py-2 text-xs text-pine-love"
        >
          {error}
        </p>
      )}

      <div class="sticky bottom-0 z-10 -mx-4 mt-auto -mb-4 flex items-center justify-end gap-3 border-t border-pine-highlight bg-pine-surface px-4 py-3">
        <button
          type="button"
          class="cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-4 py-2 text-sm font-medium text-pine-text transition-colors hover:bg-pine-highlight/50 disabled:opacity-50"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </button>
        <button
          type="submit"
          class="cursor-pointer rounded-lg bg-pine-iris px-4 py-2 text-sm font-semibold text-pine-base transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-pine-overlay disabled:text-pine-subtle"
          disabled={submitDisabled}
        >
          {submitLabel}
        </button>
      </div>
    </form>
  );
};
