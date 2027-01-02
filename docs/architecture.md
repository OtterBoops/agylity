# System Architecture & Invariants

This document details the core architectural subsystems, Connect-RPC integration with Google Antigravity, cryptographic security, and guardrails implemented in `agylity`.

---

## 1. High-Level Architecture Topology

```
                            +-------------------------------------+
                            |      Antigravity Language Server    |
                            |       Connect-RPC (Port 60643)      |
                            +-------------------+-----------------+
                                                |
                                                v (POST /RetrieveUserQuotaSummary)
+------------------------+        +------------+------------+
|  Pluggable Notifier    | <----> |      Quota Sentry       | <----> agylity.db (sentry ledger)
|  CompositeNotifier:    |        | (Evaluator & Deduplica- |
|  - Discord Client      |        |  tion Engine)           |
|  - Webhook POST        |        +------------+------------+
+------------------------+                      |
                                                v
                                  +------------+------------+
                                  |   SQLite Config Store   | <----> data/agylity.db
                                  |  (AES-256-GCM Encrypted |
                                  |   .env > UI Overrides)  |
                                  +------------+------------+
                                                |
                                                | (Optional)
                                   +------------+------------+
                                   |  Decoupled Web Server   | (WEB_UI_ENABLED=false
                                   |  (Preact + Native HTTP) |  zero listener by default)
                                   +------------+------------+
                                                |
                                                v (REST /api/tasks/poll)
                                  +---------------------------+
                                  |   Pull-Based Swarm Queue  | (Optional; COORDINATOR_ENABLED)
                                  |   SQLite Task Queue       |
                                  +-------------+-------------+
                                                ▲
                                                │ (Outbound HTTPS Long-Poll)
                         +----------------------+----------------------+
                         |                                             |
             +-----------+------------+                   +------------+-----------+
             | Headless Runner        |                   | Visible Runner         |
             | (Docker on Homelab/VPS)|                   | (Workstation Terminal) |
             +------------------------+                   +------------------------+
```

---

## 2. Language Server Connect-RPC Engine

Agylity queries quota metadata directly from the internal HTTP/1.1 Connect-RPC service hosted by Google Antigravity's Language Server (`language_server.exe`).

### 2.1. Dual-Bucket Endpoint (`/RetrieveUserQuotaSummary`)

Frontier models in Antigravity are governed by two distinct limits:

1. **Weekly Limit**: The long-term allocation budget. This resets once per week and is the **primary evaluation target** driving sentry alerts and health badges.
2. **5-Hour Rolling Limit**: The short-term burst limiter, preventing heavy consumption spikes.

- **Endpoint**: `POST /exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`
- **Protocol Headers**:
  - `Content-Type: application/json`
  - `Connect-Protocol-Version: 1`
  - `x-codeium-csrf-token: <token>`
- **Payload**: `{}`
- **Response**: Returns quota group objects detailing `weekly` and `5h` limits, remaining fractions (`remainingFraction`), and reset timestamps (`resetTime`). An idle pool whose window has not started reports `1970-01-01T00:00:00Z`, which ingestion normalizes to an empty `resetTime` meaning "no active window".

### 2.2. Resilience & Fallback Hierarchy

1. **Primary Persistent ACP Quota Probe (`agy acp`)**: When no explicit `ANTIGRAVITY_ENDPOINT_URL` is configured, Agylity keeps a single warm `agy acp` stdio session (`src/sentry/acpProbe.ts`) alive with a credential-scrubbed environment and sends `/usage` over JSON-RPC (`probeSource: 'acp'`), avoiding per-tick binary cold-starts. It waits for `available_commands_update` and checks that `usage` is advertised before ever sending `/usage` (failing with `ACP_START_ERROR` if commands never arrive on startup, and marking `ACP_USAGE_UNSUPPORTED` on older `agy < 1.5.31` binaries so `/usage` is never sent as a billable model turn), preserves prior second-precision reset timestamps within the same minute, and tears down the full child process tree on daemon shutdown (after draining the web server so late requests cannot re-spawn it) and before `agy update`.
2. **One-Shot CLI Fallback**: If `agy acp` does not advertise `/usage` or fails with a non-auth error, Agylity falls back transparently to `agy --output-format json -p /usage` (`src/sentry/cliProbe.ts`, `probeSource: 'cli'`), reading `command.data.groups` (`remaining_fraction`, `reset_time`) without probing unreachable local IDE ports.
3. **Connect-RPC Endpoint (Explicit or Secondary Fallback)**: When `ANTIGRAVITY_ENDPOINT_URL` is explicitly configured (or if both ACP and one-shot CLI probes fail), Agylity queries `/RetrieveUserQuotaSummary` on port 60643 (with `/GetCascadeModelConfigData` and port 60642 fallbacks).
4. **Fail-Loud Offline Handling**: If neither the ACP/CLI `/usage` probes nor Connect-RPC return live quota, the probe fails cleanly (`auth_required` with a 5-minute circuit breaker on CLI auth errors, or `unreachable` on any other error). No synthetic reset windows are invented; the dashboard continues rendering the last confirmed `sentryState` pools while milestone alerts and autonomous dispatch stay paused until live telemetry returns.
5. **Listed-but-unavailable models**: a cascade entry carrying `disabled: true` or an empty `quotaInfo: {}`
   is skipped, and a `-disabled` model id resolves to no pool. One placeholder the account cannot use must
   not fail the whole probe, and it never contributes a pool.
6. **One probe owner**: the scheduled sentry loop is the only component that probes on a timer, and
   `ConnectRpcQuotaClient` coalesces every caller arriving while a probe is in flight onto that one
   promise, so a dashboard poll, a Discord `/quota` and a timer tick cannot spawn three `agy` processes.
   Its `minRefreshIntervalMs` is derived from `QUOTA_CHECK_INTERVAL_SECONDS` (interval minus two seconds,
   floored at 3s) so a tick landing a millisecond early still finds its own probe in the cache, and
   `GET /api/quota` answers from `sentryState` unless the caller passes `?refresh=1` or no probe has
   ever completed.
7. **Tier-withheld models**: the live `agy models` listing is the authority on what the account may run. A
   configured model missing from it (`gemini-4-hydrogen` on an AI Plus account) resolves to the newest
   model the same pool group still serves (`gemini-3.8-flash`), never to another group's, so the
   dispatch stays charged to the pool it was budgeted against. A group with no live pool stays refused.

---

## 3. Security Guardrails & Invariants

### 3.1. The Zero-Clobber Guardrail

> **Under NO condition shall an automated task fallback to local headless execution on the monitoring daemon host.**

Continuation tasks are designed to be executed strictly on designated runner machines or homelab containers via pull-based swarm runners, never headlessly on the monitoring daemon host.

#### Operational Rationale:

- The daemon monitoring host (e.g. Raspberry Pi, low-power server, Docker container) lacks the workstation's compilers, GPU acceleration, toolchains, build caches, and credentials.
- Running headless tasks locally pollutes the monitoring host's disk and memory.
- It desynchronizes developer git trees by creating orphan branches on the wrong host.

### 3.2. Cryptographic Security at Rest (AES-256-GCM)

Sensitive tokens (Discord Bot Token, Language Server CSRF headers, webhook secrets) stored in SQLite are encrypted before being written to disk using native Node 26 `node:crypto` AES-256-GCM authenticated encryption (`enc:v1:<iv>:<tag>:<ciphertext>`). On all REST API routes (`GET /api/config`), secret values are masked (`••••••••`) to prevent accidental credential leakage in browser network logs or client inspection.

The GitHub PAT is a coordinator secret under the same rules: `enc:v1` at rest, masked in `GET /api/config`, settable or clearable from the dashboard without a restart when unset in env, and resolved from the coordinator's `GITHUB_TOKEN` environment variable before SQLite dashboard settings. Runners never persist it: the credential is leased per task (§7.1).

### 3.3. AI Overcharge & Credit Safety Floor

A task is blocked from dispatch when the headroom of its chosen pool is **strictly below** `MIN_DISPATCH_HEADROOM_PERCENT` (default `10%`), protecting against billable AI overages.

The check **fails closed**: headroom is also treated as below the floor when it cannot be established (no readable pool for the requested group, stale telemetry, or an unparseable fraction). An unknown quota is never assumed to be full. The refusal reaches the caller as HTTP 400 with `OVERAGE_PROTECTION_TRIGGERED` or `TELEMETRY_UNAVAILABLE`.

`allowOverage: true` is the override, and it is the honest record of your billing posture: the language server does not report whether overages are enabled, so Agylity cannot detect it for you. Note that setting the floor to `0` disables the check entirely; with overages enabled on your account that is an unbounded spend path, so only do it for flat-tier or non-metered accounts.

### 3.4. Strict Single-User Binding (Single-Tenant Invariant)

An Antigravity Pro/Individual license represents a single developer seat and must never be exposed as a multi-tenant proxy or shared service bureau:

- **Explicit Owner Binding (`DISCORD_OWNER_USER_ID`)**: When configured via `.env` or SQLite UI override (`discordOwnerUserId`), `DiscordNotifier` verifies `interaction.user.id === discordOwnerUserId` across every slash command (`/quota`, `/dispatch`, `/status`, `/backlog`), repository selector (`repo_select`), task action button (`task_abort:`, `task_retry:`), and modal submission (`modal_dispatch`, `modal_backlog`). Unauthorized users are immediately rejected with an ephemeral `[Blocked] Single-User Binding` response.
- **Trust-On-First-Use (TOFU) Session Pinning**: If `DISCORD_OWNER_USER_ID` is not explicitly set, `DiscordNotifier` automatically pins the first Discord user ID that interacts with the instance for the duration of the session and blocks any subsequent interactions from secondary Discord users in the same guild or channel.

### 3.5. Three-Tier Precedence Hierarchy

Configuration is resolved dynamically across three tiers:
$$\text{Resolved Value} = \text{Environment Variables} \mathbin{??} \text{SQLite UI Overrides} \mathbin{??} \text{Built-in Defaults}$$
Changes made in the Web UI (for keys not locked by environment variables) take immediate effect over the in-memory event bus (dynamically updating active notification channels, Language Server endpoints, and quota evaluator thresholds/milestones) without requiring process restarts.

### 3.6. Application-Native IP Filtering & Anti-Spoofing Defense (CWE-290)

Zero-dependency IPv4/IPv6 and CIDR subnet parser (`src/net/ip.ts`):

- **Dynamic Posture**: Inactive when `ALLOWED_IP_RANGES` is empty; strictly active when entries exist.
- **Proxy Header Spoof Protection**: proxy headers are ignored unless `TRUSTED_PROXIES` is enabled **and** the direct TCP peer socket (`req.socket.remoteAddress`) is inside `TRUSTED_PROXY_RANGES`, which defaults to loopback (`127.0.0.0/8`, `::1/128`). Private ranges are not trusted by default: any host on the LAN or a Docker bridge could forge the client IP unless the operator lists that proxy subnet explicitly. Exactly one header is honoured, chosen by `TRUSTED_PROXY_HEADER` (default `xff`): `X-Forwarded-For` is walked right-to-left, skipping trusted hops, so a client-supplied prefix cannot name its own address, while the `cf-connecting-ip` and `x-real-ip` modes read that header alone. A generic proxy forwards a client-sent `CF-Connecting-IP` or `X-Real-IP` verbatim, so trusting several headers at once would let a remote caller name itself inside `ALLOWED_IP_RANGES`.

### 3.7. Edge Rate Limiting & Timing-Safe Control Plane

`WEB_UI_AUTH_TOKEN` is mandatory for a non-loopback `WEB_UI_HOST`: the server refuses to start without it, and only warns for a loopback bind. When configured:

