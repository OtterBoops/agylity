import { faChevronDown, faExternalLinkAlt } from '@fortawesome/free-solid-svg-icons';
import { PR_POLICY_HINTS } from '../../../../src/shared/policies.ts';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { PR_POLICY_OPTIONS } from '../../config/fields';
import { ROUTINE_TEMPLATES } from '../../config/routineTemplates';
import type { PrPolicy } from '../../types';
import { Button } from '../Button';
import { Icon } from '../Icon';
import { ModelCascadeField } from './ModelCascadeField';
import { ComposerRepositoryField } from './composer/ComposerRepositoryField';
import { ComposerRoutineSchedule } from './composer/ComposerRoutineSchedule';
import { ComposerRoutineTargets } from './composer/ComposerRoutineTargets';
import {
  fieldClass,
  hintClass,
  INHERIT_PR_POLICY_HINT,
  labelClass,
  MODE_LABELS,
  MODES,
  parseBounded,
} from './composer/composerFields';
import { useComposerForm } from './composer/useComposerForm';
import type { ComposerInitial, ComposerPayload } from './composer/useComposerForm';

export type { ComposerPayload } from './composer/useComposerForm';

interface UnifiedTaskComposerProps {
  initial?: ComposerInitial;
  repositories: Array<{ id: string; name: string }>;
  defaultModel: string;
  submitting: boolean;
  error: string | null;
  onSubmit: (payload: ComposerPayload) => void;
  onCancel: () => void;
  /** Lets the drawer arm its discard guard: Esc must not silently drop a draft. */
  onDirtyChange?: (dirty: boolean) => void;
}

export const UnifiedTaskComposer = ({
  initial,
  repositories,
  defaultModel,
  submitting,
  error,
  onSubmit,
  onCancel,
  onDirtyChange,
}: UnifiedTaskComposerProps) => {
  const {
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
  } = useComposerForm({
    initial,
    repositories,
    defaultModel,
    submitting,
    onSubmit,
    onDirtyChange,
  });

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
              onClick={() => selectMode(option)}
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
        {isLocked && !initial?.followUp && (
          <span class={hintClass}>Tier: {MODE_LABELS[mode]} - fixed for an existing record.</span>
        )}
      </div>

      {mode === 'routine' && !isEditing && (
        <div class="flex flex-col gap-1.5">
          <span class={labelClass}>Start from template</span>
          <div class="flex flex-wrap gap-1.5">
            {ROUTINE_TEMPLATES.map((template) => (
              <Button
                key={template.id}
                tone="neutral"
                variant="soft"
                size="xs"
                title={template.summary}
                onClick={() => applyRoutineTemplate(template)}
              >
                {template.title}
              </Button>
            ))}
          </div>
        </div>
      )}

      {initial?.followUp?.branchName && (
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-pine-iris/40 bg-pine-iris/10 px-3 py-2 text-xs text-pine-text">
          <span>
            Pushing follow-up commits to{' '}
            <code class="font-mono text-pine-iris">{initial.followUp.branchName}</code>
          </span>
          {(initial.followUp.prUrl ?? initial.followUp.existingPrUrl) && (
            <a
              href={
                isHttpUrl(initial.followUp.prUrl ?? initial.followUp.existingPrUrl)
                  ? (initial.followUp.prUrl ?? initial.followUp.existingPrUrl)
                  : undefined
              }
              target="_blank"
              rel="noreferrer"
              class="inline-flex items-center gap-1 font-medium text-pine-iris hover:underline"
            >
              <span>Existing PR</span>
              <Icon icon={faExternalLinkAlt} class="size-2.5" />
            </a>
          )}
        </div>
      )}

      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        <ComposerRepositoryField
          mode={mode}
          repositoryId={repositoryId}
          repoOptions={repoOptions}
          repoStrategy={repoStrategy}
          onRepositoryChange={setRepositoryId}
          onRepoStrategyChange={setRepoStrategy}
        />

        <div class="flex flex-col gap-1.5">
          <label for="composer-title" class={labelClass}>
            Title (optional)
          </label>
          <input
            id="composer-title"
            name="title"
            type="text"
            autoComplete="off"
            class={fieldClass}
            placeholder="Auto-derived from prompt if left blank"
            value={title}
            onInput={(event) => setTitle((event.target as HTMLInputElement).value)}
          />
        </div>

        {mode === 'routine' && (
          <ComposerRoutineTargets
            repositoryIds={repositoryIds}
            routineRepoOptions={routineRepoOptions}
            unaddedRepositories={unaddedRepositories}
            onAddRepository={addRepository}
            onAddAllRepositories={addAllRepositories}
            onRemoveRepository={removeRepository}
            onRemoveAllRepositories={removeAllRepositories}
            onMoveRepository={moveRepository}
          />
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
          <ComposerRoutineSchedule
            triggerMode={triggerMode}
            prMode={prMode}
            triggerHours={triggerHours}
            triggerHoursValue={triggerHoursValue}
            minHeadroom={minHeadroom}
            minHeadroomValue={minHeadroomValue}
            routineBoundsValid={routineBoundsValid}
            onTriggerModeChange={setTriggerMode}
            onPrModeChange={setPrMode}
            onTriggerHoursChange={setTriggerHours}
            onMinHeadroomChange={setMinHeadroom}
          />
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
        <Button tone="neutral" variant="soft" size="md" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
        <Button type="submit" tone="iris" variant="solid" size="md" disabled={submitDisabled}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
};
