import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  applyIssueCap,
  buildIssueBody,
  classifyFinding,
  collectKnownFingerprints,
  dedupeFindings,
  extractFingerprint,
  fingerprintFinding,
  normalizeRepoPath,
  parseCliArgs,
  parseCodeqlReport,
  parseEslintReport,
  parseKnipReport,
  parseSemgrepReport,
  planIssues,
  runTriage,
  sensitivePathMatches,
  type CliOptions,
  type ExistingIssueView,
  type Finding,
  type IssueLabel,
  type PlannedIssue,
  type TriageDeps,
  type TriageOptions,
  type TriageResult,
} from '../../scripts/triage-findings.js';

const ROOT = '/home/runner/work/agylity/agylity';

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  tool: 'eslint',
  ruleId: 'no-unused-vars',
  file: 'src/web/web.ts',
  line: 12,
  message: "'value' is assigned a value but never used.",
  ...overrides,
});

const only = (findings: readonly Finding[]): Finding => {
  assert.equal(findings.length, 1);
  return findings[0]!;
};

describe('Triage: ESLint parser', () => {
  it('normalises every message and relativises absolute paths', () => {
    const findings = parseEslintReport(
      [
        {
          filePath: `${ROOT}/src/web/web.ts`,
          messages: [
            {
              ruleId: 'no-unused-vars',
              severity: 2,
              message: "'value' is assigned a value but never used.",
              line: 12,
            },
            { ruleId: 'prefer-const', severity: 1, message: 'Use const.', line: 20 },
          ],
        },
      ],
      ROOT
    );

    assert.deepEqual(findings, [
      {
        tool: 'eslint',
        ruleId: 'no-unused-vars',
        file: 'src/web/web.ts',
        line: 12,
        message: "'value' is assigned a value but never used.",
      },
      {
        tool: 'eslint',
        ruleId: 'prefer-const',
        file: 'src/web/web.ts',
        line: 20,
        message: 'Use const.',
      },
    ]);
  });

  it('skips ignored-file notices and keeps fatal parse errors', () => {
    const findings = parseEslintReport(
      [
        {
          filePath: `${ROOT}/src/web/web.ts`,
          messages: [
            {
              ruleId: null,
              severity: 1,
              message: 'File ignored because of a matching ignore pattern.',
            },
          ],
        },
        {
          filePath: `${ROOT}/src/broken.ts`,
          messages: [
            { ruleId: null, severity: 2, fatal: true, message: 'Parsing error: Unexpected token' },
          ],
        },
      ],
      ROOT
    );

    const parsed = only(findings);
    assert.equal(parsed.ruleId, 'parse-error');
    assert.equal(parsed.file, 'src/broken.ts');
    assert.equal(parsed.line, 1);
    assert.match(parsed.message, /Parsing error/);
  });

  it('ignores reports that are not ESLint JSON', () => {
    assert.deepEqual(parseEslintReport({}), []);
    assert.deepEqual(parseEslintReport([{ messages: 'nope' }]), []);
  });
});

describe('Triage: Knip parser', () => {
  it('maps unused files, exports, dependencies and enum members', () => {
    const findings = parseKnipReport({
      files: ['src/unused.ts'],
      issues: [
        {
          file: 'src/coordinator/coordinator.ts',
          dependencies: [{ name: 'left-pad', line: 4 }],
          exports: [{ name: 'unusedHelper', line: 20 }],
          enumMembers: { Mode: [{ name: 'LEGACY', line: 31 }] },
        },
      ],
    });

    assert.deepEqual(
      findings.map(({ ruleId, file, line }) => ({ ruleId, file, line })),
      [
        { ruleId: 'unused-file', file: 'src/unused.ts', line: 1 },
        { ruleId: 'dependencies', file: 'src/coordinator/coordinator.ts', line: 4 },
        { ruleId: 'exports', file: 'src/coordinator/coordinator.ts', line: 20 },
        { ruleId: 'enumMembers', file: 'src/coordinator/coordinator.ts', line: 31 },
      ]
    );
    assert.match(findings[1]!.message, /Unused dependency: left-pad/);
    assert.match(findings[2]!.message, /Unused export: unusedHelper/);
    assert.match(findings[3]!.message, /Unused enum member: LEGACY/);
  });

  it('tolerates an empty or malformed report', () => {
    assert.deepEqual(parseKnipReport({ files: [], issues: [] }), []);
    assert.deepEqual(parseKnipReport({ issues: [{ file: 42 }] }), []);
    assert.deepEqual(parseKnipReport(null), []);
  });
});

