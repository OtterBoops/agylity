import type { RoutinePrMode, RoutineRepoStrategy, RoutineTriggerMode } from '../../../types';

export type ComposerMode = 'run' | 'backlog' | 'routine';

export const MODE_LABELS: Record<ComposerMode, string> = {
  run: 'Run Now',
  backlog: 'Backlog',
  routine: 'Routine',
};

export const MODES: ComposerMode[] = ['run', 'backlog', 'routine'];

export const REPO_STRATEGY_OPTIONS: Array<{
  value: RoutineRepoStrategy;
  label: string;
  hint: string;
}> = [
  { value: 'first_only', label: 'First only', hint: 'Every run targets the first repository.' },
  { value: 'round_robin', label: 'Round robin', hint: 'Each run advances to the next repository.' },
  { value: 'parallel', label: 'Parallel', hint: 'One run per repository, all at once.' },
];

export const TRIGGER_MODE_OPTIONS: Array<{
  value: RoutineTriggerMode;
  label: string;
  hint: string;
}> = [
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

export const PR_MODE_OPTIONS: Array<{
  value: RoutinePrMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'per_run',
    label: 'New PR per run',
    hint: 'Each run cuts a fresh branch and opens its own pull request.',
  },
  {
    value: 'rolling',
    label: 'Rolling PR',
    hint: 'Reuses the open tracked PR branch for this routine until it merges or closes.',
  },
];

export const fieldClass =
  'w-full rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text transition-colors outline-none focus:border-pine-iris';
export const labelClass = 'text-xs font-medium text-pine-subtle';
export const hintClass = 'text-xs text-pine-subtle';

export const INHERIT_PR_POLICY_HINT =
  'inherit — the PR policy in Settings applies at dispatch time';

export const parseBounded = (raw: string, min: number, max: number): number | null => {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < min || value > max) return null;
  return value;
};
