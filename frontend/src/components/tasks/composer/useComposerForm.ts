import { useEffect, useState } from 'preact/hooks';
import { resolveTaskTitle } from '../../../../../src/shared/titles.ts';
import { resolveModelEffort } from '../../../config/fields';
import type { RoutineTemplate } from '../../../config/routineTemplates';
import { configStore, useStore } from '../../../state';
import { useModelCatalog } from '../../../state/modelCatalogStore';
import type {
  BacklogTaskRecord,
  CascadeHop,
  PrPolicy,
  ReasoningEffort,
  RoutinePrMode,
  RoutineRepoStrategy,
  RoutineTaskRecord,
  RoutineTriggerMode,
  SwarmTask,
} from '../../../types';
import { moveOrderedItem } from '../OrderedItemList';
import { parseBounded, type ComposerMode } from './composerFields';

export type { ComposerMode } from './composerFields';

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
      continueBranch?: string;
      existingPrUrl?: string;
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
      prMode: RoutinePrMode;
      autoCreatePr: boolean;
      triggerMode: RoutineTriggerMode;
      triggerBeforeResetHours: number | null;
      minHeadroomPercent: number | null;
    };

export interface ComposerInitial {
  mode: ComposerMode;
  backlog?: BacklogTaskRecord;
  routine?: RoutineTaskRecord;
  routineTemplate?: RoutineTemplate;
  followUp?: SwarmTask;
}

