import type { PrPolicy, RoutinePrMode, RoutineTriggerMode } from '../types';

export interface RoutineTemplate {
  id: string;
  title: string;
  summary: string;
  prompt: string;
  prPolicy: PrPolicy;
  prMode: RoutinePrMode;
  triggerMode: RoutineTriggerMode;
  triggerBeforeResetHours?: number;
  minHeadroomPercent: number;
}

export const ROUTINE_TEMPLATES: readonly RoutineTemplate[] = [
  {
    id: 'docs-readme-drift',
    title: 'Docs & README drift',
    summary: 'Audit README and docs against recent code changes and fix stale examples or flags.',
    prompt: [
      'Audit README.md, docs/, and inline configuration or CLI examples against the current codebase and recent commits.',
      'Fix broken links, outdated commands, stale config keys, or mismatched defaults.',
      'Limit edits strictly to documentation files, keep diffs tightly scoped, and run the repository lint or check script if available before finishing.',
    ].join(' '),
    prPolicy: 'docs_only',
    prMode: 'rolling',
    triggerMode: 'pre_reset',
    triggerBeforeResetHours: 12,
    minHeadroomPercent: 30,
  },
  {
    id: 'bug-regression-hunt',
    title: 'Bug & regression hunt',
    summary:
      'Scan recent commits and hot paths for logic bugs, race conditions, and unhandled errors.',
    prompt: [
      'Inspect recent commits and core execution paths for concrete logic bugs, race conditions, resource leaks, or unhandled error paths.',
      'Verify every finding directly against the source code and tests; skip speculative or stylistic nits.',
      'File one concise GitHub issue per verified bug with exact file paths, reproduction steps, and a proposed fix.',
    ].join(' '),
    prPolicy: 'issues_only',
    prMode: 'per_run',
    triggerMode: 'pre_reset',
    triggerBeforeResetHours: 12,
    minHeadroomPercent: 30,
  },
  {
    id: 'draft-pr-review-polish',
    title: 'Draft PR review & polish',
    summary: 'Review open draft pull requests for edge cases, missing tests, and review blockers.',
    prompt: [
      'Inspect open draft pull requests in this repository for correctness bugs, missing test coverage, unhandled edge cases, or undocumented contract changes.',
      'Report concrete, actionable findings with file and line references.',
      'Do not modify code or push commits; file concise review notes as GitHub issues or comments.',
    ].join(' '),
    prPolicy: 'issues_only',
    prMode: 'per_run',
    triggerMode: 'pre_reset',
    triggerBeforeResetHours: 12,
    minHeadroomPercent: 30,
  },
  {
    id: 'test-edge-case-sweep',
    title: 'Test & edge-case sweep',
    summary:
      'Add focused unit tests covering untested error paths, boundary values, and regressions.',
    prompt: [
      'Identify high-value modules with thin test coverage, focusing on boundary inputs, error handling, and state transitions.',
      'Add focused, deterministic unit tests using the repository test framework without adding new dependencies.',
      'Run the full test, typecheck, and lint suite and confirm every check passes before finishing.',
    ].join(' '),
    prPolicy: 'all',
    prMode: 'rolling',
    triggerMode: 'pre_reset',
    triggerBeforeResetHours: 12,
    minHeadroomPercent: 30,
  },
  {
    id: 'security-dependency-audit',
    title: 'Security & dependency audit',
    summary: 'Check dependencies, auth boundaries, and input validation for known vulnerabilities.',
    prompt: [
      'Audit project dependencies, lockfiles, and security-sensitive code paths including authentication, authorization, input validation, file handling, and outbound requests.',
      'Report only verified vulnerabilities, unsafe defaults, or outdated packages with known CVEs.',
      'File prioritized GitHub issues with affected versions, blast radius, and recommended remediation.',
    ].join(' '),
    prPolicy: 'issues_only',
    prMode: 'per_run',
    triggerMode: 'on_reset',
    minHeadroomPercent: 30,
  },
];
