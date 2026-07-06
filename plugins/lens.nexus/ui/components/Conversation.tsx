// The conversation surface — thread + session + dm (synthetic DM thread) modes.
// All modes render through the house ChatPanel. Thread mode may pass a transcript
// hero into the ChatPanel header slot; the app-header remains the only chrome
// header. Threads AND sessions live-follow the observe stream. SINGLE RENDERER —
// no message markup here.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { visibleMembers, type NexusMember, type NexusThread } from "../model";
import {
  buildNexusChatContract,
  type NexusConversationRow,
  type NexusReplyTarget,
} from "../chatContract";
import { AgentBrief } from "../agentBrief";

export function makeConversation(ui: NexusUi) {
  return function NexusConversation({ params }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const mode =
      params.mode === "session"
        ? "session"
        : params.mode === "dm"
          ? "dm"
          : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const viewAs = typeof params.me === "string" ? params.me : undefined;
    const [rows, setRows] = useState<readonly NexusConversationRow[] | null>(
      null,
    );
    const [loadError, setLoadError] = useState<{
      message: string;
      detail: string;
    } | null>(null);
    const [sending, setSending] = useState(false);
    // The active lane is live only while THIS conversation is rendered:
    // restored surfaces claim it on mount (openConversation never ran for
    // them), navigating away releases it. Stale lanes hijacked the ⓘ gesture
    // and scoped the members pane to threads no longer on screen.
    useEffect(() => {
      if (!target) return;
      ui.claimLane(mode, target);
      return () => ui.releaseLane(mode, target);
    }, [mode, target]);
    // Sessions open ON THE TRANSCRIPT in the main lane — the brief rides
    // the right rail (i chip) via openAgentSession (Earl 2026-07-05:
    // clicking an agent must never hide messages/history). Brief-in-main
    // only on an explicit view:"brief" request.
    const [brief, setBrief] = useState<string | null>(() =>
      mode === "session" && target && params.view === "brief" ? target : null,
    );
    const [briefFromChat, setBriefFromChat] = useState(false);
    useEffect(() => {
      setBrief(
        mode === "session" && target && params.view === "brief" ? target : null,
      );
      setBriefFromChat(false);
    }, [mode, target, params.view]);
    const [replyTarget, setReplyTarget] = useState<NexusReplyTarget | null>(
      null,
    );
    const [activeModel, setActiveModel] = useState(() =>
      ui.modelForConversation(mode, target),
    );
    const operator = ui.identityName();
    const thread = mode === "thread"
      ? snapshot.threads.find((candidate) => candidate.name === target) ?? null
      : null;

    useEffect(() => {
      if (mode === "thread" && !snapshot.status) void ui.store.refresh();
    }, [mode, snapshot.status, ui.store]);

    useThreadHeaderExtras(
      mode === "thread" ? thread : null,
      target,
      ui,
      snapshot.members,
    );
    useDocumentTitle(mode, target);

    const load = useCallback(async () => {
      if (!target) return;
      try {
        const nextRows = await ui.conversationRows(mode, target, viewAs);
        setRows(nextRows);
        setLoadError(null);
      } catch (error) {
        ui.ctx.fail(`nexus.history(${target})`, error);
        setLoadError({
          message:
            mode === "thread"
              ? `Could not load #${target}`
              : `Could not load ${target}`,
          detail: errorMessage(error),
        });
        setRows([]);
      }
    }, [mode, target, viewAs]);

    useEffect(() => {
      setRows(null);
      setLoadError(null);
      setReplyTarget(null);
      setActiveModel(ui.modelForConversation(mode, target));
      void load();
    }, [load, mode, target, ui]);

    // Live-follow, BOTH modes: session lanes tail the observe ring buffer;
    // threads re-read history — both on a short tick so new posts/replies
    // appear without a manual refresh (Earl: threads must be realtime).
    useEffect(() => {
      if (!target) return;
      const tick = window.setInterval(() => void load(), 2000);
      return () => window.clearInterval(tick);
    }, [mode, target, load]);

    useEffect(() => {
      const onReply = (event: Event) => {
        if (!(event instanceof CustomEvent) || !event.detail) return;
        const detail = event.detail as Partial<NexusReplyTarget>;
        if (detail.mode !== mode || detail.target !== target) return;
        if (
          typeof detail.messageId !== "string" ||
          typeof detail.author !== "string"
        ) {
          return;
        }
        setReplyTarget({
          messageId: detail.messageId,
          author: detail.author,
          mode,
          target,
        });
      };
      const onOpenAuthor = (event: Event) => {
        if (!(event instanceof CustomEvent) || !event.detail) return;
        const name = (event.detail as { name?: unknown }).name;
        if (typeof name === "string" && name)
          ui.openConversation("session", name);
      };
      window.addEventListener("lens:nexus-reply", onReply);
      window.addEventListener("lens:nexus-open-author", onOpenAuthor);
      return () => {
        window.removeEventListener("lens:nexus-reply", onReply);
        window.removeEventListener("lens:nexus-open-author", onOpenAuthor);
      };
    }, [mode, target, ui]);

    const contract = useMemo(
      () =>
        buildNexusChatContract({
          chatPlane: ui.ctx.chatPlane!,
          mode,
          target,
          operatorName: operator,
          rows: rows ?? [],
          membersCount: thread?.members.length,
          inFlight: sending,
          replyTarget,
          activeModel,
          onModelChange: async (model) => {
            setActiveModel(model);
            await ui.setModelForConversation(mode, target, model);
          },
          resolveMessage: (id) => ui.resolvedMessage(id),
          onSubmit: async (text) => {
            setSending(true);
            try {
              await ui.send(mode, target, text);
              setReplyTarget(null);
              void load();
            } catch (error) {
              ui.ctx.fail(`nexus.send(${target})`, error);
              // Rethrow so the composer surfaces the failure and KEEPS the
              // draft — swallowing here made failed sends (e.g. dead agent →
              // gateway intent timeout) look like silent success.
              throw error;
            } finally {
              setSending(false);
            }
          },
        }),
      [
        mode,
        target,
        operator,
        rows,
        thread,
        sending,
        replyTarget,
        activeModel,
        load,
        ui,
      ],
    );

    if (brief) {
      return (
        <div className="nx-main" data-testid="nexus-conversation-brief">
          <AgentBrief
            ui={ui}
            name={brief}
            {...(briefFromChat
              ? { backLabel: "Chat", onBack: () => setBrief(null) }
              : {})}
          />
        </div>
      );
    }

    // ONE chrome header layer: the app-header carries the title. The channel
    // hero is TRANSCRIPT content (the channel_intro row) — never a pinned
    // overlay, so it scrolls away with history exactly like the wire.
    return (
      <div className="nx-main" data-testid="nexus-conversation">
        {loadError ? (
          <div className="nx-conversation-error" role="alert">
            <span>{loadError.message}</span>
            {loadError.detail ? (
              <span className="nx-conversation-error-detail">
                {loadError.detail}
              </span>
            ) : null}
          </div>
        ) : null}
        <ChatPanel
          contract={contract}
          surfaceId={`nexus-conversation:${target}`}
          className="nx-chat-plane"
          // Synthetic DM threads are a READ view of an agent<->agent lane —
          // no composer (Earl, 2026-07-05): input there would impersonate.
          composer={mode === "dm" ? undefined : <Composer />}
        />
      </div>
    );
  };
}