interface UseComposerFormArgs {
  initial?: ComposerInitial;
  repositories: Array<{ id: string; name: string }>;
  defaultModel: string;
  submitting: boolean;
  onSubmit: (payload: ComposerPayload) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export const useComposerForm = ({
  initial,
  repositories,
  defaultModel,
  submitting,
  onSubmit,
  onDirtyChange,
}: UseComposerFormArgs) => {
  const catalog = useModelCatalog();
  const configuredEffort =
    (useStore(configStore).config.resolved?.defaultDispatchEffort as ReasoningEffort | undefined) ??
    (catalog.defaultEffort as ReasoningEffort | null) ??
    'medium';
  // Both the seeded draft and an emptied cascade fall back to the configured default model.
  const defaultChain = (): CascadeHop[] => [
    {
      model: defaultModel,
      effort: resolveModelEffort(catalog.models, defaultModel, configuredEffort).defaultEffort,
    },
  ];
  const { backlog, routine, routineTemplate, followUp } = initial ?? {};
  const lockedMode: ComposerMode | null = backlog
    ? 'backlog'
    : routine
      ? 'routine'
      : followUp
        ? 'run'
        : null;

  const singleRepoId = repositories.length === 1 ? repositories[0].id : '';
  const seedCascade: CascadeHop[] = backlog?.cascade?.length
    ? backlog.cascade
    : routine?.cascade?.length
      ? routine.cascade
      : followUp?.cascade?.length
        ? followUp.cascade
        : defaultChain();
  const startMode: ComposerMode =
    lockedMode ?? (routineTemplate ? 'routine' : (initial?.mode ?? 'run'));
  // A backlog row has no PR policy column: its stored autoCreatePr is the whole intent, and a new
  // routine starts on inherit so it follows the Settings policy at dispatch time.
  const seedPrPolicy: PrPolicy | null = routine
    ? (routine.prPolicy ?? null)
    : backlog
      ? backlog.autoCreatePr === false
        ? 'none'
        : 'docs_only'
      : followUp
        ? (followUp.prPolicy ?? 'docs_only')
        : routineTemplate
          ? routineTemplate.prPolicy
          : startMode === 'routine'
            ? null
            : 'docs_only';
  const seedPriority = backlog?.priorityOrder ?? 0;
  const seedRepo = backlog?.repositoryId ?? routine?.repositoryId ?? followUp?.repositoryId ?? '';
  // Checkbox order is the target order, so the array is seeded whole rather than filtered later.
  const seedRepositoryIds: string[] = routine?.repositoryIds?.length
    ? [...routine.repositoryIds]
    : routine?.repositoryId
      ? [routine.repositoryId]
      : singleRepoId
        ? [singleRepoId]
        : [];
  const seedRepoStrategy: RoutineRepoStrategy = routine?.repoStrategy ?? 'first_only';
  const seedTriggerMode: RoutineTriggerMode =
    routine?.triggerMode ?? routineTemplate?.triggerMode ?? 'pre_reset';
  const seedPrMode: RoutinePrMode = routine?.prMode ?? routineTemplate?.prMode ?? 'per_run';
  const seedTitle =
    backlog?.title ??
    routine?.title ??
    routineTemplate?.title ??
    (followUp?.title ? `Follow up: ${followUp.title}` : '');
  const seedPrompt = backlog?.prompt ?? routine?.prompt ?? routineTemplate?.prompt ?? '';
  const seedTriggerHours =
    routine?.triggerBeforeResetHours != null
      ? String(routine.triggerBeforeResetHours)
      : routineTemplate?.triggerBeforeResetHours != null
        ? String(routineTemplate.triggerBeforeResetHours)
        : '';
  const seedMinHeadroom =
    routine?.minHeadroomPercent != null
      ? String(routine.minHeadroomPercent)
      : routineTemplate?.minHeadroomPercent != null
        ? String(routineTemplate.minHeadroomPercent)
        : '';

  const [mode, setMode] = useState<ComposerMode>(startMode);
  const [repositoryId, setRepositoryId] = useState(seedRepo || singleRepoId);
  const [repositoryIds, setRepositoryIds] = useState<string[]>(seedRepositoryIds);
  const [repoStrategy, setRepoStrategy] = useState<RoutineRepoStrategy>(seedRepoStrategy);
  const [triggerMode, setTriggerMode] = useState<RoutineTriggerMode>(seedTriggerMode);
  const [prMode, setPrMode] = useState<RoutinePrMode>(seedPrMode);
  const [title, setTitle] = useState(seedTitle);
  const [prompt, setPrompt] = useState(seedPrompt);
  const [cascade, setCascade] = useState<CascadeHop[]>(seedCascade);
  const [prPolicy, setPrPolicy] = useState<PrPolicy | null>(seedPrPolicy);
  const [priority, setPriority] = useState(String(seedPriority));
  const [triggerHours, setTriggerHours] = useState(seedTriggerHours);
  const [minHeadroom, setMinHeadroom] = useState(seedMinHeadroom);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(initial && seedPriority !== 0));

  const isLocked = lockedMode !== null;
  const isEditing = Boolean(backlog || routine);

