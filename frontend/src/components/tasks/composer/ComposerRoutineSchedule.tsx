import type { RoutinePrMode, RoutineTriggerMode } from '../../../types';
import { ComposerSelect } from './ComposerSelect';
import {
  fieldClass,
  hintClass,
  labelClass,
  PR_MODE_OPTIONS,
  TRIGGER_MODE_OPTIONS,
} from './composerFields';

interface ComposerRoutineScheduleProps {
  triggerMode: RoutineTriggerMode;
  prMode: RoutinePrMode;
  triggerHours: string;
  triggerHoursValue: number | null;
  minHeadroom: string;
  minHeadroomValue: number | null;
  routineBoundsValid: boolean;
  onTriggerModeChange: (value: RoutineTriggerMode) => void;
  onPrModeChange: (value: RoutinePrMode) => void;
  onTriggerHoursChange: (value: string) => void;
  onMinHeadroomChange: (value: string) => void;
}

export const ComposerRoutineSchedule = ({
  triggerMode,
  prMode,
  triggerHours,
  triggerHoursValue,
  minHeadroom,
  minHeadroomValue,
  routineBoundsValid,
  onTriggerModeChange,
  onPrModeChange,
  onTriggerHoursChange,
  onMinHeadroomChange,
}: ComposerRoutineScheduleProps) => (
  <>
    <div class="flex flex-col gap-1.5">
      <label for="composer-pr-mode" class={labelClass}>
        PR Mode
      </label>
      <ComposerSelect
        id="composer-pr-mode"
        name="prMode"
        value={prMode}
        onChange={(value) => onPrModeChange(value as RoutinePrMode)}
      >
        {PR_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </ComposerSelect>
      <p class={hintClass}>{PR_MODE_OPTIONS.find((option) => option.value === prMode)?.hint}</p>
    </div>
    <div class="flex flex-col gap-1.5">
      <label for="composer-trigger-mode" class={labelClass}>
        Trigger
      </label>
      <ComposerSelect
        id="composer-trigger-mode"
        name="triggerMode"
        value={triggerMode}
        onChange={(value) => onTriggerModeChange(value as RoutineTriggerMode)}
      >
        {TRIGGER_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </ComposerSelect>
      <p class={hintClass}>
        {TRIGGER_MODE_OPTIONS.find((option) => option.value === triggerMode)?.hint}
      </p>
    </div>
    {triggerMode === 'pre_reset' && (
      <div class="flex flex-col gap-1.5">
        <label for="composer-trigger-hours" class={labelClass}>
          Trigger Before Reset (hours, optional)
        </label>
        <input
          id="composer-trigger-hours"
          name="triggerBeforeResetHours"
          type="number"
          min={1}
          max={24}
          step={1}
          placeholder="Global default"
          class={`font-mono ${fieldClass}`}
          value={triggerHours}
          aria-invalid={triggerHours.trim() !== '' && triggerHoursValue === null}
          onInput={(event) => onTriggerHoursChange((event.target as HTMLInputElement).value)}
        />
      </div>
    )}
    <div class="flex flex-col gap-1.5">
      <label for="composer-min-headroom" class={labelClass}>
        Min Headroom Floor (%, optional)
      </label>
      <input
        id="composer-min-headroom"
        name="minHeadroomPercent"
        type="number"
        min={1}
        max={90}
        step={1}
        placeholder="Global default"
        class={`font-mono ${fieldClass}`}
        value={minHeadroom}
        aria-invalid={minHeadroom.trim() !== '' && minHeadroomValue === null}
        onInput={(event) => onMinHeadroomChange((event.target as HTMLInputElement).value)}
      />
      {!routineBoundsValid && (
        <p class="text-xs text-pine-love">
          {triggerMode === 'on_reset'
            ? 'Floor is 1-90% (or leave blank for global default).'
            : 'Trigger window is 1-24h and floor is 1-90% (or leave blank for global defaults).'}
        </p>
      )}
    </div>
  </>
);