function useThreadHeaderExtras(
  thread: NexusThread | null,
  target: string,
  ui: NexusUi,
  roster: readonly NexusMember[],
): void {
  useEffect(() => {
    if (!thread || !target) {
      removeHeaderExtras();
      return;
    }
    const host = document.querySelector(".lens-header-right-zone");
    if (!host) return;
    let extras = host.querySelector<HTMLDivElement>("[data-nxw-extras]");
    if (!extras) {
      extras = document.createElement("div");
      extras.className = "nxw-hdr-extras";
      extras.dataset.nxwExtras = "";
      extras.innerHTML =
        '<span class="nxw-ch-topic" data-nxw-topic=""></span>' +
        '<span class="nxw-pill" data-nxw-active="" hidden=""><span class="nxw-dot"></span>active</span>' +
        '<span class="nxw-pill" data-nxw-members="">◇ -- members</span>' +
        '<button class="nxw-add-member" type="button" aria-label="Add member" aria-haspopup="listbox" aria-expanded="false" data-nxw-add-member="">+ Add member</button>' +
        '<div class="nxw-member-picker" role="listbox" hidden="" data-nxw-member-picker=""></div>';
      host.appendChild(extras);
    }
    extras.hidden = false;
    const topic = extras.querySelector<HTMLElement>("[data-nxw-topic]");
    if (topic) topic.textContent = thread.members.join(" · ");
    const members = extras.querySelector<HTMLElement>("[data-nxw-members]");
    if (members) members.textContent = `◇ ${thread.members.length} members`;
    const active = extras.querySelector<HTMLElement>("[data-nxw-active]");
    if (active) {
      active.hidden = !(thread.lastAt && Date.now() - thread.lastAt < 86_400_000);
    }
    const addButton = extras.querySelector<HTMLButtonElement>(
      "[data-nxw-add-member]",
    );
    const picker = extras.querySelector<HTMLDivElement>(
      "[data-nxw-member-picker]",
    );
    const candidates = visibleMembers(roster)
      .filter((member) => !thread.members.includes(member.name))
      .sort((left, right) =>
        left.name.localeCompare(right.name, undefined, {
          sensitivity: "base",
        }),
      );
    let open = false;
    let busy = false;
    const closePicker = () => {
      open = false;
      renderPicker();
    };
    const renderPicker = () => {
      if (!addButton || !picker) return;
      addButton.setAttribute("aria-expanded", open ? "true" : "false");
      picker.hidden = !open;
      picker.replaceChildren();
      if (!open) return;
      if (!candidates.length) {
        const empty = document.createElement("span");
        empty.className = "nxw-member-empty";
        empty.textContent = "All visible members are already in this thread.";
        picker.appendChild(empty);
        return;
      }
      for (const member of candidates) {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "nxw-member-option";
        option.setAttribute("role", "option");
        option.setAttribute("aria-label", `Add ${member.name} to #${target}`);
        option.disabled = busy;
        const name = document.createElement("span");
        name.className = "nxw-member-option-name";
        name.textContent = member.name;
        const kind = document.createElement("span");
        kind.className = "nxw-member-option-kind";
        kind.textContent = member.agent || "member";
        option.append(name, kind);
        option.addEventListener("click", (event) => {
          event.stopPropagation();
          if (busy) return;
          busy = true;
          renderPicker();
          void ui
            .addThreadMember(target, member.name)
            .then(() => {
              closePicker();
            })
            .catch(() => {
              busy = false;
              renderPicker();
              if (!picker) return;
              const error = document.createElement("span");
              error.className = "nxw-member-error";
              error.textContent = "Could not add member.";
              picker.appendChild(error);
            });
        });
        picker.appendChild(option);
      }
    };
    const onAddClick = (event: MouseEvent) => {
      event.stopPropagation();
      open = !open;
      renderPicker();
    };
    const onDocumentPointerDown = (event: PointerEvent) => {
      const targetNode = event.target;
      if (targetNode instanceof Node && extras.contains(targetNode)) return;
      closePicker();
    };
    addButton?.addEventListener("click", onAddClick);
    document.addEventListener("pointerdown", onDocumentPointerDown);
    renderPicker();
    return () => {
      addButton?.removeEventListener("click", onAddClick);
      document.removeEventListener("pointerdown", onDocumentPointerDown);
      removeHeaderExtras();
    };
  }, [thread, target, ui, roster]);
}