  // Compared as a fingerprint so a re-created cascade array does not read as an edit.
  const draftFingerprint = JSON.stringify([
    repositoryId,
    repositoryIds,
    repoStrategy,
    triggerMode,
    prMode,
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
      seedPrMode,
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

  const triggerHoursTrimmed = triggerHours.trim();
  const minHeadroomTrimmed = minHeadroom.trim();
  const triggerHoursValue =
    triggerHoursTrimmed === '' ? null : parseBounded(triggerHoursTrimmed, 1, 24);
  const minHeadroomValue =
    minHeadroomTrimmed === '' ? null : parseBounded(minHeadroomTrimmed, 1, 90);
  const triggerHoursValid =
    triggerMode === 'on_reset' || triggerHoursTrimmed === '' || triggerHoursValue !== null;
  const minHeadroomValid = minHeadroomTrimmed === '' || minHeadroomValue !== null;
  const routineBoundsValid = triggerHoursValid && minHeadroomValid;
  const primaryRepoId = repositoryIds[0] ?? '';
  const unaddedRepositories = routineRepoOptions.filter((repo) => !repositoryIds.includes(repo.id));
  const repositorySelected = mode === 'routine' ? primaryRepoId !== '' : repositoryId !== '';
  const ready = repositorySelected && prompt.trim() !== '';
  const priorityValid = parseBounded(priority, 0, 9999) !== null;
  const submitDisabled =
    submitting ||
    !ready ||
    (mode === 'routine' && !routineBoundsValid) ||
    (mode === 'backlog' && !priorityValid);

  const selectMode = (option: ComposerMode) => {
    setMode(option);
    if (option !== 'routine') {
      setPrPolicy((current) => current ?? 'docs_only');
    }
  };

  const applyRoutineTemplate = (template: RoutineTemplate) => {
    setTitle(template.title);
    setPrompt(template.prompt);
    setPrPolicy(template.prPolicy);
    setPrMode(template.prMode);
    setTriggerMode(template.triggerMode);
    setTriggerHours(
      template.triggerBeforeResetHours != null ? String(template.triggerBeforeResetHours) : ''
    );
    setMinHeadroom(String(template.minHeadroomPercent));
  };

  const removeRepository = (id: string) =>
    setRepositoryIds((current) => current.filter((entry) => entry !== id));

  const removeAllRepositories = () => setRepositoryIds([]);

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
  };

  const moveRepository = (index: number, delta: number) => {
    setRepositoryIds((current) => moveOrderedItem(current, index, delta));
  };

  const submitLabel = submitting
    ? 'Saving...'
    : isEditing
      ? 'Save Changes'
      : followUp
        ? 'Send Follow Up'
        : mode === 'run'
          ? 'Run Task'
          : mode === 'backlog'
            ? 'Add to Backlog'
            : 'Create Routine';

  const handleSubmit = (event: Event) => {
    event.preventDefault();
    if (submitDisabled) return;
    const cleanPrompt = prompt.trim();
    const cleanTitle = title.trim() || resolveTaskTitle(undefined, cleanPrompt);
    const chain: CascadeHop[] = cascade.length > 0 ? cascade : defaultChain();
    const repositoryName =
      repoOptions.find((repo) => repo.id === repositoryId)?.name ?? repositoryId;

    if (mode === 'run') {
      const followUpBranch = followUp?.branchName?.trim() || undefined;
      const followUpPrUrl = followUpBranch
        ? (followUp?.prUrl ?? followUp?.existingPrUrl)
        : undefined;
      onSubmit({
        mode: 'run',
        repositoryId,
        repositoryName,
        title: cleanTitle,
        prompt: cleanPrompt,
        cascade: chain,
        prPolicy: prPolicy ?? 'docs_only',
        autoCreatePr: prPolicy !== 'none',
        continueBranch: followUpBranch,
        existingPrUrl: followUpPrUrl,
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
      prMode,
      autoCreatePr: prPolicy !== 'none',
      triggerMode,
      triggerBeforeResetHours:
        triggerMode === 'on_reset' ? (routine?.triggerBeforeResetHours ?? null) : triggerHoursValue,
      minHeadroomPercent: minHeadroomValue,
    });
  };

  return {
    mode,
    selectMode,
    isLocked,
    isEditing,
    applyRoutineTemplate,
    repositoryId,
    setRepositoryId,
    repoOptions,
    repoStrategy,
    setRepoStrategy,
    repositoryIds,
    routineRepoOptions,
    unaddedRepositories,
    addRepository,
    addAllRepositories,
    removeRepository,
    removeAllRepositories,
    moveRepository,
    triggerMode,
    setTriggerMode,
    prMode,
    setPrMode,
    triggerHours,
    setTriggerHours,
    triggerHoursValue,
    minHeadroom,
    setMinHeadroom,
    minHeadroomValue,
    routineBoundsValid,
    title,
    setTitle,
    prompt,
    setPrompt,
    cascade,
    setCascade,
    prPolicy,
    setPrPolicy,
    priority,
    setPriority,
    advancedOpen,
    setAdvancedOpen,
    submitLabel,
    submitDisabled,
    handleSubmit,
  };
};
