import { useState } from 'preact/hooks';
import type { IconDefinition } from '@fortawesome/free-solid-svg-icons';
import {
  autocompleteForType,
  normalizeModelId,
  resolveModelEffort,
  toDisplay,
} from '../config/fields';
import type { FieldDef } from '../config/fields';
import type { ConfigData, ReasoningEffort } from '../types';
import { deleteConfigOverride } from '../api';
import { clearDraft, configStore, setDraft } from '../state/configStore';
import { pushErrorToast } from '../state/toastStore';
import { useStore } from '../state/store';
import { Card } from './Card';
import { Icon } from './Icon';
import { ProvenanceBadge } from './settings/ProvenanceBadge';
import { SettingsToggleRow } from './SettingsToggleRow';
import { ToggleSwitch } from './ToggleSwitch';

interface SettingsFormProps {
  title: string;
  icon?: IconDefinition;
  fields: FieldDef[];
  config: ConfigData;
  onSaved: () => void;
  modelOptions?: Array<{ value: string; label: string; supportedEfforts?: ReasoningEffort[] }>;
}

const CATALOG_OPTION_KEYS = new Set(['defaultDispatchModel']);

const normalizeValueForField = (
  field: FieldDef,
  rawValue: string,
  modelIds: Array<{ id: string }>
): string =>
  field.key === 'defaultDispatchModel' ? normalizeModelId(rawValue, modelIds) : rawValue;

const autocompleteFor = (field: FieldDef): string =>
  field.autocomplete ?? autocompleteForType(field.type);

