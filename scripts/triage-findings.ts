import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type Tool = 'eslint' | 'knip' | 'semgrep' | 'codeql';
export type IssueLabel = 'backlog' | 'manual-review';

export interface Finding {
  tool: Tool;
  ruleId: string;
  file: string;
  line: number;
  message: string;
}

export interface ExistingIssueView {
  number: number;
  body: string | null;
}

export interface PlannedIssue {
  finding: Finding;
  label: IssueLabel;
  fingerprint: string;
  title: string;
  body: string;
}

export interface TriageDeps {
  listExistingIssues: () => Promise<readonly ExistingIssueView[]>;
  fileIssue: (issue: PlannedIssue) => Promise<{ number: number; url?: string }>;
}

export interface TriageOptions {
  maxIssues?: number;
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface TriageResult {
  findings: readonly Finding[];
  duplicates: readonly Finding[];
  planned: readonly PlannedIssue[];
  capped: readonly Finding[];
  filed: readonly { fingerprint: string; number: number; url?: string }[];
}

export interface CliOptions {
  eslintPath: string;
  knipPath: string;
  semgrepPath: string;
  codeqlPath: string;
  maxIssues: number;
  dryRun: boolean;
  root: string;
  repo: string | undefined;
}

const DEFAULT_MAX_ISSUES = 3;
const FINGERPRINT_MARKER_RE = /<!--\s*(?:triage|hermes-fix)-fingerprint:\s*([^\s]+)\s*-->/;

// manual-review issues carry the same marker; without them the weekly run would refile every sensitive finding.
const FINGERPRINT_LABELS: readonly IssueLabel[] = ['backlog', 'manual-review'];

const SENSITIVE_TOKENS: ReadonlySet<string> = new Set([
  'auth',
  'authentication',
  'authorization',
  'authorize',
  'oauth',
  'oauth2',
  'oidc',
  'saml',
  'login',
  'logout',
  'session',
  'sessions',
  'password',
  'passwords',
  'passwd',
  'secret',
  'secrets',
  'credential',
  'credentials',
  'token',
  'tokens',
  'apikey',
  'crypto',
  'cryptography',
  'cipher',
  'ciphers',
  'encrypt',
  'encryption',
  'decrypt',
  'decryption',
  'hash',
  'hashing',
  'hmac',
  'jwt',
  'jwk',
  'key',
  'keys',
  'keypair',
  'tls',
  'ssl',
  'migration',
  'migrations',
  'migrate',
  'env',
  'environment',
  'dotenv',
]);

const KNIP_MESSAGES: Readonly<Record<string, string>> = {
  dependencies: 'Unused dependency',
  devDependencies: 'Unused dev dependency',
  optionalPeerDependencies: 'Unused optional peer dependency',
  unlisted: 'Unlisted dependency',
  binaries: 'Unused binary',
  unresolved: 'Unresolved import',
  exports: 'Unused export',
  nsExports: 'Unused namespace export',
  types: 'Unused type export',
  nsTypes: 'Unused namespace type',
  duplicates: 'Duplicate export',
  enumMembers: 'Unused enum member',
  classMembers: 'Unused class member',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const asLine = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

const hasPathPrefix = (value: string, prefix: string): boolean => {
  const head = value.slice(0, prefix.length);
  const matches = /^[a-zA-Z]:\//.test(prefix)
    ? head.toLowerCase() === prefix.toLowerCase()
    : head === prefix;
  return matches && (value.length === prefix.length || value[prefix.length] === '/');
};

export const normalizeRepoPath = (value: string, root?: string): string => {
  const normalizedRoot = root?.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  let normalized = value.trim().replace(/\\/g, '/');
  if (normalizedRoot && hasPathPrefix(normalized, normalizedRoot)) {
    normalized = normalized.slice(normalizedRoot.length);
  }
  return normalized
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
};

export const parseEslintReport = (report: unknown, root = ''): Finding[] => {
  if (!Array.isArray(report)) return [];
  const findings: Finding[] = [];
  for (const entry of report) {
    if (!isRecord(entry)) continue;
    const file = asString(entry.filePath);
    if (!file) continue;
    const messages = Array.isArray(entry.messages) ? entry.messages : [];
    for (const message of messages) {
      if (!isRecord(message)) continue;
      const ruleId =
        asString(message.ruleId) ?? (message.fatal === true ? 'parse-error' : undefined);
      // ESLint emits non-fatal null ruleIds for ignored files; those are not findings.
      if (!ruleId) continue;
      findings.push({
        tool: 'eslint',
        ruleId,
        file: normalizeRepoPath(file, root),
        line: asLine(message.line) ?? 1,
        message: asString(message.message) ?? `ESLint reported ${ruleId}.`,
      });
    }
  }
  return findings;
};

interface KnipEntry {
  name: string;
  line: number;
}

const knipEntry = (item: Record<string, unknown>): KnipEntry => ({
  name: asString(item.name) ?? asString(item.symbol) ?? '(unnamed)',
  line: asLine(item.line) ?? 1,
});

const knipEntries = (value: unknown): KnipEntry[] => {
  if (Array.isArray(value)) {
    return value.flatMap((item) => (isRecord(item) ? [knipEntry(item)] : []));
  }
  if (isRecord(value)) return Object.values(value).flatMap(knipEntries);
  return [];
};

export const parseKnipReport = (report: unknown, root = ''): Finding[] => {
  if (!isRecord(report)) return [];
  const findings: Finding[] = [];
  const unusedFiles = Array.isArray(report.files) ? report.files : [];
  for (const entry of unusedFiles) {
    const raw =
      typeof entry === 'string' ? entry : isRecord(entry) ? asString(entry.name) : undefined;
    if (!raw) continue;
    findings.push({
      tool: 'knip',
      ruleId: 'unused-file',
      file: normalizeRepoPath(raw, root),
      line: 1,
      message: 'Knip found a file no entry point reaches.',
    });
  }
  const issues = Array.isArray(report.issues) ? report.issues : [];
  for (const issue of issues) {
    if (!isRecord(issue)) continue;
    const file = asString(issue.file);
    if (!file) continue;
    for (const category of Object.keys(issue)) {
      if (category === 'file') continue;
      for (const entry of knipEntries(issue[category])) {
        findings.push({
          tool: 'knip',
          ruleId: category,
          file: normalizeRepoPath(file, root),
          line: entry.line,
          message: `${KNIP_MESSAGES[category] ?? `Knip ${category}`}: ${entry.name}`,
        });
      }
    }
  }
  return findings;
};

export const parseSemgrepReport = (report: unknown, root = ''): Finding[] => {
  if (!isRecord(report) || !Array.isArray(report.results)) return [];
  const findings: Finding[] = [];
  for (const result of report.results) {
    if (!isRecord(result)) continue;
    const file = asString(result.path);
    if (!file) continue;
    const start = isRecord(result.start) ? result.start : {};
    const extra = isRecord(result.extra) ? result.extra : {};
    const ruleId = asString(result.check_id) ?? 'semgrep-rule';
    findings.push({
      tool: 'semgrep',
      ruleId,
      file: normalizeRepoPath(file, root),
      line: asLine(start.line) ?? 1,
      message: asString(extra.message) ?? `Semgrep matched ${ruleId}.`,
    });
  }
  return findings;
};

export const parseCodeqlReport = (report: unknown, root = ''): Finding[] => {
  if (!Array.isArray(report)) return [];
  // `gh api --paginate --slurp` yields an array of per-page arrays.
  const alerts = report.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
  const findings: Finding[] = [];
  for (const alert of alerts) {
    if (!isRecord(alert)) continue;
    const instance = isRecord(alert.most_recent_instance) ? alert.most_recent_instance : {};
    const location = isRecord(instance.location) ? instance.location : {};
    const file = asString(location.path);
    if (!file) continue;
    const rule = isRecord(alert.rule) ? alert.rule : {};
    const instanceMessage = isRecord(instance.message) ? instance.message : {};
    const ruleId = asString(rule.id) ?? 'codeql-alert';
    const message = asString(instanceMessage.text) ?? asString(rule.description);
    findings.push({
      tool: 'codeql',
      ruleId,
      file: normalizeRepoPath(file, root),
      line: asLine(location.start_line) ?? 1,
      message: message ?? `CodeQL reported ${ruleId}.`,
    });
  }
  return findings;
};

const fingerprintPart = (value: string): string => value.trim().replace(/\s+/g, '-');

export const fingerprintFinding = (finding: Finding): string =>
  [finding.tool, fingerprintPart(finding.ruleId), fingerprintPart(finding.file)].join(':');

export const extractFingerprint = (body: string | null | undefined): string | undefined => {
  if (!body) return undefined;
  return FINGERPRINT_MARKER_RE.exec(body)?.[1];
};

export const collectKnownFingerprints = (issues: readonly ExistingIssueView[]): Set<string> => {
  const fingerprints = new Set<string>();
  for (const issue of issues) {
    const fingerprint = extractFingerprint(issue.body);
    if (fingerprint) fingerprints.add(fingerprint);
  }
  return fingerprints;
};

const tokenizeSegment = (segment: string): string[] => {
  const tokens: string[] = [];
  for (const piece of segment.split(/[^A-Za-z0-9.]+/)) {
    for (const dotted of piece.split('.')) {
      for (const word of dotted.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ')) {
        if (word) tokens.push(word.toLowerCase());
      }
    }
  }
  return tokens;
};

export const sensitivePathMatches = (file: string): string[] => {
  const matches: string[] = [];
  for (const segment of file.replace(/\\/g, '/').split('/')) {
    for (const token of tokenizeSegment(segment)) {
      if (SENSITIVE_TOKENS.has(token) && !matches.includes(token)) matches.push(token);
    }
  }
  return matches;
};

export const classifyFinding = (finding: Finding): IssueLabel =>
  sensitivePathMatches(finding.file).length > 0 ? 'manual-review' : 'backlog';

const shellArgument = (value: string): string =>
  /[\s"']/.test(value) ? JSON.stringify(value) : value;

const reproduceCommand = (finding: Finding): string => {
  switch (finding.tool) {
    case 'eslint':
      return `npx eslint ${shellArgument(finding.file)}`;
    case 'knip':
      return 'npx knip';
    case 'semgrep':
      return `semgrep scan --config p/default ${shellArgument(finding.file)}`;
    case 'codeql':
      return 'gh api repos/{owner}/{repo}/code-scanning/alerts?state=open&tool_name=CodeQL';
  }
};

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}...`;

export const buildIssueBody = (finding: Finding): string => {
  const fingerprint = fingerprintFinding(finding);
  const label = classifyFinding(finding);
  const sensitive = sensitivePathMatches(finding.file);
  const routing =
    label === 'manual-review'
      ? `Sensitive path (${sensitive.join(', ')}) — routed to \`manual-review\`; a human must approve any change here.`
      : 'Routed to `backlog` for automated remediation.';
  return [
    '## Automated security triage',
    '',
    '| Tool | Rule | File | Line |',
    '| --- | --- | --- | --- |',
    `| \`${finding.tool}\` | \`${finding.ruleId}\` | \`${finding.file}\` | ${finding.line} |`,
    '',
    '### Message',
    '',
    '~~~~text',
    truncate(finding.message, 4000),
    '~~~~',
    '',
    '### Reproduce',
    '',
    '```bash',
    reproduceCommand(finding),
    '```',
    '',
    '### Routing',
    '',
    routing,
    '',
    `<!-- triage-fingerprint: ${fingerprint} -->`,
    '',
  ].join('\n');
};

const buildIssueTitle = (finding: Finding): string =>
  truncate(`[${finding.tool}] ${finding.ruleId} in ${finding.file}`, 120);

export const dedupeFindings = (
  findings: readonly Finding[],
  knownFingerprints: ReadonlySet<string>
): { fresh: Finding[]; duplicates: Finding[] } => {
  const seen = new Set(knownFingerprints);
  const fresh: Finding[] = [];
  const duplicates: Finding[] = [];
  for (const finding of findings) {
    const fingerprint = fingerprintFinding(finding);
    if (seen.has(fingerprint)) {
      duplicates.push(finding);
      continue;
    }
    seen.add(fingerprint);
    fresh.push(finding);
  }
  return { fresh, duplicates };
};

export const applyIssueCap = (
  findings: readonly Finding[],
  maxIssues: number
): { selected: Finding[]; skipped: Finding[] } => {
  if (!Number.isInteger(maxIssues) || maxIssues < 0) {
    throw new RangeError(`max issues must be an integer >= 0, received ${maxIssues}`);
  }
  return { selected: findings.slice(0, maxIssues), skipped: findings.slice(maxIssues) };
};

export const planIssues = (
  findings: readonly Finding[],
  knownFingerprints: ReadonlySet<string>,
  maxIssues = DEFAULT_MAX_ISSUES
): { planned: PlannedIssue[]; duplicates: Finding[]; capped: Finding[] } => {
  const { fresh, duplicates } = dedupeFindings(findings, knownFingerprints);
  const { selected, skipped } = applyIssueCap(fresh, maxIssues);
  const planned = selected.map((finding) => ({
    finding,
    label: classifyFinding(finding),
    fingerprint: fingerprintFinding(finding),
    title: buildIssueTitle(finding),
    body: buildIssueBody(finding),
  }));
  return { planned, duplicates, capped: skipped };
};

export const runTriage = async (
  findings: readonly Finding[],
  deps: TriageDeps,
  options: TriageOptions = {}
): Promise<TriageResult> => {
  const maxIssues = options.maxIssues ?? DEFAULT_MAX_ISSUES;
  const dryRun = options.dryRun ?? false;
  const log = options.log ?? (() => {});
  const known = new Set<string>();
  if (!dryRun) {
    const existing = await deps.listExistingIssues();
    for (const fingerprint of collectKnownFingerprints(existing)) known.add(fingerprint);
    log(`existing issues scanned: ${existing.length} (${known.size} fingerprint(s))`);
  }
  const { planned, duplicates, capped } = planIssues(findings, known, maxIssues);
  const filed: { fingerprint: string; number: number; url?: string }[] = [];
  for (const issue of planned) {
    if (dryRun) {
      log(`[dry-run] would file (${issue.label}) ${issue.title}`);
      continue;
    }
    const created = await deps.fileIssue(issue);
    filed.push({ fingerprint: issue.fingerprint, ...created });
    log(
      `filed #${created.number} (${issue.label}) ${issue.title}${created.url ? ` — ${created.url}` : ''}`
    );
  }
  const suffix = `${duplicates.length} duplicate(s) skipped, ${capped.length} over the per-run cap of ${maxIssues}.`;
  log(
    dryRun
      ? `dry run: ${planned.length} issue(s) would be filed, ${suffix}`
      : `filed ${filed.length} issue(s), ${suffix}`
  );
  return { findings, duplicates, planned, capped, filed };
};

const splitFlag = (argument: string): { flag: string; inlineValue: string | undefined } => {
  const separator = argument.indexOf('=');
  if (separator === -1) return { flag: argument, inlineValue: undefined };
  return { flag: argument.slice(0, separator), inlineValue: argument.slice(separator + 1) };
};

export const parseCliArgs = (
  argv: readonly string[],
  cwd = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env
): CliOptions => {
  const options: CliOptions = {
    eslintPath: 'eslint-report.json',
    knipPath: 'knip-report.json',
    semgrepPath: 'semgrep-report.json',
    codeqlPath: 'codeql-report.json',
    maxIssues: DEFAULT_MAX_ISSUES,
    dryRun: false,
    root: path.resolve(cwd),
    repo: env.GITHUB_REPOSITORY || undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const { flag, inlineValue } = splitFlag(argv[index] ?? '');
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = argv[index];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case '--eslint':
        options.eslintPath = takeValue();
        break;
      case '--knip':
        options.knipPath = takeValue();
        break;
      case '--semgrep':
        options.semgrepPath = takeValue();
        break;
      case '--codeql':
        options.codeqlPath = takeValue();
        break;
      case '--root':
        options.root = path.resolve(cwd, takeValue());
        break;
      case '--repo': {
        const repo = takeValue().trim();
        if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
          throw new Error(`--repo must be owner/name, received "${repo}"`);
        }
        options.repo = repo;
        break;
      }
      case '--max-issues': {
        const raw = takeValue();
        const maxIssues = Number(raw);
        if (!Number.isInteger(maxIssues) || maxIssues < 0) {
          throw new Error(`--max-issues must be an integer >= 0, received "${raw}"`);
        }
        options.maxIssues = maxIssues;
        break;
      }
      case '--dry-run':
        options.dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return options;
};

class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

const createGithubDeps = ({
  token,
  repo,
  log,
  fetchFn = globalThis.fetch,
  apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com',
}: {
  token: string;
  repo: string;
  log: (line: string) => void;
  fetchFn?: typeof fetch;
  apiUrl?: string;
}): TriageDeps => {
  const request = async (
    method: string,
    endpoint: string,
    payload?: Record<string, unknown>
  ): Promise<unknown> => {
    const response = await fetchFn(`${apiUrl}${endpoint}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'agylity-triage',
        'x-github-api-version': '2022-11-28',
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      throw new GitHubApiError(
        response.status,
        `GitHub ${method} ${endpoint} failed with ${response.status}: ${detail}`
      );
    }
    if (response.status === 204) return undefined;
    const parsed: unknown = await response.json();
    return parsed;
  };

  const ensureLabel = async (label: IssueLabel): Promise<void> => {
    try {
      await request('POST', `/repos/${repo}/labels`, {
        name: label,
        color: label === 'backlog' ? '1D76DB' : 'B60205',
        description:
          label === 'backlog'
            ? 'Automated fix eligible; fingerprints are tracked in the issue body'
            : 'Finding in a sensitive path; a human must review it',
      });
      log(`created missing label ${label}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 422) return;
      throw error;
    }
  };

