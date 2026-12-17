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
    hint: 'Whether usage past 0% quota may draw purchased credits; the language server does not report this, so match your account.',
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
    placeholder: '4',
    hint: 'Fallback pre-reset window for routines that set none (default: 4h).',
  },
  {
    key: 'quotaBurnMinHeadroomPercent',
    label: 'Routine minimum headroom floor (%)',
    type: 'number',
    placeholder: '30',
    hint: 'Minimum headroom for pre-reset dispatch once its window opens (default: 30%).',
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
    placeholder: 'backlog',
    hint: 'Issue label the backlog sync imports as pending work (default: backlog).',
  },
  {
    key: 'prPolicy',
    label: 'Pull Request policy',
    type: 'select',
    options: PR_POLICY_OPTIONS,
    hint: 'Restricts autonomous runs (routines and pre-reset) from opening code PRs; code issues are filed instead.',
  },
];

export const RUNNER_AUTH_FIELDS: FieldDef[] = [
  {
    key: 'runnerSharedSecret',
    label: 'Fallback shared runner secret (optional)',
    type: 'password',
    colSpan: 2,
    hint: 'Encrypted at rest; optional fallback token beside per-runner registration tokens.',
  },
  {
    key: 'allowTokenlessRunner',
    label: 'Allow tokenless runners',
    type: 'boolean',
    onLabel: 'Allowed',
    offLabel: 'Blocked',
    hint: 'Only for non-GitHub remotes; leave off for GitHub repos, which need the coordinator-held token.',
  },
];

/** All coordinator fields combined for `ALL_SETTINGS_FIELDS` indexing. */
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
    hint: 'Public origin for links in Discord and webhook embeds; trailing slashes are stripped, empty leaves embeds unlinked.',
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

export const NETWORK_SECURITY_FIELDS: FieldDef[] = [
  {
    key: 'allowedIpRanges',
    label: 'Allowed IP Ranges / CIDRs (Whitelist)',
    type: 'list',
    placeholder: '127.0.0.1, 192.168.0.0/16, 198.51.100.42',
    hint: 'Empty allows all traffic; otherwise non-whitelisted IPs receive HTTP 403.',
  },
  {
    key: 'trustedProxies',
    label: 'Trust Reverse Proxy Headers (Cloudflare / Caddy)',
    type: 'select',
    options: [
      { value: 'false', label: 'Disabled (Direct socket remoteAddress)' },
      { value: 'true', label: 'Enabled (Honour only the header selected below)' },
    ],
    hint: 'Resolve the client IP from the single proxy header below; other proxy headers are ignored.',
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
    hint: 'Only this header is trusted; values in either other header are ignored.',
  },
];

export const TELEMETRY_OVERRIDE_FIELDS: FieldDef[] = [
  {
    key: 'antigravityEndpointUrl',
    label: 'Language Server RPC URL',
    type: 'text',
    placeholder: 'http://127.0.0.1:60643',
    hint: 'Optional custom Connect-RPC endpoint; leave empty for the CLI probe and local IDE fallback.',
  },
];

export const RUNTIME_FIELDS: FieldDef[] = [
  {
    key: 'agyUpdateIntervalHours',
    label: 'Antigravity CLI refresh interval (hours)',
    type: 'number',
    placeholder: '24',
    hint: 'Hours between background agy updates on the coordinator; 0 disables. Runners read AGY_UPDATE_INTERVAL_HOURS from their own environment.',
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

export const ALL_SETTINGS_FIELDS: FieldDef[] = [
  ...INSTANCE_FIELDS,
  ...DISCORD_OWNER_FIELDS,
  ...SENTRY_GENERAL_FIELDS,
  ...COORDINATOR_FIELDS,
  ...NETWORK_SECURITY_FIELDS,
  ...TELEMETRY_OVERRIDE_FIELDS,
  ...RUNTIME_FIELDS,
];
