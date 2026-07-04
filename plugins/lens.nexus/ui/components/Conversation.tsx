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
import type { NexusThread } from "../model";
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

    useThreadHeaderExtras(mode === "thread" ? thread : null, target);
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
        sending,
        replyTarget,
        activeModel,
        load,
        ui,
      ],
    );

    // ONE chrome header layer: the app-header carries the title. The optional
    // ThreadHero is transcript content, matching the wire's channel intro.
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
          header={
            mode === "thread" ? (
              <ThreadHero ui={ui} target={target} thread={thread} />
            ) : undefined
          }
          // Synthetic DM threads are a READ view of an agent<->agent lane —
          // no composer (Earl, 2026-07-05): input there would impersonate.
          composer={mode === "dm" ? undefined : <Composer />}
        />
      </div>
    );
  };
}

function ThreadHero({
  ui,
  target,
  thread,
}: {
  ui: NexusUi;
  target: string;
  thread: NexusThread | null;
}) {
  const [description, setDescription] = useState("");
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setEditing(false);
    setDescription("");
    setDraft("");
    void ui.threadDescription(target).then((next) => {
      if (!cancelled) {
        setDescription(next);
        setDraft(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [target, ui]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const next = draft.trim();
      await ui.setThreadDescription(target, next);
      setDescription(next);
      setDraft(next);
      setEditing(false);
    } catch {
      setDraft(description);
    } finally {
      setSaving(false);
    }
  };

  const cancel = () => {
    setDraft(description);
    setEditing(false);
  };

  return (
    <div className="nxw-hero">
      <div className="nxw-hero-glyph">#</div>
      <div className="nxw-hero-name">#{target}</div>
      <div className="nxw-hero-subrow">
        {editing ? (
          <textarea
            autoFocus
            className="nxw-hero-descedit"
            placeholder={`Add a description for #${target}… (Enter to save, Esc to cancel)`}
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => void save()}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void save();
              } else if (event.key === "Escape") {
                event.preventDefault();
                cancel();
              }
            }}
          />
        ) : (
          <>
            <div className="nxw-hero-sub">
              {description || defaultThreadDescription(target, thread)}
            </div>
            <button
              type="button"
              className="nxw-hero-edit"
              title="Edit description"
              onClick={() => {
                setDraft(description);
                setEditing(true);
              }}
            >
              Edit
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function defaultThreadDescription(
  name: string,
  thread: NexusThread | null,
): string {
  return `The start of #${name} — ${
    thread ? `${thread.members.length} members.` : ""
  }`;
}

function useThreadHeaderExtras(thread: NexusThread | null, target: string): void {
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
        '<span class="nxw-pill" data-nxw-members="">◇ -- members</span>';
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
    return () => {
      removeHeaderExtras();
    };
  }, [thread, target]);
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
    const [brief, setBrief] = useState<string | null>(null);
    const params = override ?? props.params;
    const mode = params.mode === "session" || params.mode === "dm"
      ? params.mode
      : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
          setBrief(null);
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
          setBrief((previous) => (previous ? null : target));
        }
      };
      window.addEventListener("lens:pane-tab-inspect", onInspect);
      return () =>
        window.removeEventListener("lens:pane-tab-inspect", onInspect);
    }, [mode, target]);
    if (brief) {
      return (
        <div className="nx-side" data-testid="nexus-side-chat-brief">
          <AgentBrief
            ui={ui}
            name={brief}
            backLabel="Chat"
            onBack={() => setBrief(null)}
          />
        </div>
      );
    }
    return <Inner {...props} params={params} />;
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error == null) return "";
  return String(error);
}