describe('Triage: Semgrep parser', () => {
  it('normalises results with check ids, paths and lines', () => {
    const findings = parseSemgrepReport(
      {
        results: [
          {
            check_id: 'javascript.lang.security.audit.eval-detected',
            path: 'src/web/web.ts',
            start: { line: 7 },
            extra: { message: 'Detected use of eval().' },
          },
        ],
      },
      ROOT
    );

    assert.deepEqual(findings, [
      {
        tool: 'semgrep',
        ruleId: 'javascript.lang.security.audit.eval-detected',
        file: 'src/web/web.ts',
        line: 7,
        message: 'Detected use of eval().',
      },
    ]);
  });

  it('falls back to sane defaults for incomplete results', () => {
    const findings = parseSemgrepReport({
      results: [{ path: 'src/config/registry.ts' }, { check_id: 'x.y' }, null],
    });

    const parsed = only(findings);
    assert.equal(parsed.ruleId, 'semgrep-rule');
    assert.equal(parsed.file, 'src/config/registry.ts');
    assert.equal(parsed.line, 1);
    assert.match(parsed.message, /Semgrep matched semgrep-rule/);
  });

  it('ignores reports without a results array', () => {
    assert.deepEqual(parseSemgrepReport({ errors: [] }), []);
    assert.deepEqual(parseSemgrepReport({ results: 'nope' }), []);
  });
});

describe('Triage: CodeQL parser', () => {
  it('normalises alerts with rule id, location and message', () => {
    const findings = parseCodeqlReport(
      [
        {
          number: 30,
          rule: { id: 'js/resource-exhaustion', description: 'Uncontrolled resource consumption' },
          most_recent_instance: {
            location: { path: `${ROOT}/src/coordinator/coordinator.ts`, start_line: 1285 },
            message: { text: 'This call to setTimeout may run with an unbounded delay.' },
          },
        },
      ],
      ROOT
    );

    assert.deepEqual(findings, [
      {
        tool: 'codeql',
        ruleId: 'js/resource-exhaustion',
        file: 'src/coordinator/coordinator.ts',
        line: 1285,
        message: 'This call to setTimeout may run with an unbounded delay.',
      },
    ]);
  });

  it('flattens the per-page arrays that --paginate --slurp produces', () => {
    const findings = parseCodeqlReport([
      [{ rule: { id: 'js/a' }, most_recent_instance: { location: { path: 'src/a.ts' } } }],
      [{ rule: { id: 'js/b' }, most_recent_instance: { location: { path: 'src/b.ts' } } }],
    ]);

    assert.deepEqual(
      findings.map((entry) => entry.ruleId),
      ['js/a', 'js/b']
    );
  });

  it('falls back for alerts missing a rule, message or location', () => {
    const findings = parseCodeqlReport([
      { most_recent_instance: { location: { path: 'src/x.ts' } } },
      { rule: { id: 'js/y' } },
      null,
    ]);

    const parsed = only(findings);
    assert.equal(parsed.ruleId, 'codeql-alert');
    assert.equal(parsed.file, 'src/x.ts');
    assert.equal(parsed.line, 1);
    assert.match(parsed.message, /CodeQL reported codeql-alert/);
  });

  it('ignores reports that are not an array of alerts', () => {
    assert.deepEqual(parseCodeqlReport({}), []);
    assert.deepEqual(parseCodeqlReport({ alerts: [] }), []);
  });
});

