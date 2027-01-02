# Security Policy

## Supported Versions

Security fixes and dependency updates target the latest `0.13.x` release and the `main` branch. Older minor releases do not receive backports.

| Version           | Supported |
| :---------------- | :-------- |
| `0.13.x` (`main`) | Yes       |
| `< 0.13.0`        | No        |

## Reporting a Vulnerability

Please do not open a public GitHub issue for an unpatched vulnerability.

Report security issues privately through GitHub Security Advisories:

- **Private Advisory**: [Report a vulnerability](https://github.com/OtterBoops/agylity/security/advisories/new)

Include the affected component or endpoint, reproduction steps or a minimal proof of concept, and any relevant logs or configuration assumptions (with tokens and hostnames redacted).

## Automated Security Scanning & Visibility

Static analysis, dependency auditing, and automated triage run across two GitHub Actions workflows:

| Check                                                | Workflow                                                      | Triggers                                                                             | Output / Gate                                              |
| :--------------------------------------------------- | :------------------------------------------------------------ | :----------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| Production dependency audit (`npm audit --omit=dev`) | [CI/CD Pipeline](.github/workflows/docker-publish.yml)        | Push to `main`, pull requests                                                        | Fails the `verify` job on advisories                       |
| Lint, typecheck, dead code, tests                    | [CI/CD Pipeline](.github/workflows/docker-publish.yml)        | Push to `main`, pull requests                                                        | Fails the `verify` job                                     |
| CodeQL (`javascript-typescript`, `build-mode: none`) | [Security Scan & Triage](.github/workflows/security-scan.yml) | Push to `main`, `v*` tags, pull requests, weekly cron (`0 5 * * 1`), manual dispatch | Uploads SARIF to GitHub Code Scanning                      |
| Semgrep OSS (`--config p/default`)                   | [Security Scan & Triage](.github/workflows/security-scan.yml) | Push to `main`, `v*` tags, pull requests, weekly cron (`0 5 * * 1`), manual dispatch | Uploads SARIF (`category: semgrep`) + JSON report          |
| Finding triage (`scripts/triage-findings.ts`)        | [Security Scan & Triage](.github/workflows/security-scan.yml) | Push to `main`, `v*` tags, weekly cron, manual dispatch (non-PR runs)                | Deduplicates and files `agylity` or `manual-review` issues |

Notes on scan visibility:

- Findings in sensitive paths (matching tokens such as `auth`, `session`, `password`, `secret`, `credential`, `token`, `crypto`, `cipher`, `encrypt`, `decrypt`, `hash`, `hmac`, `jwt`, `key`, `tls`, `ssl`, `migration`, `env`) are automatically labeled `manual-review` rather than `agylity` so they are never auto-dispatched without human review. Deduplication scans `agylity`, legacy `backlog`, and `manual-review` issues.
- See [Testing & Verification Architecture](./docs/testing.md#5-static-analysis--security-scanning) for local reproduction commands and triage rules.

## Security Architecture & Controls

Agylity is designed as a single-tenant control plane with isolated pull-based runners:

- **Minimal Runtime Surface**: Locked to three runtime dependencies (`discord.js`, `ky`, `zod`) on Node 26 (`node:26-slim`).
- **Secrets at Rest**: Persisted tokens and webhook secrets are encrypted with AES-256-GCM before storage in SQLite.
- **Control-Plane Auth & Edge Protection**: Constant-time Bearer token checks, edge IP allowlisting with trusted-proxy CIDR validation, per-IP rate limiting, and a zero-DOM-leak `<ControlPlaneGate />` on the web UI.
- **Runner Secret Isolation**: `GITHUB_TOKEN` stays on the coordinator and is leased to runners in memory per claimed task; streamed runner output is redacted before truncation or reporting.
- **Zero-Clobber Invariant**: Autonomous `agy` execution runs only in isolated runner containers or separate checkouts, never headlessly on the monitoring daemon host.

Full details live in [System Architecture & Invariants](./docs/architecture.md#3-security-guardrails--invariants).
