# Contributing

Thanks for helping improve DSH-Orchestrator. This plugin stays deliberately focused: it routes models inside one session (`inline`) and optionally dispatches lightweight `maxDepth: 1` Isolated Workers via DSH's native `ctx.subagents` (`spawn`), without building worktrees or an external task ledger. Please keep changes aligned with that scope.

## Project goals & PR tradeoff check

All prioritization, default routing decisions, and feature proposals follow [docs/strategy/PROJECT-GOALS.zh.md](docs/strategy/PROJECT-GOALS.zh.md): **help cheaper models succeed more often and bring in expensive models only when worth the cost**.

- **Reproducible correctness, permission, quota, or irreversible-side-effect bugs**: fix directly with regression tests. Do not wait for benchmark experiments.
- **Changes adding model calls, user steps, or ongoing maintenance cost**: answer these three questions in the issue/PR before moving into default paths:
  1. For **which task class** does a recurring failure or wasted budget happen?
  2. Compared with **the cheapest viable baseline** (including low-cost direct run and on-demand continuation; "no orchestration needed" is a valid outcome), what extra correct deliveries or savings does this change target?
  3. How will it be **independently verified**, what is the budget cap, and what result triggers stopping or rolling back?

## Development setup

- Node.js `>=22`; DSH `>=0.2.2-rc.2 <0.4.0-0`.
- These are source-checkout conventions, not instructions to fetch, install or test the offline RC10 candidate. The npm `files` list excludes `tests/` and the separate host template. Offline tests cannot establish [strict host compatibility](docs/LIMITATIONS.md#compatibility): the optional `@deepseek-ai/dsh-llm` peer must be the Agent loop's own module instance in strict mode.
- Zero `pnpm install` / devDependencies required for tests (`node --test`). The UI client is authored as modular files in `client-src/01..09*.js` + `locale/{en,zh}.json` and assembled deterministically into `client.js` via `npm run build:client` — **never edit `client.js` directly** (`npm run check` enforces `build-client.mjs --check`).
- Work from the approved source snapshot. Do not infer candidate provenance from a branch or tag.

## Before opening a PR

Run the full local gate:

```sh
npm run check
npm test
npm run smoke
```

All three must pass. CI runs the same commands across Linux, macOS, and Windows.

## Conventions

- **Single source of truth**: policy fields live in `src/config-fields.js`. Derive schema, defaults, normalization, and reset from it — do not re-declare keys elsewhere. Every policy key must appear in `docs/CONFIG.md` (`check-docs.mjs` enforces this).
- **Remote methods**: the 12 typert methods in `index.js` must keep simple signatures (no defaults/destructuring/rest) and delegate to `src/remote.js`; add execution tests in `tests/hardening.test.mjs` / `tests/host-contract.test.mjs`.
- **Client**: edit `client-src/` modules and `locale/{en,zh}.json` (then run `npm run build:client`), never duplicate server-side pricing or break-even logic in the client — read server-computed `pairEconomics` and catalog `pricing`. Add a render path to `tests/client-render.test.mjs` when adding UI.
- **Honesty**: if behavior is a soft guard / estimate, document it in `docs/LIMITATIONS.md` and `docs/DETAIL.md`.

## Reporting bugs

Use the issue template and include: DSH version, Node version, the exact phase (planning/executing/reviewing), and a minimal reproduction. For UI bugs, include the browser console output if available.

## Scope reminders

Please don't add heavy worktree/task-ledger/team-queue orchestration here — keep this repository focused on model routing, lightweight `maxDepth: 1` Isolated Workers, cost quantification, and engineering correctness.