describe('Triage: path normalisation and fingerprints', () => {
  it('relativises absolute report paths against the repository root', () => {
    assert.equal(normalizeRepoPath(`${ROOT}/src/x.ts`, ROOT), 'src/x.ts');
    assert.equal(normalizeRepoPath('C:\\repo\\src\\x.ts', 'C:\\repo'), 'src/x.ts');
    assert.equal(normalizeRepoPath('./src//x.ts'), 'src/x.ts');
  });

  it('keeps fingerprints stable across checkout roots and line numbers', () => {
    const first = only(
      parseEslintReport(
        [{ filePath: `${ROOT}/src/x.ts`, messages: [{ ruleId: 'no-x', message: 'm', line: 3 }] }],
        ROOT
      )
    );
    const second = only(
      parseEslintReport(
        [
          {
            filePath: '/tmp/other/src/x.ts',
            messages: [{ ruleId: 'no-x', message: 'm', line: 90 }],
          },
        ],
        '/tmp/other'
      )
    );

    assert.equal(fingerprintFinding(first), 'eslint:no-x:src/x.ts');
    assert.equal(fingerprintFinding(first), fingerprintFinding(second));
    assert.notEqual(
      fingerprintFinding(first),
      fingerprintFinding(finding({ tool: 'semgrep', ruleId: 'no-x', file: 'src/x.ts' }))
    );
  });

  it('round-trips the hidden marker from an issue body', () => {
    const body = buildIssueBody(finding());
    assert.match(body, /<!-- triage-fingerprint: eslint:no-unused-vars:src\/web\/web\.ts -->/);
    assert.equal(extractFingerprint(body), fingerprintFinding(finding()));
    assert.equal(extractFingerprint('no marker here'), undefined);
    assert.equal(extractFingerprint(null), undefined);
  });
});

describe('Triage: dedupe', () => {
  it('collects markers from every existing issue body', () => {
    const issues: ExistingIssueView[] = [
      { number: 1, body: 'text\n<!-- triage-fingerprint: eslint:no-x:src/x.ts -->' },
      { number: 2, body: null },
      { number: 3, body: 'no marker here' },
    ];

    assert.deepEqual([...collectKnownFingerprints(issues)], ['eslint:no-x:src/x.ts']);
  });

  it('still recognises the legacy hermes-fix-fingerprint marker', () => {
    assert.equal(
      extractFingerprint('<!-- hermes-fix-fingerprint: eslint:no-x:src/x.ts -->'),
      'eslint:no-x:src/x.ts'
    );
  });

  it('skips findings whose fingerprint is already on the tracker', () => {
    const first = finding({ ruleId: 'no-x', file: 'src/a.ts', line: 1 });
    const second = finding({ ruleId: 'no-y', file: 'src/b.ts' });
    const { fresh, duplicates } = dedupeFindings(
      [first, second],
      new Set(['eslint:no-x:src/a.ts'])
    );

    assert.deepEqual(fresh.map(fingerprintFinding), ['eslint:no-y:src/b.ts']);
    assert.deepEqual(duplicates.map(fingerprintFinding), ['eslint:no-x:src/a.ts']);
  });

  it('collapses repeated findings inside one batch', () => {
    const first = finding({ ruleId: 'no-x', file: 'src/a.ts', line: 1 });
    const sameFile = finding({ ruleId: 'no-x', file: 'src/a.ts', line: 9 });
    const other = finding({ ruleId: 'no-y', file: 'src/a.ts' });
    const { fresh, duplicates } = dedupeFindings([first, sameFile, other], new Set());

    assert.deepEqual(fresh.map(fingerprintFinding), [
      'eslint:no-x:src/a.ts',
      'eslint:no-y:src/a.ts',
    ]);
    assert.equal(duplicates.length, 1);
  });
});

describe('Triage: per-run cap', () => {
  const findings = [1, 2, 3, 4].map((index) => finding({ file: `src/f${index}.ts` }));

  it('selects at most the cap and reports the overflow', () => {
    const { selected, skipped } = applyIssueCap(findings, 2);
    assert.deepEqual(
      selected.map((item) => item.file),
      ['src/f1.ts', 'src/f2.ts']
    );
    assert.deepEqual(
      skipped.map((item) => item.file),
      ['src/f3.ts', 'src/f4.ts']
    );
  });

  it('accepts a zero cap', () => {
    const { selected, skipped } = applyIssueCap(findings, 0);
    assert.equal(selected.length, 0);
    assert.equal(skipped.length, findings.length);
  });

  it('rejects negative or fractional caps', () => {
    assert.throws(() => applyIssueCap(findings, -1), RangeError);
    assert.throws(() => applyIssueCap(findings, 1.5), RangeError);
    assert.throws(() => applyIssueCap(findings, Number.NaN), RangeError);
  });
});

