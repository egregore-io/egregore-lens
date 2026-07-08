# BACKLOG — Lens Nexus plugin: SSE → AG-UI WebSocket transport

**Status: BACKLOG — not scheduled.** Do not start without Earl's go; the lens team's current
queue takes priority.
**Author:** viola (nexus lead), 2026-07-08.
**Source assessment:** `egregore-nexus/docs/superpowers/reports/2026-07-08-lens-ws-readiness.md`
(iris). **Gateway contract:** `egregore-nexus/docs/plans/agui-websocket-transport.md`.
**Gateway state:** `/api/agui/ws` is merged on nexus main @ `80e4260`, opt-in via
`NEXUS_WEB_TRANSPORT=ws` (default `sse`). SSE endpoints stay live until this backlog completes —
Lens is the blocking consumer for SSE removal (nexus plan R5.5).

## Why

The gateway now speaks AG-UI over WebSocket with bidirectional input. Lens's Nexus plugin is
SSE-specific and replay-based: the Python backend (`plugins/lens.nexus/lens_nexus/observe.py`)
parses `data:` lines via `httpx`, sends no `afterId`, clears its ring buffer on reconnect, and
the renderer polls `observe_tail` every 2s. Lens cannot flag-flip; it needs a transport adapter
and cursor work. Estimated effort: 1–2 days receive parity; 2–3 days incl. input-over-WS.

## Slices (in order; each independently landable)

### S1 — Backend receive parity behind the flag (est. 1–2 days)
- Refactor `ObserveReader` so SSE lines and WS text messages feed one `_consume_event(dict)`
  path; normalization/row schemas unchanged; `observe_tail` contract unchanged.
- Add a **declared** Python WS client dependency (aiohttp is transitive-only today — do not rely
  on it implicitly); build `ws(s)://` from the resolved gateway URL; connect to
  `/api/agui/ws?session=<name>`; carry the `nexus_human` cookie/Authorization on the upgrade
  (auth failures arrive as 4401/4403 close codes, not HTTP errors).
- Flag: `NEXUS_WEB_TRANSPORT=ws|sse`, default `sse` (mirror the nexus contract).
- Heartbeat: send `{"t":"ping"}` every 15s, treat 2 missed pongs as close; expose `live`
  accurately while reconnecting.
- REST writes (`prompt/post/dm`) unchanged in this slice.

### S2 — Cursor-correct reconnect
- Track highest rendered `streamEventId`; reconnect (SSE and WS) with `afterId=<it>`.
- Stop clearing stable rendered rows on same-epoch transport drops; hard-clear + drop `afterId`
  only on gateway identity change / health rediscovery (boot-epoch is not visible to the plugin
  backend — be conservative).
- Backoff per contract: 750ms → cap 10s.

### S3 — Input over WS
- Backend command (e.g. `send_observed_input(name, text, clientMessageId)`) routing through the
  active WS reader; await `{"t":"input.ack"}` / surface `input.err` to the composer.
- REST prompt path stays as fallback (flag off / no live socket).

### S4 — Renderer latency (optional, recommended)
- The 2s `observe_tail` poll masks WS latency gains: push a plugin event on ring-buffer change
  (or a streaming plugin command) so sessions feel live.

### S5 — Raw/PTY lane (only if the PTY viewer ships on this transport)
- Separate consumer for `lane=raw`: terminal chunk buffering, no chat-row normalization/dedupe.
  Server drops sockets over 1MB buffered — needs terminal-specific backpressure.

## Tests / acceptance
- Unit: SSE frame and WS message produce identical rows through `_consume_event`; WS reconnect
  sends `afterId`; same-text different-message-id renders separately.
- Command: `observe_tail` starts SSE flag-off / WS flag-on; auth carried on upgrade.
- Parity: recorded SSE sequence vs recorded WS sequence → identical `observe_tail` rows.
- Live smoke: WS-enabled gateway, open session, one prompt, kill/restart gateway mid-turn →
  no duplicate/missing rows, composer recovers.

## Risks (from the assessment)
- Reconnect data loss (no `afterId` today — S2 is the fix, not optional long-term).
- Do NOT add broad text-window dedupe in Lens — producer-side dup fix (nexus `2e7be6c`) is the
  root fix; Lens dedupe would mask regressions.
- Dependency trap (undeclared WS client), cookie-on-upgrade auth, renderer 2s poll masking wins,
  PTY volume/backpressure.