- **Route Lockdown**: every `/api/*` route requires Bearer authorization, except public `GET /api/health` and the runner-credential operations (the `runnerAuth` tier in the generated contract, §3.8).
- **Loopback Exemption**: `WEB_UI_AUTH_EXEMPT_LOCALHOST` (default `true`) skips the token requirement only when the resolved client IP and the direct peer socket address are loopback **and** the request's `Host` header names a loopback hostname (`localhost`, `127.0.0.1`, `[::1]`); one forwarded header or a rebinding hostname is never enough.
- **Timing-Safe Verification**: both sides are hashed with SHA-256 before `crypto.timingSafeEqual`, so the comparison runs over fixed-width digests and a wrong token cannot be distinguished by its length. Runner shared secrets are stored as SHA-256 hex (`hashRunnerToken`) and compared the same way.
- **Anti-Brute-Force Sliding Window**: In-memory rate limiter tracks failed authentication attempts per IP _per auth domain_: control-plane Bearer and runner credentials keep separate counters, so brute-forcing one never locks out the other. 10 failures within 60s temporarily blocks that domain for the IP with HTTP 429 (`Retry-After: 60`). The map is pruned of expired records and capped at 10,000 entries.
- **Body Ceiling**: request bodies are capped at 64 KB (`MAX_BODY_BYTES`, `src/web/http.ts`); an oversized body is answered with 413 and the socket drained. Runner status reports are pre-clipped to 56 KB by `fitStatusPayload` before they are sent, so a legitimate report can never trip the ceiling.
- **No Non-Loopback Token Downgrade**: while the listener is bound to a non-loopback address, the web API normalizes incoming keys via `ENV_TO_CONFIG_KEY` (`normalizeConfigKey`) and refuses to clear or set either `webUiAuthToken` or `WEB_UI_AUTH_TOKEN` to an empty/placeholder value across all `POST /api/config` forms and `DELETE /api/config/:key`, so an authenticated session cannot silently turn the control plane unauthenticated.

### 3.8. Control-Plane HTTP Surface

`src/web/routeRegistry.ts` is the single router and the only declaration of the HTTP surface: every operation the server answers, with its path, method and auth tier. The full surface is generated from that registry into `docs/openapi.json` (regenerate with `npm run docs:api`, and `tests/unit/openapi.test.ts` fails when the checked-in document drifts), and the same document is served live at `GET /api/openapi.json`, Bearer-authenticated like every other control-plane route except `GET /api/health`. Anything outside the registry and the static/SPA shell is a `404` plain-text response.

"Bearer" means the `WEB_UI_AUTH_TOKEN` control-plane check; "Runner" means the request carries a runner credential and is exempt from the web token. The HTML shell and hashed assets are served unauthenticated; the client-side `<ControlPlaneGate />` (§3.9) is what withholds the dashboard DOM, so no API data is reachable without the token.

`GET /api/health` is strictly cache-only (`getCachedVersion()`) and never spawns `agy`, so unauthenticated health polls cannot fork child processes. It also carries **build provenance**: `buildChannel` (`release` | `main` | `dev`, failing open to `dev` when `BUILD_CHANNEL` is unset or unrecognised) and `buildCommit` (the 7-character short SHA, or `null`). Both are baked into the coordinator image as Docker build args, which CI supplies per ref (`release` on tag builds, `main` on branch builds). The dashboard reads them to label the sidebar version indicator: a `main` build renders `main · <sha>` and compares its SHA against the newest commit on `main` (a different short SHA is the update signal, since commits have no ordering to compare), while `release` and `dev` builds keep the `v{APP_VERSION}` label and the GitHub Releases semver comparison. `src/shared/build.ts` owns the validation and label rules for both sides.

`GET /api/summary` is the flat read-only monitoring snapshot for external widgets. It keeps the original `geminiPercent`, `claudePercent` and `agyVersion` keys and adds `runnersOnline`, `runnersBusy`, `runnersTotal`, `tasksActive`, `tasksQueued`, `backlogPending`, `backlogPaused`, `remainingCredits`, `coordinatorEnabled`, `routinesEnabled`, `autonomyQuenched`, `autonomyRemainingMs`, `geminiResetTime`, `claudeResetTime`, `nextResetTime` and `nextResetHours`. It only reads state the server already holds (stored sentry state, the in-flight quota cache and the queue), so polling it never spawns an `agy` probe.

`GET /api/dispatch/forecast` is the pool-aware swarm forecast behind the Overview verdict strip. The pure module `src/coordinator/forecast.ts` combines live snapshots, per-pool dispatch policies, the burn window, autonomy quench, runner count, active runs, backlog concurrency, the live model catalog and routine eligibility into a single payload: `headline` (the active run, active or soonest burn window, quench or holding reason naming the pool), `state`, `tone`, `pool`, the three `gates` (`manual`, `backlog`, `routines`, each with `status` and exact `reason`), `overageAllowed` and `warnings`. `allowOverage` is account-billing state reported for the UI badge only: it never bypasses a safety floor, missing telemetry or a disabled pool policy, and only the per-request `allowOverage` on `POST /api/dispatch` overrides dispatch gates. The backlog gate skips pending items on repos with an active backlog run when concurrency is `per_repo`, and the headline reports no burning or armed window when routines are disabled/absent and no pending backlog exists. An unopened pool with an armed `on_reset` routine renders the routine gate and headline ready (`Routine ready · ...`) instead of `Holding · No dispatchable pool`. The client renders that payload verbatim; it never re-derives headroom, floor, quench or concurrency math.

### 3.9. Zero-DOM-Leak Control Plane Gate (`<ControlPlaneGate />`)

In the Web UI, unauthenticated requests or active lockouts completely unmount the application shell:

- Rather than displaying a dismissable translucent overlay over private dashboards, unauthenticated users see a solid, dedicated full-screen lock screen.
- Zero dashboard views, navigation sidebars, settings forms, or embed simulators exist in the DOM until a valid Bearer token is verified.
- Authenticated sessions provide in-place session locking from the sidebar footer (also reachable through Ctrl+K), instantly purging local credentials and remounting the secure gate.

---

## 4. Strict Zero-CVE Dependency Posture

Agylity enforces a minimalist runtime footprint to eliminate supply-chain vulnerabilities in 24/7 autonomous environments:

- **Runtime Dependencies**: Strictly limited to three packages:
  - `discord.js`: Rock-solid Discord gateway interactions and UI components.
  - `ky`: Lightweight HTTP client for Connect-RPC endpoints.
  - `zod`: Schema validation and type inference across configs and RPC payloads.
- **Development Tooling**: `typescript`, `@types/node`, `tsx`, plus `eslint` (with `typescript-eslint` and `eslint-plugin-sonarjs`), `knip`, `prettier` and the Tailwind CSS v4 toolchain used by the frontend build. None of it ships in the runtime image.
- **Zero Third-Party Primitives**:
  - **Cryptographic Security at Rest**: Native `node:crypto` AES-256-GCM authenticated encryption. Sensitive tokens (Discord Bot Tokens, CSRF headers, webhook secrets) are encrypted before writing to SQLite and masked across all REST endpoints.
  - **Embedded Persistence**: Native Node 26 `node:sqlite` (`DatabaseSync`) in WAL mode.
  - **Fast HTTP**: Native Node `node:http` (zero Express/Fastify bloat).
  - **Test Suite**: Native Node 26 test runner (`node:test`, `node:assert/strict`).

---

## 5. Subsystem Breakdown