describe('Triage: sensitive paths', () => {
  it('flags auth, crypto, migration and env paths', () => {
    for (const file of [
      'src/auth/session.ts',
      'src/crypto/hmac.ts',
      'src/storage/migrations.ts',
      'src/config/env.ts',
      '.env.example',
      'src/notify/sessionStore.ts',
    ]) {
      assert.ok(sensitivePathMatches(file).length > 0, file);
    }
  });

  it('leaves ordinary source paths alone', () => {
    for (const file of [
      'src/web/routes.ts',
      'src/config/registry.ts',
      'tests/unit/urls.test.ts',
      'frontend/src/components/Card.tsx',
    ]) {
      assert.deepEqual(sensitivePathMatches(file), [], file);
    }
  });

  it('routes sensitive findings to manual-review instead of backlog', () => {
    const ordinary: IssueLabel = classifyFinding(finding({ file: 'src/web/web.ts' }));
    const sensitive: IssueLabel = classifyFinding(finding({ file: 'src/auth/token.ts' }));

    assert.equal(ordinary, 'backlog');
    assert.equal(sensitive, 'manual-review');
  });

  it('explains the routing and reproduce command in the issue body', () => {
    const body = buildIssueBody(
      finding({ tool: 'semgrep', ruleId: 'hardcoded-secret', file: 'src/auth/token.ts', line: 4 })
    );
    assert.match(body, /`manual-review`/);
    assert.match(body, /Sensitive path \(auth, token\)/);
    assert.match(body, /semgrep scan --config p\/default src\/auth\/token\.ts/);
    assert.match(body, /\| 4 \|/);
  });
});

describe('Triage: planning', () => {
  it('dedupes, classifies and caps in one pass', () => {
    const findings = Array.from({ length: 5 }, (_, index) =>
      finding({ file: index === 0 ? 'src/auth/session.ts' : `src/web/file-${index}.ts` })
    );
    const known = new Set([fingerprintFinding(findings[0]!)]);

    const result = planIssues(findings, known, 2);

    assert.equal(result.duplicates.length, 1);
    assert.equal(result.planned.length, 2);
    assert.equal(result.capped.length, 2);
    assert.ok(result.planned.every((issue) => issue.fingerprint && issue.title && issue.body));
  });

  it('files a full body with file, line, rule, message and marker', () => {
    const body = buildIssueBody(finding());
    assert.match(body, /`no-unused-vars`/);
    assert.match(body, /src\/web\/web\.ts/);
    assert.match(body, /\| 12 \|/);
    assert.match(body, /is assigned a value but never used/);
    assert.match(body, /npx eslint src\/web\/web\.ts/);
    assert.match(body, /triage-fingerprint: eslint:no-unused-vars:src\/web\/web\.ts/);
  });
});

