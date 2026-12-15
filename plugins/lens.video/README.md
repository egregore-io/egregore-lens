# Video · T-605 AI-assisted local video editor

Choose **Video** in the pane picker or open the **Video** tab inside any Lens project.
Projects, range comments, audio stems, and rendered outputs are stored per project in scoped
`lens.video` plugin storage and persist across reloads and restarts.

## Workflow

- **Projects & Storyboard:** Create a new project or import local video media (`MP4`, `WebM`, `MOV`, `MKV`).
  Edit the project brief, visual direction, and 5-scene storyboard. Approving the storyboard and direction
  unlocks Export; any edit reopens approval.
- **Range editing & Timeline:** Drag the range handles (or focus a slider and use Arrow keys, Shift for 1s,
  Home/End). Split at playhead, Trim to selection, Ripple delete (with confirmation when notes would be removed),
  toggle Snap, place Markers, and Undo cuts or accepted edits.
- **Agent range edits (`lens.nexus.range@1`):** Pick any online local agent and a curated video skill
  (default `lens-video`), write a range comment, and dispatch. Live agent activity streams inline with a
  **Watch live** shortcut to open the agent's conversation. Returned structured JSON edits are strictly
  validated (no executable commands or arbitrary media paths) and previewed side-by-side in **Compare**
  before accepting only the selected range or sending back for revision.
- **Picture & Sound:** Direct adjustments with diamond keyframes (Position, Scale, Opacity, Volume),
  Crop/reframe (`16:9`, `9:16`, `1:1`, plus fast auto-reframe `9:16`), Speed (`0.5×`–`2×`), Transitions
  (`Cut`, `Dissolve`, `Fade`, `Slide`), Colour controls, Text/Caption styling, independent `Voice`/`Music`/`Effects`
  audio stems with timeline waveforms, ducking, noise reduction, real audio-transient **Detect beats**,
  **Cut silences**, and offline **Auto captions** powered by cached local Whisper models (default `openai/whisper-base`,
  switchable per-pane and in **Video settings**).
- **Local FFmpeg Export:** Renders real H.264/AAC `.mp4` files (plus `.vtt` sidecar captions when selected)
  through a background queue with live progress, cancellation, retry, and restart recovery. Uses system
  `ffmpeg` when available; otherwise downloads a pinned, SHA-256-verified LGPL build into plugin-managed
  `runtime` storage on first export without modifying `PATH` or requiring admin privileges.
