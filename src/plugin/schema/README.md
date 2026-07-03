# Lens Plugin Schema

This directory is the language-neutral source of truth for the Lens plugin
manifest contract.

The schema lives under `src/plugin/schema/` because it ships with `@lens/plugin`,
but it is not TypeScript-owned. Both TypeScript and Python generate or validate
from these files:

- `lens-plugin-manifest.v1.schema.json` — structural manifest contract.
- `lens-plugin-gate.v1.json` — gate error loci and exact fixes.
- `fixtures/*.json` — shared pass/fail corpus consumed by Vitest and Pytest.

Do not hand-edit generated TS or Python artifacts. Change the neutral schema or
gate metadata, then run:

```bash
node scripts/generate-plugin-schema.mjs
```

Use `--check` in CI to fail if generated files drift from the schema.