export const SettingsForm = ({
  title,
  icon,
  fields,
  config,
  onSaved,
  modelOptions = [],
}: SettingsFormProps) => {
  const { drafts } = useStore(configStore);
  const [showSecrets, setShowSecrets] = useState<Record<string, boolean>>({});

  const resolved = config.resolved || {};
  const overrides = config.overrides || {};
  const modelIds = modelOptions.map((o) => ({ id: o.value }));
  const modelEfforts = modelOptions.map((o) => ({
    id: o.value,
    supportedEfforts: o.supportedEfforts,
  }));

  const valueOf = (field: FieldDef): string => {
    const envLocked = config.sources?.[field.key] === 'env';
    if (!envLocked) {
      const draft = drafts[field.key];
      if (typeof draft === 'string') return draft;
    }
    if (field.type === 'password') return '';
    const source = envLocked ? resolved[field.key] : (overrides[field.key] ?? resolved[field.key]);
    const raw = toDisplay(source);
    return normalizeValueForField(field, raw, modelIds);
  };

  const optionsFor = (field: FieldDef): Array<{ value: string; label: string }> => {
    const fromCatalog =
      field.options && CATALOG_OPTION_KEYS.has(field.key) && modelOptions.length > 0;
    const options = fromCatalog ? modelOptions : (field.options ?? []);
    // A stored id the catalog no longer offers must still render, or the select goes blank.
    const current = valueOf(field);
    if (current !== '' && !options.some((o) => o.value === current)) {
      return [...options, { value: current, label: `${current} (not on this plan)` }];
    }
    return options;
  };

  const dispatchModelField = fields.find((f) => f.key === 'defaultDispatchModel');
  const dispatchModelId = dispatchModelField ? valueOf(dispatchModelField) : '';
  // A model with no effort variants must not offer a picker agy would reject with --effort.
  const dispatchEffortLocked =
    dispatchModelId !== '' &&
    resolveModelEffort(modelEfforts, dispatchModelId).supported.length === 0;

  const handleDropOverride = async (key: string) => {
    try {
      await deleteConfigOverride(key);
      clearDraft(key);
      onSaved();
    } catch (err: any) {
      pushErrorToast('Could not reset setting', key + ': ' + (err?.message || 'Failed to reset'));
    }
  };

  const inputClass =
    'rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text placeholder-pine-subtle transition-colors outline-none focus:border-pine-iris';

  const booleanFields = fields.filter((f) => f.type === 'boolean');
  const inputFields = fields.filter((f) => f.type !== 'boolean');

  // Preact types `autoComplete` on <form> only, so the spread is the one way to keep the attribute on a section.
  return (
    <Card as="section" {...{ autoComplete: 'off' }} class="p-6">
      <div class="mb-5 flex items-center gap-2">
        {icon && <Icon icon={icon} class="size-4.5 text-pine-iris" />}
        <h2 class="text-lg font-semibold text-pine-text">{title}</h2>
      </div>

      {booleanFields.length > 0 && (
        <div class="divide-y divide-pine-highlight/40 border-t border-pine-highlight/40">
          {booleanFields.map((f) => {
            const isEnvLocked = config.sources?.[f.key] === 'env';
            const checked = valueOf(f) === 'true';
            const hintText = f.hint;

            return (
              <SettingsToggleRow
                key={f.key}
                title={f.label}
                description={hintText}
                disabled={isEnvLocked}
                flushBottom={inputFields.length === 0}
                badges={
                  <>
                    <ProvenanceBadge
                      source={config.sources?.[f.key]}
                      isSecretSet={config.secretsMeta?.[f.key]?.isSet}
                      secret={false}
                    />
                    {Object.prototype.hasOwnProperty.call(overrides, f.key) && !isEnvLocked && (
                      <button
                        type="button"
                        class="cursor-pointer text-xs text-pine-subtle transition-colors hover:text-pine-love"
                        onClick={() => handleDropOverride(f.key)}
                      >
                        (reset)
                      </button>
                    )}
                  </>
                }
                controls={
                  <div class="flex shrink-0 items-center gap-2.5">
                    <span class="text-xs font-medium whitespace-nowrap text-pine-subtle">
                      {checked ? (f.onLabel ?? 'Allowed') : (f.offLabel ?? 'Blocked')}
                    </span>
                    <ToggleSwitch
                      size="sm"
                      checked={checked}
                      disabled={isEnvLocked}
                      onChange={(next) => setDraft(f.key, String(next))}
                      label={f.label}
                    />
                  </div>
                }
              />
            );
          })}
        </div>
      )}

      {inputFields.length > 0 && (
        <div class="grid grid-cols-1 gap-4 border-t border-pine-highlight/40 pt-4 md:grid-cols-2">
          {inputFields.map((f) => {
            const isSecret = f.type === 'password';
            const isEnvLocked = config.sources?.[f.key] === 'env';
            const isConfigured = Boolean(config.secretsMeta?.[f.key]?.isSet || resolved[f.key]);
            const placeholder = isEnvLocked
              ? isSecret
                ? '••••••••'
                : undefined
              : (f.placeholder ??
                (isSecret && isConfigured ? 'Enter new secret to update...' : undefined));
            const isEffortField = f.key === 'defaultDispatchEffort';
            const hintText =
              isEffortField && dispatchEffortLocked
                ? 'This model has no effort variants; agy runs it without --effort.'
                : f.hint;

            return (
              <div
                key={f.key}
                class={`flex flex-col gap-1.5 ${f.colSpan === 2 ? 'md:col-span-2' : ''}`}
              >
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-pine-subtle">
                  <label class="min-w-0 wrap-break-word" for={`f-${f.key}`} title={f.label}>
                    {f.label}
                  </label>
                  <span class="flex shrink-0 items-center gap-1.5">
                    <ProvenanceBadge
                      source={config.sources?.[f.key]}
                      isSecretSet={config.secretsMeta?.[f.key]?.isSet}
                      secret={isSecret}
                    />
                    {Object.prototype.hasOwnProperty.call(overrides, f.key) &&
                      !isSecret &&
                      !isEnvLocked && (
                        <button
                          type="button"
                          class="cursor-pointer text-xs text-pine-subtle transition-colors hover:text-pine-love"
                          onClick={() => handleDropOverride(f.key)}
                        >
                          (reset)
                        </button>
                      )}
                  </span>
                </div>
                {f.type === 'select' ? (
                  <select
                    id={`f-${f.key}`}
                    name={`agylity_cfg_${f.key}`}
                    autoComplete={autocompleteFor(f)}
                    class={`${inputClass} cursor-pointer disabled:cursor-not-allowed disabled:opacity-60`}
                    value={valueOf(f)}
                    disabled={isEnvLocked || (isEffortField && dispatchEffortLocked)}
                    onChange={(e) => setDraft(f.key, (e.target as HTMLSelectElement).value)}
                  >
                    {optionsFor(f).map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : isSecret ? (
                  <div class="relative flex items-center">
                    <input
                      id={`f-${f.key}`}
                      name={`agylity_cfg_${f.key}`}
                      type={showSecrets[f.key] ? 'text' : 'password'}
                      autoComplete={autocompleteFor(f)}
                      data-1p-ignore="true"
                      data-lpignore="true"
                      data-form-type="other"
                      data-bwignore="true"
                      disabled={isEnvLocked}
                      class={`${inputClass} w-full pr-24 disabled:cursor-not-allowed disabled:opacity-60`}
                      placeholder={placeholder}
                      value={valueOf(f)}
                      onInput={(e) => setDraft(f.key, (e.target as HTMLInputElement).value)}
                    />
                    <div class="absolute right-2 flex items-center gap-1">
                      {isConfigured && !isEnvLocked && (
                        <button
                          type="button"
                          class="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs font-medium text-pine-subtle transition-colors hover:text-pine-love focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
                          onClick={() => handleDropOverride(f.key)}
                        >
                          Clear
                        </button>
                      )}
                      {!isEnvLocked && (
                        <button
                          type="button"
                          aria-label={showSecrets[f.key] ? `Hide ${f.label}` : `Show ${f.label}`}
                          class="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center px-1.5 py-0.5 text-xs text-pine-subtle transition-colors hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
                          onClick={() =>
                            setShowSecrets({ ...showSecrets, [f.key]: !showSecrets[f.key] })
                          }
                        >
                          {showSecrets[f.key] ? 'Hide' : 'Show'}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <input
                    id={`f-${f.key}`}
                    name={`agylity_cfg_${f.key}`}
                    type={f.type === 'number' ? 'number' : 'text'}
                    autoComplete={autocompleteFor(f)}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    disabled={isEnvLocked}
                    class={`${inputClass} disabled:cursor-not-allowed disabled:opacity-60`}
                    placeholder={placeholder}
                    value={valueOf(f)}
                    onInput={(e) => setDraft(f.key, (e.target as HTMLInputElement).value)}
                  />
                )}
                {hintText && <p class="text-xs text-pine-subtle">{hintText}</p>}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
};