1. **Configuration Store (`src/config/`)**: `registry.ts` holds `CONFIG_REGISTRY`, the single declaration of every knob (env spelling, validator, built-in default, secret flag, description), from which `BUILTIN_DEFAULTS`, the env↔key maps, the secret list and the env parser are all derived; `docs.ts` renders the env reference table and `.env.example` from that same table. `store.ts` applies the three-tier precedence hierarchy (`.env ?? SQLite Settings ?? Defaults`) and emits granular change events over an in-memory event bus.
2. **Quota Sentry (`src/sentry/`)**: `client.ts` owns `ConnectRpcQuotaClient`, which coalesces concurrent probes onto one in-flight promise and orders them: unless an endpoint is configured explicitly, the persistent `agy acp` `/usage` session (`acpProbe.ts`, gated on `available_commands_update` advertising `usage` so older binaries never treat `/usage` as a model prompt, torn down on daemon shutdown and before `agy update`) is primary, falling back transparently to the one-shot CLI `/usage` probe (`cliProbe.ts`) and then Connect-RPC (`rpcProbe.ts`, automatic port-hunting `60643` $\to$ `60642`, `discovery.ts` for local IDE sessions, `errors.ts` for error classification). `models.ts` aggregates model pools and owns the schemas and headroom/burn math, `evaluator.ts` runs the milestone evaluator (`48h`, `24h`, `12h`), and `state.ts`/`store.ts` persist alert state and the alert ledger in SQLite (`data/agylity.db`). Premature-reset notices are rate-limited by a 15-minute cooldown (`EARLY_RESET_DEDUPE_COOLDOWN_MS`) against the latest `(pool_id, reset_time, kind = 'early_reset')` row in `alert_events` or its `probe_state` timestamp when `poolGroupPolicies.<group>.alertsEnabled` is false (no suppressed `alert_events` row is written), suppressing rapid flaps while allowing genuine later refills inside the same weekly cycle to alert again; a refill must still repeat on three consecutive probes before it is committed or announced at all.
3. **Pluggable Multi-Instance Notifications (`src/notify/`)**: Universal `Notifier` interface backed by `CompositeNotifier` fan-out to one adapter per enabled destination instance (`<type>:<id>` for `discord` and `webhook`, declared in `destinations[]` / `NOTIFICATION_DESTINATIONS_JSON`) with dynamic `import()` isolation so `discord.js` is never loaded when no Discord destination is enabled. Notification types are declared once in `src/shared/notificationKinds.ts` with their labels, descriptions and defaults (`quota_alert`, `dispatch_queued`, `dispatch_completed`, `dispatch_failed`, `burn_kick`, `early_reset`, `auth_required`, `runner_health`; `dispatchKind()` routes a queued or waking step to `dispatch_queued`, a failure to `dispatch_failed` and every finished step to `dispatch_completed`, so queue noise and results have separate switches); `notificationTypes` is toggled on the Notifications page (`/settings/notifications`) or via `POST /api/config` and enforced solely in `CompositeNotifier.gate()`, so a switched-off kind still logs at its source and records `{ success: false, suppressed: true }` per active destination in `alert_events.channels_json` instead of delivering. Owner mentions are a separate axis: `shouldPingOwner` (`src/notify/pings.ts`) requires `NOTIFICATION_PINGS_ENABLED`, the destination's `pingOwner` toggle and the kind's presence in `NOTIFICATION_PING_EVENTS` (a `NotificationKind[]` from the same registry, default `quota_alert`, `dispatch_failed`, `auth_required` and `runner_health`, with the retired `dispatch_status` / `info_notice` values normalised on load), so muting every ping never silences a delivery. Delivery has its own master: `notificationSendEnabled` off suppresses every kind while each per-kind switch keeps its stored value. Both masters are column headers on the single **What to send** card (a Ping master over the PING column, a Send master over the SEND column), and a muted column dims and disables its row switches. Two one-shot notices ride the same taxonomy: `auth_required` fires once when the CLI probe answers `AUTH_REQUIRED` and re-arms only after a probe succeeds, and `runner_health` fires on a reaper sweep that drops a previously online runner to `offline` or expires a running lease, naming the runner or task instead of re-reporting a roster already offline.
4. **Optional Swarm Coordinator (`src/coordinator/`)**: Decoupled and optional (`coordinatorEnabled: false` by default). `coordinator.ts` is the `Coordinator` facade over `coordinatorDispatch.ts` (eligibility, dispatch, retry, continuation), `coordinatorPoll.ts` (runner claim), `coordinatorRoutines.ts` (routine ticks and eligibility), `coordinatorAutonomy.ts` (backlog spawns), `coordinatorLifecycle.ts` (lease reaping, status reports, origin reconciliation) and `coordinatorSupport.ts` (shared state and timing constants); `queue.ts` fronts the split queue modules `queueSwarm.ts`, `queueBacklog.ts`, `queueRoutines.ts`, `queueReconcile.ts`, `queueRows.ts`, `queueValues.ts`, `queueTypes.ts` and `queueContext.ts`, while `catalog.ts` owns the live `agy models` catalog and `models.ts` the pool-routing helpers and task-state schemas. When disabled, zero execution resources or dispatch sockets are initialized.
5. **Decoupled Web Dashboard (`src/web/` & `frontend/`)**: Modern reactive dashboard built with **Vite + Preact + Tailwind CSS v4** served via native `node:http`. Zero overhead when disabled (`WEB_UI_ENABLED=false`). Mutation feedback routes through `frontend/src/state/toastStore.ts` (`pushToast`, `pushSuccessToast`, `pushErrorToast`), and an error toast also writes to `console.error`; view-level load failures stay inline in the view so an empty or degraded surface still explains itself. Settings is split into three sidebar groups: Monitor (Overview, Tasks, Alerts, Logs), Settings (General, Notifications, always stable) and Coordinator (Coordinator, Runners, Repositories), with settings sections path-routed on `/settings/<section>` (`general`, `coordinator`, `runners`, `repositories`), Notifications on `/settings/notifications`, and Tasks plus the Coordinator group appearing only while the coordinator is enabled, animated in place. Every settings surface (all `/settings/*` routes) edits `configStore` drafts and shares one sticky `UnsavedBar` at the bottom of `SettingsLayout`: it reports the dirty count, `Discard` drops every draft and `Save changes` writes only the dirty keys in one envelope, and a toggle switched back to its stored value leaves nothing to save because the dirty check compares a canonical form of each draft against the resolved config. Below `QuotaGrid`, Overview renders a Card-based quick-glance grid (Runners, Tasks & Backlog, Alerts & Sentry State, Routines) polled live with drill-down links instead of static link strips; coordinator-state polling is gated on the coordinator being enabled. The routine composer's Target Repositories field is an ordered list (add-repository dropdown with Add all, reorder and remove controls, move controls hidden in `parallel`, Escape closing only the dropdown); the primary badge and ordering hint render only for `first_only` and `round_robin`, never for `parallel`. The routine composer carries a `Before reset` / `On reset` trigger selector that hides the trigger-before-reset hours field for `on_reset`; `RoutineCard` shows an `On reset` chip; a 0% pool with no reset deadline renders `Reset time unavailable` instead of `Starts on first use`. Repositories and Runners settings render a header/add Card followed by one individual `Card` per repository or runner, instead of a single monolithic `divide-y` container; repository writes surface returned reconciliation warnings (disabled routines, canceled backlog items) as toasts. The Logs view has an explicit Autoscroll toggle independent of polling pause, a Scroll to bottom toolbar action plus a floating Jump to latest pill that restores autoscroll when scrolled up. Settings cards keep titles plus concise field hints where defaults, normalization or fallbacks are non-obvious; redundant card subheaders and single-field prose duplicating the field hint are omitted so sibling cards and field groups keep uniform rhythm. Shared Preact primitives live in `frontend/src/components/`: `Card` owns the standard `rounded-xl border border-pine-highlight bg-pine-surface` surface (`as` supports `section`/`article`/`p`), `TableShell` composes it, `ModalDialog` wraps native `<dialog>` showModal/scroll-lock/backdrop/Escape plumbing for plain modals, `KeyValueList` renders the divide-y key-value `<dl>`, `AddMenu` owns the `+ Add` dropdown, and `OrderedItemList`/`OrderedItemRow` own the reorderable ordered picker; `SlideOverDrawer` and the mobile sidebar drawer keep their own animated `<dialog>` shells. Larger surfaces are split by concern: `components/sidebar/` holds the sidebar nav items, sections, mobile drawer, telemetry card and collapse/build-health hooks; `components/tasks/view/` holds the TasksView panels, drawers, derived helpers and data/action/inspection hooks; `components/tasks/composer/` holds the composer field groups, field metadata and form hook.
6. **Shared Wire Contracts (`src/shared/`)**: `contracts.ts` declares every payload the HTTP API emits (`SwarmTask`, `BacklogTaskRecord`, `RoutineTaskRecord`, `QuotaSnapshot`, `SentryAlertState`, `AlertEvent`, log entries, and the PR/tier/status enums) and `policies.ts` owns the PR-policy table (value, select label, hint). Both are import-free and use erasable syntax only (type declarations plus `as const` tuples), so the Vite client bundles them directly; backend modules re-export the declarations and `frontend/src/types.ts` is a pure re-export of the contract plus genuinely frontend-only shapes. Zod schemas stay beside their producers purely as validators.
7. **Universal Pluggable Logging Subsystem (`src/logs/`)**: Hierarchical, zero-dependency logging engine (`Logger`, `DefaultLogger`, `logger.child()`) with pluggable sinks (`console`, in-memory `LogBuffer`, memory sink for unit tests). `logger.ts` owns the logger core, levels and child namespaces; `buffer.ts` owns the secret-redacting in-memory ring buffer (`LogBuffer`), which the dashboard polls through `GET /api/logs?since=<cursor>&level=<level>`. Enforces fault-isolated sink execution and dynamic log-level filtering (`LOG_LEVEL`). Operational debug logging covers autonomous evaluator summaries, runner leases, routine evaluation skips, backlog sync start/complete, and per-event notification delivery/suppression alongside the sentry probe lines.

---

## 6. Universal Pluggable Logging Architecture

Agylity incorporates a lightweight, universal logging subsystem designed for production visibility without external log framework bloat:

```
+-------------------------------------------------------------------------+
|                              Logger Core                                |
|  logger.child('sentry') / logger.child('web') / logger.child('daemon')  |
+------------------------------------+------------------------------------+
                                     |
                                     v (Format & LogRecord Dispatch)
                   +-----------------+-----------------+
                   |                                   |
                   v (Default Console Sink)            v (Buffer Sink)
+------------------------------------+   +--------------------------------+
|       Terminal / Docker stdout     |   |    LogBuffer (In-Memory Ring)  |
|      (console.log/warn/error)      |   |  (Secret Redaction & Monotonic)|
+------------------------------------+   +---------------+----------------+
                                                         |
                                                         v
                                         +--------------------------------+
                                         |     Web UI Logs Dashboard      |
                                         |       (GET /api/logs)          |
                                         +--------------------------------+
```

### 6.1. Core Invariants

1. **Zero External Logging Dependencies**:
   - Powered purely by Node's native `node:util` `format` module, supporting format specifiers (`%s`, `%d`, `%j`), multiple arguments, and `Error` stack traces.
2. **Pluggable Sinks & Extensibility**:
   - Consumers can add or replace sinks via `logger.addSink(sink)`, `logger.removeSink(sink)`, and `logger.setSinks([...])`.
   - Built-in sinks:
     - `createConsoleSink()`: Standard output to stdout/stderr with component tagging (`[sentry]`, `[daemon]`, `[web]`).
   - The buffer and in-memory sinks live in the test harness (`tests/e2e/harness/index.ts`): `createBufferSink(buffer)` feeds the bounded, secret-redacting `LogBuffer`, and `createMemorySink()` records entries for assertion.
3. **Fault-Isolated Execution**:
   - Sinks are executed inside individual `try ... catch` blocks. A failing or throwing sink (e.g. disk write failure or network transport crash) will never crash the daemon or prevent other sinks from logging.
4. **Child Namespacing & Tag Cleanliness**:
   - `logger.child('sentry')` tags entries with `[sentry]`. Nested child loggers produce colon-delimited namespaces (e.g. `[sentry:rpc]`).
   - Prevents duplicate tagging if a log message already contains the component prefix.
5. **Dynamic Level Configuration**:
   - Supports `debug`, `info`, `warn`, and `error` log levels.
   - Configurable at boot via `LOG_LEVEL` environment variable.
   - Reactively syncs to new log levels at runtime via `configStore.on('change', ...)` without daemon restarts.
6. **Secret Redaction**:
   - High-entropy secrets (Discord bot tokens, CSRF tokens, webhook URLs/secrets, encryption keys) are masked before persistence in the ring buffer or exposure via `/api/logs`. `collectConfigSecrets()` feeds `LogBuffer` from both canonical secret keys and v10 `destinations[]` (`token`, `secret`, webhook URL tokens, `customHeaders`).

---

## 7. Pull-Based Runner Swarm Architecture

Agylity's execution model is a **Pull-Based Runner Swarm**:

```
Coordinator (Homelab / Cloud)
  ├── SQLite Task Queue (tier: immediate | backlog | routine, scheduleMode: immediate | pre_reset)
  ├── Discord Bot (/dispatch modal)
  └── REST API (/api/tasks/poll)
        ▲
        │ (Outbound HTTPS Long-Poll)
        ├── Headless Runner (Docker on homelab/VPS) -> Unattended tasks
        └── Visible Runner (Home Desktop PC)        -> Supervised tasks in active terminal
```

### 7.1. Architectural Principles & Invariants

1. **Outbound Long-Polling (Inbound Firewall Invariant)**:
   - Runner machines connect outbound via HTTPS to `/api/tasks/poll`.
   - Zero inbound listening ports, dynamic DNS punch-through, or port forwarding are required on runner nodes.
2. **Task Scheduling**: every task carries a `scheduleMode`.
   - **`immediate`**: run as soon as a matching runner polls. Both autonomous tiers enqueue this way: the tier's own window and headroom gate have already run at spawn, so a spawned backlog or routine task must be claimable by an idle runner rather than waiting for a reset it was never gated on.
   - **`pre_reset`**: opportunistic quota-burn, and the mode of an explicit manual `POST /api/dispatch` burn. The task is enqueued immediately but stays unclaimed until the reset deadline is imminent and headroom is ample, so free allowance is used rather than forfeited. Until then it reports `QUOTA_BURN_QUEUED`. A manual `pre_reset` dispatch is rejected at enqueue when no targeted eligible hop's pool reports a non-empty `resetTime`, instead of queueing an unclaimable, unsweepable zombie row; multi-pool `pre_reset` eligibility prefers the soonest active countdown over a sibling hop's `no pending reset deadline` message.
   - The gate that decides whether to dispatch runs once, at spawn, inside the autonomous evaluator. Claim time enforces only live safety: the `MIN_DISPATCH_HEADROOM_PERCENT` floor (or `allowOverage`), `poolGroupPolicies.dispatchEnabled`, the runner's `leaseGithubTasks` scope, and the task's own `expiresAt`.
3. **Target Routing by Labels and Repository**:
   - A task declares `requiredLabels`; a runner claims it only if it holds **all** of them, and only if the task's repository is in the runner's own scope. A runner's scope comes from its registration: the poll payload may narrow it, never widen it.
4. **One Active Task per Runner**:
   - `claimNext` hands out nothing while the runner's `active_task_id` still points at a task in
     `claimed`/`executing`: a second claim would overwrite the pointer and leave the first task's lease
     to expire with nobody executing it. A pointer left over from a task that already finished or
     vanished is cleared on the next poll, so a runner whose final report was lost resumes work instead
     of idling forever.
5. **Runner Reports Are Ownership-Scoped**:
   - A status report carrying a `runnerId` only applies to the row whose `runner_id` matches it, so a
     runner can never settle a task it was not handed. A `queued` task (`runner_id IS NULL`) is settled
     only by the coordinator itself: the reaper, a cancel, or the backlog reconciler.
