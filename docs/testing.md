# Testing & Verification Architecture

This document details the testing methodology, layout, and boundary verification architecture used in `agylity`.

---

## 1. Testing Philosophy & Core Invariants

Agylity uses Node's native test runner (`node:test`) and strict assertions (`node:assert/strict`) executed directly via `tsx`. There is no Jest, Vitest, Mocha or Sinon — the test toolchain adds no runtime dependency.

1. **Opaque-Box Verification**: Tests exercise public contracts, wire protocols, mathematical calculations, and state machines rather than internal private variables.
2. **Deterministic & Isolated Execution**: The real web server binds an ephemeral loopback port, RPC and webhook transports are replaced by stubbed `fetch` functions, and every database is a throwaway instance — `:memory:` for unit suites, a temp-directory file for the e2e dispatch — so network and storage behaviour is verified deterministically, with no external internet access.
3. **Handle Hygiene**: Any test that binds an HTTP server, socket or child process tears it down inside `try ... finally` (or `t.after()`), so a failing assertion can never leave an open handle that silently hangs the runner.
4. **Adversarial & Boundary Rigor**: Subsystems are hardened against malformed payloads, unicode edge cases, timing hazards and unexpected process crashes.

---

## 2. Directory Layout

```
tests/
├── e2e/
│   ├── harness/
│   │   └── index.ts            # Shared helpers: temp dirs and the in-memory log sinks
│   └── dispatch.test.ts        # Full dispatch lifecycle against a real temp git repository
└── unit/
    ├── agy-stream.test.ts                    # `agy --output-format stream-json` progress & telemetry parsing
    ├── agy-updater.test.ts                   # `agy --version` probing and `agy update` sequencing
    ├── ai-plus.test.ts                       # AI Plus shape: withheld-model substitution, pool reconciliation
    ├── architecture.test.ts                  # Runtime import cycles, shared/frontend boundaries, ambient env reads
    ├── backlog-origin.test.ts                # Backlog origin settlement across sibling runs and retries
    ├── burn-kick.test.ts                     # Burn-kick announced cycle persistence parsing
    ├── catalog.test.ts                       # Dynamic agy model catalog: fetch, parse, cache TTL
    ├── config.test.ts                        # Config registry, env parsing, store precedence, generated-docs drift
    ├── coordinator.test.ts                   # Task queue, coordinator, model routing, pull-runner swarm
    ├── crypto.test.ts                        # AES-256-GCM secret encryption/decryption and auth-tag checks
    ├── daemon.test.ts                        # Daemon lifecycle, signals, scheduler
    ├── db.test.ts                            # node:sqlite storage, WAL, key-value overrides, encryption failures, task-column round-trip coverage
    ├── destinations.test.ts                  # Notification destination migration, per-instance secrets, fan-out
    ├── forecast.test.ts                      # Pool-aware dispatch forecast headlines, tier gates and warnings
    ├── frontend-hardening.test.ts            # TasksView, VerdictBar, quotaStore and Sidebar defensive UI guards
    ├── frontend.test.ts                      # Frontend display helpers: issue-filed status, GitHub labels, quota countdowns
    ├── github-issues.test.ts                 # Backlog issue label lifecycle, REST 404 disambiguation, CLI fallback
    ├── github.test.ts                        # GitHub git remote parsing and host classification
    ├── ip.test.ts                            # IP allowlist / CIDR parsing
    ├── logger.test.ts                        # Logger, sinks, levels, namespaces, redaction
    ├── migrations.test.ts                    # SQLite schema migration backfills and defaults
    ├── models-quota-percent.test.ts          # Quota percentage flooring in `annotateModelsWithQuota`
    ├── notification-kinds.test.ts            # Notification type registry, per-type switches, suppression handling
    ├── notify.test.ts                        # Adapters, embeds, components, Discord interaction plumbing
    ├── openapi.test.ts                       # OpenAPI spec drift against route registry, schemas, auth, parameters
    ├── pure-helpers-fuzz.test.ts             # Seeded fuzzing of pure helpers against adversarial inputs
    ├── queue-registry-regressions.test.ts    # Queue and runner registry regressions: claim expiry, token binding, TTL clamp
    ├── relationships.test.ts                 # Issue relationship directive rendering and replacement
    ├── repository-schema.test.ts             # Repository id/name derivation from clone URLs
    ├── routine-on-reset.test.ts              # On-reset routine scheduling, unopened window promotion, seeding, pre_reset refusal
    ├── runner-commit-literal-pathspecs.test.ts # Literal pathspecs (`--literal-pathspecs`) during commit staging
    ├── runner-hardening.test.ts              # Base SHA pinning, git hook/signing neutralization, remote generation guards
    ├── runner-stream-redaction.test.ts       # Streamed output secret redaction and partial-token hold-back
    ├── runner.test.ts                        # TaskExecutor and RemoteSwarmRunner contracts
    ├── schema.test.ts                        # SQLite schema and migration column diffs
    ├── sentry.test.ts                        # CLI /usage & Connect-RPC parsing, milestone math
    ├── text-window.test.ts                   # Surrogate-pair-safe `tailWindow` text truncation
    ├── tier-lifecycle.test.ts                # Immediate / backlog / routine tier transitions, origin settlement
    ├── titles.test.ts                        # `resolveTaskTitle` prompt derivation and Markdown stripping
    ├── triage.test.ts                        # ESLint, Knip, Semgrep, and CodeQL report parsing and deduplication
    ├── urls.test.ts                          # `isHttpUrl` scheme validation
    ├── web-notify-hardening.test.ts          # Loopback Host auth binding, config token guards, backlog sync serialization, notify lifecycle
    └── web.test.ts                           # REST routes, auth guards, 404/405, 64 KB body limit
```

