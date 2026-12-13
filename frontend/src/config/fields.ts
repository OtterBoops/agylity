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
  models: Array<{ id: string }> = [],
  fallback = DEFAULT_DISPATCH_MODEL
): string => {
  if (!raw) return fallback;
  const pool = models.length > 0 ? models : FALLBACK_CATALOG;
  return pool.find((m) => raw === m.id || raw.startsWith(m.id))?.id ?? raw;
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
  id: string
): { supported: ReasoningEffort[]; defaultEffort: ReasoningEffort } => {
  const live = models.find((m) => m.id === id);
  const fallback = FALLBACK_MODEL_EFFORTS[id];
  const supported = live?.supportedEfforts
    ? [...live.supportedEfforts]
    : (fallback?.supported ?? [...ALL_EFFORTS]);
  return {
    supported: modelSupportsEffort(id, supported) ? supported : [],
    defaultEffort: live?.defaultEffort ?? fallback?.defaultEffort ?? 'medium',
  };
};

export const DISPATCH_SAFETY_FIELDS: FieldDef[] = [
  {
    key: 'defaultDispatchModel',
    label: 'Default dispatch model',
    type: 'select',
    options: MODEL_OPTIONS,
    hint: 'Explicit model passed via --model when dispatching tasks (prevents accidental Claude drain).',
  },
  {
    key: 'defaultDispatchEffort',
    label: 'Default reasoning effort',
    type: 'select',
    options: EFFORT_OPTIONS,
    hint: 'Reasoning effort level passed to agy --effort.',
  },
  {
    key: 'minDispatchHeadroomPercent',
    label: 'AI safety floor (%)',
    type: 'number',
    hint: 'Block dispatches while quota is below this floor to prevent paid overages (default: 10). Set to 0 to disable the floor.',
  },
  {
    key: 'allowOverage',
    label: 'Allow billable overage',
    type: 'boolean',
    hint: 'Whether usage past 0% quota may draw purchased credits. The language server does not report this, so set it to match your account.',
  },
];

export const SCHEDULING_FIELDS: FieldDef[] = [
  {
    key: 'routinesEnabled',
    label: 'Routine automation',
    type: 'boolean',
    onLabel: 'Enabled',
    offLabel: 'Disabled',
    hint: 'Master switch for Tier 3 routine tasks. When disabled, no routine fires regardless of its own toggle.',
  },
  {
    key: 'quotaBurnMaxHours',
    label: 'Routine pre-reset window (hours)',
    type: 'number',
    placeholder: '4',
    hint: 'Maximum hours remaining before pool reset to trigger scheduled maintenance routines (default: 4h).',
  },
  {
    key: 'quotaBurnMinHeadroomPercent',
    label: 'Routine minimum headroom floor (%)',
    type: 'number',
    placeholder: '30',
    hint: 'Minimum remaining pool quota required to trigger scheduled maintenance routines (default: 30%).',
  },
  {
    key: 'backlogMinHeadroomPercent',
    label: 'Backlog minimum headroom (%)',
    type: 'number',
    placeholder: '40',
    hint: 'Minimum remaining pool quota required to spawn a backlog task (default: 40%). The global AI safety floor still applies whenever it is higher.',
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
    hint: 'How many Tier 2 backlog items the autonomous scheduler may run at once, bounded by online enabled runners.',
  },
];

export const GIT_GITHUB_FIELDS: FieldDef[] = [
  {
    key: 'gitAuthorName',
    label: 'Commit author name',
    type: 'text',
    placeholder: 'OtterBoops',
    hint: 'Name runners commit as. Falls back to the environment, then to the account behind the GitHub token.',
  },
  {
    key: 'gitAuthorEmail',
    label: 'Commit author email',
    type: 'text',
    placeholder: '12345+OtterBoops@users.noreply.github.com',
    hint: 'Address runners commit with, resolved in the same order. Any other identity is rewritten before the push.',
  },
  {
    key: 'githubToken',
    label: 'GitHub token',
    type: 'password',
    colSpan: 2,
    hint: 'Encrypted at rest with AES-256-GCM. Used for branch pushes, pull requests, issue filing and backlog sync. The coordinator leases it to runners per task, so runners no longer need their own copy.',
  },
  {
    key: 'githubBacklogLabel',
    label: 'GitHub backlog label',
    type: 'text',
    placeholder: 'backlog',
    hint: 'Issue label the GitHub backlog sync imports as pending work (default: backlog).',
  },
  {
    key: 'prPolicy',
    label: 'Pull Request policy',
    type: 'select',
    options: PR_POLICY_OPTIONS,
    hint: 'Restricts autonomous tasks (routines and pre-reset triggers) from opening code PRs. Code issues are filed as GitHub Issues instead.',
  },
];

