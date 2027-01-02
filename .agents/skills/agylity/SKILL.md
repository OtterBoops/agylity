---
name: agylity
description: >-
  Authoritative architecture invariants, single-source contracts, quota/RPC protocols,
  ToS guardrails, and verification workflows for Agylity (autonomous Antigravity quota
  sentry and swarm task coordinator). Trigger whenever developing, debugging, extending,
  or automating Agylity, quota monitoring, or agy tasks.
---

# Agylity Engineering Playbook

Canonical deep dives live in `docs/architecture.md` (topology, module map, lifecycle, migrations), `docs/configuration.md` (generated env reference), `docs/testing.md`, and `docs/openapi.json` (generated HTTP contract). This skill holds the non-obvious invariants and footguns that break builds or production if violated.

## 1. Runtime & Single-Source Invariants

- **Runtime & Deps:** Pure TypeScript on Node 26 (`node:26-slim`). Runtime deps are locked to `discord.js`, `ky`, and `zod`. Storage is native `node:sqlite` (`data/agylity.db`, WAL, `busy_timeout = 5000`); subprocesses use `execFile` with arg arrays.
- **Zod v4:** Always read `result.error.issues` (`.errors` does not exist in Zod v4).
- **Nullable SQLite IDs:** Distinguish `undefined` (keep), `null` (unlink), and positive integers (`> 0`). Never coerce nullable external IDs (`github_issue_number`) to `0`.
- **Single-Source Files (never duplicate or hand-edit generated outputs):**
  - Config knobs -> `src/config/registry.ts` (`CONFIG_REGISTRY`, compile-time `UnregisteredConfigKeys` tripwire) -> run `npm run docs:config` to regenerate `docs/configuration.md` and `.env.example`.
  - HTTP surface -> `src/web/routeRegistry.ts` -> run `npm run docs:api` to regenerate `docs/openapi.json` (also served at `GET /api/openapi.json`).
  - Shared wire contracts & catalogs -> `src/shared/{contracts,models,policies,titles,notificationKinds,notificationPayloads,resetTime,percent,github,text,build,layout,urls,destinations}.ts` and `src/shared/embeds/`. Must have **no runtime imports outside `src/shared/` and stay erasable-syntax-only** because `frontend/` bundles them directly via Vite (`server.fs.allow` points at repo root).
  - Schema DDL -> `src/storage/migrations.ts` (forward-only `applyMigrations()` + `ensureTableSchema()`). Never edit a shipped migration; add a new version.
  - Version -> root `package.json` only (`src/version.ts` and `frontend/vite.config.ts` both read it).
  - Module map -> `docs/architecture.md` §10. Keep facades (`Coordinator`, `TaskQueue`, `AgylityDaemon`, `ConnectRpcQuotaClient`, `TaskExecutor`, `RemoteSwarmRunner`) thin and put logic in concern modules. Never introduce runtime import cycles (`tests/unit/architecture.test.ts` fails on cycles).

## 2. Quota Telemetry, Pools & Probing

- **Probe Order (`src/sentry/client.ts`):** Without an explicit `ANTIGRAVITY_ENDPOINT_URL`, persistent `agy acp` `/usage` (`acpProbe.ts`, source `'acp'`, gated on `available_commands_update` advertising `usage`) is primary, with transparent fallback to one-shot `agy --output-format json -p /usage` (`cliProbe.ts`, source `'cli'`), then Connect-RPC (`rpcProbe.ts`). `/credits` is CLI-only (stale-while-revalidate 5m cache, never blocks quota ticks).
- **Single Probe Owner:** Only the scheduled sentry tick probes (`fetchQuota()` coalesces concurrent callers). `GET /api/health` is strictly cache-only; `GET /api/quota` and `GET /api/summary` read stored state unless `?refresh=1` is passed. Never call `fetchQuota(false)` on a request path.
- **Reset-Time Precision & Unopened Pools:** Unopened pools report epoch `1970-01-01T00:00:00Z` -> normalize to `''` (`src/shared/resetTime.ts`). ACP emits minute-granularity reset stamps while CLI/RPC emit seconds; use `sameResetCycle(a, b)` (2-minute tolerance) for burn projections, quota history cycle rolls, and routine cycle stamps.
- **Two Pool Groups Only:** `gemini` and `claude` (legacy keys like `gemini-hydrogen`, `flash`, `3p`, `sonnet` are aliases). A probe can report multiple Gemini pools (`gemini`, `gemini:<slug>`); both bill `gemini`.
- **Effective Headroom:** `min(weeklyRemaining, fiveHourRemaining)`. Early resets require 3 consecutive probes before committing; pools absent for 3 consecutive successful probes are retired.
- **Effort Support:** Check `modelSupportsEffort(modelId, supportedEfforts?)`. Orchestrator routes declare `supportedEfforts: []` and must be invoked **without** `--effort` (otherwise `agy` rejects the flag).
- **Windows Hygiene:** Spawn local CLI probes with `-WindowStyle Hidden` and `windowsHide: true`.