`npm test` runs `node --no-warnings --import tsx --test tests/**/*.test.ts`, so it covers both directories in one pass.

---

## 3. What Each Layer Verifies

### Unit suites (`tests/unit/`)

| File                                      | Covers                                                                                                                                                                                                                                                                                                                                                |
| :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agy-stream.test.ts`                      | `agy --output-format stream-json` progress line rendering, result event unwrapping, partial JSON line capping, and surrogate-pair preservation across rolling `textBuffer` caps.                                                                                                                                                                      |
| `agy-updater.test.ts`                     | `parseAgyVersion` on decorated output, the version-cache TTL, single-flight probing, and `update()` logging the version transition while never throwing on failure.                                                                                                                                                                                   |
| `ai-plus.test.ts`                         | The AI Plus account shape: a withheld `gemini-4-hydrogen` substituted inside its own pool group, orchestrator routes kept out of the group default, per-group eligibility, and `pool_state` reconciliation.                                                                                                                                           |
| `architecture.test.ts`                    | Absence of runtime import cycles, `src/shared` dependency isolation, frontend/backend import boundaries, and explicit allowlisting of ambient `process.env` reads outside the config layer.                                                                                                                                                           |
| `backlog-origin.test.ts`                  | Backlog origin settlement across sibling runs: closing on delivery while preserving operator pauses, handing attempts to live siblings, failing on exhausted attempts, refunding unclaimed runs, and never rewriting terminal origins.                                                                                                                |
| `burn-kick.test.ts`                       | Parsing persisted burn-kick announced cycles, rejecting non-object primitives/arrays/null and keeping only string-valued entries.                                                                                                                                                                                                                     |
| `catalog.test.ts`                         | `agy models` suffix/output parsing, grouping by base model id, pool group and effort resolution, stale-while-revalidate cache TTL, `/api/models` annotation.                                                                                                                                                                                          |
| `config.test.ts`                          | Boolean string traps (`" FALSE "`, `"1"`, `""`), milestone parsing, the `SQLite > env > defaults` hierarchy, prototype-pollution key rejection, and that `docs/configuration.md` and `.env.example` still match the `CONFIG_REGISTRY` render.                                                                                                         |
| `coordinator.test.ts`                     | Enqueue/claim/status transitions, lease reaping and ownership guards, branch naming, dispatch eligibility and the safety floor, runner registration.                                                                                                                                                                                                  |
| `crypto.test.ts`                          | `encryptSecret` / `decryptSecret` round-trips, truncated auth-tag rejection, wrong-key rejection, and pass-through of unprefixed plaintext values.                                                                                                                                                                                                    |
| `daemon.test.ts`                          | Startup, signal handling, scheduler wiring.                                                                                                                                                                                                                                                                                                           |
| `db.test.ts`                              | WAL mode, key-value overrides, AES-256-GCM round-trips, and that a decryption failure surfaces rather than silently returning an empty secret. Also asserts that every column of `SWARM_TASK_COLUMNS` is exercised by a `TaskQueue` enqueue → claim → status-report → read round-trip, so a migration cannot add a column the row mapper never fills. |
| `destinations.test.ts`                    | Legacy notification channel migration in one transaction, per-instance secret encryption/masking/preservation, and named `<type>:<id>` delivery resolution and suppression fan-out.                                                                                                                                                                   |
| `forecast.test.ts`                        | The pool-aware dispatch forecast: active-run, burn-window, armed, quenched and holding headlines, per-tier gate statuses and reasons, overage flag, concurrency holds and warnings.                                                                                                                                                                   |
| `frontend-hardening.test.ts`              | Defensive UI guards: backlog-only bulk pause with independent aborts, deep-link timing, task-row id prefixes, selection pruning, abort confirmation, cached forecast shape, Sidebar health retry and Overview active route.                                                                                                                           |
| `frontend.test.ts`                        | Derived issue-filed display status and tones, GitHub issue vs PR link label formatting, quota reset-window countdown and epoch-placeholder helpers, and relative alert-time labels.                                                                                                                                                                   |
| `github-issues.test.ts`                   | Backlog issue label removal via REST or `gh` CLI fallback, 404 disambiguation between missing labels and generic Not Found responses, and diagnostic warning behavior.                                                                                                                                                                                |
| `github.test.ts`                          | GitHub git remote slug parsing across SSH/HTTPS/CLI formats, lookalike-host rejection, and host-based remote classification.                                                                                                                                                                                                                          |
| `ip.test.ts`                              | CIDR parsing (a bare `/` must be rejected, never read as `/0`), loopback-only proxy trust.                                                                                                                                                                                                                                                            |
| `logger.test.ts`                          | Level filtering, child namespaces, sink fault isolation.                                                                                                                                                                                                                                                                                              |
| `migrations.test.ts`                      | SQLite migration backfills such as seeding `repository_ids_json` and default strategy from legacy `repository_id`.                                                                                                                                                                                                                                    |
| `models-quota-percent.test.ts`            | Quota percentage flooring in `annotateModelsWithQuota` so displayed percentages match the dispatch gate rather than rounding up.                                                                                                                                                                                                                      |
| `notification-kinds.test.ts`              | Notification type registry defaults, partial settings overrides, per-type delivery skipping, and `suppressed: true` reporting for suppressed alerts and dispatch embeds.                                                                                                                                                                              |
| `notify.test.ts`                          | Multi-channel fan-out, webhook signing and retry, embed field limits, Discord modal/select plumbing.                                                                                                                                                                                                                                                  |
| `openapi.test.ts`                         | `docs/openapi.json` sync with the route registry, verb coverage, request/response schemas, runner vs control-plane auth separation, and path/query parameter documentation.                                                                                                                                                                           |
| `pure-helpers-fuzz.test.ts`               | Seeded adversarial fuzzing across pure helpers (4,000 random inputs) to ensure no uncaught throws or unusable return values.                                                                                                                                                                                                                          |
| `queue-registry-regressions.test.ts`      | Queue and runner registry regressions: claim-time expiry of stacked backlog tasks, registration-token binding and crash recovery, huge token TTL clamping, deleted-backlog settlement, and positive-integer GitHub issue numbers.                                                                                                                     |
| `relationships.test.ts`                   | Issue relationship directive rendering, state ordering, list capping, title truncation, and idempotent replacement without clobbering mid-body markers.                                                                                                                                                                                               |
| `repository-schema.test.ts`               | Repository `id` and `name` derivation from clone URLs, including URLs with trailing slashes.                                                                                                                                                                                                                                                          |
| `routine-on-reset.test.ts`                | `on_reset` routine trigger mode: unopened-pool firing, `'unopened'` to weekly `resetTime` promotion (zero double-fire), mid-week create/mode-switch/cascade-edit seeding, 5h cooldown gating, no looping, manual `pre_reset` refusal without a reset deadline, multi-pool countdown masking, and forecast priority.                                   |
| `runner-commit-literal-pathspecs.test.ts` | Passing `--literal-pathspecs` before `git add` for magic-looking paths, plain paths, and per-file retry fallbacks.                                                                                                                                                                                                                                    |
| `runner-hardening.test.ts`                | Immutable base SHA guards, repo-local git hook/signing/fsmonitor neutralization, explicit base checkout failures, rename tracking, transient identity retry, stderr-first redaction, `clean -ffd` surfacing, clean-exit process-group reaping, scheduled-update backoff and runner generation guards.                                                 |
| `runner-stream-redaction.test.ts`         | Streamed output redaction holding back partial secret prefixes across chunks, redacting before tail-window slicing, and flushing non-secret fragments on stream close.                                                                                                                                                                                |
| `runner.test.ts`                          | `TaskExecutor` and `RemoteSwarmRunner`: telemetry parsing, process-group kill, capacity failover with continuation context, bare-mirror clone, status-payload budget, git secret redaction, PR policy and documentation classification, persisted identity, coordinator request contract, runner CLI env/arg precedence.                              |
| `schema.test.ts`                          | A fresh database matches the declared schema exactly, each migration lands the expected column diff, and v7 folds every stored `gemini-flash`/`gemini-hydrogen`/`gemini-argon` pool id, routine cycle key and policy entry onto `gemini` without colliding with rows already merged.                                                                  |
| `sentry.test.ts`                          | Quota aggregation, dual-window headroom math, milestone evaluation and late-wake reconciliation, CLI `/usage` & Connect-RPC parsing, and a `data/state.json` import that upgrades a pre-rename pool key.                                                                                                                                              |
| `text-window.test.ts`                     | Surrogate-pair-safe `tailWindow` truncation so cuts never split a surrogate pair or start on a lone low surrogate.                                                                                                                                                                                                                                    |
| `tier-lifecycle.test.ts`                  | Immediate, backlog and routine tier transitions, untyped patches and unknown models, origin settlement (no stranded backlog), mounted working copies surviving a run.                                                                                                                                                                                 |
| `titles.test.ts`                          | `resolveTaskTitle` explicit title preference, prompt first-line extraction, Markdown marker stripping, conventional-commit prefix stripping, fenced code block skipping, and surrogate-pair-safe clipping; `summarizeRunOutput` dropping runner markers, `[Policy Guard]` notes and CLI `warning:` lines and stripping inline Markdown.               |
| `triage.test.ts`                          | ESLint, Knip, Semgrep, and CodeQL report parsing, path relativisation, fingerprint deduplication, cap enforcement, and sensitive-path routing.                                                                                                                                                                                                        |
| `urls.test.ts`                            | `isHttpUrl` validation accepting only HTTP(S) web URLs and rejecting non-web schemes and non-strings.                                                                                                                                                                                                                                                 |
| `web-notify-hardening.test.ts`            | Loopback auth Host binding, non-loopback token clearing refusal, dispatch repository-path binding and retry guard, backlog sync serialization and live-run preservation, routine reset re-seed gate, Discord owner startup/epoch/autocomplete guards, composite snapshot and webhook manual redirect.                                                 |
| `web.test.ts`                             | Every REST route, control-plane auth, IP rate limiting, 404/405 guards, the 64 KB body ceiling (HTTP 413), and status-report refusals. Also covers repository target reconciliation (rename rewrite, removal prune, routine disable, backlog cancel) on config writes.                                                                                |

### End-to-end suite (`tests/e2e/`)

`dispatch.test.ts` drives a full dispatch against a **real temporary git repository**: it initialises the repo, runs the coordinator and a runner through enqueue → claim → execute → report, and asserts on the resulting branch and task record. The harness in `tests/e2e/harness/index.ts` supplies `makeTempDir()` (used by most unit suites) and the `createBufferSink` / `createMemorySink` log sinks.

---

## 4. Running the Suite

```bash
# Everything: unit + e2e
npm test

