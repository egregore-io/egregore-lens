// The Nexus rail section — foldable sections (Channels · Agents), themed with
// nexus. Each open section scrolls INDEPENDENTLY (threads and agents get their
// own scrollbar) inside the bounded region the host hands us. Channels are
// grouped by project and searchable; each Agent row opens the agent's SESSION
// (the operator's direct line; there are no DMs). Fold state persists per
// section via ctx.storage.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { NewChannelModal } from "./NewChannelModal";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import { groupThreadsByProject, shortSession, visibleMembers } from "../model";
import { HarnessMark, Presence } from "../shared";

const FOLD_KEY = "rail.folds";
type Folds = Record<string, boolean>;

export function makeRailSection(ui: NexusUi) {
  return function NexusRailSection() {
    const snapshot = useNexusSnapshot(ui.store);
    const [modalOpen, setModalOpen] = useState(false);
    const [searchOpen, setSearchOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [folds, setFolds] = useState<Folds>(
      () => ui.ctx.storage.get<Folds>(FOLD_KEY, {}),
    );
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, []);

    const isOpen = (key: string) => folds[key] !== false; // default open
    const toggle = (key: string) => {
      setFolds((prev) => {
        const next = { ...prev, [key]: prev[key] === false };
        void ui.ctx.storage.set(FOLD_KEY, next);
        return next;
      });
    };

    const members = visibleMembers(snapshot.members);
    const channelsOpen = isOpen("channels");
    const agentsOpen = isOpen("agents");

    const filteredThreads = useMemo(() => {
      const q = query.trim().toLowerCase();
      return q
        ? snapshot.threads.filter((t) => t.name.toLowerCase().includes(q))
        : snapshot.threads;
    }, [snapshot.threads, query]);
    const groups = groupThreadsByProject(filteredThreads, (name) =>
      ui.projectForThread(name),
    );

    return (
      <div className="nx-rail-block" data-testid="nexus-rail">
        <SectionHead
          open={channelsOpen}
          onToggle={() => toggle("channels")}
          label="Channels"
          action={
            <>
              <button
                type="button"
                className="nx-rail-icon-btn"
                data-on={searchOpen}
                title="Search channels"
                aria-label="Search channels"
                aria-pressed={searchOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  setSearchOpen((v) => !v);
                  if (searchOpen) setQuery("");
                }}
              >
                <Search className="nx-rail-icon" aria-hidden="true" />
              </button>
              <button
                type="button"
                className="nx-rail-add"
                title="New channel"
                aria-label="New channel"
                onClick={(event) => {
                  event.stopPropagation();
                  setModalOpen(true);
                }}
              >
                +
              </button>
            </>
          }
        />
        <NewChannelModal
          ui={ui}
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          members={members}
        />
        {channelsOpen ? (
          <div className="nx-rail-section-body">
            {searchOpen ? (
              <div className="nx-rail-search">
                <Search className="nx-rail-search-icon" aria-hidden="true" />
                <input
                  autoFocus
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search channels"
                  aria-label="Search channels"
                />
              </div>
            ) : null}
            <div className="nx-rail-scroll">
              {[...groups.entries()].map(([project, threads]) => (
                <div key={project}>
                  <div className="nx-rail-glabel nx-rail-sublabel">
                    {project}
                    <span className="nx-count">{threads.length}</span>
                  </div>
                  {threads.map((thread) => (
                    <button
                      key={thread.name}
                      type="button"
                      className="nx-chan-row"
                      onClick={() => ui.openConversation("thread", thread.name)}
                    >
                      <span className="nx-hash">#</span>
                      <span className="nx-name">{thread.name}</span>
                      <span className="nx-rail-count">
                        {thread.members.length}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
              {groups.size === 0 ? (
                <div className="nx-rail-empty">
                  {query ? "No channels match." : "No channels yet."}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <SectionHead
          open={agentsOpen}
          onToggle={() => toggle("agents")}
          label="Agents"
          action={<span className="nx-count">{members.length}</span>}
        />
        {agentsOpen ? (
          <div className="nx-rail-section-body">
            <div className="nx-rail-scroll">
              {members.map((member) => (
                <div className="nx-sess-row" key={member.agentId}>
                  <button
                    type="button"
                    className="nx-sess-open"
                    title={`${member.name} · ${member.agent} · ${member.sessionId}`}
                    onClick={() => ui.openConversation("session", member.name)}
                  >
                    <HarnessMark kind={member.agent} />
                    <span className="nx-sess-stack">
                      <span className="nx-sess-title">
                        {member.name}{" "}
                        <Presence on={member.presence === "online"} />
                      </span>
                      <span className="nx-sess-sub">
                        {member.agent} · {shortSession(member.sessionId)}
                      </span>
                    </span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  };
}

function SectionHead({
  open,
  onToggle,
  label,
  action,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  action?: ReactNode;
}) {
  return (
    <div className="nx-rail-glabel nx-rail-fold" data-open={open}>
      <button
        type="button"
        className="nx-fold-btn"
        aria-expanded={open}
        onClick={onToggle}
      >
        <ChevronRight className="nx-fold-chevron" aria-hidden="true" />
        <span className="nx-fold-label">{label}</span>
      </button>
      <span className="nx-rail-glabel-actions">{action}</span>
    </div>
  );
}
