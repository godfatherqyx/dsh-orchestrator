# Contributing

Thanks for helping improve DSH-Orchestrator. This plugin stays deliberately focused: it routes models inside one session (`inline`) and optionally dispatches lightweight `maxDepth: 1` Isolated Workers via DSH's native `ctx.subagents` (`spawn`), without building worktrees or an external task ledger. Please keep changes aligned with that scope.

## Development setup

- Node.js `>=22`; DSH `>=0.2.2-rc.2 <0.3.0-0`.
- No build step and no `pnpm install` needed for tests — the client is a single `client.js` loaded by the host module loader.
- Work from a checkout: `git clone https://github.com/godfatherqyx/dsh-orchestrator.git`.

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
- **Remote methods**: the 9 typert methods in `index.js` must keep simple signatures (no defaults/destructuring/rest) and delegate to `src/remote.js`; add execution tests in `tests/hardening.test.mjs` / `tests/host-contract.test.mjs`.
- **Client**: never duplicate server-side pricing or break-even logic in `client.js`; read server-computed `pairEconomics` and catalog `pricing`. Add a render path to `tests/client-render.test.mjs` when adding UI.
- **Honesty**: if behavior is a soft guard / estimate, document it in `docs/LIMITATIONS.md` and `docs/DETAIL.md`.

## Reporting bugs

Use the issue template and include: DSH version, Node version, the exact phase (planning/executing/reviewing), and a minimal reproduction. For UI bugs, include the browser console output if available.

## Scope reminders

Please don't add heavy worktree/task-ledger/team-queue orchestration here — keep this repository focused on model routing, lightweight `maxDepth: 1` Isolated Workers, cost quantification, and engineering correctness.
