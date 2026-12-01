# Contributing

Thanks for helping improve DSH-Orchestrator. This plugin stays deliberately small: it routes models inside one session; it does not create sub-sessions, worktrees, or a task ledger. Please keep changes aligned with that scope.

## Development setup

- Node.js `>=22`; DSH `>=0.2.2-rc.2 <0.3.0-0`.
- No build step and no `pnpm install` needed for tests — the client is a single `client.js` loaded by the host module loader.
- Work from a checkout: `git clone https://github.com/godfatherqyx/dsh-orchestrator.git`.

## Before opening a PR

Run the full local gate:

```sh
node --check index.js client.js src/*.js scripts/*.mjs
node scripts/check-docs.mjs
node --test tests/*.mjs
```

All three must pass. CI runs the same commands.

## Conventions

- **Single source of truth**: policy fields live in `src/config-fields.js`. Derive schema, defaults, normalization, and reset from it — do not re-declare keys elsewhere. Every policy key must appear in `docs/CONFIG.md` (`check-docs.mjs` enforces this).
- **Remote methods**: the 8 typert methods in `index.js` must keep simple signatures (no defaults/destructuring/rest) and delegate to `src/remote.js`; add execution tests in `tests/hardening.test.mjs`.
- **Client**: never duplicate server-side pricing logic in `client.js`; read `mObj.pricing` from the catalog. Add a render path to `tests/client-render.test.mjs` when adding UI.
- **Honesty**: if behavior is a soft guard / estimate, document it in `docs/LIMITATIONS.md` and `docs/DETAIL.md`.

## Reporting bugs

Use the issue template and include: DSH version, Node version, the exact phase (planning/executing), and a minimal reproduction. For UI bugs, include the browser console output if available.

## Scope reminders

Please don't add sub-session/task-ledger/worktree orchestration here — that is a different plugin's job (see the comparison doc in the repo root history). Keep the change focused on model routing, cost quantification, and engineering correctness.
