import type { ModelCatalogEntry, ReasoningEffort } from '../types';
import {
  ALL_EFFORTS,
  CANONICAL_AGY_MODELS,
  DEFAULT_DISPATCH_MODEL,
  modelSupportsEffort,
} from '../../../src/shared/models.ts';
import type { PrPolicy } from '../../../src/shared/contracts.ts';
import { PR_POLICIES } from '../../../src/shared/policies.ts';

export interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'number' | 'list' | 'select' | 'password' | 'boolean';
  itemType?: 'number';
  hint?: string;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
  onLabel?: string;
  offLabel?: string;
  colSpan?: 1 | 2;
  autocomplete?: string;
}

export const MODEL_OPTIONS: Array<{ value: string; label: string }> = CANONICAL_AGY_MODELS.map(
  (model) => ({ value: model.id, label: model.label })
);

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
};

export const EFFORT_OPTIONS: Array<{
  value: ReasoningEffort;
  label: string;
}> = ALL_EFFORTS.map((effort) => ({ value: effort, label: EFFORT_LABELS[effort] }));

export const EFFORT_CODES: Record<ReasoningEffort, string> = {
  low: 'L',
  medium: 'M',
  high: 'H',
  xhigh: 'XH',
};

export const PR_POLICY_OPTIONS: Array<{ value: PrPolicy; label: string }> = PR_POLICIES.map(
  (policy) => ({ value: policy.value, label: policy.label })
);

const FALLBACK_CATALOG = MODEL_OPTIONS.map((m) => ({ id: m.value }));

export const toDisplay = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  return Array.isArray(value) ? value.join(', ') : String(value);
};

export const normalizeModelId = (
  raw: string | undefined,
  models: Array<{ id: string }> = []
): string => {
  if (!raw) return DEFAULT_DISPATCH_MODEL;
  const pool = models.length > 0 ? models : FALLBACK_CATALOG;
  const exact = pool.find((m) => raw === m.id);
  if (exact) return exact.id;
  const prefixed = pool
    .filter((m) => raw.startsWith(m.id))
    .sort((a, b) => b.id.length - a.id.length)[0];
  return prefixed?.id ?? raw;
};

export const autocompleteForType = (type: FieldDef['type']): string =>
  type === 'password' ? 'new-password' : 'off';

const FALLBACK_MODEL_EFFORTS: Record<
  string,
  { supported: ReasoningEffort[]; defaultEffort: ReasoningEffort }
> = Object.fromEntries(
  CANONICAL_AGY_MODELS.map((model) => [
    model.id,
    { supported: [...(model.supportedEfforts ?? ALL_EFFORTS)], defaultEffort: model.defaultEffort },
  ])
);

export const resolveModelEffort = (
  models: Array<Pick<ModelCatalogEntry, 'id'> & Partial<ModelCatalogEntry>>,
  id: string,
  preferredEffort?: ReasoningEffort | null
): { supported: ReasoningEffort[]; defaultEffort: ReasoningEffort } => {
  const live = models.find((m) => m.id === id);
  const fallback = FALLBACK_MODEL_EFFORTS[id];
  const rawSupported = live?.supportedEfforts
    ? [...live.supportedEfforts]
    : (fallback?.supported ?? [...ALL_EFFORTS]);
  const supported = modelSupportsEffort(id, rawSupported) ? rawSupported : [];
  const defaultEffort: ReasoningEffort =
    preferredEffort && supported.includes(preferredEffort)
      ? preferredEffort
      : supported.includes('medium')
        ? 'medium'
        : (live?.defaultEffort ?? fallback?.defaultEffort ?? supported[0] ?? 'medium');
  return {
    supported,
    defaultEffort,
  };
};

export const DISPATCH_SAFETY_FIELDS: FieldDef[] = [
  {
    key: 'defaultDispatchModel',
    label: 'Default dispatch model',
    type: 'select',
    options: MODEL_OPTIONS,
    hint: 'Default model used when a dispatch names none; Claude options bill the Claude pool.',
  },
  {
    key: 'defaultDispatchEffort',
    label: 'Default reasoning effort',
    type: 'select',
    options: EFFORT_OPTIONS,
    hint: 'Reasoning effort passed to agy --effort when the model supports it.',
  },
  {
    key: 'minDispatchHeadroomPercent',
    label: 'AI safety floor (%)',
    type: 'number',
    hint: 'Blocks dispatch below this headroom to prevent paid overages (default: 10; 0 disables).',
  },
  {
    key: 'allowOverage',
    label: 'Allow billable overage',
    type: 'boolean',
    hint: 'Manual account-billing posture flag for the UI badge (neither ACP nor the CLI exposes the account overage switch). Does not bypass dispatch safety gates; per-request allowOverage overrides them.',
  },
];