6. **Safety Floor Rule**:
   - The coordinator blocks a dispatch when headroom is **strictly below** `MIN_DISPATCH_HEADROOM_PERCENT` (default `10%`), and equally when headroom is **unknown** (no readable pool for the requested group, stale telemetry, or an unparseable fraction). Unknown is never treated as full headroom. Both refusals reach the caller as HTTP 400 with `OVERAGE_PROTECTION_TRIGGERED` or `TELEMETRY_UNAVAILABLE`; `allowOverage: true` is the documented override.
7. **Alerting-First Operational Mode**:
   - `COORDINATOR_ENABLED=false` (the default) runs Agylity in pure sentry mode: dispatch attempts cleanly return `COORDINATOR_DISABLED` and no execution resources are initialised.
8. **Single GitHub Credential, Leased Per Task**:
   - `GITHUB_TOKEN` exists on the coordinator only, as the `githubToken` config secret. No runner is configured with a GitHub token, and no runner state file carries one.
   - `POST /api/tasks/poll` attaches the token to the lease response in memory, for the single task that runner just claimed. It is never written to `swarm_tasks`, to `runner.json`, or to a log, so there is nothing to scrub after the run.
   - The runner passes the leased token to git auth, the `gh` CLI and the spawned `agy` child environment for that task, and to nothing else. `redactGitSecrets()` strips the token and its base64 basic-auth form from every git stdout/stderr path before it reaches a log, a heartbeat or a status report, and the streamed heartbeat withholds a trailing partial token until the rest of it arrives, so a write split across chunks cannot leak a fragment.
   - The poll and runner-list payloads carry `credentialsAvailable`, which reports the coordinator's own state rather than the runner's. While it is `false` no GitHub-remote task is leased to any runner unless `allowTokenlessRunner` is on, which is only correct for a non-GitHub remote; the dashboard badges an idle runner `NO CREDENTIALS` in the STATUS column.
   - A runner still carrying `GITHUB_TOKEN` in its own environment logs a warning that the variable is ignored, and its boot no longer depends on the variable being set.

### 7.2. Task Taxonomy: Three Tiers

| Tier        | Source row      | Created through                                | First dispatched by                             |
| :---------- | :-------------- | :--------------------------------------------- | :---------------------------------------------- |
| `immediate` | `swarm_tasks`   | Web UI, Discord, REST dispatch                 | `coordinator.dispatch`                          |
| `backlog`   | `backlog_tasks` | REST create, GitHub label sync                 | autonomous evaluator, or a single-item dispatch |
| `routine`   | `routine_tasks` | REST create, legacy `standing_tasks` migration | autonomous evaluator, or a manual trigger       |

Every `swarm_tasks` row carries `tier`, `origin_id`, `origin_number` and `origin_title`, which is what
lets the dashboard link a run back to the item that produced it.

- **Runner git hardening and immutable base**: before `agy` starts, `prepareBranch` checks out the base branch (a failed checkout fails the run; only a failed `git pull --ff-only` is swallowed), resolves it to a commit SHA, and cuts the isolated branch from the explicit base start point. When `continueBranch` is set on a follow-up task, `prepareBranch` fetches `+refs/heads/<continueBranch>:refs/remotes/origin/<continueBranch>`, checks out that remote branch directly, anchors `baseSha` to its current `HEAD`, and skips the post-run branch rename so commits push back onto the same PR branch. That SHA is used for the `commit` count, attribution rewrite and `docs_only` diff guards so a force-moved base branch cannot change the comparison mid-run. When `existingPrUrl` is set, the executor skips `openPullRequest` and preserves that URL on the run result. Runner-side git calls neutralize repository-local configuration (`-c core.hooksPath=<empty temp dir>`, `commit.gpgsign=false`, `core.fsmonitor=false`; commits also pass `--no-verify`), and `HEAD` must equal the task branch before commit and push.
- **PR policy is tier-blind**: `prPolicy` (`all`, `docs_only`, `issues_only`, `none`) is applied
  identically to all three tiers: an `immediate` dispatch is policed exactly like a `backlog` or
  `routine` run, so a human dispatch under `none`/`issues_only` also has its branch suppressed and
  `docs_only` also gates it. Every policy states its directive in the prompt: `all` implements the
  requested changes on the branch, runs the checks the repository defines (formatter, linter,
  dead-code, typecheck and tests, per `AGENTS.md` or its manifest), fixes any failures and commits
  with a plain imperative subject rather than a conventional-commit prefix, `docs_only` permits
  documentation edits only, `issues_only` reports findings as GitHub Issues without touching repository files or opening a
  PR, and `none` is read-only analysis with no PR expected.
- **`none`/`issues_only` never reach a commit**: the executor short-circuits before
  `commitWorkingTree` by handing the run to `settleUnpublishedRun` (`src/runner/deliverables.ts`), which
  drops whatever the agent left in the working tree (`git reset --hard` then
  `git clean -ffd`, with a warning naming how many paths it discarded and a failed run if cleanup
  fails), and removes the branch. The
  `issues_only` path always runs `settleIssueDeliverable` (which queries the GitHub API through
  `collectIssueDeliverables`) afterwards, so an issue the agent filed is
  still reported as the deliverable when it also dirtied files it was told not to touch; with no issue
  and no diff the run reports a success carrying `no_changes` and a `[Policy Guard]` note.
- **`docs_only` fails closed and says why**: any non-doc path in
  `git diff --name-only --no-renames -z <baseSha>..HEAD` discards the branch and settles `success: false` with an
  `error` listing every offending path (an uninspectable diff rejects the same way), so the dashboard
  shows a rejection instead of a silent `no_changes`.
- **A routine pull request is a draft**: `gh pr create` carries `--draft` for `tier: 'routine'` only,
  because a recurring autonomous run's PR waits for a human to mark it ready. Immediate and backlog
  tiers open a normal PR.
- **A failed PR creation fails the run**: `openPullRequest` returns `{ url?, error? }` instead of
  swallowing the failure. With `autoCreatePr` on, a `gh pr create` error (or a run that prints no URL)
  settles `success: false`, preserves the already-pushed `branchName` so the work stays reviewable, and
  carries the redacted `gh` error in `error`.
- **Autonomy quench**: the autonomous evaluator runs on each quota probe but stays quiet for
  `AUTONOMY_QUENCH_MINUTES` (default `120`, `0` to disable) after an `immediate`-tier dispatch (a human
  started it now), or until a manual pause set via `POST /api/coordinator/quench` expires. Both
  timestamps (`lastManualDispatchAt` and `autonomyQuenchUntil`) live in `runtime_state`, so a redeploy
  does not re-arm autonomous work. `DELETE /api/coordinator/quench` clears both and re-evaluates
  immediately.
- **Tier 2 (backlog)**: concurrency is governed by `BACKLOG_CONCURRENCY` (default `per_repo`: one active
  backlog run per repository bounded by online enabled runners; `single`: one active globally;
  `per_runner`: one per online enabled runner even on the same repository), counted over the queue's
  terminal-status set (`listActiveBacklogTasks`), and gated once at spawn on `COORDINATOR_ENABLED`, the
  autonomy quench, and effective headroom of at least
  `max(BACKLOG_MIN_HEADROOM_PERCENT, MIN_DISPATCH_HEADROOM_PERCENT)` (the configurable floor defaults
  to `40`, and the global safety floor still wins when it is higher). The spawn is ready-to-run:
  `scheduleMode` `immediate` with a two-hour queued deadline, so an idle runner claims it straight
  away. The `swarm_tasks` insert and the origin's `dispatched` write commit in one transaction
  (`spawnBacklogTask`), so a crash between them cannot strand an origin behind a run nothing will
  settle.
- **Tier 3 (routine)**: recurring templates with a `triggerMode` (`pre_reset` default | `on_reset`,
  migration v13; wire field `triggerMode` on `RoutineTaskRecord` and `POST`/`PATCH /api/routines`).
  A `pre_reset` routine loops sequentially inside one pool reset cycle: it re-triggers as soon as its
  previous run reaches `completed`, while the window and headroom still hold, with its cycle stamp keyed
  to `shortTerm.resetTime || weekly resetTime`. At most one run is
  in flight per `(origin_id, repository_id)` at any time (checked at auto-spawn through
  `hasActiveTaskForOriginRepo` and at claim time in `claimNext`, so stacked manual triggers also drain
  serially across multiple runners), and a `failed`/`aborted` run burns the rest of the cycle:
  `last_triggered_reset_time` plus the terminal status of `last_task_id` is the gate. A `pre_reset`
  routine is released at spawn only inside its own `trigger_before_reset_hours` (falling back to
  `QUOTA_BURN_MAX_HOURS`) and only while headroom is at least
  `max(routine.min_headroom_percent, MIN_DISPATCH_HEADROOM_PERCENT)`; the task is then enqueued
  ready-to-run (`immediate`) with `expiresAt` still bounded by the pool reset deadline. Needs
  `COORDINATOR_ENABLED` and `ROUTINES_ENABLED`.
- **An `on_reset` routine fires once per weekly cycle on a fresh pool** (either an unopened pool
  (`resetTime === ''`, cycle stamp `'unopened'`) or a newly reported weekly `resetTime`), ignoring
  `trigger_before_reset_hours` and never looping within the cycle. It is still gated on
  `max(routine.min_headroom_percent, MIN_DISPATCH_HEADROOM_PERCENT)`, the autonomy quench and pool
  policies (a 0% 5h cooldown holds it); an unopened-pool spawn uses the bounded expiry
  `preResetExpiry(pool) ?? 2h` (`BACKLOG_QUEUE_TTL_MS`) and skips the burn-kick announce.
  `coordinator.onQuotaUpdated` promotes any `'unopened'` cycle stamp to the pool's newly reported weekly
  `resetTime` before autonomous ticks run, so the routine that opened the window does not double-fire on
  the next 60s probe. Because rolling-window pools (such as Claude and GPT models) do not start their 5h
  or 7-day reset clocks until first use, keeping an `on_reset` routine armed on that pool (a real weekly
  kickoff task, or even a minimal `prPolicy: none` prompt) opens the window automatically after every
  rollover so milestones, forecast countdowns, and `pre_reset` routines stay active without manual
  intervention.
- **Creating or switching to `on_reset` seeds the current cycle.** Creating an `on_reset` routine or
  switching `triggerMode` from `pre_reset` to `on_reset` seeds
  `lastTriggeredCycles[poolKey] = pool.resetTime` for targeted pools with an active `resetTime` (so
  the routine waits for the next weekly reset) and leaves unopened pools unstamped so they fire on the
  next tick; editing the cascade of an already-`on_reset` routine preserves existing stamps and seeds
  only newly targeted pools with an active `resetTime`; switching back to `pre_reset` clears cycle
  stamps.
- **A routine may target several repositories.** `repository_ids_json` holds the ordered list and
  `repository_id` always mirrors its first entry, so every pre-multi-repo reader keeps resolving the
  same target. `repo_strategy` picks the fan-out: `first_only` (default) targets the head of the list;
  `round_robin` takes `repository_ids_json[repo_cursor % length]` and persists `repo_cursor + 1` after
  the spawn; `parallel` enqueues one run per repository, skipping any that already holds a live run for
  the same routine, while the routine-level `origin_id` gate keeps the next tick waiting until every
  run of the fan-out settles. Routing decisions live in `routineSpawnTargets`
  (`src/coordinator/routinePolicy.ts`) and are shared by the autonomous tick and the manual trigger
  (`coordinator.triggerRoutineRun`).
