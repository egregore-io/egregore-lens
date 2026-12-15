---
name: lens-video
description: Edit video time ranges inside Lens (`plugins/lens.video`) via structured range proposals, understand where project media and rendered outputs live, and coordinate with curated video production skills.
---

# Lens Video Editing Skill (`lens.video`)

Use this skill whenever you receive a **Video range proposal request** from Lens (`lens.video`) or work on a Lens project's video clips, captions, audio stems, or exports.

## 1. Where Lens Video Files Live

All `lens.video` state and media stay strictly inside the plugin's own data space under the active Lens data home (never touching another plugin's database or arbitrary filesystem paths):

- **Plugin data root:** `<LENS_DATA_HOME>/plugins/lens.video/spaces/projects/`
  - Unscoped (standalone pane): `<root>/`
  - Scoped to a Lens project (`project_id`): `<root>/<sha256(project_id)>/`
- **Library & drafts:** `<space>/library.json` (and per-project state files) — holds projects, storyboard, direction, timeline clips, range comments, accepted edits, and render job history.
- **Imported clips, audio stems & rendered outputs:** `<space>/<32-hex-id>.media` (with exported `.mp4` / `.vtt` artifacts recorded in the render queue history and downloadable from the Export panel).
- **Managed ffmpeg runtime (when system ffmpeg is absent):** `<LENS_DATA_HOME>/plugins/lens.video/spaces/runtime/bin/` (pinned, SHA-256-verified LGPL `ffmpeg` and `ffprobe` binaries; never modifies `PATH`).

## 2. Answering a Range Edit Proposal (`lens.nexus.range@1`)

When a prompt starts with `Video range proposal request.` and ends with `Include returnId: <uuid>`:

1. Read the JSON brief carefully: `instruction`, `feedback` (prior Send-back notes), `projectContext` (`brief`, `direction`, `approved`, `scenes`), `fps` (30), and the `reply` envelope (`project`, `base`, `id`, `revision`, `start`, `end`).
2. Frame intervals are **half-open** `[start, end)` at `fps` frames per second (`start` inclusive, `end` exclusive).
3. Return **one single JSON object** containing all `reply` identity fields plus `returnId` and only the requested edit fields:

```json
{
  "returnId": "<exact-returnId-from-prompt>",
  "project": "<reply.project>",
  "base": 1,
  "id": 3,
  "revision": 1,
  "start": 930,
  "end": 1140,
  "summary": "Short plain-language note explaining what changed (max 200 chars)",
  "title": "Optional title replacement (max 48 chars)",
  "cue": 990,
  "caption": "Optional caption text (max 120 chars)",
  "captionStart": 0,
  "captionEnd": 120,
  "preset": "Quiet title | Lower third | Chapter",
  "captionMode": "Two lines | Word by word | Single line",
  "crop": "16:9 | 9:16 | 1:1",
  "follow": false,
  "x": 0,
  "y": 0,
  "scale": 100,
  "opacity": 100,
  "speed": 1,
  "transition": "Cut | Fade | Slide | Dissolve",
  "filter": "Original | Warm | Monochrome",
  "contrast": 100,
  "saturation": 100,
  "brightness": 100,
  "track": "Mix | Voice | Music | Effects",
  "volume": 100,
  "fadeIn": 0,
  "fadeOut": 0,
  "duck": false,
  "reduceNoise": false,
  "beats": false
}
```

### Strict Validation Rules
- Echo `returnId`, `project`, `base`, `id`, `revision`, `start`, `end` **verbatim**.
- Numeric bounds: `x`/`y` in `[-50, 50]`, `scale` in `[25, 250]`, `opacity`/`volume` in `[0, 100]`, `contrast`/`saturation`/`brightness` in `[0, 200]`, `speed` in `{0.25, 0.5, 0.75, 1, 1.5, 2}`, `fadeIn`/`fadeOut` in `[0, end - start]`, `captionStart` in `[0, end - start - 1]`, `captionEnd` in `[captionStart + 1, end - start]`, `cue` in `[start, end - 1]`.
- If the user asks for something outside the structured edit controls (e.g., generating brand-new B-roll or a full scene re-render), return the `reply` envelope + `returnId` + `"refusal": "<clear explanation and suggested next step>"` (max 300 chars) instead of guessing.

## 3. Curated Video Production Skills

Operators can select a curated skill in Lens Video to guide how you edit or produce clips:

- `lens-video` — Native range-comment editing inside Lens (`plugins/lens.video`)
- `hyperframes` — HTML-to-MP4 programmable video composition and transitions
- `embedded-captions` — Styled animated captions synced to speech
- `graphic-overlays` — Lower-thirds, callout cards, and timed overlays on talking-head clips
- `motion-graphics` — Short kinetic typography, stat hits, and title stings
- `faceless-explainer` — Script-to-video explainers with narration, diagrams, and BGM
