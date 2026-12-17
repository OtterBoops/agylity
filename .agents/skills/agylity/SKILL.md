---
name: agylity
description: >-
  Authoritative architecture, language server RPC protocols, ToS compliance guardrails,
  and operational use cases for Agylity (autonomous Antigravity quota sentry & swarm task coordinator).
  Trigger whenever developing, debugging, extending, or automating Antigravity, quota monitoring, or agy tasks.
---

# Agylity Operational & Architecture Playbook

## 1. System Topology & Strict Dependency Posture

- **Comments: none by default.** One line only, and only where the code reads as a bug without it; never restate what the code does or narrate a change.
- **Repository Root:** every path in this playbook is relative to the repository root (`src/`, `frontend/`, `tests/`, `data/`). No machine-specific absolute path is required to use the repo.
- **Runtime:** Pure TypeScript targeting Node 26 (`node:26-slim`).
- **Zero-CVE Minimal Dependency Surface:**
  - Runtime dependencies are locked to `discord.js`, `ky`, and `zod` (see `package.json` for exact versions).
  - Storage: Native `node:sqlite` (`data/agylity.db`) in WAL mode with `PRAGMA busy_timeout = 5000;`.
  - Process Execution: Native `node:child_process.execFile` with array arguments.
- **Zod v4 API Invariant:**
  - Validation error collections in Zod v4 must strictly be accessed via `result.error.issues` (`result.error.errors` does not exist in Zod v4).
- **Nullable SQLite Identifier Coercion Invariant:**
  - In SQLite schema update patches and mappers, optional external numeric identifiers (such as `github_issue_number`) must strictly distinguish `undefined` (retain existing), `null` (explicitly unlinked), and positive integers (`> 0`).
  - Never use naive default coercion `coerceNumber(val, existing ?? 0)` on nullable foreign keys or external IDs, as storing `0` creates false-positive issue references (`#0`) in UI badges and search queries.
- **Frontend Stack:** Vite + Preact + Tailwind CSS (`frontend/`) serving a strictly decoupled dashboard. If `WEB_UI_ENABLED=false`, zero HTTP server or listener is bound.
- **Build Provenance & Version Indicator Invariant:**
  - `GET /api/health` reports `buildChannel` (`release` | `main` | `dev`) and `buildCommit` (7-character short SHA or `null`), read from the `BUILD_CHANNEL` / `BUILD_COMMIT` env vars baked into the coordinator image. `docker-bake.hcl` forwards both as build args and CI sets `release` on tags, `main` on branch builds.
  - `src/shared/build.ts` owns validation and labels for both sides: an unknown channel fails open to `dev`, a commit normalises to seven lowercase hex characters, and `formatBuildLabel` renders `main · <sha>` only for a main build that has a commit.
  - A `main` build compares its short SHA against the newest commit on `main` (`fetchLatestMainCommit`, 10-minute `localStorage` cache) and flags any inequality — never an ordering. `release`/`dev` keep the `v{APP_VERSION}` label and the GitHub Releases semver comparison.
  - The channel is baked into the image config, so a tag build must not reuse a `main` `sha-<hash>` image for retagging; the workflow reads the baked `BUILD_CHANNEL` and only reuses a match.
- **Single-Source Model Catalog Invariant:**
  - `src/shared/models.ts` is the only place the agy model catalog, effort list (`ALL_EFFORTS`) and dispatch default exist. It must stay import-free and erasable-syntax-only, because the frontend bundles it directly.
  - `src/coordinator/models.ts` re-exports it for backend callers and keeps the zod schemas; `frontend/src/config/fields.ts` derives `MODEL_OPTIONS` and the pre-load effort fallback from it. Never re-type a model or effort table in the UI.
  - The file sits outside the Vite root, so `frontend/vite.config.ts` must keep `server.fs.allow` pointing at the repo root or the dev server 403s the module.
  - Effort belongs to the model, not the task: `modelSupportsEffort(modelId, supportedEfforts?)` is the only check, and a model whose catalog entry has `supportedEfforts: []` (any of the three `orchestrator` routes, e.g. `gemini-pro-orchestrator-argon`) is invoked WITHOUT `--effort`. `agy` rejects the flag on such a model, so never default it back to a full effort list.
- **Single-Source Wire Contract Invariant:**
  - `src/shared/contracts.ts` is the only declaration of any payload the HTTP API emits: `SwarmTask`, `BacklogTaskRecord`, `RoutineTaskRecord`, `SwarmRunnerRecord`/`RunnersResponse`, `QuotaSnapshot`/`QuotaBucket`, `SentryAlertState`/`SentryPoolState`, `AlertEvent`/`AlertEventPage`, `LogEntry`, and the `PrPolicy`/`TaskTier`/`TaskStatus`/`BacklogStatus`/`ScheduleMode`/`ProbeSource` enums. Backend modules re-export from it; `frontend/src/types.ts` is a re-export plus the genuinely client-only shapes (`ConfigData`, `ModelCatalogEntry`, `DispatchEligibility`, routing props).
  - Type-only, erasable syntax only — no zod and no `node:` import — because the client bundles the file directly (same constraint as `models.ts`).
  - Zod schemas stay beside their producers as validators and must not restate the type: the schema output is checked against the contract wherever a parsed value is assigned.
  - `src/shared/policies.ts` owns `PR_POLICIES` (value, select label, hint). `src/shared/contracts.ts` declares the `PrPolicy` union and `src/config/env.ts` re-exports it, `frontend/src/config/fields.ts` derives `PR_POLICY_OPTIONS`, and the task composer reads `PR_POLICY_HINTS` from it. Never re-type the four labels.
  - `src/shared/titles.ts` owns `resolveTaskTitle(title, prompt, maxLen = 72)`, the one title a task carries everywhere: the dashboard row, the `agy/<shortId>-<slug>` branch slug, the `git commit` subject and the PR title. An explicit title wins; otherwise the prompt's first meaningful line with its Markdown markers (`#`, `*`, `-`, `>`) stripped stands in, clipped at a word boundary with `…`, and `Untitled task` is reserved for a task carrying neither. A leading conventional-commit prefix (`fix(scope): `, `feat!: `) is stripped from either source and the remainder's first letter capitalised, so a sloppy commit subject never titles a PR or a dashboard row. `TaskQueue.enqueue` writes it, the row mapper re-derives it for legacy blank-title rows, and the executor/coordinator pass it into `buildContinuationBranchName`. Frontend call sites must import it rather than falling back to a literal `'Task'`. Import-free and erasable, for the same Vite reason as `models.ts`.
  - `TaskStatus` has no `running` member: the queue only ever stores `queued | claimed | executing | completed | no_changes | failed | aborted`, so a `running` branch in the UI is dead code.
  - `src/shared/percent.ts` owns `toPercentFloor` (float-drift-safe percentage flooring), `src/shared/github.ts` owns `OWNER_REPO_SLUG_RE` / `parseGithubSlugFromUrl` and `resolveGithubRepoSlug(candidate, execFile)`, the one resolution of a repository's `owner/repo` slug (clone URL, then id, then name, then the local origin remote; `execFile` is injected so the file stays import-free), and `src/shared/text.ts` owns `tailWindow` (surrogate-safe tail slicing). The coordinator, the sentry store, the runner executor, the queue's output cap and the backlog controller import those, so a headroom percentage, a repository slug or a truncated tail cannot be handled two ways.
- **Single-Source HTTP Surface:**
  - Module homes are listed in `docs/architecture.md` §10 (module map). Before adding a helper, check that table: config knob → `src/config/registry.ts`, env schema → `config/env.ts`, route → `web/routeRegistry.ts`, handler → `web/controllers/`, DDL → `storage/migrations.ts`, runner enrolment → `coordinator/runnerRegistry.ts`, backlog settlement → `coordinator/backlogOrigin.ts`, routine eligibility → `coordinator/routinePolicy.ts`, child processes → `runner/exec.ts`, clone/mirror → `runner/repository.ts`, commits → `runner/commit.ts`, push/PR/policy → `runner/publish.ts`. A second file answering the same question is the defect `tests/unit/architecture.test.ts` exists to catch.
  - `src/web/routeRegistry.ts` is the only declaration of the control-plane HTTP surface — path, method and auth tier per operation. Never hand-maintain a route table in docs: `docs/openapi.json` is generated from it by `npm run docs:api` (`scripts/gen-api-docs.ts`), `tests/unit/openapi.test.ts` fails when the checked-in copy drifts, and the same document is served live at `GET /api/openapi.json` behind the same Bearer token as every control-plane route except `GET /api/health`.