  const listExistingIssues = async (): Promise<ExistingIssueView[]> => {
    const issues: ExistingIssueView[] = [];
    const seen = new Set<number>();
    for (const label of FINGERPRINT_LABELS) {
      for (let page = 1; page <= 20; page += 1) {
        const batch = await request(
          'GET',
          `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`
        );
        if (!Array.isArray(batch)) break;
        for (const item of batch) {
          if (!isRecord(item) || item.pull_request !== undefined) continue;
          const number = typeof item.number === 'number' ? item.number : undefined;
          if (number === undefined || seen.has(number)) continue;
          seen.add(number);
          issues.push({ number, body: typeof item.body === 'string' ? item.body : null });
        }
        if (batch.length < 100) break;
      }
    }
    return issues;
  };

  const ensuredLabels = new Set<IssueLabel>();

  const fileIssue = async (issue: PlannedIssue): Promise<{ number: number; url?: string }> => {
    if (!ensuredLabels.has(issue.label)) {
      await ensureLabel(issue.label);
      ensuredLabels.add(issue.label);
    }
    const created = await request('POST', `/repos/${repo}/issues`, {
      title: issue.title,
      body: issue.body,
      labels: [issue.label],
    });
    if (!isRecord(created) || typeof created.number !== 'number') {
      throw new Error(`GitHub created an issue without a number for ${issue.fingerprint}`);
    }
    return {
      number: created.number,
      url: typeof created.html_url === 'string' ? created.html_url : undefined,
    };
  };

