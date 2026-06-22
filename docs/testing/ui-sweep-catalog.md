# UI Verification Sweep — Bug Catalog

Live-app sweep (CDP against the running renderer) walking every surface/route/state.
Severity: **P0** blocks core use · **P1** important/visible · **P2** polish/nit.
Screenshots under `docs/ui-screenshots/sweep-*.png`. Feeds task #91 (fix P0/P1).

Status legend: 🔴 open · 🟡 needs-confirm · 🟢 fixed

---

## Findings

### F1 — 🔴 P1 — "New chat" does not open the chat from the Projects dashboard
- **Where:** Primary rail → "New chat", while the Projects dashboard (boot surface) occupies main.
- **Repro:** Boot (lands on Projects nerve center) → click "New chat".
- **Observed:** A session is created (Fleet idle count increments, new "Session created" in Activity) but the main view stays on the Projects dashboard — no composer, no chat. Confirmed twice; `hasComposer=false`, view text still "Working late / Fleet Activity" after a 2.8s wait.
- **Root cause (narrowed):** Clicking a real session row (`.lens-rail-session-open`) DOES open the chat in main (`hasComposer=true`) — so the chat surface + main switching work. Only the **new-chat** path is broken. `startNewChat` (useProjectsRailModel.ts:464) does `closePage()` + `chat.newChat().then(navigation.reconcile)`; unlike session-open it never sets `regions.main.activeSurfaceId` to the (new) chat surface, so the projects-dashboard extension surface stays the active main tile. Main is NOT locked (verified via persisted layout: no lock field; a `chat` surface already lives in main alongside `projects-dashboard`).
- **Fix direction:** make `startNewChat` activate the chat surface in main like the session-open path does (then reconcile), rather than relying on `closePage`+reconcile alone.
- **Screens:** `sweep-01-boot.png`, `sweep-02-newchat.png`.

### (retracted) F2 — session click doesn't switch main — FALSE POSITIVE
- My first session-click test hit the **titlebar** session indicator, not a rail row. Re-tested against `.lens-rail-session-open`: chat opens correctly (`onProjects=false, hasComposer=true`). Normal session nav works. No bug.

### F3 — 🟡 P2 — stale tab-bar header on Profiles
- Navigating to **Profiles** leaves the tab strip showing the previous page's tabs ("Profiles &gt; Scaffolds") instead of updating for the current page. Page content renders correctly. Flagged by sweep subagent; `sweep-agent-profiles.png`. Needs my own confirm.

### F4 — 🟡 P2 — stale tab-bar header on Open Agents
- Navigating to **Open Agents** shows a "Profiles | Scaffolds" tab strip (prior pages) instead of the Open Agents tabs/none. Content (Agents heading, New agent, ABA card) renders fine. `sweep-agent-open-agents.png`. Needs my own confirm.

### Note — deepseek-v3-pro default is runtime, not code
- The chat model is the active agent profile's `default_model` / session model (egregore data home), set via the composer picker / `setModelProvider`. NO literal in the Lens repo. User wants **deepseek-v4-flash** as the always-default; saved to memory. CDP cannot drive the Radix picker (synthetic pointer events ignored), so apply via the composer model picker (persists to profile) or a confirmed profile-data edit.

---

## Surfaces walked

- [x] Boot / Projects nerve center — clean (curated palette, dividers gone)
- [x] New chat (from Projects) — **F1**
- [ ] Existing session → chat transcript
- [ ] Search
- [ ] Action Board
- [ ] Coding Mode
- [ ] Explorer (file tree + viewer)
- [ ] Profiles marketplace
- [ ] Scaffolds marketplace
- [ ] Open Agents
- [ ] Settings / Appearance
- [ ] Control requests
- [ ] Empty / loading / error states