export const SCHEDULING_FIELDS: FieldDef[] = [
  {
    key: 'routinesEnabled',
    label: 'Routine automation',
    type: 'boolean',
    colSpan: 2,
    onLabel: 'Enabled',
    offLabel: 'Disabled',
    hint: 'Master switch for routine tasks; off keeps every routine idle.',
  },
  {
    key: 'quotaBurnMaxHours',
    label: 'Routine pre-reset window (hours)',
    type: 'number',
    placeholder: '12',
    hint: 'Fallback pre-reset window for routines that set none (default: 12h).',
  },
  {
    key: 'quotaBurnMinHeadroomPercent',
    label: 'Pre-reset dispatch floor (%)',
    type: 'number',
    placeholder: '30',
    hint: 'Minimum headroom for manual pre-reset dispatch and fallback floor for routines that set none (default: 30%).',
  },
  {
    key: 'autonomyQuenchMinutes',
    label: 'Autonomy quench after manual dispatch (min)',
    type: 'number',
    placeholder: '120',
    hint: 'Pause autonomous backlog and routines after a manual immediate run; 0 disables automatic quench (default: 120m).',
  },
  {
    key: 'backlogAutoDispatch',
    label: 'Auto-dispatch backlog',
    type: 'boolean',
    hint: 'When off (default), synced backlog items stay staged until you click Run Backlog or dispatch a card manually.',
  },
  {
    key: 'backlogMinHeadroomPercent',
    label: 'Backlog minimum headroom (%)',
    type: 'number',
    placeholder: '40',
    hint: 'Backlog spawn floor (default: 40%); the global safety floor still wins when higher.',
  },
  {
    key: 'backlogConcurrency',
    label: 'Backlog concurrency',
    type: 'select',
    options: [
      { value: 'per_repo', label: 'One per repository (Parallel across repos, serial per repo)' },
      { value: 'single', label: 'One globally (Single backlog task at a time)' },
      { value: 'per_runner', label: 'One per online runner (Parallel even on the same repo)' },
    ],
    hint: 'Cap on active backlog tasks, bounded by online enabled runners.',
  },
];

export const GIT_GITHUB_FIELDS: FieldDef[] = [
  {
    key: 'gitAuthorName',
    label: 'Commit author name',
    type: 'text',
    placeholder: 'OtterBoops',
    hint: 'Commit author name; falls back to the environment, then the GitHub token account.',
  },
  {
    key: 'gitAuthorEmail',
    label: 'Commit author email',
    type: 'text',
    placeholder: '12345+OtterBoops@users.noreply.github.com',
    hint: 'Commit author email with the same fallback order; any other identity is rewritten before push.',
  },
  {
    key: 'githubToken',
    label: 'GitHub token',
    type: 'password',
    colSpan: 2,
    hint: 'Encrypted at rest; covers pushes, PRs, issues and backlog sync, and is leased per task to runners.',
  },
  {
    key: 'githubBacklogLabel',
    label: 'GitHub backlog label',
    type: 'text',
    placeholder: 'agylity',
    hint: 'Issue label the backlog sync imports as pending work (default: agylity).',
  },
  {
    key: 'githubBacklogSyncIntervalMinutes',
    label: 'GitHub backlog sync interval (minutes)',
    type: 'number',
    placeholder: '0',
    hint: 'Automatic background GitHub issue sync interval; 0 disables scheduled sync.',
  },
  {
    key: 'prPolicy',
    label: 'Pull Request policy',
    type: 'select',
    options: PR_POLICY_OPTIONS,
    hint: 'Restricts autonomous runs (routines and pre-reset) from opening code PRs; code issues are filed instead.',
  },
  {
    key: 'githubFooterEnabled',
    label: 'GitHub attribution footer',
    type: 'boolean',
    onLabel: 'Enabled',
    offLabel: 'Hidden',
    hint: 'Appends a muted Agylity and independent-review footer to PRs, issues, and comments; off uses only an invisible issue marker.',
  },
  {
    key: 'prAutoHealEnabled',
    label: 'PR CI & conflict auto-heal',
    type: 'boolean',
    onLabel: 'Enabled',
    offLabel: 'Disabled',
    hint: 'Polls open tracked PRs every 5 minutes and dispatches one bounded continuation run per failing or conflicted commit SHA (skips PRs updated by another author).',
  },
];

export const COORDINATOR_FIELDS: FieldDef[] = [
  ...DISPATCH_SAFETY_FIELDS,
  ...SCHEDULING_FIELDS,
  ...GIT_GITHUB_FIELDS,
];

export const INSTANCE_FIELDS: FieldDef[] = [
  {
    key: 'baseUrl',
    label: 'Instance base URL',
    type: 'text',
    placeholder: 'https://agylity.example.com',
    hint: 'Public origin for links in Discord and webhook embeds; trailing slashes are stripped, empty leaves embeds unlinked.',
  },
  {
    key: 'logLevel',
    label: 'Log level',
    type: 'select',
    options: [
      { value: 'debug', label: 'Debug' },
      { value: 'info', label: 'Info' },
      { value: 'warn', label: 'Warn' },
      { value: 'error', label: 'Error' },
    ],
    hint: 'Applies immediately to the daemon log stream and in-memory log buffer.',
  },
];

export const DISCORD_OWNER_FIELDS: FieldDef[] = [
  {
    key: 'discordOwnerUserId',
    label: 'Discord owner user ID',
    type: 'text',
    colSpan: 2,
    placeholder: 'e.g. 123456789012345678',
    hint: 'The only Discord user allowed to query quotas and trigger tasks; empty pins the first interacting user for the session.',
  },
];

export const SENTRY_GENERAL_FIELDS: FieldDef[] = [
  {
    key: 'quotaCheckIntervalSeconds',
    label: 'Polling interval (seconds)',
    type: 'number',
    hint: 'How often to poll rolling quota (default: 60s, minimum: 15s).',
  },
  {
    key: 'quotaMilestoneHours',
    label: 'Alert milestones (hours before reset)',
    type: 'list',
    itemType: 'number',
    placeholder: '48, 24, 12',
    hint: 'Comma-separated hours before reset to trigger warnings.',
  },
  {
    key: 'quotaAlertThresholdPercent',
    label: 'Alert quota threshold (%)',
    type: 'number',
    hint: 'Minimum unused quota to fire milestones (default: 25%).',
  },
];

export const ALL_SETTINGS_FIELDS: FieldDef[] = [
  ...INSTANCE_FIELDS,
  ...DISCORD_OWNER_FIELDS,
  ...SENTRY_GENERAL_FIELDS,
  ...COORDINATOR_FIELDS,
];
