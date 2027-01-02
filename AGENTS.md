# Agent Instructions (`agylity`)

Autonomous coding agents and AI pair programmers working in this repository must adhere to these invariants. For domain architecture, Connect-RPC protocols, and ToS guardrails, see [.agents/skills/agylity/SKILL.md](./.agents/skills/agylity/SKILL.md).

## Repository Invariants

1. **Zero-CVE Minimal Dependencies**: Runtime dependencies are locked to `discord.js`, `ky`, and `zod`. Do not add new external runtime dependencies.
2. **Public-Safe Documentation & Code**: Never commit private hostnames, internal IPs, local filesystem paths, or account identifiers into tracked files (`README.md`, `docs/`, `.agents/skills/agylity/`, or source).
3. **Always Update Documentation**: Inspect and update relevant docs (`README.md`, `docs/`, `.agents/skills/agylity/SKILL.md`) whenever changing behavior, schemas, configuration, or CLI/runner contracts.
4. **Tailwind v4 Invariant**: In `frontend/`, compose styles strictly via utility classes in Preact markup. Root stylesheets (`frontend/src/index.css`) hold only `@import "tailwindcss";`, `@theme`, and design token variables with zero custom CSS classes.
5. **Prettier & Canonical Tailwind Classes**: Keep formatting and Tailwind class ordering compliant with Prettier (`prettier-plugin-tailwindcss`) and ESLint (`eslint-plugin-better-tailwindcss`).
6. **Zero-Clobber Invariant**: Never execute autonomous `agy` tasks headlessly on the monitoring daemon host; runner execution belongs in isolated runner containers or separate checkouts.
7. **Node Native Test Hygiene**: Tests use `node:test` (`node --no-warnings --import tsx --test`). Any test binding HTTP servers, sockets, or timers must guarantee teardown in `try ... finally` or `t.after()`.
8. **Sparse, Load-Bearing Comments**: A comment states only what the code cannot: an external quirk, the constraint and what breaks without it, a rejected alternative, or a wire contract another file reads. Names, types and functions carry the rest: nothing restates the next line or narrates a change.

## GitHub Release Standard

When cutting or editing a GitHub release (`vX.Y.Z`):

- **Release Title (`name`)**: Strictly `vX.Y.Z` (never include the slug in the title so GitHub's "On this page" sidebar stays compact).
- **Release Body**:
  1. `### <Short Descriptive Slug>`
  2. 1–2 sentence summary of the release.
  3. `## What's Changed` with grouped, bold-prefixed bullet items (do not dump raw commit lists or duplicate `**Full Changelog**` lines).
  4. `**Full Changelog**: https://github.com/OtterBoops/agylity/compare/<prev>...vX.Y.Z`
- **CI Race Guard**: Pushing tag `vX.Y.Z` triggers `.github/workflows/docker-publish.yml` (`softprops/action-gh-release@v2`), which overwrites the release body when it finishes. Wait for the tag run to complete before running `gh release edit vX.Y.Z --title "vX.Y.Z" --notes-file ...`, then verify the published body.
- **Docs-Only Re-Tag Guard**: `docker-publish.yml` path-ignores `docs/**`, `*.md`, `skills/**`, and `.agents/**` on `main` pushes and pull requests. If you push a docs/markdown/skill commit to `main` and re-tag `vX.Y.Z`, also run `gh workflow run docker-publish.yml --ref main` so the `:main` image SHA matches `main` HEAD and does not leave a stale update badge.

## Verification

Run before finishing any change:

```bash
npm run check
```

`npm run check` runs `lint`, `lint:deadcode`, `typecheck`, and `test` in order. `lint:deadcode` runs
knip, which the CI lint job also runs: an unused export or a value exported under two names fails
the build even when `npm run lint` passes.