- **Single-Source Version Invariant:** `frontend/vite.config.ts` (`__APP_VERSION__`) and `src/version.ts` both read the root `package.json`, so a release bumps exactly one `version` field.
- **Single-Source Config Registry Invariant:**
  - `CONFIG_REGISTRY` in `src/config/registry.ts` is the only declaration of a config knob: env spelling, raw-env schema, typed default, secret flag, doc group and the description both generated files render. `BUILTIN_DEFAULTS`, `CONFIG_KEY_ENV_NAMES`, `ENV_TO_CONFIG_KEY`, `CANONICAL_SECRET_CONFIG_KEYS`, `SECRET_CONFIG_KEY_ENV_NAMES`, `CONFIG_FIELD_SCHEMAS`, `RawEnvSchema` and `parseRawEnv` are all derived from it. Adding a variable is one registry entry; never reintroduce a parallel list or a bespoke per-variable `if` block in the parser.
  - `UnregisteredConfigKeys` is the compile-time tripwire (`AssertNever<Exclude<keyof AppConfig, registry keys>>`): an `AppConfig` field with no entry fails `tsc` instead of silently never resolving. A key entry must also carry `value` and `overrideSchema`, enforced by the entry union, so no dashboard write can bypass validation.
  - `docs/configuration.md` (its `config-reference` block) and `.env.example` are rendered from that same table by `npm run docs:config` → `scripts/gen-config-docs.ts` → `src/config/docs.ts`. Never hand-edit either: `tests/unit/config.test.ts` re-renders both and fails on any drift.
  - `src/shared/policies.ts` owns the four PR policies' labels and hints, and `PrPolicyEnum` is built from `PR_POLICY_VALUES` in the wire contracts, so the schema, the settings form and the task composer cannot label a policy differently.
- **Native Modal Invariant:**
  - All modals in the Preact UI strictly use the native HTML `<dialog>` element triggered via `dialogRef.current.showModal()`, eliminating custom fixed-position `role="dialog"` div overlays.
- **Toast & Error Logging Invariant:**
  - All frontend mutation feedback routes through `frontend/src/state/toastStore.ts` (`pushToast`, `pushSuccessToast`, `pushErrorToast`) rendered by `<ToastStack />` — never introduce bespoke inline status banners or local floating notification divs. `pushToast` automatically writes `tone === 'error'` entries to `console.error`; view-level load errors stay inline so empty/degraded surfaces remain readable and must also log to `console.error`.
- **Web UI & Control-Plane Security & Lock Invariant:**
  - `WEB_UI_AUTH_TOKEN`: When configured, control-plane endpoints enforce constant-time Bearer token verification (`crypto.timingSafeEqual`) and anti-brute-force sliding-window rate limiting (HTTP 429 after 10 failed attempts within 60s). Runner endpoints (`/api/tasks/poll`, `/api/tasks/:id/status`, `/api/runners/heartbeat`, `/api/runners/register`) use dedicated runner authentication tokens, and their failures are counted in a separate per-IP bucket so a runner brute-force never locks out the dashboard.
  - Zero-DOM-Leak Lock Screen: Unauthenticated requests or locked sessions unmount the application shell completely, rendering a dedicated full-screen `<ControlPlaneGate />`. Zero private views, sidebars, or settings forms are exposed in the DOM.
- **Application-Native IP Filtering & Anti-Spoofing (CWE-290):**
  - `ALLOWED_IP_RANGES`: Zero-dependency IPv4/IPv6 and CIDR allowlist engine. Dynamically active only when entries exist.
  - `TRUSTED_PROXIES`: Proxy headers are strictly ignored unless the direct TCP peer socket (`req.socket.remoteAddress`) is within `TRUSTED_PROXY_RANGES`, which defaults to loopback (`127.0.0.0/8`, `::1/128`); private ranges are not trusted by default, because any host on the LAN or a Docker bridge could forge them unless the operator lists that proxy subnet explicitly. Direct external connections attempting header injection are evaluated against their physical peer IP.
  - `TRUSTED_PROXY_HEADER` (`xff` | `cf-connecting-ip` | `x-real-ip`, default `xff`): only the selected header may name the client. `xff` walks `X-Forwarded-For` right-to-left skipping trusted hops; the other modes read exactly one header and ignore the rest, so a generic proxy cannot be used to smuggle a forged `CF-Connecting-IP` or `X-Real-IP` into the allowlist check.
- **Non-Blocking Telemetry & Hidden Execution:**
  - Background stale-while-revalidate credits probing (`getRemainingCredits`) updates cached credit balances without blocking quota queries.
  - On Windows, local CLI commands execute via PowerShell with `-WindowStyle Hidden` and `windowsHide: true`, eliminating focus stealing and flashing terminal windows.
  - **Single probe owner (no duplicate `agy` spawns):** the scheduled sentry tick is the only timer that probes. `ConnectRpcQuotaClient.fetchQuota()` coalesces concurrent callers onto one in-flight promise, and the daemon derives its `minRefreshIntervalMs` from `quotaCheckIntervalSeconds` (`interval - 2000ms`, floored at 3s) so an early tick hits cache instead of spawning a second CLI. `GET /api/quota` serves `sentryState` directly unless called with `?refresh=1` (or no probe has completed yet) — never add a route or handler that calls `fetchQuota(false)` on a request path.
- **Single-Post Webhook Invariant:**
  - Discord and generic webhooks render clean rich embeds without duplicating text content (`delete outgoingPayload.content`).
  - Intermediate runner progress heartbeats (`executing`) are suppressed from webhooks and Discord alike, so a run costs exactly two messages: the `[Task: Queued]` embed at `polling`/`waking` and one terminal embed with elapsed duration in its title.