- **Routine audit (`/api/routines/audit`) is strictly on-demand.** No timer, routine tick or routine card triggers it. `src/coordinator/routineAudit.ts` derives deterministic per-routine stats from `swarm_tasks` (`tier = 'routine'`) and routine-origin `tracked_prs` rows: runs, floored no-op and fail percentages over settled runs, PRs opened (deduplicated across `tracked_prs` and historical `swarm_tasks.pr_url`), merged and closed counts, average duration and tokens, plus repository overlap across enabled routines. It also owns the routines-plus-enabled-extensions hash, the prompt, the Zod-validated output parser and the apply rules. `GET /api/routines/audit` returns `{ stats, report, stale, inFlight }`; the latest report and hash persist in `runtime_state` under `routineAuditReport` and `routineAuditHash`, and `stale` is true once the current definitions no longer match the stored hash. `POST /api/routines/audit` enforces a single in-flight mutex (409 for a concurrent call) and runs one-shot `agy --output-format json -p <prompt> --model <model> [--effort <effort>]` from `os.tmpdir()` with a scrubbed environment and an `AbortController` wired to both client disconnect and server shutdown, defaulting to `defaultDispatchModel` and bypassing the autonomy quench and headroom gates because a human asked for it; a CLI failure or invalid payload answers 502. Findings carry `severity`, `category`, `routineIds`, `evidence` and an optional typed `action` (`update_routine`, `disable_routine`, `merge_routines`), with unknown routine ids filtered out and actions naming them dropped. `POST /api/routines/audit/apply` validates any patched `repositoryIds` and `cascade` model IDs against configured repositories and the canonical/live model catalog (returning 400 on unknown IDs), applies one previewed action (`merge_routines` patches the target routine and disables absorbed routines atomically in one transaction without deleting them), and when `findingId` is supplied, removes that finding from the persisted report. `DELETE /api/routines/audit` clears the persisted report, or removes a single finding when `?findingId=<id>` is passed. The dashboard renders this inline under **Settings -> Coordinator** (`RoutineAuditPanel`): a trigger card with model/effort picker, the deterministic SQLite run-statistics table, and a persisted `Audit Report` card with summary row, clickable finding detail modal, one-click Apply, per-finding dismiss, and Clear.
- **Repository edits reconcile references.** Writing `repositories` via `POST /api/config` (or clearing
  the override) diffs the resolved lists in `planRepositoryReconciliation`
  (`src/coordinator/repositoryReconcile.ts`): a vanished id whose replacement keeps the same `path` or
  `cloneUrl` is a rename and rewrites routine `repositoryIds` plus pending/paused backlog
  `repository_id`; an unmatched vanished id is a removal, pruning it from routine targets, disabling
  routines left with none, and canceling pending/paused backlog rows on it. The response carries
  `warnings` naming each affected routine and backlog item.
- **Burn kick notice**: the first time a pool's pre-reset window opens in a reset cycle (from a routine
  spawn or from an opportunistic `pre_reset` task being claimed), one silent `[Notice]` is delivered
  through every configured channel. A ready-to-run backlog spawn is not a burn and announces nothing;
  an `on_reset` routine spawn skips the burn-kick announce entirely.
  It is informational by construction: no owner mention, so it cannot page anyone. The announced cycle
  per pool is recorded in `runtime_state` (`burnKickAnnouncedCycles`), so looping inside the same cycle
  does not repeat it and a redeploy does not re-announce it.
- **Model preference chains**: both autonomous tiers store an ordered `models[]` and dispatch the
  first candidate whose pool clears the floor (`evaluateModelPreferenceChain`). A model id that maps
  to no pool is refused rather than charged to another group's headroom; an id the active catalog
  withholds is first substituted by the newest model of its own group.
- **Origin runs stack; execution is serialized**: `POST /api/tasks/:id/retry`,
  `POST /api/backlog/:id/dispatch` and `POST /api/routines/:id/dispatch` all funnel through
  `coordinator.dispatch`, which enqueues another run for an origin that already has one in flight
  instead of refusing. `claimNext` is what enforces one execution per origin: a queued run whose
  `origin_id` already has a `claimed`/`executing` run is skipped, so stacked runs execute in order
  and never race the base commit. A stacked dispatch inherits the attempt its origin already spent,
  because queueing again is not a retry. A backlog item that owes nothing (`paused`, `completed`,
  `canceled`, or one that has spent all `max_attempts`) still answers 409 `ORIGIN_NOT_DISPATCHABLE`,
  and any write that would return a row to `pending` at the cap settles it as `failed` instead
  (`queue.updateBacklogTask` enforces this, so refunds, settlements and a bulk resume all obey it),
  leaving no row parked where the scheduler's `attempt_count < max_attempts` filter cannot select it. A backlog dispatch, including a retry,
  writes its `swarm_tasks` row and the origin's `dispatched`/`attempt_count`/`swarm_task_id` in one
  transaction through `spawnBacklogTask`, before `task:available` is emitted.
- **Live progress**: `agy` runs with `--output-format stream-json`; `AgyStreamFormatter`
  (`src/runner/agyStream.ts`) renders tool starts, tool completions and agent step text as plain
  lines for `onOutput`, keeps the final `result.response` as the deliverable text (raw NDJSON never
  reaches a PR body or the pane), and falls back to text mode when the binary rejects the flag.
- **Issue lifecycle**: a run spawned for a backlog item stores `origin_issue_number`, its PR body
  opens with `Closes #<n>` (before the prompt, so a prompt's own Agylity footer still wins the
  duplicate-footer check), and the terminal status report with a `prUrl` removes `githubBacklogLabel`
  from that issue through `removeIssueLabel` so the label sync cannot re-import it. A GitHub failure
  there is logged, never fatal: the run has already delivered.
- **Origin settlement**: a backlog item closes on `completed`/`no_changes`, and only once the last
  of its stacked runs is done: `applyBacklogOutcome` returns while another run of the origin is
  still non-terminal. A failure spends its
  attempt only when the run was actually claimed: an unclaimed queued run, and any run the operator
  cancelled, return the origin to `pending` with `attempt_count` handed back, so cancelling never burns
  a retry (unless that count is already at the cap, which settles `failed` with the error kept). A claimed failure re-arms while `attempt_count < max_attempts`, then marks the item
  `failed`. An item paused while its run was live records the outcome (`last_error`) and stays
  `paused`, so a pause is never undone by a background settlement. Every settlement clears
  `swarm_task_id`. Settlement runs from the runner's status report _and_ from the reconciler sweep,
  which is what covers a reaped lease, a queued task that expired, and a user cancel (none of those
  produce a runner report). Expiry is enforced both lazily at claim time and by a sweep inside
  `reapStaleClaims`, so an offline runner or a pool dip cannot wedge the backlog tier behind a task
  nothing will claim. The two expiries read differently to the operator: an unclaimed queued task
  reports `no runner claimed the task within its queue window`, while a `pre_reset` or routine task
  reports the weekly reset window passing.
- **A dispatched row hands its card to its run**: while the spawned run is on screen in Active Runs the
  backlog card is not rendered and the Backlog count excludes it, so one piece of work is never two
  cards; a `dispatched` row whose run is gone is drifted state and stays in the grid until the
  reconciler settles it.
- **Refusals**: a safety-floor refusal is HTTP 400 on every backlog and routine operation, including the
  two single-item dispatch routes. The operations themselves are enumerated in the generated contract
  (§3.8).

### 7.3. Runner Execution Lifecycle

A runner cycle is gated in four places, and every gate fails safe rather than burning a run:

1. **CLI auth gate (before any claim)**: the runner executes `agy --output-format json models` and
   claims nothing until that returns successfully. A pass is cached for 5 minutes, so polling does not
   shell out on every cycle; a CLI auth failure backs off 30 seconds and logs a `[Blocked]` line telling
   the operator to authenticate (`docker exec -it agylity agy`). Without this gate an unauthenticated
   CLI would be discovered only after a clone and a full agent run.
2. **Lease heartbeat (while executing)**: `POST /api/runners/heartbeat` every 10 seconds with `taskId`,
   `runnerId` and a tail of the live output. A `409` means the lease is gone (the task was cancelled or
   reaped and now belongs to someone else), so the runner aborts the task immediately. Every other
   outcome (5xx, timeout, transport error) is logged and ignored: a coordinator hiccup must never kill
   real work. Beats do not stack; a tick is skipped while the previous one is still in flight.
3. **Credential rejection**: a `401`/`403` from the coordinator marks the runner credential rejected and
   pauses polling for 60 seconds, with one warning to mint a new registration token. Retrying a dead
   token in a tight loop is treated as the bug it is.
4. **Final status report**: attempted twice (one retry) on transport failures and 5xx only; a 4xx will
   never get better, so it is not retried. A `409` means the task is already terminal and is treated as
   settled. The body is pre-clipped to 56 KB by `fitStatusPayload`, which shortens `output`/`error`
   tail-first, so a legitimate report always fits under the server's 64 KB ceiling.

Coordinator-side bookkeeping matches it: an executing lease with no heartbeat for **10 minutes** is
reaped as `failed` (the reaper deliberately does not refresh `last_seen_at`, so the offline sweep still
notices the dead runner). Busy runners are marked `offline` after **10 minutes** and idle runners after
**2 minutes**; offline, token-less runners (`token_hash IS NULL`) whose `last_seen_at` is older than
**10 minutes** are pruned, and the newest **250** terminal tasks are retained. Registration tokens are
kept to the 50 most recent.

A one-time registration token is spent by the runner's first authenticated request, not by the exchange,
so a runner that dies before it can write `runner.json` re-exchanges the same token instead of being
stranded; an exchange naming a runner an operator has since disabled is refused rather than silently
re-enabling it. A long-poll whose client socket has already closed claims nothing, so a hung-up poll
cannot strand a task until its lease expires.

A run that ends with no commits is settled by what it delivered, not by its diff. When the branch holds
nothing over the base branch, the runner asks the GitHub API (through the `gh` CLI) for issues in the
task's repository created at or after the run's start time that carry the Agylity attribution footer. One
or more such issues make the run a success: the task reports those `issueUrls` and settles as `completed`
instead of `no_changes`, and the list is persisted on the task row (`swarm_tasks.issue_urls_json`) so the
dashboard task rows, the inspector and the completion embed's Deliverables field can show it. Issue URLs
quoted in the agent's prose are never scraped: the deliverable comes from the API, filtered by creation
window and footer, so a mention in the output cannot be mistaken for a filed issue.

The deliverable also names the task. A run that carries no human-typed title adopts one from what it
produced: the subject of the newest commit the agent wrote (read before the runner's own fallback
commit, whose message is derived from the dispatch rather than from the work) or the title of the issue
it filed, rendered as `<first title> (+N)` when several were. That settled title becomes the PR title,
and the branch is renamed to `buildContinuationBranchName(task.id, resolvedTitle)` with `git branch -m`
immediately before the push, so the branch slug, the commit subject and the PR title describe the same
work. An explicit title typed on an immediate or backlog dispatch outranks all of it, and every routine
run settles this way because the routine's own name is preserved on `origin_title`. A branch that is
discarded (a zero-diff run, an `issues_only` run that filed its issues, or a policy suppression or
rejection) reports `branchName: null`, which clears `swarm_tasks.branch_name` to `NULL` instead of
leaving the row pointing at a branch that no longer exists. A failed pull request is the exception: the
branch was already pushed, so its name is preserved on the failed run.

The dashboard renders that outcome as a derived status rather than a new one: a `completed` task with
issue deliverables and no PR shows `Issue Filed` (or `Issues Filed`) in the iris tone, while still
belonging to the Completed filter, because the stored status remains `completed`.