## 3. Swarm Coordinator, Runners & Git Hygiene

- **Container Topology:** Images bake `agy`, Node 26, git, and curl. Never bind-mount host binaries or host credential paths (`~/.gemini`, `~/.gitconfig`) into containers (the shared Docker volume `agylity-gemini:/home/node/.gemini` is the sanctioned session mount). Never hot-patch running containers with `docker cp`. Healthcheck must stay `curl -fsS http://127.0.0.1:8484/api/health`.
- **Credentials:** `GITHUB_TOKEN` lives on the coordinator only (`enc:v1` at rest), leased in memory per task on `POST /api/tasks/poll`, never persisted to `swarm_tasks` or `runner.json`, never embedded in URLs, injected via host-bound `http.https://github.com/.extraheader`, and stripped everywhere through `redactGitSecrets()`.
- **Git & Branch Isolation:** Always run on `agy/<shortId>-<slug>` (never `main`/`master`). Neutralize repo hooks/signing/fsmonitor (`-c core.hooksPath=<empty> -c commit.gpgsign=false -c core.fsmonitor=false`), pass `--settings '{"enableTerminalSandbox":false}'` to `agy`, and run `stripUntrustedAttribution()` before push. Routine PRs open with `--draft`.
- **PR Policy (`all | docs_only | issues_only | none`):** Enforced across all tiers including `immediate`. `none`/`issues_only` discard working-tree changes before settling; `issues_only` still records filed GitHub issues via API (`issue_urls_json`). `docs_only` fails closed on any non-doc path.
- **Tiers & Autonomy:** `immediate` (sets autonomy quench when human-initiated), `backlog` (manual drain latch by default, `spawnBacklogTask` is atomic, serialized per `(origin_id, repository_id)`), `routine` (`pre_reset` or `on_reset`, multi-repo via `routineSpawnTargets`, on-demand `Routine Audit` at `/api/routines/audit`).
- **Capacity Failover:** Only true capacity/rate-limit errors on CLI stderr/result fail over to the next cascade hop (never narration text). Every cascade hop is gated at dispatch time.
- **Lease Asymmetry:** Runner heartbeat 409 aborts the task; transient network/5xx errors do not. Stale claims reap after 10m; idle runners go offline after 2m.

## 4. Security, Notifications & Web UI

- **Fail-Closed Auth & Proxy Anti-Spoofing:** Non-loopback binds refuse startup without `WEB_UI_AUTH_TOKEN`. Unauthenticated UI renders `<ControlPlaneGate />` with zero DOM leak. `TRUSTED_PROXIES` only trusts peers in `TRUSTED_PROXY_RANGES` (loopback by default, never private LAN/Docker ranges unless configured), honoring only `TRUSTED_PROXY_HEADER`.
- **Notifiers:** Lazy `await import()` for `discord.js` (never loaded when no Discord destination is enabled). Slash commands and modals must call `await interaction.deferReply()` within 3000ms. Suppression lives in `CompositeNotifier.gate()`; pings gate on `shouldPingOwner()`. Use plain bracketed tags (`[Alert]`, `[Notice]`, `[Blocked]`, `[Success]`, `[Error]`) with zero decorative emojis.
- **Frontend (`frontend/`):** Vite + Preact + Tailwind v4. `frontend/src/index.css` holds only `@import "tailwindcss";`, `@theme`, and token variables (zero custom CSS classes). Reuse shared primitives: `Card`, `TableShell`, `Button`, `ModalDialog` (native `<dialog>.showModal()`), `ConfirmDialog`, `SettingsToggleRow`, `toastStore`, and the single `<UnsavedBar />` in `SettingsLayout`.
- **Task List Projection:** `/api/tasks` omits `output`; views showing live logs must hydrate from `/api/tasks/:id` and merge refreshes instead of replacing. `Issue Filed` is derived client-side (`isIssueFiledTask()`), not a stored `TaskStatus`.

## 5. Terms of Service Guardrails

1. **Official Client Only:** Always invoke the unmodified `agy` CLI via `execFile`; never emulate or reverse-engineer generation RPCs.
2. **Single-Tenant:** Personal developer seat only; bind Discord to `DISCORD_OWNER_USER_ID` and keep the Web UI authenticated/private.
3. **Residential Egress:** Keep `agy` on your home network/homelab IP; avoid cloud datacenter or commercial VPN exits.
4. **Task-Driven Cadence:** Automate discrete engineering tasks; never run 24/7 empty quota-drain loops.

## 6. Verification & Test Hygiene

- Run `npm run check` (`lint`, `lint:deadcode` via knip, `typecheck` across root/test/frontend, and `test`) plus `npm run build:client` before shipping.
- Tests use Node 26 native `node:test` (`node --no-warnings --import tsx --test`). Guarantee teardown of all servers, timers, child processes, and DBs in `try ... finally` or `t.after()`. Never write to `./data/`; use `os.tmpdir()`. Never add multi-second wall-clock sleeps.
