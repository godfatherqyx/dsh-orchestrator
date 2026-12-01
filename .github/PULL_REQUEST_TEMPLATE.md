## Summary

<!-- What changed and why. Keep within the plugin's single-session model-routing scope. -->

## Verification

```sh
node --check index.js client.js src/*.js scripts/*.mjs
node scripts/check-docs.mjs
node --test tests/*.mjs
```

- [ ] All three commands pass locally
- [ ] New/changed policy keys added to `src/config-fields.js` and `docs/CONFIG.md`
- [ ] UI changes covered in `tests/client-render.test.mjs`
- [ ] Cost/behavior boundaries reflected in `docs/LIMITATIONS.md` / `docs/DETAIL.md`

## Screenshots / logs (if UI-related)