Nothing an agent invented about its own identity reaches the remote. Immediately before the push, the
runner replays every commit on `base..HEAD` through `git commit-tree`: lines matching `Co-authored-by:`
are dropped, because a squash-merge credits each one as a real account, and any author or
committer address the leased identity does not own (not only `@users.noreply.github.com`) is replaced
with the identity the lease resolved (`GIT_AUTHOR_EMAIL`, else the token owner's noreply address, else
`noreply@agylity.local`). Trees, author/committer dates and clean commits are carried over untouched
(a commit with nothing to fix keeps its own id), so only the offending metadata and the commits
downstream of a rewrite change, and the diff under review is byte-identical.

### 7.4. Repository Clone Strategy

Runners clone through a local bare mirror cache keyed by the clone URL:
`<os tmpdir>/agylity-repo-mirrors/<sha256-of-clone-url>.git`. The mirror is created once with
`git clone --bare` and refreshed with `git fetch --prune` on later runs (a failed fetch logs and reuses
the mirror it already has), then the working copy is produced with
`git clone --reference-if-able <mirror> --dissociate`. `--dissociate` copies the objects the clone
actually needs, so deleting the mirror later cannot corrupt a working tree. A new mirror is seeded into
a sibling temp directory and renamed into place only once `git clone --bare` succeeds, so concurrent
runs on one host cannot delete a mirror another run is reading from; a rename that loses the race to a
finished mirror discards the temp copy instead of failing. If anything in the mirror path fails, the
runner removes the half-written target and falls back to a plain `git clone`. The cache directory is
container-local in Docker and is not persisted by the shipped compose file, so the first task after a
container restart pays for one cold clone to rebuild it.

Clone and push authenticate with the token leased alongside the task, not with runner configuration:
it arrives in the poll response, is used for git auth and the `gh` CLI, and is dropped when the task
settles. `redactGitSecrets()` rewrites both the raw token and its base64 basic-auth form out of clone
and push stdout/stderr, so a failing `git` command cannot print the credential into the runner log or
the status report the coordinator stores.

`cloneUrl` is validated before any git invocation: only `https://`, `ssh://`, and SCP-style
`git@host:path` without embedded credentials are accepted, checked when a repository is saved, again
at dispatch (HTTP 400), and again in the runner itself, and any URL echoed in an error or status line
masks its userinfo. A workspace directory that already exists must be the root of a git
work-tree (verified with `git rev-parse --show-toplevel` against the resolved real path) or an empty
directory, so a run never adopts a parent repository or a stale non-repo directory.

---

## 8. Persistent Schema (`node:sqlite`)

The whole persistent schema (`settings`, the coordinator tables and the sentry tables) is declared as
column specs and applied through one forward-only registry in `src/storage/migrations.ts`, recorded in
`schema_migrations` (current head: `v21_query_indexes`). One version per release: a schema change
made while the head version is still unreleased folds into that head, and a new version is minted only
once the head has shipped (a released migration is never edited, because every live database has
already recorded it and would skip the change). `AppDatabase` owns it: opening the database creates
`settings` and runs `applyMigrations()`, so every table reaches the head version in one place and
`TaskQueue`/`SentryStateManager` only reuse what is already there. Each table is built with
`ensureTableSchema()` (`CREATE TABLE IF NOT EXISTS` plus a `PRAGMA table_info` diff that
`ALTER TABLE ... ADD COLUMN`s anything missing) at the baseline, so a restart never re-creates a table or
drops a row. A column added later must be a numbered migration as well as a spec entry: the additive diff
runs at the baseline only, so a fresh database gets the column from the spec while an existing one gets it
from the migration. Table-level constraint specs (`PRIMARY KEY (...)`,
`UNIQUE (...)`, `FOREIGN KEY (...)`, `CHECK (...)`) share the spec list but are skipped by the additive
repair, which only speaks up when a genuinely un-addable column is missing.

Every successful probe reconciles `pool_state` against the pools it actually reported: an entry the probe no
longer lists (`gemini:gemini-4-argon` on a tier without that pool) is retired after three consecutive
probes without it (one short probe must not wipe the milestone ledger) and is deleted along with its
`pool_milestones` and `pool_samples` rows and its early-reset notice entry, so a retired pool cannot keep appearing in the offline
fallback (`snapshotsFromSentryState`), the dashboard quota grid or the `/api/summary` percentages. A probe
that reports nothing is not evidence of anything, so it retires nothing.

An early reset is confirmed the same way. A probe showing a used pool refilled ahead of its deadline gains
its place as a candidate only: `updatePoolQuota` returns `earlyReset: null` with the pool's confirmed state
in `heldState` and writes nothing, so `remainingFraction`, `resetTime`, `firedMilestones` and `pool_samples`
survive untouched. The evaluator and the daemon read that held state, which means a milestone cannot fire on
the spike and `coordinator.onQuotaUpdated` never sees it. Three consecutive probes reporting the refill
commit the reset and emit `earlyReset` normally; a probe that snaps back discards the run with no state or
sample loss, and the next spike starts counting from one again. A refill already announced or policy-suppressed
within the 15-minute cooldown (`EARLY_RESET_DEDUPE_COOLDOWN_MS`, checked against the latest `alert_events`
`early_reset` row or `probe_state` timestamp for `(pool_id, reset_time)`) is committed the same way but
reported as `earlyReset: null`, so rapid flaps are not repeated and no suppressed history row is written,
while the dead cycle's `firedMilestones`, `lastAlertSentAt` and samples are still cleared rather than carried
into the next cycle; a genuine later refill after the cooldown fires again inside the same cycle. The daemon
resolves the pool's policy group
through `poolGroupOfPoolId`, so legacy aliases and `<group>:<slug>` ids obey the canonical group's
`alertsEnabled` switch.

Migration v7 (`v7_gemini_pool_group`) folds every retired Gemini pool group onto the single `gemini` group.
A pool id is either the group id or `<group>:<slug>`, so only the prefix is rewritten: each
`gemini-hydrogen`, `gemini-argon` and `gemini-flash` id (and its bare `hydrogen`/`argon`/`flash` spelling)
becomes `gemini`, everywhere a pool id or group key is stored: the sentry tables (`pool_state`,
`pool_milestones`, `pool_samples`, `alert_events`), the early-reset notice, `swarm_tasks.pool_group`, the
routine cycle stamps and the stored `poolGroupPolicies` override. A row already carrying `gemini` wins over
the legacy duplicate, so the migration is safe to replay, and `LEGACY_POOL_GROUPS` (`src/shared/models.ts`)
with `POOL_GROUP_ALIASES` (`src/sentry/models.ts`) keep those spellings accepted at runtime, so a state file
written before the merge still resolves to a live group.

Migration v8 (`v8_origin_issue_number`) adds `swarm_tasks.origin_issue_number INTEGER`, recording the GitHub issue a backlog run came from so its pull request closes it and the coordinator can strip the backlog label; guarded by `tableHasColumn`.

Migration v9 (`v9_spawn_spent_attempt`) adds `swarm_tasks.spawn_spent_attempt INTEGER NOT NULL DEFAULT 0`, the attempt a spawn spent, so an expiry or cancel refunds only the attempt that run spent and a stacked sibling can take it over; guarded by `tableHasColumn`.

Migration v10 (`v10_notification_destinations`) folds the legacy Discord, webhook and channel settings keys into the `destinations` JSON array (one `discord-seed` / `webhook-seed` instance apiece) and retires the legacy keys in the same transaction; stored secrets are carried over verbatim as `enc:v1:` so per-field decryption keeps working.

Migration v5 (`v5_pool_group`) retires the `pool_family` spelling. It renames `swarm_tasks.pool_family` to
`pool_group` when the old column is present and the new one is not, then moves the settings row
`poolPolicies` to `poolGroupPolicies` with its value byte-identical. Both steps are idempotent (a
database that already carries `pool_group`, or only the new settings key, is left untouched) and they
run inside the migration's single transaction, so a failure leaves neither half applied.

Migration v6 (`v6_issue_urls`) adds `swarm_tasks.issue_urls_json` (`TEXT NOT NULL DEFAULT '[]'`), the
JSON array of issue links a run filed instead of commits. It is guarded by `tableHasColumn`, so replaying
it over a database that already carries the column is a no-op, and existing rows backfill to `[]`.

Migration v11 (`v11_routine_multi_repo`) gives `routine_tasks` a target list. It adds
`repository_ids_json TEXT`, `repo_strategy TEXT NOT NULL DEFAULT 'first_only'` and
`repo_cursor INTEGER NOT NULL DEFAULT 0`, each guarded by `tableHasColumn`, then backfills every row whose
list is still NULL with `JSON.stringify([repository_id])`; a NULL list would read as "no target" and the
routine would silently never dispatch. `repository_id` stays the source of every legacy reader and keeps
mirroring `repository_ids_json[0]`.

Migration v12 (`v12_nullable_routine_overrides`) rebuilds `routine_tasks` when either override still
carries `NOT NULL`, making `trigger_before_reset_hours` and `min_headroom_percent` nullable so a routine
can inherit the global defaults. It preserves every row, recreates the `idx_routine_tasks_number` unique
index lost with the dropped table, and is guarded so a table already nullable is left untouched.

Migration v13 (`v13_routine_trigger_mode`) adds
`routine_tasks.trigger_mode TEXT NOT NULL DEFAULT 'pre_reset'`, guarded by `tableHasColumn`, so
existing routines keep the `pre_reset` loop and `on_reset` is an explicit opt-in.

Migration v14 (`v14_routine_task_number_index`) idempotently ensures
`CREATE UNIQUE INDEX IF NOT EXISTS idx_routine_tasks_number ON routine_tasks (task_number)`, healing
a database left without the index by the v12 table rebuild.

Migration v15 (`v15_continue_branch`) adds `swarm_tasks.continue_branch TEXT` and
`swarm_tasks.existing_pr_url TEXT`, each guarded by `tableHasColumn`, so follow-up tasks can resume
an existing remote PR branch and preserve its pull request URL.

Migration v16 (`v16_backlog_blocked_by`) adds
`backlog_tasks.blocked_by_json TEXT NOT NULL DEFAULT '[]'`, guarded by `tableHasColumn`.

Migration v17 (`v17_tracked_prs`) creates `tracked_prs` (keyed on `(repository_id, pr_number)`) with
indexes for open-state pruning and origin lookups, and adds
`routine_tasks.pr_mode TEXT NOT NULL DEFAULT 'per_run'` (`per_run` | `rolling`), guarded by
`tableHasColumn`. When `GITHUB_TOKEN` is set, the daemon polls open tracked PRs every 5 minutes via
one GraphQL query per repository (`src/coordinator/prPoller.ts`), prunes merged/closed rows older
than 7 days, supports rolling routine branches (`continueBranch` + `existingPrUrl`), and when
`PR_AUTO_HEAL_ENABLED=true`, dispatches at most one continuation run per failing or conflicted
commit SHA (skipping pending checks, active branches, and PRs whose latest commit author differs from
the token account). Live state is served at `GET /api/tracked-prs`.

Migration v18 (`v18_runner_extensions`) creates `runner_extensions` with a unique `(kind, name)`
index (`idx_runner_extensions_kind_name`) storing coordinator-managed external skills and rules.
Control-plane CRUD lives at `GET/POST /api/extensions` and `PATCH/DELETE /api/extensions/:id`.
`POST /api/tasks/poll` emits a SHA-256 `extensionsHash` over enabled rows (code-unit sorted by
`kind`, `name`) so runners fetch `GET /api/runners/extensions` only when the hash changes. On the
runner, `src/runner/extensions.ts` materializes enabled items atomically into `RUNNER_EXTENSIONS_DIR`
(defaulting to a sibling `extensions/` directory next to `RUNNER_STATE_PATH` or a temp directory),
prunes stale files, exposes `AGYLITY_EXTENSIONS_DIR`, and appends a `[Coordinator Extensions]` block
without touching `~/.gemini` or any target repository's `.agents/`.