function removeHeaderExtras(): void {
  document.querySelectorAll("[data-nxw-extras]").forEach((node) => {
    node.remove();
  });
}

function useDocumentTitle(mode: string, target: string): void {
  useEffect(() => {
    if (mode !== "thread" || !target) return;
    const previous = document.title;
    document.title = `# ${target}`;
    return () => {
      document.title = previous;
    };
  }, [mode, target]);
}

/** The right-rail side chat is a SINGLETON surface — reopening it with a
 * different lane must retarget the existing panel. The kernel keeps the
 * original params on dedupe, so openSideChat also broadcasts the new lane
 * and this wrapper overrides params live. */
export function makeSideChat(ui: NexusUi) {
  const Inner = makeConversation(ui);
  return function NexusSideChat(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<SurfaceRenderProps["params"] | null>(
      null,
    );
    // Re-clicking the pane's own ACTIVE tab chip (kernel "inspect" gesture)
    // opens the AGENT BRIEF for this lane's agent, in place (Earl's access
    // point for AB — the ⬡✉agent tab). "← Chat" returns to the transcript.
    const params = override ?? props.params;
    const mode = params.mode === "session" || params.mode === "dm"
      ? params.mode
      : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    // view:"brief" in the surface params opens straight onto the agent brief
    // (the header ⓘ path) — works for a fresh mount and a live retarget.
    const [brief, setBrief] = useState<string | null>(() =>
      params.view === "brief" && (mode === "dm" || mode === "session") && target
        ? target
        : null,
    );
    // Back button only when the brief was reached FROM the transcript (the
    // ⓘ gestures below) — an entry brief is the destination, not a detour.
    const [briefFromChat, setBriefFromChat] = useState(false);
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          const next = event.detail as SurfaceRenderProps["params"];
          setOverride(next);
          setBrief(
            next.view === "brief" && typeof next.target === "string"
              ? next.target
              : null,
          );
          setBriefFromChat(false);
        }
      };
      window.addEventListener("lens:nexus-side-chat-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-side-chat-params", onParams);
    }, []);
    useEffect(() => {
      const onInspect = (event: Event) => {
        if (!(event instanceof CustomEvent)) return;
        const detail = event.detail as {
          extensionId?: string;
          extensionSurfaceId?: string;
        };
        if (detail?.extensionSurfaceId !== "nexus-side-chat") return;
        // dm/session lanes have a single agent subject; thread lanes drill
        // via the members pane instead — the tab gesture is a no-op there.
        if ((mode === "dm" || mode === "session") && target) {
          setBrief((previous) => {
            const next = previous ? null : target;
            setBriefFromChat(next !== null);
            return next;
          });
        }
      };
      window.addEventListener("lens:pane-tab-inspect", onInspect);
      return () =>
        window.removeEventListener("lens:pane-tab-inspect", onInspect);
    }, [mode, target]);
    useEffect(() => {
      // The header ⓘ (kernel "session inspect" gesture): when this side chat
      // shows an agent lane, claim the event and FORCE the brief open (no
      // toggle — ⓘ means "show me the brief"). Unclaimed events open the
      // kernel brief in the same right-rail inspector pane (never a modal).
      const onSessionInspect = (event: Event) => {
        if (event.defaultPrevented) return;
        if ((mode === "dm" || mode === "session") && target) {
          event.preventDefault();
          setBrief(target);
          setBriefFromChat(true);
        }
      };
      window.addEventListener("lens:session-inspect", onSessionInspect);
      return () =>
        window.removeEventListener("lens:session-inspect", onSessionInspect);
    }, [mode, target]);
    if (brief) {
      return (
        <div className="nx-side" data-testid="nexus-side-chat-brief">
          <AgentBrief
            ui={ui}
            name={brief}
            {...(briefFromChat
              ? { backLabel: "Chat", onBack: () => setBrief(null) }
              : {})}
          />
        </div>
      );
    }
    return <Inner {...props} params={params} />;
  };
}

/** The ⓘ surface: an agent's session brief as a standalone right-rail
 * inspector (presentation:"inspector" — no named tab; the header ⓘ chip
 * represents + highlights it). Retargets live via the params broadcast. */
export function makeAgentBriefSurface(ui: NexusUi) {
  return function AgentBriefSurface(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<SurfaceRenderProps["params"] | null>(
      null,
    );
    const params = override ?? props.params;
    const target = typeof params.target === "string" ? params.target : "";
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-agent-brief-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-agent-brief-params", onParams);
    }, []);
    if (!target) return null;
    return (
      <div className="nx-side" data-testid="nexus-agent-brief-surface">
        <AgentBrief ui={ui} name={target} />
      </div>
    );
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error == null) return "";
  return String(error);
}