describe('Triage: runTriage', () => {
  const findings = Array.from({ length: 5 }, (_, index) =>
    finding({ file: `src/web/file-${index}.ts` })
  );

  it('files capped issues, skipping fingerprints already on the tracker', async () => {
    const existing: ExistingIssueView[] = [{ number: 7, body: buildIssueBody(findings[0]!) }];
    const filed: PlannedIssue[] = [];
    const deps: TriageDeps = {
      listExistingIssues: async () => existing,
      fileIssue: async (issue) => {
        filed.push(issue);
        return {
          number: 100 + filed.length,
          url: `https://github.com/OtterBoops/agylity/issues/${100 + filed.length}`,
        };
      },
    };
    const lines: string[] = [];

    const options: TriageOptions = { maxIssues: 2, log: (line) => lines.push(line) };
    const result: TriageResult = await runTriage(findings, deps, options);

    assert.equal(result.duplicates.length, 1);
    assert.equal(result.planned.length, 2);
    assert.equal(result.capped.length, 2);
    assert.deepEqual(
      result.filed.map((entry) => entry.number),
      [101, 102]
    );
    assert.ok(lines.some((line) => line.includes('over the per-run cap of 2')));
  });

  it('defaults to filing at most three issues per run', async () => {
    const deps: TriageDeps = {
      listExistingIssues: async () => [],
      fileIssue: async () => ({ number: 1 }),
    };

    const result = await runTriage(findings, deps);

    assert.equal(result.planned.length, 3);
    assert.equal(result.capped.length, 2);
  });

  it('never calls the API in dry-run mode', async () => {
    const deps: TriageDeps = {
      listExistingIssues: async () => {
        throw new Error('network call');
      },
      fileIssue: async () => {
        throw new Error('network call');
      },
    };
    const lines: string[] = [];

    const result = await runTriage(findings, deps, {
      dryRun: true,
      log: (line) => lines.push(line),
    });

    assert.equal(result.filed.length, 0);
    assert.equal(result.planned.length, 3);
    assert.ok(lines.some((line) => line.startsWith('[dry-run] would file')));
  });

  it('dedupes, classifies and files CodeQL findings through the shared pipeline', async () => {
    const findings = parseCodeqlReport(
      [
        {
          rule: { id: 'js/resource-exhaustion' },
          most_recent_instance: {
            location: { path: `${ROOT}/src/coordinator/coordinator.ts`, start_line: 1285 },
          },
        },
        {
          rule: { id: 'js/hardcoded-credentials' },
          most_recent_instance: { location: { path: `${ROOT}/src/auth/token.ts`, start_line: 9 } },
        },
      ],
      ROOT
    );
    const filed: PlannedIssue[] = [];

    const result = await runTriage(
      findings,
      {
        listExistingIssues: async () => [{ number: 1, body: buildIssueBody(findings[0]!) }],
        fileIssue: async (issue) => {
          filed.push(issue);
          return { number: 42 };
        },
      },
      { maxIssues: 5 }
    );

    assert.equal(result.duplicates.length, 1);
    assert.deepEqual(
      filed.map((issue) => issue.label),
      ['manual-review']
    );
    assert.match(
      filed[0]!.body,
      /triage-fingerprint: codeql:js\/hardcoded-credentials:src\/auth\/token\.ts/
    );
  });
});

describe('Triage: CLI arguments', () => {
  it('uses the documented defaults', () => {
    const options: CliOptions = parseCliArgs([], '/repo', {});

    assert.equal(options.eslintPath, 'eslint-report.json');
    assert.equal(options.knipPath, 'knip-report.json');
    assert.equal(options.semgrepPath, 'semgrep-report.json');
    assert.equal(options.codeqlPath, 'codeql-report.json');
    assert.equal(options.maxIssues, 3);
    assert.equal(options.dryRun, false);
    assert.equal(options.root, path.resolve('/repo'));
    assert.equal(options.repo, undefined);
  });

  it('accepts overrides, dry-run and boolean style values', () => {
    const options = parseCliArgs(
      [
        '--eslint',
        'a.json',
        '--knip=b.json',
        '--semgrep',
        'c.json',
        '--codeql',
        'd.json',
        '--max-issues',
        '5',
        '--dry-run',
        '--root',
        'sub',
        '--repo=OtterBoops/agylity',
      ],
      '/repo',
      { GITHUB_REPOSITORY: 'ignored/repo' }
    );

    assert.equal(options.eslintPath, 'a.json');
    assert.equal(options.knipPath, 'b.json');
    assert.equal(options.semgrepPath, 'c.json');
    assert.equal(options.codeqlPath, 'd.json');
    assert.equal(options.maxIssues, 5);
    assert.equal(options.dryRun, true);
    assert.equal(options.root, path.resolve('/repo', 'sub'));
    assert.equal(options.repo, 'OtterBoops/agylity');
  });

  it('reads the repository from the environment', () => {
    const options = parseCliArgs([], '/repo', { GITHUB_REPOSITORY: 'OtterBoops/agylity' });
    assert.equal(options.repo, 'OtterBoops/agylity');
  });

  it('rejects invalid caps, repositories and unknown flags', () => {
    assert.throws(() => parseCliArgs(['--max-issues', '-1'], '/repo', {}), /max-issues/);
    assert.throws(() => parseCliArgs(['--max-issues', 'many'], '/repo', {}), /max-issues/);
    assert.throws(() => parseCliArgs(['--repo', 'no-slash'], '/repo', {}), /owner\/name/);
    assert.throws(() => parseCliArgs(['--nope'], '/repo', {}), /Unknown argument/);
    assert.throws(() => parseCliArgs(['--eslint'], '/repo', {}), /requires a value/);
  });
});