Migration v19 (`v19_drop_legacy_columns`) drops the retired `backlog_tasks.priority_order`,
`backlog_tasks.pr_policy`, and `routine_tasks.sort_order` columns (each guarded by `tableHasColumn`
before `ALTER TABLE ... DROP COLUMN`). Tier 2 backlog dispatch defaults to manual
(`BACKLOG_AUTO_DISPATCH=false`) so synced GitHub issues stay staged until dispatched per-card or
drained via `POST /api/backlog/run` (an armed drain latch that respects `backlogConcurrency`,
`blockedBy`, and `BACKLOG_MIN_HEADROOM_PERCENT` and auto-disarms once empty).

Migration v20 (`v20_repeat_early_resets`) drops the unique partial index `idx_alert_events_cycle` on
`alert_events` and replaces it with the non-unique `idx_alert_events_cycle_lookup (pool_id, reset_time, kind, fired_at DESC) WHERE milestone_hours IS NULL`, allowing multiple `early_reset` events per weekly
cycle gated by the 15-minute cooldown instead of once per cycle.

Migration v21 (`v21_query_indexes`) adds targeted indexes on hot/growing query paths (`idx_swarm_tasks_created`,
`idx_swarm_tasks_origin`, `idx_swarm_tasks_tier_created`, `idx_pool_samples_at`, `idx_backlog_tasks_status_number`,
and `idx_swarm_runners_token_hash`) to eliminate full-table scans and temp B-tree sorts on task history,
origin lookups, routine audit stats, burn-sample queries, backlog counts, and runner token auth.

| Table                        | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :--------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swarm_tasks`                | `id`, `task_number`, `title`, `tier`, `origin_id`, `origin_number`, `origin_title`, `origin_issue_number`, `created_at`, `updated_at`, `repository_id`, `repository_name`, `repository_path`, `clone_url`, `default_branch`, `prompt`, `requested_by`, `pr_policy`, `schedule_mode`, `required_labels_json`, `model`, `candidate_models_json`, `pool_group`, `effort`, `allow_overage`, `push_branch`, `auto_create_pr`, `continue_branch`, `existing_pr_url`, `pr_url`, `issue_urls_json`, `expires_at`, `status`, `runner_id`, `claimed_at`, `heartbeat_at`, `completed_at`, `branch_name`, `output`, `error`, `duration_ms`, `num_turns`, `total_tokens`, `thinking_tokens`, `spawn_spent_attempt` |
| `backlog_tasks`              | `id`, `task_number`, `title`, `prompt`, `repository_id`, `models_json`, `auto_create_pr`, `status`, `attempt_count`, `max_attempts`, `last_error`, `swarm_task_id`, `github_issue_number`, `github_issue_url`, `blocked_by_json`, `created_at`, `updated_at`                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `routine_tasks`              | `id`, `task_number`, `title`, `prompt`, `repository_id`, `repository_ids_json`, `repo_strategy`, `repo_cursor`, `models_json`, `auto_create_pr`, `pr_policy`, `pr_mode`, `enabled`, `trigger_before_reset_hours`, `trigger_mode`, `min_headroom_percent`, `last_triggered_reset_time`, `last_triggered_cycles_json`, `last_task_id`, `created_at`, `updated_at`                                                                                                                                                                                                                                                                                                                                       |
| `tracked_prs`                | `repository_id`, `pr_number`, `pr_url`, `branch_name`, `head_sha`, `origin_tier`, `origin_id`, `latest_task_id`, `state`, `is_draft`, `mergeable`, `ci_state`, `failing_checks_json`, `heal_attempts`, `last_healed_sha`, `last_author_login`, `last_polled_at`, `created_at`, `updated_at`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `runner_extensions`          | `id`, `kind`, `name`, `description`, `content`, `enabled`, `created_at`, `updated_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `swarm_runners`              | `runner_id`, `name`, `token_hash`, `labels_json`, `repositories_json`, `system_info_json`, `enabled`, `active_task_id`, `status`, `registered_at`, `last_seen_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `swarm_runner_registrations` | `id`, `token_hash`, `name_hint`, `labels_json`, `repositories_json`, `expires_at`, `created_at`, `consumed_by_runner_id`, `consumed_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `runtime_state`              | `key`, `value`, `updated_at`: quench timestamps, announced burn cycles and other cross-restart bookkeeping.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Defaults worth knowing about: `swarm_tasks.tier` is `immediate`, `schedule_mode` is `immediate`,
`pr_policy` is `inherit`, `effort` is `high`, `push_branch` and `auto_create_pr` are `1`,
`allow_overage` is `0`, and `status` starts at `queued`. `backlog_tasks.max_attempts` defaults to `2`;
on `routine_tasks`, `enabled` defaults to `1` and `trigger_mode` to `pre_reset`, while
`trigger_before_reset_hours` and `min_headroom_percent` are nullable with no column default, so a
routine inherits the global defaults (`QUOTA_BURN_MAX_HOURS` and `QUOTA_BURN_MIN_HEADROOM_PERCENT`,
default `30`, floored by `MIN_DISPATCH_HEADROOM_PERCENT`). All three task tables
carry a `title`; `swarm_tasks` also denormalises `repository_name`, `repository_path`, `clone_url` and
`default_branch` so a run is reproducible from its own row. `swarm_tasks.output` is capped at 512 KB
per task (tail-kept, with a truncation marker), and `GET /api/tasks` omits that column, sending instead
a `summary` derived from its stored output (tail-scanned across the last 4 KB with fence parity): for a
`no_changes` row that is the run's own closing sentence, so the dashboard shows what happened instead of
repeating the routine name.

Two column families carry JSON: `*_json` model chains are ordered cascade hops
(`[{ model, effort }]`), rewritten in place by migration v3, and `required_labels_json` /
`labels_json` / `repositories_json` are string arrays. Uniqueness: `task_number` on all three task
tables, `token_hash` on registrations. Indexes: `idx_swarm_tasks_queue (status, created_at)`, the
three `task_number` unique indexes, and the six `v21_query_indexes` indexes
(`idx_swarm_tasks_created (created_at ASC)`,
`idx_swarm_tasks_origin (origin_id, created_at ASC) WHERE origin_id IS NOT NULL`,
`idx_swarm_tasks_tier_created (tier, created_at ASC, id ASC)`,
`idx_pool_samples_at (at ASC)`,
`idx_backlog_tasks_status_number (status, task_number ASC, created_at ASC)`, and
`idx_swarm_runners_token_hash (token_hash) WHERE token_hash IS NOT NULL`).

Dropped columns are not coming back: `backlog_tasks.effort` and `routine_tasks.effort` were folded into
the cascade hops, and the old `standing_task_id` link is gone; routine lineage travels in
`swarm_tasks.origin_id` / `origin_number` / `origin_title` plus `routine_tasks.last_task_id`.

---

## 9. Repository Architecture

```
agylity/
├── .agents/
│   └── skills/
│       ├── agylity/SKILL.md        # Agent playbook: invariants, ToS guardrails, operational rules
│       └── prune-comments/SKILL.md # Comment audit and pruning playbook
├── .github/
│   └── workflows/
│       ├── base-image.yml      # Weekly and Dockerfile/entrypoint rebuild of the shared agylity-base image
│       ├── docker-publish.yml  # CI (bundle, lint, typecheck, tests, Docker bake) & CD (GHCR images)
│       └── security-scan.yml   # CodeQL, Semgrep and triage issue filing
├── docs/                       # Authoritative operational guides
│   ├── architecture.md         # System design, Connect-RPC, security invariants
│   ├── configuration.md        # Environment variables & SQLite hierarchy (generated)
│   ├── deployment.md           # Docker Compose, GitOps/Portainer, systemd
│   ├── openapi.json            # Generated OpenAPI contract for the HTTP control plane
│   └── testing.md              # Test layout, coverage by suite, and commands
├── frontend/                   # Dedicated Vite + Preact + Tailwind CSS client
│   ├── public/                 # Static vector assets (favicon, icons)
│   ├── src/
│   │   ├── components/         # Preact components: shared primitives, sidebar/, tasks/view/, tasks/composer/
│   │   ├── config/             # Settings field definitions derived from the shared registry
│   │   ├── state/              # Config, quota, model-catalog and toast stores
│   │   ├── utils/              # Display, time, probe and version helpers
│   │   ├── views/              # Route views and settings/ sections
│   │   ├── api.ts              # Fetch client for the control plane
│   │   └── types.ts            # Wire-contract re-exports plus client-only shapes
│   ├── package.json            # Client workspace dependencies
│   └── vite.config.ts          # Bundles directly to dist/web/public
├── src/                        # Pure TypeScript daemon source
│   ├── agy/                    # Antigravity CLI update checks & auto-updater
│   ├── cli/                    # Daemon entrypoint, startup banner & log-buffer wiring
│   ├── config/                 # Config registry, env validation, destinations & SQLite store hierarchy
│   ├── coordinator/            # Coordinator facade, dispatch/poll/routine/lifecycle modules, split queue, catalog, forecast
│   ├── daemon/                 # Daemon lifecycle, probe cycle, milestones, notices, config sync & runtime wiring
│   ├── logs/                   # Pluggable logger core & secret-redacting ring buffer
│   ├── net/                    # IP parsing, CIDR matching & allow-list validation
│   ├── notify/                 # Destination factory, pings and Discord/webhook adapters
│   ├── runner/                 # TaskExecutor & RemoteSwarmRunner facades over git, workspace, commit, publish, agent & transport modules
│   ├── sentry/                 # CLI/Connect-RPC probes, discovery, models, evaluator, state & SQLite ledger
│   ├── storage/                # Native node:sqlite database, schema registry & AES-256-GCM crypto
│   ├── web/                    # Native HTTP server, route registry, auth & controllers (dispatch tasks/runners/shared)
│   ├── shared/                 # Wire contracts, models, PR policies & helpers shared with the client
│   ├── version.ts              # Shared version constant, read from package.json
│   ├── runner-cli.ts           # Standalone headless swarm runner CLI
│   └── index.ts                # Daemon bootstrap & graceful shutdown coordinator
├── tests/                      # Deterministic test suites (unit + e2e)
│   ├── e2e/                    # Opaque-box E2E suites & shared mock harness
│   └── unit/                   # Focused unit tests
├── AGENTS.md                   # Repository invariants for coding agents
├── Dockerfile                  # Multi-stage production container (node:26-slim)
├── docker-bake.hcl             # CI build graph: both targets in one session, shared cache scope
├── docker-compose.yaml         # Container deployment definition (ports: 8484:8484)
├── docker/entrypoint.sh        # Boot-time agy refresh, then exec the container command
├── .env.example                # Generated environment template (npm run docs:config)
├── eslint.config.js            # Type-aware ESLint + canonical Tailwind rules
├── knip.json                   # Dead-code and unused-dependency entry points
├── LICENSE                     # PolyForm Noncommercial License 1.0.0
├── package.json                # Root manifest (Node >=26, minimal dependencies)
├── SECURITY.md                 # Security policy, scanning and vulnerability reporting
├── tsconfig.json               # NodeNext, strict: true
├── tsconfig.test.json          # Test workspace typecheck config
└── README.md                   # Clean project landing page & quickstart
```

---

## 10. Module map

Where a change goes, by concern. Each of these is the single home for its question; a new file that
answers the same question is a second source of truth.

