# Build Standalone App

> ref: <https://pytauri.github.io/pytauri/latest/usage/tutorial/build-standalone/>

1. Use `download-py` to download `python-build-standalone` (only needed for the first build).
    You can modify `download-py` to customize the required Python version.
2. Use `build` to build the app.

## Graphify

Use the repo wrapper so graph updates are consistent across agents:

```bash
npm run graphify:update       # one-shot code graph update
npm run graphify:watch        # continuous rebuild on code changes
npm run graphify:hook:install # post-commit/post-checkout automation
npm run graphify:hook:status
```

The wrapper delegates to `graphify update .`, `graphify watch .`, and
`graphify hook ...` from the repository root. Pass through extra graphify flags
after `--`, for example:

```bash
node scripts/update-graphify.mjs update . -- --force
```