# Unit only
node --no-warnings --import tsx --test tests/unit/*.test.ts

# The e2e dispatch lifecycle
node --no-warnings --import tsx --test tests/e2e/dispatch.test.ts

# Typecheck daemon, tests and frontend
npm run typecheck

# Prettier check + ESLint (bug rules, async rules, canonical Tailwind classes)
npm run lint

# Dead code and unused-dependency check (Knip, both workspaces)
npm run lint:deadcode

# Format in place
npm run format

# Build both the Preact client and the TypeScript daemon
npm run build
```

`npm run lint` is the single formatting-and-correctness gate. It runs `prettier --check .` first, then `eslint src frontend/src tests scripts`. The ESLint pass loads the type-checked `typescript-eslint` rules, a curated `eslint-plugin-sonarjs` bug-pattern set and, for `frontend/src` only, the canonical-Tailwind rules.

Both rule families are chosen for defects rather than style. Prettier already owns formatting, so a lint rule that only argues about layout duplicates the gate and fights the formatter; what is kept are the checks that catch a wrong branch, a dropped promise, an overwritten element, an empty return value or an unreachable condition.

Three relaxations are deliberate:

- `@typescript-eslint/no-explicit-any` is off. Inbound agy output, Discord events and SQLite rows are untyped boundaries; the type-checked bug rules still run on every value derived from them.
- `@typescript-eslint/no-misused-promises` skips JSX attributes (`checksVoidReturn.attributes: false`). Preact calls a handler for its effect and discards the returned promise, so an async `onClick` is not a defect.
- Under `tests/**`, `no-floating-promises` and `require-await` are off. `node:test` registers the promise a test returns, and an async stub with no `await` is the normal shape for matching an async contract.

`npm run lint:deadcode` runs `knip` against both workspaces declared in `knip.json`: the root (`src/`, `scripts/`, `tests/`) and `frontend/`. It fails on a file, export or dependency that no entry point reaches.

Counts drift; `npm test` prints the authoritative `tests` / `suites` totals.

---

## 5. Static Analysis & Security Scanning

Two workflows under `.github/workflows/` extend the local suite into CI. None of them installs a runtime package; ESLint, Knip and Semgrep are dev-time or CI-only tools.

### CI verification (`docker-publish.yml`)

The `verify` job runs on every push to `main` and every pull request, with documentation-only changes filtered out by `paths-ignore`. After installing both workspaces it runs:

| Step                       | Command                                                                                                                                                                      |
| :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint, Tailwind & dead code | `npx prettier --check .`, `npx eslint src frontend/src tests scripts` and `npm run lint:deadcode`, started concurrently and all waited on so one failure cannot mask another |
| Typecheck                  | `npm run typecheck`                                                                                                                                                          |
| Client bundle              | `npm run build:client`, required by the web UI tests                                                                                                                         |
| Tests                      | `npm test`                                                                                                                                                                   |

Every non-tag run also executes `npm audit --omit=dev` before the lint step, so a production dependency advisory fails the build on `main` pushes and pull requests alike. Tag builds skip `verify` entirely, so a fresh advisory cannot block a release.

### Security scanning & triage (`security-scan.yml`)

| Job       | Tool                                                                        | Output                                                                    |
| :-------- | :-------------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| `codeql`  | CodeQL `javascript-typescript`, `build-mode: none`                          | Code scanning results                                                     |
| `semgrep` | Semgrep OSS, `--config p/default`, `--metrics=off`                          | `semgrep.sarif` (category `semgrep`) + `semgrep-report.json` artifact     |
| `triage`  | `scripts/triage-findings.ts` over ESLint, Knip, Semgrep and CodeQL findings | Deduplicated `backlog` / `manual-review` GitHub issues (non-PR runs only) |

`build-mode: none` lets CodeQL analyse the JavaScript and TypeScript sources without a compile step. Semgrep excludes `github-actions-mutable-action-tag` so major-version action tags do not drown out code findings, and emits SARIF and JSON in one pass. The workflow triggers on pushes to `main`, `v*` tags, pull requests to `main`, published releases, a weekly cron (`0 5 * * 1`) and manual dispatch (`dry_run` defaults to `true`). On pull requests only `codeql` and `semgrep` run; `triage` runs on `main` pushes, tag pushes, releases, scheduled sweeps and manual dispatch so unmerged PRs never file persistent issues.

`triage` waits on both scanning jobs and runs while either can still fail (`always()` plus a `cancelled` guard), because a crashed scanner should not swallow findings from the other. It reads open CodeQL alerts straight from the code-scanning API (`security-events: read`) into `$RUNNER_TEMP/codeql-report.json`; that step is `continue-on-error`, so a missing file is skipped like any other absent report.

### Issue triage (`scripts/triage-findings.ts`)

The triage script turns tool reports into deduplicated GitHub issues.

| Tool    | Collection command                                                                                      | Normalised rule id                                           |
| :------ | :------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------- |
| ESLint  | `npx eslint src frontend/src tests scripts --format json`                                               | `message.ruleId`, or `parse-error` on a fatal parse          |
| Knip    | `npx knip --reporter json --no-progress --no-config-hints`                                              | issue category (`unused-file`, `exports`, `dependencies`, …) |
| Semgrep | `semgrep scan --config p/default --json --metrics=off`                                                  | `check_id`                                                   |
| CodeQL  | `gh api "repos/$GITHUB_REPOSITORY/code-scanning/alerts?state=open&tool_name=CodeQL" --paginate --slurp` | `rule.id`                                                    |

Every finding is normalised to `tool`, `ruleId`, `file`, `line` and `message`, with report paths relativised to `--root` so the same file fingerprints identically on a developer machine and in CI. A missing report is skipped with a log line rather than treated as an error.

- **Fingerprint**: `tool:ruleId:file`, with whitespace collapsed to `-`. The line number is not part of the fingerprint, so a finding that merely moves keeps its identity.
- **Deduplication**: existing issues labelled `backlog` or `manual-review` are scanned for a hidden `<!-- triage-fingerprint: … -->` marker; a matching fingerprint is skipped. The legacy `hermes-fix-fingerprint` marker is still recognised. Scanning both labels means a sensitive finding routed to manual review is not refiled every week.
- **Cap**: at most three new issues per run by default; `--max-issues <n>` overrides it, and the number skipped by the cap is logged.
- **Routing**: a finding whose path segments tokenise to a sensitive word — `auth`, `session`, `password`, `secret`, `credential`, `token`, `crypto`, `cipher`, `encrypt`, `decrypt`, `hash`, `hmac`, `jwt`, `key`, `tls`, `ssl`, `migration`, `env` and their variants — is labelled `manual-review`, because a human must approve any change in an auth, crypto, migration or environment file. Everything else is labelled `backlog` for automated remediation.
- **Issue body**: a tool/rule/file/line table, the message in a fenced block (truncated at 4000 characters), a reproduce command for the owning tool, a routing note and the hidden fingerprint marker. The title is `[<tool>] <ruleId> in <file>`, truncated at 120 characters.
- **Dry run**: `--dry-run` prints the planned issues and the duplicate/capped counts without constructing the GitHub client, so no API request is made.

Other flags: `--eslint`, `--knip`, `--semgrep` and `--codeql` set the report paths (defaults `eslint-report.json`, `knip-report.json`, `semgrep-report.json`, `codeql-report.json`), `--repo <owner/name>` defaults to `GITHUB_REPOSITORY`, and `GITHUB_TOKEN` is required unless `--dry-run` is set.