export const RUNNER_AUTH_FIELDS: FieldDef[] = [
  {
    key: 'runnerSharedSecret',
    label: 'Fallback shared runner secret (optional)',
    type: 'password',
    colSpan: 2,
    hint: 'Encrypted at rest with AES-256-GCM. Optional fallback token alongside per-runner registration tokens.',
  },
  {
    key: 'allowTokenlessRunner',
    label: 'Allow tokenless runners',
    type: 'boolean',
    onLabel: 'Allowed',
    offLabel: 'Blocked',
    hint: 'Only applies to remotes that are not GitHub. Leave this off for GitHub repositories: their rounds need the coordinator-held token.',
  },
];

/** Every coordinator field in one list, for settings search and the unregistered-key check. */
export const COORDINATOR_FIELDS: FieldDef[] = [
  ...DISPATCH_SAFETY_FIELDS,
  ...SCHEDULING_FIELDS,
  ...GIT_GITHUB_FIELDS,
  ...RUNNER_AUTH_FIELDS,
];

export const INSTANCE_FIELDS: FieldDef[] = [
  {
    key: 'baseUrl',
    label: 'Instance base URL',
    type: 'text',
    colSpan: 2,
    placeholder: 'https://agylity.example.com',
    hint: 'Public origin of the dashboard, used for clickable links in Discord and webhook embeds. Trailing slashes are stripped. Leave empty for plain, unlinked embeds.',
  },
];

export const DISCORD_OWNER_FIELDS: FieldDef[] = [
  {
    key: 'discordOwnerUserId',
    label: 'Discord owner user ID',
    type: 'text',
    colSpan: 2,
    placeholder: 'e.g. 123456789012345678',
    hint: 'The single Discord user allowed to query quotas and trigger tasks. Left empty, the first Discord user to interact is pinned for the session.',
  },
];

export const SENTRY_GENERAL_FIELDS: FieldDef[] = [
  {
    key: 'quotaCheckIntervalSeconds',
    label: 'Polling interval (seconds)',
    type: 'number',
    hint: 'How often to check rolling quota (default: 60s, minimum: 15s).',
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
    hint: 'Only fire milestones if at least this much quota remains unused (default: 25).',
  },
];

export const NETWORK_SECURITY_FIELDS: FieldDef[] = [
  {
    key: 'allowedIpRanges',
    label: 'Allowed IP Ranges / CIDRs (Whitelist)',
    type: 'list',
    placeholder: '127.0.0.1, 192.168.0.0/16, 198.51.100.42',
    hint: 'Leave empty to allow all incoming traffic (off by default). When entries are added, all non-whitelisted IPs receive HTTP 403 Forbidden.',
  },
  {
    key: 'trustedProxies',
    label: 'Trust Reverse Proxy Headers (Cloudflare / Caddy)',
    type: 'select',
    options: [
      { value: 'false', label: 'Disabled (Direct socket remoteAddress)' },
      { value: 'true', label: 'Enabled (Honour only the header selected below)' },
    ],
    hint: 'Resolves the client IP from the single proxy header selected in the field below; the other proxy headers are ignored.',
  },
  {
    key: 'trustedProxyHeader',
    label: 'Trusted Proxy Header',
    type: 'select',
    options: [
      { value: 'xff', label: 'X-Forwarded-For (default)' },
      { value: 'cf-connecting-ip', label: 'CF-Connecting-IP (Cloudflare)' },
      { value: 'x-real-ip', label: 'X-Real-IP (nginx/Caddy set_real_ip)' },
    ],
    hint: 'The selected header is the only one trusted; a value in either of the other two is ignored.',
  },
];

export const TELEMETRY_OVERRIDE_FIELDS: FieldDef[] = [
  {
    key: 'antigravityEndpointUrl',
    label: 'Language Server RPC URL',
    type: 'text',
    placeholder: 'http://127.0.0.1:60643',
    hint: 'Custom Antigravity Language Server Connect-RPC URL (optional).',
  },
];

export const RUNTIME_FIELDS: FieldDef[] = [
  {
    key: 'agyUpdateIntervalHours',
    label: 'Antigravity CLI refresh interval (hours)',
    type: 'number',
    placeholder: '24',
    hint: 'Hours between background agy update runs on this coordinator; 0 disables them. Runners read AGY_UPDATE_INTERVAL_HOURS from their own environment.',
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
    hint: 'Verbosity of the daemon log stream and the in-memory log buffer. Applies immediately.',
  },
];

export const ALL_SETTINGS_FIELDS: FieldDef[] = [
  ...INSTANCE_FIELDS,
  ...DISCORD_OWNER_FIELDS,
  ...SENTRY_GENERAL_FIELDS,
  ...COORDINATOR_FIELDS,
  ...NETWORK_SECURITY_FIELDS,
  ...TELEMETRY_OVERRIDE_FIELDS,
  ...RUNTIME_FIELDS,
];