- **Self-Contained Container Swarm Architecture:**
  - **Baked Container Binaries:** Coordinator and runner images bake their required toolchains (`agy`, Node 26, git, curl) directly inside the image layers. Never bind-mount host binaries (e.g. the host's `agy` binary) into containers.
  - **Coordinator Isolation:** The coordinator operates as a control plane with baked telemetry binaries and its own persistent volumes (`agylity-data:/app/data`). It does not run task loops, git commands, or agent processes, and binds no host credential paths.
  - **The coordinator is credentialed and probes on its own.** `docker-compose.yaml` mounts the shared `agylity-gemini:/home/node/.gemini` volume into _both_ services, so the baked `agy` is authenticated in the coordinator too. With no explicit `ANTIGRAVITY_ENDPOINT_URL` or `ANTIGRAVITY_LS_PORT`, `probeViaCli()` (`agy --output-format json -p /usage`) is the primary quota probe (reporting probe source `cli`); Connect-RPC is used when explicitly configured or as a local-IDE secondary fallback, and a failed probe fails loud as `auth_required` or `unreachable`. Never assume the containerised sentry is blind: check the compose volumes and `src/sentry/client.ts` before designing anything around unavailable telemetry.
  - **Runner as an Extra Container:** On container hosts (e.g. a homelab Docker host or any GitOps-managed stack), the runner is simply an extra container (`agylity-runner`) in the Compose stack. It communicates with the coordinator via `COORDINATOR_URL` and authenticates via `RUNNER_SHARED_SECRET` in `.env`.
  - **Warm npm cache:** a `cloneUrl` task runs in an ephemeral checkout that is deleted after the run, so every `npm ci` the agent performs refetches its tarballs unless the runner mounts a persistent `agylity-npm-cache` volume at `/home/node/.npm` with `NPM_CONFIG_CACHE` pointing there. It is a cache, not state: deleting it only costs one cold install.
  - **Zero Host Credential Mounts:** Runners execute headless tasks against git repos via `cloneUrl` (with ephemeral container storage) or dedicated mounted repository volumes. Never _bind_ host credential paths (`~/.gemini`, host `~/.gitconfig`) into containers; a Docker-managed volume (the shared `agylity-gemini` session) is the sanctioned way to give `agy` an authenticated session.
  - **Host Diagnostics:** Probing host processes and listening ports (e.g. sniffing local IDE Connect-RPC tokens/ports on developer workstations) is supported for host/desktop runners, but containers rely on explicit environment variables and internal network resolution.
  - **Lightweight Healthcheck:** Container healthchecks must strictly use native `curl -fsS http://127.0.0.1:8484/api/health`. Never spawn Node.js or Python runtime processes inside container healthchecks.
- **Responsive Dashboard Architecture:**
  - Layout is strictly mobile-first: 1 column, 2 at `md` — the literal `QUOTA_GRID_COLUMNS` (`grid-cols-1 md:grid-cols-2`), because the quota grid renders **one cell per pool group** (`POOL_GROUPS`, exactly `gemini` and `claude`), not one per live pool. The column count is a constant rather than a function of the account; a count-per-pool layout left a hollow cell on a tier that reports fewer pools.
  - **Absent groups are shown, muted.** A group the probe reports no pool for renders a card with a `Not on plan` chip, its catalogued model labels and no bars or percentages. This is a sentry: telling the owner which pool they do not have is the product, not an upsell. It only renders alongside at least one live pool — a failed probe returns nothing, and claiming every group is missing would be a lie.
  - **The 1px cell divider is a `ring-1 ring-pine-highlight/70` on each cell**, never a tint behind `gap-px`: a container fill also paints every cell a partial last row does not fill. Cells are ringed but only real pools carry a surface.
  - A row the cells do not fill is completed with `No pool` filler cells (`quotaGridPlaceholders`), so an odd cell count never frames bare space. Filler only exists from `md` up, so each filler carries `hidden md:flex`.
  - Sticky mobile header `< md` with collapsible navigation drawer; fixed/sticky sidebar on `md+`.
  - **The sidebar groups three ways:** Monitor (Overview, Tasks, Alerts, Logs), Settings (General, Notifications, Advanced, always stable) and Coordinator (Coordinator, Runners, Repositories). Settings sections are path-routed on `/settings/<section>` (`general`, `coordinator`, `runners`, `repositories`, `advanced`), Notifications lives at `/settings/notifications`, and Tasks plus the Coordinator group appear only while the coordinator is enabled, animated in place.
  - Quota cards enforce non-truncating headers, dynamic model name allocation, and `whitespace-nowrap` badge chip integrity.
  - Card titles name the bucket by codename alone — `Gemini pool`, `Claude pool` — via `POOL_GROUP_SHORT_LABELS`; `POOL_GROUP_LABELS` (`Gemini Models`, `Claude and GPT models`) is the prose form used by notices. A group reporting several pools keeps each pool's own display name on its figures, so the weekly pool and the Argon WTU pool stay distinguishable inside the one Gemini cell.
  - **The task list projection omits `output`** (`TASK_LIST_COLUMNS` drops it so `/api/tasks` stays compact), so any view that renders the live log must hydrate from `/api/tasks/:id` and merge a refreshed list row into its own state rather than replace it — a replace blanks the log for the up-to-3s gap before the inspector's next poll.
- **`Issue Filed` is derived, never a status.** The API still stores `completed`; `isIssueFiledTask()` (`statusLabels.ts`) derives the badge from `status === 'completed' && !prUrl && issueUrls.length > 0`, rendering `Issue Filed` / `Issues Filed` in the iris tone. `taskDisplayStatusLabel` / `taskDisplayBadgeClass` / `taskDisplayDotTextClass` are the only status renderers for task rows, cards and the inspector, and `STATUS_BUCKETS` still matches the raw `completed`, so an issue-filed task stays under the Completed filter.
  - The executions table splits `Model`, `Duration` and `Output` into their own columns; `Output` shows `PR #<n>` (`githubPrLabel`), the filed issue numbers plus a `+N` overflow, or an em dash.
- **Zero In-Place Container Mutation:**
  - Never hot-patch a running container via `docker cp` (e.g. copying `dist/` into `/app/dist`).
  - For local development and rapid iteration, iterate using the Vite dev server and host runtime directly. When validating container images, perform a clean container rebuild (`docker compose build` / `docker build`) rather than mutating running containers in-place.

---

## 2. Language Server IPC & Protobuf Specifications

Antigravity IDE runs a companion binary (`language_server.exe` on Windows, `language_server` on Linux) exposing a local Connect-RPC server on loopback `127.0.0.1`.

### Platform-Agnostic IPC & Discovery Architecture

Agylity is designed to be **cross-platform and container-native** (Linux, macOS, Windows, Docker).

#### 1. Container & Remote Sentry Deployment

When running in Docker or headless server environments, configure explicit connection parameters via environment variables:

- `ANTIGRAVITY_ENDPOINT_URL`: Explicit Connect-RPC base URL (e.g. `http://host.docker.internal:60643` or `http://192.168.1.100:60643`).
- `ANTIGRAVITY_CSRF_TOKEN`: Explicit session CSRF token (`x-codeium-csrf-token`).

#### 2. Best-Effort Local IDE Process Discovery (Host Workstations)

When running directly on a developer workstation alongside an active Antigravity IDE (where ephemeral ports and dynamic tokens are generated), Agylity sniffs the local runtime using native OS primitives:

- **Linux / POSIX:** Uses `pgrep -a language_server` combined with `ss -tlpn` or `lsof -iTCP -sTCP:LISTEN` to map PID to active listening loopback ports.
- **macOS (Darwin):** Uses `pgrep` and `lsof -nP -iTCP -sTCP:LISTEN | grep language_server` to discover local listener sockets.
- **Windows:** Uses PowerShell `Get-NetTCPConnection` and `Win32_Process` to extract dynamic ports and parse `--csrf_token` from process arguments.

### Connect-RPC Endpoints & Headers

Every request to the Language Server Connect-RPC endpoints must provide:

- Header: `x-codeium-csrf-token: <csrf_token>`
- Header: `Connect-Protocol-Version: 1`
- Header: `Content-Type: application/json`

- **Primary Quota Telemetry:**
  `POST /exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`
  - Body: `{}`
  - Returns: Grouped quota pools — the Gemini weekly/5h pool, the Gemini Argon WTU pool and the Claude & GPT weekly/5h pool — with `remainingFraction` (0.0 to 1.0) and ISO `resetTime`. Both Gemini groups fold into the single `gemini` pool group and are told apart only by pool id (`gemini`, `gemini:<slug>`). An idle pool whose window has not started reports `1970-01-01T00:00:00Z`; normalize it to `''` (see `src/shared/resetTime.ts`) before formatting or comparing it, because the epoch renders as a deadline 57 years in the past.
- **Legacy Fallback Endpoint:**
  `POST /exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`
  - Returns: `clientModelConfigs` containing model configuration list and availability.

### Non-Blocking Background AI Credits Probing & Window Hiding

In addition to percentage headroom, Antigravity accounts may carry pay-as-you-go or bundled AI credits probed via `agy --output-format json -p /credits`:

- **Stale-While-Revalidate Invariant:** Quota polling queries (`getQuotaSnapshots`) must never block waiting for the CLI process. `getRemainingCredits()` returns cached credits immediately and triggers background refresh (`triggerCreditsRefreshInBackground`) if stale (built-in 5m cache TTL).
- **Windows Terminal Suppression:** On Windows workstations, CLI queries spawn through hidden PowerShell (`-WindowStyle Hidden`, `windowsHide: true`) to completely eliminate disruptive console popup windows during user workflows.
- **Built-in Sentry Architecture:** Operates automatically as a core daemon capability without requiring configuration flags.

---

## 3. Terms of Service & Compliance Invariants

To remain 100% compliant with Google Cloud Platform Terms of Service, Google Generative AI Additional Terms, and Antigravity policies:

1. **Official Client Invariant:**
   - **Rule:** Never emulate, reverse-engineer, or scrape generation RPCs directly to simulate an agent loop.
   - **Implementation:** All task dispatches must shell out directly to the official, unmodified `agy` binary via child process (`execFile('agy', ['-p', prompt, ...])`).
2. **Single-Tenant Invariant:**
   - **Rule:** The Antigravity Pro license is an individual developer seat; never expose Agylity as a public service bureau or multi-tenant proxy.
   - **Implementation:** Restrict Discord bot dispatches to whitelisted owner IDs (`DISCORD_OWNER_USER_ID`) and keep Web UI local/authenticated.
3. **Network Egress & Account Safety:**
   - **Rule:** Keep `agy` execution within the same residential network (e.g. desktop or local homelab server on `192.168.0.0/24`) to share the same public IP. Avoid cloud datacenter IPs or commercial VPN exit nodes that trigger Google Account fraud/suspicious sign-in locks.
4. **Task-Driven Cadence:**
   - **Rule:** Automate discrete, queued software engineering objectives; never run continuous 24/7 infinite loops purely to drain quota to 0%.

---

## 4. Operational Use Cases

### Use Case 1: 24/7 Quota Sentry & Milestone Alerting

- Evaluates quota pools every 60 seconds by default (`QUOTA_CHECK_INTERVAL_SECONDS=60`, minimum clamp 15s).
- Milestones: Alerts at configurable intervals (`QUOTA_MILESTONE_HOURS`, default `48,24,12` — 48h, 24h and 12h before reset) if quota headroom exceeds the configured threshold (`>25%` remaining).
- Deduplication: State persisted in SQLite (`pool_state`, `pool_milestones`, `pool_samples`, `runtime_state` via `SentryStateManager`; legacy `data/state.json` is fallback/migration-only) across daemon restarts.
- Notification: Clean textual bracketed alerts (`[Alert]`, `[Notice]`, `[Success]`) and rich embeds showing reset countdowns (`"1d 21h"`, `"3h 15m"`).

### Use Case 2: AI Overcharge & Flex Credit Protection

- Protobuf schema `OverageInfo { bool enabled = 1; }` under `RetrieveUserQuotaSummaryResponse.overage_info`.
- **Hard Capped Accounts (`enabled: false`):** 0% quota results in harmless 429 throttling until reset.
- **Flex Overages Active (`enabled: true`):** 0% quota begins billing monetary charges for tokens.
- **Safety Floor Rule:** Agylity enforces `minDispatchHeadroomPercent` (default: 10%). Dispatches are automatically blocked/alerted when headroom drops below the floor to prevent billable overcharges unless explicitly overridden with `allowOverage`.

### Use Case 3: Autonomous Task Dispatching via Official CLI

- Runner checks out an isolated continuation branch (never `main`/`master`):
  `git checkout -B agy/<shortId>-<slug>`
- Dispatches the prompt via `agy`:
  ```bash
  agy -p "<prompt>" --dangerously-skip-permissions \
    --settings '{"enableTerminalSandbox":false}' --model <model-id> [--effort <effort>]
  ```
  `--effort` is present only when `modelSupportsEffort(<model-id>)` is true; the instruction footer and the PR body drop their "reasoning" clause on the same condition.
- The agent verifies its own work in-turn; CI owns the final check, so the runner commits what the agent left behind and never gates the branch on a re-run.
- Commits, pushes the isolated branch upstream and posts status back to Discord/Web UI.
- Never commits or pushes directly to `main`.

---

## 5. Swarm & Task Coordinator Architecture

Agylity implements a pull-based runner swarm designed for zero inbound firewall ports:

```
Coordinator (Homelab / Cloud)
  ├── SQLite Task Queue (tier: immediate | backlog | routine, scheduleMode: immediate | pre_reset)
  ├── Discord Bot (/dispatch modal & /quota commands)
  ├── Web Control Plane (Bearer control-plane token)
  └── Runner API (runner credential)
        ▲
        │ (Outbound HTTPS Long-Poll via ky)
        ├── Container Runner (agylity-runner) -> Unattended tasks
        └── Host / Desktop Runner (dist/runner-cli.js) -> Supervised desktop tasks
```

### 1. Runner Token Lifecycle

- **Registration Token (`agyr_reg_...`)**: Short-lived (1-hour expiration) token generated via Web UI or API.
- **Exchange**: On first boot, runner POSTs to `/api/runners/register` exchanging the registration token for a permanent runner credential (`agyr_run_...`).
- **Persistence**: Runner credential persisted to `runner.json` (or `/data/runner.json` in containers via volume mount). This is the runner's own enrolment token only — the GitHub credential is never part of runner state; it is leased from the coordinator per task (see §5.2).

### 2. Isolated Git Checkout, Branch Hygiene & Subprocess Credential Handling

- **Branch Isolation:** the executor refuses to run when the branch is `main`/`master`, and `buildContinuationBranchName()` never returns either one. Branches are cut as `git checkout -B agy/<shortId>-<slug>` — an 8-char id fragment plus a slug of the resolved task title capped at 32 chars (`agy/<shortId>-work` when the title yields no usable words). A leading `[GH #12]` label-sync prefix is stripped before slugging.
- **A Working Copy Is Never Destroyed:** `prepareBranch()` inspects `git status --porcelain`; when the tree is dirty it runs `git stash push --include-untracked -m "agylity <taskId>"` and logs the stash ref. The stash is **never popped automatically** — a run against a real working copy can therefore leave a stash behind, and recovering it is the operator's job.
- **Base Sync Is Best-Effort:** `git checkout <baseBranch>` then `git pull --ff-only` are attempted before the branch is cut; a failed pull (unreachable remote) logs a secret-redacted warning and continues on the local base branch, because it must not cancel a run that could otherwise succeed. The `-B` checkout happens regardless of both steps, so an uncommitted-state error never blocks the task branch.
- **Zero Token in URL:** tokens are never embedded in git clone URLs.
- **Extraheader Injection:** authenticated clones pass authorization headers via git configuration:
  ```bash
  git -c http.https://github.com/.extraheader="AUTHORIZATION: basic ***" clone -- <url> <path>
  ```
  `buildGitAuthArgs()` only attaches that header when the clone URL is unset or starts with `https://github.com/`. The header is host-bound; sending it to any other host would hand that host the token, so non-GitHub remotes get no header at all.
- **Redaction:** `redactGitSecrets()` (`src/runner/git.ts`) is the single implementation — it splits out both the leased token and its base64 basic-auth form, replacing each with `[redacted]`. Every git stderr/stdout path (clone, push, refusals) goes through it before logging or returning to a client, and the same value is stripped from the spawned agent's output before it reaches a log, a heartbeat or a status report.
- **Single Credential on the Coordinator:** `GITHUB_TOKEN` (`githubToken`) is a coordinator config secret — `enc:v1` at rest, masked in `/api/config`, settable or clearable from Settings without a restart, resolved as the SQLite override then the coordinator's environment. A runner is configured with no GitHub token of its own.
- **Leased in Memory, Never Persisted:** `POST /api/tasks/poll` attaches the token to the lease response for the one task the runner just claimed. It is never written to `swarm_tasks`, to `runner.json`, or to any log, so there is nothing to scrub after the run.
- **Tokenless Leasing Is Refused, Not Attempted:** `credentialsAvailable` on the poll and runner-list payloads reports the coordinator's own credential state; while it is false no GitHub-remote task is leased to any runner unless `allowTokenlessRunner` is on — correct only for a non-GitHub remote — and the dashboard shows `NO CREDENTIALS` in an idle runner's STATUS cell.
- **A Runner's Own Token Is Ignored:** a runner that still carries `GITHUB_TOKEN` in its environment logs a WARN at startup that the variable is ignored, and it no longer refuses to boot when the variable is absent, because the credential arrives with the task.
- **The Deliverable Settles The Title And The Branch.** A run with no human-typed title adopts one from what it actually delivered: the subject of the newest commit the *agent* wrote (`git log -1 --format=%s <base>..HEAD`, read before the runner's own fallback commit, whose message is derived from the dispatch and is therefore not a deliverable) or the title of the issue it filed (`<first> (+N)` when several). The settled title is reported as `resolvedTitle`, used as the PR title, and the local branch is renamed to `buildContinuationBranchName(task.id, resolvedTitle)` with `git branch -m` immediately before the push (a failed rename only logs and keeps the old name). An explicit user-typed `title` on `immediate`/`backlog` outranks all of it, and every `routine` run settles from its deliverable because its own name survives on `origin_title`.
- **A Discarded Branch Is Cleared, Not Kept.** Every path that calls `discardBranch()` — `no_changes`, an `issues_only` run whose issues were filed, and any `applyPrPolicy` suppression — returns `branchName: null`, which the web handler forwards and `TaskQueue.updateTaskStatus` writes as a real `NULL`. `undefined` means "leave the column alone"; only `null` clears it.
- **Attribution Is Stripped Before The Push.** `stripUntrustedAttribution()` runs on the push path only and replays `base..HEAD` through `git commit-tree`: `Co-authored-by:` lines are dropped (a squash-merge credits each one as an account) and any address the leased identity does not own — `isUnownedIdentity(email, resolvedGIT_AUTHOR_EMAIL)`, deliberately not limited to `@users.noreply.github.com`, because a leased identity is the only author a run may claim — is rewritten to that identity, name included. Trees and dates are carried over, a commit with nothing to fix keeps its own id, and the diff under review stays byte-identical.

### 3. Runner Runtime Loop & Lease Semantics

The runner is a pure outbound pull loop; every failure mode below is deliberately asymmetric so a coordinator problem never kills real work.

- **Poll loop:** `POST /api/tasks/poll`; an empty claim sleeps the idle interval (default 2s), and a poll-cycle error logs and sleeps `max(idle, 3s)` before retrying.
- **Auth gate before each claim:** `checkAuthPreClaim()` runs `agy --output-format json models`. Success caches "authed" for 5 minutes; a CLI auth failure blocks claiming for 30s and warns once until the operator signs in.
- **Heartbeat:** while a task executes, `POST /api/runners/heartbeat` fires every 10s (`HEARTBEAT_INTERVAL_MS`) with the streamed output tail; an in-flight beat is never stacked. A **409 means the lease is gone** and aborts the task. Every other heartbeat outcome (non-2xx, transport error) is logged and treated as fine — a coordinator hiccup is not a cancelled task.
- **Credential rejection:** a 401/403 from the coordinator pauses polling for 60s (`CREDENTIAL_REJECT_BACKOFF_MS`) and warns once, instead of hot-looping a dead credential.
- **Status reporting:** `fitStatusPayload()` pre-clips `output`/`error` to 56 KB (`STATUS_BODY_MAX_BYTES`) so the body stays under the coordinator's 64 KB `MAX_BODY_BYTES` ceiling. The final status report is retried twice (`STATUS_REPORT_ATTEMPTS`) on transport failures and 5xx only; a 4xx is never retried, and a 409 means the task is already terminal. A lost report is treated as the coordinator's lease problem, not a reason to panic.
- **Coordinator side:** a `claimed`/`executing` task whose `heartbeat_at` is older than the 10-minute lease is failed by `reapStaleClaims()` ("Runner lease expired"). Busy runners are marked `offline` at the same 10 minutes, idle runners after 2 minutes, and `pruneOldRunners()` deletes offline, token-less runners after 10 minutes.

### 4. Capacity Failover & Model Cascade

- **Only capacity exhaustion fails over.** `isCapacityExhaustedOutput()` matches a bare `429` and the strings `model capacity exhausted`, `resource exhausted`, `capacity exhausted`, `too many requests`, `overloaded` — classified only on the CLI's own surface (`stderr` plus the final `result` event of a stream), never on the agent's narration, because a task about rate-limit code would otherwise fail over on its own transcript. Any other error — or an aborted signal — ends the run on the attempt that produced it, because a second model would burn quota on the same broken task.
- **Next hop selection:** the next untried model comes from the task's cascade (`pickNextCandidateHop`). No untried hop left ends the run with the original failure.
- **Continuation prompt:** a dirty working tree hands the next hop a `buildCapacityContinuationPrompt()` brief — git status, diffstat and the last 2000 chars of the interrupted output, plus the original task — so it finishes the remaining work instead of redoing it. A clean tree simply retries the original prompt. Policy and attribution suffixes survive both paths.
- **Telemetry:** each attempt is parsed (`parseAgyTelemetry`) and the attempts are summed (`sumAgyTelemetry`) into the single final status report.
- **Invocation:** `agy -p <prompt> --dangerously-skip-permissions --settings '{"enableTerminalSandbox":false}' --model <model-id> [--effort <effort>]`. The settings flag is mandatory in practice: unprivileged containers reject agy's nested Linux namespace sandbox with EPERM on fork/exec. `--effort` is omitted for a model with no effort variants.
- **Live progress rides on `--output-format stream-json`.** `src/runner/agyStream.ts` (`AgyStreamFormatter`) turns each NDJSON event into the plain text a heartbeat carries: one `[tool] <name>: <param>` line when a tool starts, one `[tool] <name> done (4.2s)` when it finishes, and the agent's step text when a step completes. The final `result.response` is the run's deliverable text, so raw NDJSON never reaches the PR body, the status report or the pane. A binary that rejects the flag is retried once in text mode. `parseAgyTelemetry` unwraps the same events, and the `result` aggregate outranks a step's usage so token totals are the run's, not the last step's.

### 5. PR Policy Gate (`PR_POLICY`)

`PR_POLICY` accepts `docs_only | issues_only | all | none` and defaults to `all`. A task-level `pr_policy` column defaults to `inherit` and overrides the env when set to anything else.

- **Every tier obeys the policy.** `applyPrPolicy()` runs for an `immediate` dispatch exactly as it does for `backlog` and `routine` — there is no immediate bypass, so a human dispatch under `none`/`issues_only` also has its branch suppressed and `docs_only` gates a human dispatch too.
- **Every policy is stated in the prompt.** `buildPrompt()` emits a `[Policy: ...]` directive for all four values: `all` (implement the requested changes on this branch, run the checks the repository defines, meaning formatter, linter, dead-code, typecheck and tests per `AGENTS.md` or its manifest, then commit with a plain imperative subject and no conventional-commit prefix), `docs_only` (documentation files only; source must not change), `issues_only` (report findings as GitHub Issues; no repository edits, no PR), `none` (read-only analysis; no repository edits, no PR expected).
- **A zero-diff run can still deliver.** With no commits over the base branch, the runner queries the task repository's GitHub issues through the GitHub API (`gh` CLI) for issues created at or after the run start that match the Agylity attribution footer; one or more of them settle the task `completed` with `issueUrls` instead of `no_changes`. URLs quoted in the agent output are never scraped.
- **Issue deliverables persist.** `issueUrls` is stored on the task row as `issue_urls_json` (migration v6) and surfaces in the dashboard task rows and inspector and as the Deliverables field of the Discord/webhook completion embed.
- **`none` / `issues_only` short-circuit before a commit exists.** The executor skips `commitWorkingTree` entirely: it drops whatever the agent left in the working tree (`discardWorkingTree()` → `git reset --hard` then `git clean -fd`, WARNing with the number of discarded paths), discards the branch, and only then settles. `issues_only` **always** runs `collectIssueDeliverables` on that path, so a filed issue survives an agent that dirtied files it was told not to touch; with no issue deliverable the task reports `success` with `no_changes` and a `[Policy Guard]` note in the output.
- **`docs_only` fails closed with a reason.** `git diff --name-only -z <base>..HEAD` (raw paths, so a non-ASCII documentation file is not C-quoted into a false code change) is checked against `isDocumentationFile()`; when **any** changed file is not documentation the branch is discarded and the run settles `success: false` with an `error` naming every offending path — an uninspectable diff rejects the same way, so the dashboard never shows an ambiguous `no_changes`. Doc = `.md/.markdown/.mdown/.mkdn/.txt/.rst/.adoc` plus README/LICENSE/NOTICE/CHANGELOG/CODE_OF_CONDUCT-class basenames.
- **A routine PR is a draft.** `gh pr create` carries `--draft` when `tier === 'routine'`; a recurring autonomous run's PR waits for a human to mark it ready, while `immediate` and `backlog` open a normal PR.
- **A failed PR creation fails the run.** `openPullRequest` returns `{ url?: string; error?: string }` rather than swallowing the failure. With `autoCreatePr` on, a `gh pr create` error or a run that prints no URL settles `success: false`, keeps the pushed `branchName` (the work is on the remote and must stay reviewable) and carries the redacted `gh` error in `error`.

### 6. Task Tiers: Immediate, Backlog, Routine

Three tiers, and only the first is human-initiated per run:

- **`immediate`** — a direct dispatch from the Web UI, Discord or `POST /api/dispatch`. Sets the autonomy quench timestamp when `actor !== 'bot'`.
- **`backlog`** (`backlog_tasks`) — queued work items, created by hand or by the GitHub label sync. At most one run is in flight at a time (counted over the queue's terminal-status set), and the evaluator gates a spawn on `COORDINATOR_ENABLED`, the 2h quench and headroom of at least `max(BACKLOG_MIN_HEADROOM_PERCENT, MIN_DISPATCH_HEADROOM_PERCENT)` — configurable floor, default `40`, with the global safety floor winning when it is higher. The spawn is ready-to-run: `scheduleMode` `immediate` with a bounded 2h queued deadline, so an idle runner claims it straight away.
- **`routine`** (`routine_tasks`, successor to the removed `standing_tasks` table) — recurring templates released at spawn inside their own `trigger_before_reset_hours` (falling back to `QUOTA_BURN_MAX_HOURS`), looping sequentially within one pool reset cycle: a routine re-triggers as soon as its previous run reaches `completed`, gated on `max(min_headroom_percent, MIN_DISPATCH_HEADROOM_PERCENT)`. A spawn enqueues `immediate` with `expiresAt` still bounded by the pool reset deadline; only a manual `POST /api/dispatch` burn uses `scheduleMode` `pre_reset`, which stays queued until the window opens. The routine loop spawns only while none of its runs is in flight, while a manual trigger may stack another run behind a live one; a `failed`/`aborted` run ends the cycle.
- **A routine can target several repositories.** `repository_ids_json` is the ordered target list and `repository_id` always mirrors its first entry, so every legacy reader still resolves the same repository. `repo_strategy` decides the fan-out: `first_only` (default) targets the head; `round_robin` targets `ids[repo_cursor % ids.length]` and persists `repo_cursor + 1` after the spawn; `parallel` enqueues one run per repository, skipping any that already holds a live run for that routine, and the routine-level `origin_id` gate holds the next tick until every run of the fan-out settles. `routineSpawnTargets` (`src/coordinator/routinePolicy.ts`) is the single routing decision, shared by the autonomous tick and `coordinator.triggerRoutineRun`. `POST/PATCH /api/routines` take `repositoryIds` + `repoStrategy` and still accept the legacy `repositoryId`.
- **The tier gates once, at spawn.** Claim time re-applies only live safety: the `MIN_DISPATCH_HEADROOM_PERCENT` floor (or `allowOverage`), `poolGroupPolicies.dispatchEnabled`, the runner's `leaseGithubTasks` scope, and `expiresAt`. A backlog spawn also commits its `swarm_tasks` insert and the origin's `dispatched`/`attempt_count`/`swarm_task_id` write in one SQLite transaction (`spawnBacklogTask`), so a crash cannot strand an origin behind a run nothing will settle.
- **A queued task that nobody claims expires safely.** Queued rows carry `expires_at`, enforced lazily at claim time and swept inside `reapStaleClaims`, so an offline runner or a quota dip cannot wedge a tier. An expired backlog task returns its origin to `pending`, refunding only the attempt its own spawn spent (`swarm_tasks.spawn_spent_attempt`) and clearing `swarm_task_id` only when it still names that run, so a stacked spawn never burns or refunds a retry; a refund that would land at `max_attempts` settles `failed` instead, since the scheduler only selects `attempt_count < max_attempts` — and reports `no runner claimed the task within its queue window`, while a `pre_reset`/routine expiry reports the weekly reset window passing. Burn-kick notices fire only for a real pre-reset or routine burn, never for a ready-to-run backlog spawn.

- **The autonomy quench is 2 hours** after a manual immediate dispatch, persisted in `runtime_state` so a restart cannot re-arm it.
- **Both autonomous tiers carry an ordered `models[]`** and dispatch the first candidate whose pool clears the floor (`evaluateModelPreferenceChain`); the manual dispatch routes pass the same chain to `coordinator.dispatch`. A model id mapping to no pool is refused, never charged to another group.
- **Origin settlement has two call sites** — the runner status report and `reconcileBacklogOrigins` — both strictly funneled through `applyBacklogOutcome`. A failure spends its attempt only when the run was claimed: an unclaimed queued run, and any run the operator cancelled, hand the attempt back and return the origin to `pending` (settling `failed` when the row is already at `max_attempts`), while a row paused mid-run records `last_error` and stays `paused`. A settlement clears `swarm_task_id` unless a later stacked run owns it, and it closes the row `completed` when any terminal run of the origin already delivered (a PR or a `completed`/`no_changes` status) instead of re-dispatching delivered work. Backlog rows never mutate terminal states (`completed`, `failed`, `canceled`) on late runner callbacks or redundant sweeps.
- **Origin runs stack; execution is serialized per repository.** `retryTask`, `POST /api/backlog/:id/dispatch` and `POST /api/routines/:id/dispatch` all go through `coordinator.dispatch`, which enqueues another run for an origin that already has one in flight instead of refusing: repeat presses are how an operator stacks work. `claimNext` enforces one execution per `(origin_id, repository_id)` — a queued run whose origin already has a `claimed`/`executing` run *on the same repository* is skipped, while a `parallel` routine's runs on different repositories claim concurrently — so stacked runs never race the base commit. A stacked dispatch inherits the attempt the origin already spent, because queueing again is not a retry. `ORIGIN_NOT_DISPATCHABLE` (409) is reserved for a backlog row that owes nothing — `paused`, `completed`, `canceled`, or one that has spent all `max_attempts` — and for a routine trigger whose every target repository already holds a live run; a backlog dispatch writes its run and the origin row in one `spawnBacklogTask` transaction.
- **Settlement waits for the last stacked run.** `applyBacklogOutcome` returns while another run of the origin is still non-terminal, so the row closes on the final `completed`/`no_changes` and a stacked run expiring leaves an origin another run is executing untouched.
- **Every refusal is a 4xx.** A safety-floor or telemetry block on a dispatch is HTTP 400; an origin conflict and a cancel of an already-terminal task are 409.
- **A PR retires its issue.** A backlog run carries `originIssueNumber` from its origin, so the runner opens the PR body with `Closes #<n>` and the coordinator strips `githubBacklogLabel` from that issue once a terminal report carries a `prUrl` (`removeIssueLabel`: REST with the coordinator token, `gh issue edit` fallback, failure logged and never fatal) — otherwise the next Pull Issues re-imports work that is already awaiting review.
- **GitHub label sync authenticates or fails loudly.** `POST /api/backlog/sync-github` prefers authenticated GitHub REST when `githubToken` is configured on the coordinator (SQLite override or `GITHUB_TOKEN`) and falls back to the `gh` CLI otherwise; there is no unauthenticated REST path, and every failed repo comes back in `failures` with its reason.
- **Relationships travel with the imported prompt.** `listIssueRelations` (`src/web/githubIssues.ts`) reads `dependencies/blocked_by`, `dependencies/blocking`, `sub_issues` and `parent` (REST with the coordinator token, `gh api` fallback), and `buildRelationshipDirective` (`src/shared/relationships.ts`) appends one `[Relationships: ...]` block naming each relation with its state to the backlog prompt at import. A re-sync re-renders `pending` rows so a directive cannot outlive its relationships, a failed read leaves the stored directive untouched instead of stripping it, and the whole read is advisory: import never fails because of it. The claim path does not consult relationships, so this informs the agent and does not gate dispatch.
- **A closed issue never rewinds a finished item.** The sync cancels only rows that are still active: `completed`, `canceled` and `dispatched` rows keep their status and take no `lastError`, so closing an issue upstream cannot turn a delivered item into a failure. Bulk delete (`{action: 'delete'}`) refuses a `dispatched` row for the same reason — it is bound to a live run.

---

## 6. Model Pools & Dual-Window Quota Math

Antigravity models do not consume a single monolithic quota counter; they are partitioned into **two pool groups**, each with **dual sliding windows**:

| Group Display Name        | Member Models                                                                                   | Tracked Buckets                                          | Reset Window Behaviors                                                                                                                   |
| :------------------------ | :---------------------------------------------------------------------------------------------- | :------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **Gemini Models**         | Gemini 3.8 Flash, Gemini 4 Hydrogen, 4 Neon, 4 Carbon, 4 Argon, Orchestrator (Neon/Carbon/Argon) | `gemini-weekly`, `gemini-5h`, `gemini-argon-wtu-weekly`  | 5h limit smooths aggregate demand; weekly limit reflects subscription tier; the Argon WTU pool adds a second weekly budget on Pro plans.  |
| **Claude and GPT models** | Claude Sonnet 5.5, Claude Opus 5.5, GPT-OSS 120B                                                 | `3p-weekly`, `3p-5h`                                     | Separate 3P bucket with independent 5h and weekly limits.                                                                                |

- **Exactly two pool group keys: `gemini` and `claude`.** Every Gemini model — Flash, Hydrogen, Neon, Carbon, Argon and all three orchestrator routes — bills `gemini`; the Claude and GPT models bill `claude`. `POOL_GROUP_LABELS` renders `Gemini Models` / `Claude and GPT models`, `POOL_GROUP_SHORT_LABELS` renders `Gemini` / `Claude`.
- **Every retired Gemini key is an alias, not a group.** `LEGACY_POOL_GROUPS` (`src/shared/models.ts`) and `POOL_GROUP_ALIASES` (`src/sentry/models.ts`) map `gemini-hydrogen`, `gemini-argon`, `gemini-flash` and the bare `hydrogen` / `argon` / `flash` onto `gemini`, so a state file or `poolGroupPolicies` override written under an old key still resolves. A pool id is `<group>` or `<group>:<slug>`, so only the prefix is ever rewritten (`upgradePoolGroupId`); `normalizePoolPolicyKeys` folds a saved policy object the same way, and `PoolGroupPoliciesSchema` then accepts only the two live keys, with the merged key winning when both are present.
- **One probe can report two Gemini pools, and both bill `gemini`.** The weekly pool stores as pool id `gemini`; the second group (the Argon WTU pool) stores as `gemini:<slug>` (`gemini:gemini-4-argon`). That id is the only thing telling them apart — the pool group, the policy override and the dispatch gate are all `gemini`, and the grid puts both in the single Gemini cell.
- **Migration v7 (`v7_gemini_pool_group`) folds the retired keys onto `gemini`.** It rewrites pool ids in the sentry tables (`pool_state`, `pool_milestones`, `pool_samples`, `alert_events`), the early-reset notice, `swarm_tasks.pool_group`, the routine cycle stamps and the settings `poolGroupPolicies` JSON. A row already carrying the merged id wins over the legacy duplicate, so the migration is safe to replay; v4 (the `gemini-flash` → `gemini-hydrogen` step) stays in the registry as history and is never edited.
- **Orchestrator routes carry no effort variants.** Three ship in `CANONICAL_AGY_MODELS`: `gemini-pro-orchestrator-neon` (`Orchestrator (Neon)`), `gemini-pro-orchestrator` (`Orchestrator (Carbon)`) and `gemini-pro-orchestrator-argon` (`Orchestrator (Argon)`). All three declare `supportedEfforts: []`, so a deployment that cannot probe still offers them and never passes `--effort`. A group default is never a route: `applyPoolGroupDefaults` filters orchestrator ids before choosing one.
- **The canonical catalog is the shipped default set.** `gemini-4-hydrogen` is `defaultForGroup` for `gemini` and `DEFAULT_DISPATCH_MODEL`; `gemini-4-carbon` and `gemini-4-argon` default to effort `high` and are bundled like every other model, so the pickers offer them with no live probe. Effort variants are per model — `low`/`medium`/`high` for 3.8 Flash, 4 Carbon and 4 Argon, plus `xhigh` for 4 Hydrogen and 4 Neon.
- **`GET /api/summary` is a flat monitoring snapshot.** Existing keys `geminiPercent`, `claudePercent` and `agyVersion` stay; added flat fields are `runnersOnline`/`runnersBusy`/`runnersTotal`, `tasksActive`/`tasksQueued`, `backlogPending`/`backlogPaused`, `remainingCredits`, `coordinatorEnabled`/`routinesEnabled`, `autonomyQuenched`/`autonomyRemainingMs`, `geminiResetTime`/`claudeResetTime`/`nextResetTime`/`nextResetHours`. One headroom percentage per pool group, never a per-pool array, and it reads only stored state plus the in-memory quota cache without triggering a probe.
- **`GET /api/dispatch/forecast` drives the read-only verdict strip.** `src/coordinator/forecast.ts` turns live snapshots, pool policies, burn window, autonomy quench, online runners, active runs, backlog concurrency, the live model catalog and routine eligibility into `headline`, `state`, `tone`, `pool`, `gates.manual`/`backlog`/`routines` with exact reasons, `overageAllowed` and `warnings`; the Overview strip renders it without a dialog or client-side eligibility math. `allowOverage` is informational account-billing state only and never bypasses safety floors, missing telemetry or disabled pool policies; only per-request `allowOverage` on `POST /api/dispatch` overrides dispatch. The backlog gate skips pending items on active repos for `per_repo`, and the headline never reports burning or armed when no routine or pending backlog is armed. AI Credits and the Auth Key trigger live in the sidebar footer (auth token also stays in Ctrl+K).
- **Listed-but-unavailable models are skipped, not rejected.** The cascade endpoint lists placeholders with `disabled: true` or an empty `quotaInfo: {}`; a `-disabled` id resolves to no pool, an empty `quotaInfo` parses as absent telemetry, and neither may fail the whole probe.
- **A tier-withheld model resolves inside its own pool group.** The live `agy models` listing decides what the account may run: a configured or cascaded id missing from it (`gemini-4-hydrogen` on AI Plus) is replaced by the newest model the same pool group still serves (`gemini-3.8-flash`) through `resolveAvailableModelId`. It is never moved to another group, so the dispatch stays charged to the pool it was budgeted against, and a group with no live pool stays refused.
- **Failover hops are gated like the primary.** `POST /api/dispatch` stores a later cascade hop only when the dispatch gate allows it (pool dispatch policy, safety floor, telemetry, burn window), so a disabled or below-floor pool is never reachable through the runner's capacity failover.
- **`pool_state` is reconciled per probe.** A pool absent from three consecutive successful probes is retired, deleting its `pool_state`, `pool_milestones` and `pool_samples` rows plus its early-reset notice entry so the offline fallback (`snapshotsFromSentryState`), the dashboard grid and `/api/summary` stop advertising a dropped pool. An empty probe retires nothing: a failed probe is not evidence the account lost its pools.
- **An early reset is a candidate until three consecutive probes report it.** A probe showing a used pool refilled ahead of its deadline (five points or more gained, deadline further than five minutes away) writes nothing: `updatePoolQuota` returns `earlyReset: null` plus the pool's confirmed state in `heldState`, leaving `remainingFraction`, `resetTime`, `firedMilestones` and `pool_samples` untouched. The evaluator and the daemon evaluate and dispatch against that held state, so a milestone cannot fire on the spike and `coordinator.onQuotaUpdated` never receives it. The third consecutive hit commits the reset and emits `earlyReset`; a snap-back drops the run with no state or sample loss. A refill already announced for that cycle (the alert ledger holds its `early_reset` row) is committed the same way but reported as `earlyReset: null`, so no duplicate notice goes out while the dead cycle's milestones, `lastAlertSentAt` and samples are still cleared instead of being stamped onto the next cycle.
- **Effective Headroom Calculation:** When evaluating whether a task can dispatch safely, Agylity takes the most constrained window:
  $$\text{effectiveHeadroom} = \min(\text{weeklyRemaining}, \text{fiveHourRemaining})$$
- **A pool with no reset time cannot schedule itself.** The 3P (Claude) window opens on first use: an untouched pool reports the epoch (normalised to `''`), so milestones, `pre_reset` dispatch and routines bound to that group all stay idle until something spends against it, and a routine cannot open the window it is gated on. The state is announced once per transition rather than per probe: the client logs the raw bucket value when normalisation drops it (`Quota bucket <id> reported no usable reset time (raw: ...)`), the daemon logs `reports no reset time at N% remaining` and `window open: resets ...`, a held routine logs `Routine #N is held on <group>`, and a queued task with no expiry that the claim-time gate refuses logs a warning. `pool_samples` is rewritten to the new deadline when a cycle rolls, so it cannot prove what an earlier probe reported.
- **Human-Friendly Calendar Reset Strings:** Matches native IDE formatting (`"4d 16h"`, `"1d 3h"`, `"3h 18m"`).

---

## 7. Storage Engine & Fallback Precedence

Agylity uses zero external database dependencies, relying exclusively on Node 26 native `node:sqlite`:

- **Database Path:** `data/agylity.db` (enforces `PRAGMA journal_mode = WAL;` and `PRAGMA busy_timeout = 5000;`).
- **Configuration Hierarchy:**
  $$\text{Resolved Value} = \text{SQLite UI Overrides} \succ \text{Environment Variables (.env)} \succ \text{Built-in Defaults}$$
- **Key Tables & State** (canonical column definitions live in `src/storage/migrations.ts`):
  - `settings`: persistent UI configuration overrides (`key`, `value`, `updated_at`).
  - `swarm_tasks`: swarm task queue and execution lifecycle (`title` defaults to `''`, `tier` defaults to `immediate`, `pr_policy` defaults to `'inherit'`, `task_number` carries a unique index, `issue_urls_json` stores created GitHub issue deliverables).
  - `backlog_tasks`: queued autonomous work (`attempt_count`/`max_attempts` bound retries; `github_issue_number` is the nullable label-sync link).
  - `routine_tasks`: recurring templates (supersedes the removed `standing_tasks` table); `repository_ids_json` is the ordered target list with `repo_strategy` (`first_only` | `round_robin` | `parallel`) and `repo_cursor` (migration v11) while `repository_id` mirrors its first entry; `last_task_id` tracks the most recent run, and a routine re-arms only when that run reached `completed` (a `failed`/`aborted` run ends the reset cycle).
  - `swarm_runners`: registered runner nodes and heartbeat telemetry (labels, repositories, and system info are JSON columns: `labels_json`, `repositories_json`, `system_info_json`).
  - `swarm_runner_registrations`: one row per one-time registration token; consumed and expired rows are pruned by `pruneRegistrationTokens()`.
  - Legacy leftovers from an older schema (`dispatches`, and the `dispatch_id`, `priority`, `priority_rank`, `worker_mode` columns) are no longer written and are intentionally not dropped.
  - **Schema migration must be checked, not assumed:** one registry owns every table. `src/storage/migrations.ts` holds the forward-only migration set plus `applyMigrations()`, and `AppDatabase` runs it on open (after `ensureTableSchema(db, 'settings', ...)`), so coordinator and sentry tables reach the head version without a `TaskQueue` existing yet; `TaskQueue.initSchema()` and `SentryStateManager` only delegate. Each table is built by `ensureTableSchema()`: `CREATE TABLE IF NOT EXISTS` plus a `PRAGMA table_info` diff that `ALTER TABLE ADD COLUMN`s anything missing. The CREATE alone never upgrades a database written by an earlier schema, and the failure surfaces only when a user tries to dispatch (`table swarm_tasks has no column named schedule_mode`) while `/api/health` stays green. Diff `PRAGMA table_info` against the source definitions before trusting an existing `data/agylity.db`. Never apply a DDL change outside the registry, and never edit a shipped migration — add a new version.
  - **Fail-Closed Startup:** the web server refuses to start when no `WEB_UI_AUTH_TOKEN` is configured and the bind host is not loopback (`127.0.0.1`/`::1`/`localhost`); a loopback bind without a token starts with a warning. Never re-introduce a silent skip of the auth block - that turned the shipped compose file, which binds `0.0.0.0:8484`, into an unauthenticated control plane.
  - **Strict CIDR prefixes:** an empty prefix such as `1.2.3.4/` must be rejected, never parsed as `/0`, which would silently allow every client.
  - Sentry Alert State: Persisted in SQLite (`pool_state`, `pool_milestones`, `pool_samples`, `runtime_state`) across restarts (with legacy `data/state.json` supported only for fallback/migration).
  - Log Buffer: In-memory ring buffer (`LogBuffer`) for recent operations, broadcast to subscribers via SSE.
  - **Log redaction takes the credential whole.** `src/logs/buffer.ts` runs, in order: the configured-secret and percent-encoded split, the Discord token shape, the authorization header, a bare bearer, then the keyword patterns for `token|secret|password|csrf-token`. The keyword prefix consumes an optional `bearer|basic|token` scheme and the value runs through its closing quote, so `token: Bearer <cred>` and `password: "two words"` keep the header/scheme/quotes and redact everything after — a value must never be redacted only up to its first space. Quoted and scheme-bearing forms carry unit tests in `tests/unit/logger.test.ts`.

### Control Plane Authentication & Edge Security

- **Zero-Leak Control Plane Gate:** When `WEB_UI_AUTH_TOKEN` is configured, all API endpoints (excluding `/api/health` and the runner-token endpoints) require `Authorization: Bearer <token>`. Unauthenticated clients receive a solid `<ControlPlaneGate />` that completely unmounts and replaces the DOM, ensuring zero settings, logs, or metrics leak in the browser before authentication.
- **Application IP Allowlisting & Anti-Spoofing:** When `ALLOWED_IP_RANGES` is configured, requests from unlisted IPs or CIDR blocks receive HTTP 403 Forbidden. When behind reverse proxies (Caddy, Cloudflare, Traefik), `TRUSTED_PROXIES` (a boolean, not a list) honours proxy headers only when the direct TCP peer is within `TRUSTED_PROXY_RANGES` (loopback by default), and `TRUSTED_PROXY_HEADER` (default `xff`) selects the single header that may name the client: `x-forwarded-for` is walked right-to-left skipping trusted hops, so a client-supplied prefix cannot name its own address, and the `cf-connecting-ip` / `x-real-ip` modes ignore every other header. Private ranges are NOT trusted by default - any host on a LAN or Docker bridge could otherwise forge the headers - unless the operator lists that proxy subnet in `TRUSTED_PROXY_RANGES`. The generated contract is the authority on what exists: there is no `/api/auth/verify` operation.

---

## 8. Notifier Architecture & Discord Runtime Invariants

- **Dynamic Import Isolation Invariant:**
  To guarantee a minimal runtime memory footprint, inactive notification channels must never initialize listeners or load modules into memory. The notifier factory uses dynamic `await import()` so `discord.js` is strictly isolated and never loaded when no Discord destination is enabled.
- **Destinations are instances, one adapter each.** `destinations` in `CONFIG_REGISTRY` (`NOTIFICATION_DESTINATIONS_JSON`, `src/config/destinations.ts`) is the only push-destination declaration: `{ id, type: 'discord'|'webhook', label, enabled, pingOwner, config }`. The factory instantiates exactly one adapter per **enabled** instance and names it `<type>:<id>`, which is also the key every delivery result and log line uses. Secrets live inside `config` (`token` for Discord; `url`, `secret`, `customHeaders` for webhook), are encrypted field-by-field through the existing `enc:v1:` path, masked per instance in `GET /api/config` (`destinationsMeta` reports `isSet`), and a masked placeholder saved back keeps the stored value by matching instance id. An explicit `destinations` array is authoritative even when empty; while it is absent, one instance per `NOTIFICATION_CHANNELS` entry is seeded from the legacy Discord/webhook fields. Migration v10 folds those legacy settings keys into instances and retires the keys in the same transaction.
- **Notification types are a registry, and suppression has one home.** `src/shared/notificationKinds.ts` (import-free, erasable) is the only list of kinds (`quota_alert`, `dispatch_queued`, `dispatch_completed`, `dispatch_failed`, `burn_kick`, `early_reset`, `auth_required`, `runner_health`) with their labels, descriptions and defaults; `dispatchKind()` maps a `polling`/`waking` step to `dispatch_queued`, `failed` to `dispatch_failed` and every finished step to `dispatch_completed`, so queue noise, results and the failure feed each have their own switch and ping; a stored pre-split `dispatch` switch or ping selection is adopted onto both halves on load (`adoptLegacyNotificationTypes`, `normalizeNotificationPingEvents`); `InfoNotice.kind` is required so an info notice cannot be undiscriminated. The `notificationTypes` config map (no env spelling; toggled on the Notifications page (`/settings/notifications`) under **What to send** or via `POST /api/config`) is applied in `CompositeNotifier.gate()`, the single suppression point: a switched-off kind still logs where it fired, returns `delivered: false`, and records one `{ success: false, suppressed: true }` result per active destination so `alert_events.channels_json` shows what the switch silenced. `POST /api/notify/test` accepts `{ destinationId }` or an unsaved `{ destination }` draft and never writes config. Two producers are deliberately one-shot: `Daemon.probeQuota()` sends `auth_required` once per outage behind `warnedAuthRequired` (cleared only by a successful probe, so it re-arms for the next expiry), and `Coordinator.reapStaleClaims()` sends one `runner_health` notice per sweep that drops a previously online/busy runner offline or reaps an expired lease, never re-alerting a runner that was already offline. Both check `notificationKindEnabled` at the producer, so a switched-off kind emits nothing at all.
- **Console is logging, not a channel.** There is no console adapter, no card and no ASCII box: every notification event is written to stdout and the Logs buffer by the logger at its source, unconditionally. A stored or env `console` value is dropped with one warning, because silently ending up with zero destinations is worse than saying the channel was retired. Any new event that notifies must also log where it is produced — the burn kick had to gain a log line for exactly this reason.
- **Operational debug lines are part of the log stream.** Coordinator autonomous evaluation summaries, runner lease claims, routine evaluation skips, backlog sync start/complete and per-event notification delivery/suppression are logged at debug/info so the Logs view shows subsystem activity, not only quota ticks. The Logs view exposes an explicit Autoscroll toggle (independent of polling pause), a Scroll to bottom button, and a floating Jump to latest pill when scrolled up.
- **A ping needs an owner.** An enabled destination with `pingOwner: true` while `DISCORD_OWNER_USER_ID` is unset only warns once at daemon boot: the mention is skipped rather than guessed.
- **One embed shape for every run.** `buildDispatchStatusEmbed()` (`src/shared/embeds/builders.ts`) is the only dispatch renderer: the title carries the state and its qualifier (`[Task: Queued] • Pre-reset`, `[Task: Completed] • Took 4m 14s`) and links to the task row, so there is no `Task ID` field; the run's own title is bold on the first description line; a terminal embed then shows `summarizeRunOutput()`'s tail of `status.output` (the same helper the dashboard row uses, which drops the runner's own marker lines, `[Policy Guard]` notes and CLI `warning:` noise and strips inline Markdown, so a plain-text row never carries backticks or asterisks); repository and model+effort share one `-#` subtext pill line instead of separate inline fields; and `Branch`/`Deliverables` are full width because a branch slug fractures into three lines in a third of an embed. `Prompt:` survives only on a queued non-routine embed that already has its own title, since a routine prompt is identical boilerplate every run. `webhook.ts` builds its text line from the same `formatDispatchTitle()` + `summarizeRunOutput()` pair, so the two channels never describe a run differently.
- **Pings gate on three switches, never on delivery, and the taxonomy is one list.** `shouldPingOwner` (`src/notify/pings.ts`) is the only owner-mention predicate: `NOTIFICATION_PINGS_ENABLED` (global master, default `true`), the destination's own `pingOwner` toggle, and the kind's presence in `NOTIFICATION_PING_EVENTS`, a `NotificationKind[]` (`quota_alert` | `dispatch_queued` | `dispatch_completed` | `dispatch_failed` | `burn_kick` | `early_reset` | `auth_required` | `runner_health`) drawn from `src/shared/notificationKinds.ts`, default `['quota_alert', 'dispatch_failed', 'auth_required', 'runner_health']`. The adapters pass `quota_alert` for quota alerts, `dispatchKind(status)` for the dispatch channel embed, and the info notice's own `kind` (`infoPingKind()` returns `undefined` for anything that is not `burn_kick`, `early_reset`, `auth_required` or `runner_health`, which stays silent); a test ping passes no kind and so honours the master switch and the destination only, because it is the operator asking for one now. When it says no, no `<@id>` reaches `content`, `allowedMentions` or `allowed_mentions`. Legacy values are normalised on parse and on every config load (`dispatch_status` and the pre-split `dispatch` -> both dispatch halves, `info_notice` -> `burn_kick` + `early_reset`, deduped), so a pre-unification override never silently stops pinging. `notificationSendEnabled` is a second, independent master: off suppresses delivery of every kind while each per-kind switch keeps its value exactly as stored, so muting the feed never rewrites the taxonomy. Both masters are column headers on the single **What to send** card (a Ping master over the PING column, a Send master over SEND); a muted column dims and disables its row switches instead of snapping them off. The per-kind ping list is editable on the same card: a Ping toggle beside each Send toggle, and the per-destination toggle stays the destination's own say.
- **Discord 3-Second Timeout Guard:**
  Discord API requires interactions (slash commands like `/quota`, modal submissions) to receive an initial acknowledgment within **3000ms**, or it throws fatal error `10062: Unknown interaction`.
  - **Invariant:** Modal submissions and slash commands must immediately invoke `await interaction.deferReply()` prior to any network I/O, quota polling, or task spawning.
- **Clean Alert Formatting (Anti-AI Invariant):**
  - Notification embeds and dispatch alerts must use clean, professional bracketed tags (`[Alert]`, `[Notice]`, `[Blocked]`, `[Success]`, `[Error]`) with zero decorative emojis.
  - Sentry polling intervals enforce a minimum 15s clamp (default: 60s) with cached cooldown to prevent Connect-RPC log flood.
- **One save surface for every settings page.** `frontend/src/state/configStore.ts` holds the drafts: flat form fields as strings plus structured values (`coordinatorEnabled`, `poolGroupPolicies`, `notificationTypes`, `notificationSendEnabled`, `notificationPingsEnabled`, `notificationPingEvents`, `destinations`). `dirtyKeys()` compares a canonical form of each draft against the resolved config, so a switch flipped on and back off is not dirty, and `saveDrafts()` writes only the dirty keys in one `{ set, clear }` envelope after validating webhook `customHeaders` and duplicate enabled Discord bots. One sticky `<UnsavedBar />` at the bottom of `SettingsLayout` owns `Discard` and `Save changes` for all `/settings/*` routes including `/settings/notifications`; a view must not grow its own footer bar or write config directly on a toggle, because that reintroduces the divergent per-card saves this replaced. Repository writes go through the `{ set, clear }` envelope and surface returned reconciliation `warnings` as toasts. Overview coordinator-state polling is gated on `coordinatorEnabled`, and Overview links to `/settings/runners`.
- **Multi-Channel Configuration UI:**
  - Web UI notification settings must provide independent on/off toggles per destination channel, expanding relevant credentials and settings directly in-place.

---

## 9. Verification Commands & Test Invariants

- **Full Compilation:** `npm run build` (builds Preact client via Vite into `dist/web/public` and compiles TypeScript daemon via `tsc`).
- **Format & Lint:** `npm run lint` runs `prettier --check . && eslint src frontend/src tests scripts`; `npm run lint:deadcode` runs `knip` over both workspaces; `npm run format` runs `eslint --fix src frontend/src tests scripts && prettier --write .`. ESLint carries the type-checked `typescript-eslint` bug and async rules plus a curated `eslint-plugin-sonarjs` bug-pattern set, and the canonical Tailwind rules on `frontend/src`. Pretty-printed markdown and SVG are checked by prettier, so a hand-edited file that skips `npm run format` fails CI.
- **Typecheck:** `npm run typecheck` runs `tsc --noEmit`, then `tsc -p tsconfig.test.json --noEmit`, then `npm --prefix frontend run typecheck`. All three must pass; the test tsconfig is separate and a source-only check hides test-file type errors.
- **Test Suite Execution:** `npm test` runs Node 26 native test runner (`node --no-warnings --import tsx --test tests/**/*.test.ts`).
- **Test Suite Handle Hygiene & Isolation:**
  - Any test binding an HTTP server, child process, daemon, or database MUST guarantee teardown inside `try ... finally` or `t.after()`.
  - Tests must NEVER write into repository `./data/` directories; strictly allocate temporary directories with `os.tmpdir()` and clean up on teardown.
  - Zero real wall-clock multi-second sleeps in unit tests (use event hooks, short timeouts, or fake clocks instead).
