## Summary

<!-- What changed and why. Follow docs/strategy/PROJECT-GOALS.zh.md. -->

## Tradeoff check (required for changes adding model calls, user steps, or maintenance cost)

See [project goals](https://github.com/godfatherqyx/dsh-orchestrator/blob/main/docs/strategy/PROJECT-GOALS.zh.md). Reproducible correctness, permission, quota, or irreversible-side-effect fixes may mark this as N/A and link the regression test.

- **Target task class & recurring failure/waste:**
- **Cheapest viable baseline comparison (incl. direct run / on-demand continuation):**
- **Independent verification, budget cap, and stop/rollback condition:**

## Verification

```sh
npm run check
npm test
npm run smoke
```

- [ ] All three commands pass locally
- [ ] New/changed policy keys added to `src/config-fields.js` and `docs/CONFIG.md`
- [ ] UI changes covered in `tests/client-render.test.mjs`
- [ ] Cost/behavior boundaries reflected in `docs/LIMITATIONS.md` / `docs/DETAIL.md`

## Screenshots / logs (if UI-related)