| Concern                                                                                                  | Module                                                                                                                                                                                                                                                    |
| :------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A config knob (env spelling, default, secret flag, docs)                                                 | `src/config/registry.ts`                                                                                                                                                                                                                                  |
| An env schema or preprocessor                                                                            | `src/config/env.ts`                                                                                                                                                                                                                                       |
| `AppConfig` / `ResolvedConfig` types                                                                     | `src/config/types.ts`                                                                                                                                                                                                                                     |
| A control-plane route                                                                                    | `src/web/routeRegistry.ts`                                                                                                                                                                                                                                |
| Path matching for those routes                                                                           | `src/web/router.ts`                                                                                                                                                                                                                                       |
| Request auth, cross-site and IP checks                                                                   | `src/web/routes.ts`                                                                                                                                                                                                                                       |
| Per-domain auth-failure lockout                                                                          | `src/web/authFailures.ts`                                                                                                                                                                                                                                 |
| A request handler                                                                                        | `src/web/controllers/*.ts`                                                                                                                                                                                                                                |
| Task, dispatch and model HTTP handlers                                                                   | `src/web/controllers/dispatchTasks.ts`                                                                                                                                                                                                                    |
| Runner poll, heartbeat, status and runner-admin handlers                                                 | `src/web/controllers/dispatchRunners.ts`                                                                                                                                                                                                                  |
| Shared runner auth and cascade helpers for those handlers                                                | `src/web/controllers/dispatchShared.ts`                                                                                                                                                                                                                   |
| Table DDL and migrations                                                                                 | `src/storage/migrations.ts`, `src/storage/sentrySchema.ts`, `src/storage/schema.ts`                                                                                                                                                                       |
| Opening the database and applying the schema head                                                        | `src/storage/db.ts` (`AppDatabase`)                                                                                                                                                                                                                       |
| Secret encryption, masking and decryption failures                                                       | `src/storage/crypto.ts`                                                                                                                                                                                                                                   |
| The coordinator facade and its shared state                                                              | `src/coordinator/coordinator.ts`, `src/coordinator/coordinatorSupport.ts`                                                                                                                                                                                 |
| Dispatch eligibility, dispatch, retry and continuation                                                   | `src/coordinator/coordinatorDispatch.ts`                                                                                                                                                                                                                  |
| Runner poll claim                                                                                        | `src/coordinator/coordinatorPoll.ts`                                                                                                                                                                                                                      |
| Lease reaping, status reports and origin sweeps                                                          | `src/coordinator/coordinatorLifecycle.ts`                                                                                                                                                                                                                 |
| Autonomous backlog spawns                                                                                | `src/coordinator/coordinatorAutonomy.ts`                                                                                                                                                                                                                  |
| Routine ticks, eligibility and manual trigger                                                            | `src/coordinator/coordinatorRoutines.ts`                                                                                                                                                                                                                  |
| Task, backlog and routine rows                                                                           | `src/coordinator/queue.ts` over `queueSwarm.ts`, `queueBacklog.ts`, `queueRoutines.ts`, `queueRows.ts`, `queueValues.ts`, `queueTypes.ts`, `queueContext.ts`                                                                                              |
| Repository-reference reconciliation                                                                      | `src/coordinator/repositoryReconcile.ts`, `src/coordinator/queueReconcile.ts`                                                                                                                                                                             |
| Runner enrolment, auth and presence                                                                      | `src/coordinator/runnerRegistry.ts`                                                                                                                                                                                                                       |
| When a backlog origin settles                                                                            | `src/coordinator/backlogOrigin.ts`                                                                                                                                                                                                                        |
| Whether a routine may fire                                                                               | `src/coordinator/routinePolicy.ts`                                                                                                                                                                                                                        |
| Routine audit stats, hash, prompt, output validation and apply                                           | `src/coordinator/routineAudit.ts`, `src/web/controllers/routineAudit.ts`                                                                                                                                                                                  |
| The pool-aware swarm forecast                                                                            | `src/coordinator/forecast.ts`                                                                                                                                                                                                                             |
| The pre-reset burn-kick announcement                                                                     | `src/coordinator/burnKick.ts`                                                                                                                                                                                                                             |
| Dynamic `agy models` catalog fetch, parse and cache                                                      | `src/coordinator/catalog.ts`                                                                                                                                                                                                                              |
| Pool routing helpers and task-state schemas                                                              | `src/coordinator/models.ts` (re-exports `src/shared/models.ts`)                                                                                                                                                                                           |
| Stripping the backlog label once a PR opens                                                              | `src/coordinator/githubIssues.ts`                                                                                                                                                                                                                         |
| Quota probe coalescing and ACP/CLI/RPC fallback order                                                    | `src/sentry/client.ts`                                                                                                                                                                                                                                    |
| Persistent `agy acp` `/usage` quota session and Markdown parser                                          | `src/sentry/acpProbe.ts`                                                                                                                                                                                                                                  |
| CLI `/usage` and `/credits` probes                                                                       | `src/sentry/cliProbe.ts`                                                                                                                                                                                                                                  |
| Connect-RPC probe requests                                                                               | `src/sentry/rpcProbe.ts`                                                                                                                                                                                                                                  |
| Local IDE language-server discovery                                                                      | `src/sentry/discovery.ts`                                                                                                                                                                                                                                 |
| Probe error classification                                                                               | `src/sentry/errors.ts`                                                                                                                                                                                                                                    |
| Pool aggregation, aliases and headroom/burn math                                                         | `src/sentry/models.ts`                                                                                                                                                                                                                                    |
| Milestone evaluation                                                                                     | `src/sentry/evaluator.ts`                                                                                                                                                                                                                                 |
| Sentry state and the SQLite alert/pool ledger                                                            | `src/sentry/state.ts`, `src/sentry/store.ts`                                                                                                                                                                                                              |
| Daemon lifecycle and the probe cycle                                                                     | `src/daemon/daemon.ts`, `src/daemon/sentryCycle.ts`, `src/daemon/configSync.ts`                                                                                                                                                                           |
| Milestone delivery and early-reset notices                                                               | `src/daemon/milestones.ts`, `src/daemon/notices.ts`                                                                                                                                                                                                       |
| Daemon runtime wiring, notifier hooks and shutdown waits                                                 | `src/daemon/runtime.ts`, `src/daemon/notifierHooks.ts`, `src/daemon/settle.ts`                                                                                                                                                                            |
| Model id and effort resolution                                                                           | `src/shared/models.ts`                                                                                                                                                                                                                                    |
| Wire contracts and shared payload constants                                                              | `src/shared/contracts.ts`                                                                                                                                                                                                                                 |
| PR policy labels and hints                                                                               | `src/shared/policies.ts`                                                                                                                                                                                                                                  |
| Task execution orchestration (`TaskExecutor`)                                                            | `src/runner/executor.ts`                                                                                                                                                                                                                                  |
| Runner poll loop, lease heartbeat and state (`RemoteSwarmRunner`)                                        | `src/runner/remote.ts`                                                                                                                                                                                                                                    |
| PR policy normalisation, branch naming and docs classification                                           | `src/runner/policy.ts`                                                                                                                                                                                                                                    |
| Spawning, killing and streaming a child process                                                          | `src/runner/exec.ts`                                                                                                                                                                                                                                      |
| Stream-json progress rendering                                                                           | `src/runner/agyStream.ts`                                                                                                                                                                                                                                 |
| Git secret redaction and error formatting                                                                | `src/runner/git.ts`                                                                                                                                                                                                                                       |
| Cloning and mirror cache                                                                                 | `src/runner/repository.ts`                                                                                                                                                                                                                                |
| Branch preparation, workspace checks and git identity                                                    | `src/runner/workspace.ts`, `src/runner/identity.ts`                                                                                                                                                                                                       |
| Agent invocation and capacity failover                                                                   | `src/runner/agentRun.ts`                                                                                                                                                                                                                                  |
| Turning a working tree into commits                                                                      | `src/runner/commit.ts`                                                                                                                                                                                                                                    |
| Pushing, PR creation and the PR policy gate                                                              | `src/runner/publish.ts`                                                                                                                                                                                                                                   |
| Deliverable settlement and issue collection                                                              | `src/runner/deliverables.ts`                                                                                                                                                                                                                              |
| Capacity classification and telemetry                                                                    | `src/runner/cascade.ts`                                                                                                                                                                                                                                   |
| Commit-attribution rewriting                                                                             | `src/runner/attribution.ts`                                                                                                                                                                                                                               |
| Prompt, policy directives and PR body                                                                    | `src/runner/prompt.ts`                                                                                                                                                                                                                                    |
| Coordinator HTTP transport and status payload fitting                                                    | `src/runner/remoteTransport.ts`                                                                                                                                                                                                                           |
| Runner extension materialization and prompt block                                                        | `src/runner/extensions.ts`                                                                                                                                                                                                                                |
| Coordinator-managed runner skills and rules                                                              | `src/coordinator/queueExtensions.ts`, `src/web/controllers/extensions.ts`                                                                                                                                                                                 |
| Persisted runner state file                                                                              | `src/runner/remoteState.ts`                                                                                                                                                                                                                               |
| Pre-claim CLI auth gate                                                                                  | `src/runner/remoteAuthGate.ts`                                                                                                                                                                                                                            |
| Scheduled `agy` update timer                                                                             | `src/runner/agyUpdateScheduler.ts`                                                                                                                                                                                                                        |
| Claimed task execution and lease heartbeat                                                               | `src/runner/remoteTaskRun.ts`                                                                                                                                                                                                                             |
| Destination instantiation and dynamic `discord.js` isolation                                             | `src/notify/factory.ts`                                                                                                                                                                                                                                   |
| Owner-mention gating                                                                                     | `src/notify/pings.ts`                                                                                                                                                                                                                                     |
| Discord and webhook adapters                                                                             | `src/notify/adapters/*.ts`, `src/notify/discord/*.ts`                                                                                                                                                                                                     |
| Logger core, sinks and levels                                                                            | `src/logs/logger.ts`                                                                                                                                                                                                                                      |
| Secret-redacting ring buffer                                                                             | `src/logs/buffer.ts`                                                                                                                                                                                                                                      |
| GitHub issue listing, single-issue import reads, and relationship reads for backlog sync                 | `src/web/githubIssues.ts`                                                                                                                                                                                                                                 |
| IP parsing and allow-listing                                                                             | `src/net/ip.ts`                                                                                                                                                                                                                                           |
| Shared Preact shells (`Card`, `ModalDialog`, `KeyValueList`, `AddMenu`, `TableShell`, `SlideOverDrawer`) | `frontend/src/components/Card.tsx`, `frontend/src/components/ModalDialog.tsx`, `frontend/src/components/KeyValueList.tsx`, `frontend/src/components/AddMenu.tsx`, `frontend/src/components/TableShell.tsx`, `frontend/src/components/SlideOverDrawer.tsx` |
| Reorderable ordered picker                                                                               | `frontend/src/components/tasks/OrderedItemList.tsx`                                                                                                                                                                                                       |
| Sidebar shell, drawer, telemetry card and build health                                                   | `frontend/src/components/Sidebar.tsx`, `frontend/src/components/sidebar/*`                                                                                                                                                                                |
| Tasks view panels, drawers and data/action hooks                                                         | `frontend/src/components/TasksView.tsx`, `frontend/src/components/tasks/view/*`                                                                                                                                                                           |
| Task composer fields and form state                                                                      | `frontend/src/components/tasks/UnifiedTaskComposer.tsx`, `frontend/src/components/tasks/composer/*`                                                                                                                                                       |
| Config drafts, dirty detection and save envelope                                                         | `frontend/src/state/configStore.ts`                                                                                                                                                                                                                       |
| Toast queue and error logging                                                                            | `frontend/src/state/toastStore.ts`                                                                                                                                                                                                                        |

`tests/unit/architecture.test.ts` enforces the shape these modules assume: no runtime import cycle,
`src/shared` importing nothing outside itself, no frontend edge into the backend outside
`src/shared`, no ambient `process.env` read outside an explicit allowlist, storage below every
consumer, and exactly one sanctioned `storage -> config` edge.