  return { listExistingIssues, fileIssue };
};

const dryRunDeps = (): TriageDeps => ({
  listExistingIssues: () => Promise.reject(new Error('--dry-run must not call the GitHub API')),
  fileIssue: () => Promise.reject(new Error('--dry-run must not call the GitHub API')),
});

const sortFindings = (findings: readonly Finding[]): Finding[] =>
  [...findings].sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.tool.localeCompare(right.tool) ||
      left.ruleId.localeCompare(right.ruleId) ||
      left.message.localeCompare(right.message)
  );

const printUsage = (): void => {
  process.stdout.write(
    [
      'Usage: npx tsx scripts/triage-findings.ts [options]',
      '',
      'Options:',
      '  --eslint <path>      ESLint --format json report (default: eslint-report.json)',
      '  --knip <path>        Knip --reporter json report (default: knip-report.json)',
      '  --semgrep <path>     Semgrep --json report (default: semgrep-report.json)',
      '  --codeql <path>      CodeQL alerts JSON report (default: codeql-report.json)',
      '  --max-issues <n>     Maximum issues filed this run (default: 3)',
      '  --root <path>        Repository root used to relativise report paths (default: cwd)',
      '  --repo <owner/name>  GitHub repository (default: GITHUB_REPOSITORY)',
      '  --dry-run            Print planned issues without calling the GitHub API',
      '  --help               Show this help',
      '',
    ].join('\n')
  );
};

