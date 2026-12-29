# Lens Video (`lens.video`)

Local AI-assisted video editor plugin for Lens. Edit clips by time range, review structured agent proposals side-by-side, manage audio stems and offline captions, and export MP4 files locally.

## Maintainers

- `@arjaynotorio1`
- `@earldennison`

Either maintainer may merge changes once CI checks pass on both Linux and Windows.

## Features

- **Projects & Storyboard:** Create a project or import local video media (`MP4`, `WebM`, `MOV`, `MKV`). Edit the brief, visual direction, and storyboard; approving unlocks export.
- **Range editing & Timeline:** Drag or keyboard-adjust range handles (`Arrow`, `Shift+Arrow` for 1s, `Home`/`End`), split at playhead, trim, ripple delete, snap, place markers, and undo cuts or accepted edits.
- **Agent range edits (`lens.nexus.range@1`):** Pick an online agent and a video skill (default `lens-video`), write a range note, and dispatch. Returned structured JSON edits are strictly validated and previewed side-by-side in **Compare** before accepting only the selected range or sending back.
- **Picture & Sound:** Keyframed position/scale/opacity/volume, crop/reframe (`16:9`, `9:16`, `1:1` + auto-reframe), speed (`0.5×`–`2×`), transitions, colour controls, caption styling, `Voice`/`Music`/`Effects` stems with waveforms, ducking, noise reduction, beat detection, silence cutting, and offline auto-captions via cached local Whisper models.
- **Local FFmpeg Export:** Renders H.264/AAC `.mp4` files (plus optional `.vtt` sidecar captions) through a background queue with live progress, cancellation, retry, and restart recovery.

## Quickstart (Windows 10 & Linux)

This repository builds and tests completely standalone — no Lens checkout or shell scripts required.

### Prerequisites

- Node.js 22+
- Python 3.11+ with `pydantic` (`python -m pip install pydantic`)

### Run all checks

```bash
npm install
npm test
```

Individual commands (identical on Windows PowerShell, Command Prompt, and Linux):

```bash
npm run check:imports   # verify only @lens/plugin and permitted packages are imported
npm run typecheck       # TypeScript strict check against the embedded @lens/plugin-sdk
npm run test:ui         # Vitest UI & component suite
npm run test:python     # Python backend & storage unit tests
npm run pack:plugin     # build deterministic dist/lens.video-<version>.tgz + .sha256
```

## Developing alongside Lens

If you also have a local checkout of `egregore-lens`, link this repository into Lens so Vite and Python load your edits directly:

```bash
# Inside your egregore-lens checkout:
node scripts/link-plugin.mjs /path/to/lens-video
```

On Windows 10 this creates a directory junction (no Administrator privileges or Developer Mode required). To return Lens to its pinned bundled archive:

```bash
node scripts/link-plugin.mjs --unlink lens.video
```

## Releases

Lens consumes a pinned, SHA-256-verified release archive of `lens.video`. Tagging a commit `vX.Y.Z` (matching `lens-plugin.json` `version`) triggers GitHub Actions to run tests on Linux and Windows and attach `lens.video-X.Y.Z.tgz` and `lens.video-X.Y.Z.tgz.sha256` to the GitHub Release.

## Third-party notices

- **FFmpeg (`ffmpeg` / `ffprobe`):** Not contained in this repository. When system `ffmpeg` is not on `PATH`, the plugin downloads a pinned, SHA-256-verified **LGPL-2.1-or-later** build on first export into plugin-managed `runtime` storage without modifying `PATH`:
  - Linux & Windows builds: [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) (`LGPL-2.1-or-later`)
  - macOS builds: [genesis-webagentur-org/ffmpeg-lgpl-macos](https://github.com/genesis-webagentur-org/ffmpeg-lgpl-macos) (`LGPL-2.1-or-later`)
- **Whisper speech models:** Not contained in this repository. Offline auto-captions read locally cached Whisper models (default `openai/whisper-base`, MIT License) from the local Hugging Face cache when used.
- **Icons:** Provided by `lucide-react` (ISC License) in standalone tests and mapped by Lens at app build time.
- **Embedded SDK (`sdk/lens-plugin-sdk/`):** Generated from Lens's `@lens/plugin` public contract (MIT License).

## License

MIT — see [LICENSE](./LICENSE).