const requireValue = (value: string | undefined, name: string): string => {
  if (!value) throw new Error(`${name} is required unless --dry-run is set.`);
  return value;
};

const main = async (): Promise<number> => {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return 0;
  }
  const options = parseCliArgs(argv);
  const log = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };

  const readFindings = async (
    label: string,
    reportPath: string,
    parser: (report: unknown) => Finding[]
  ): Promise<Finding[] | undefined> => {
    let raw: string;
    try {
      raw = await readFile(path.resolve(reportPath), 'utf8');
    } catch {
      log(`skip ${label}: no report at ${reportPath}`);
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `${label} report at ${reportPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const findings = parser(parsed);
    log(`${label}: ${findings.length} finding(s) from ${reportPath}`);
    return findings;
  };

  const reports = [
    await readFindings('eslint', options.eslintPath, (report) =>
      parseEslintReport(report, options.root)
    ),
    await readFindings('knip', options.knipPath, (report) => parseKnipReport(report, options.root)),
    await readFindings('semgrep', options.semgrepPath, (report) =>
      parseSemgrepReport(report, options.root)
    ),
    await readFindings('codeql', options.codeqlPath, (report) =>
      parseCodeqlReport(report, options.root)
    ),
  ];
  if (reports.every((report) => report === undefined)) {
    throw new Error(
      'No report files were found; pass --eslint, --knip, --semgrep and --codeql paths.'
    );
  }

  const findings = sortFindings(reports.flatMap((report) => report ?? []));
  const deps = options.dryRun
    ? dryRunDeps()
    : createGithubDeps({
        token: requireValue(process.env.GITHUB_TOKEN, 'GITHUB_TOKEN'),
        repo: requireValue(options.repo, '--repo or GITHUB_REPOSITORY'),
        log,
      });

  await runTriage(findings, deps, {
    maxIssues: options.maxIssues,
    dryRun: options.dryRun,
    log,
  });
  return 0;
};

const isEntrypoint = (): boolean => {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(path.resolve(entry)).href === import.meta.url;
};

if (isEntrypoint()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `triage-findings: ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    });
}
