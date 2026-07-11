import { useEffect, useState, useSyncExternalStore } from "react";
import type {
  ProjectIntegrationBinding,
  ProjectIntegrationRenderProps,
} from "./plugin-api";
import type { NexusMember, NexusThread } from "./model";
import type { NexusSnapshot } from "./store";

export type ProjectThreadMessage = {
  key: string;
  author: string;
  body: string;
  when: number;
};

export type ProjectNexusUi = {
  store: {
    getSnapshot(): NexusSnapshot;
    subscribe(listener: () => void): () => void;
    refresh(): Promise<void>;
  };
  projectForThread(name: string): string | null;
  conversationRows(
    mode: "thread",
    target: string,
  ): Promise<readonly ProjectThreadMessage[]>;
};

export function projectThreads(
  threads: readonly NexusThread[],
  projectId: string,
  resolveProject: (name: string) => string | null,
): NexusThread[] {
  return threads
    .filter((thread) => resolveProject(thread.name) === projectId)
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

export function dedupeProjectThreadMessages<T extends { key: string }>(
  rows: readonly T[],
): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
}

export function createProjectNexusIntegrationBinding(
  ui: ProjectNexusUi,
): ProjectIntegrationBinding {
  return {
    Render: (props) => <ProjectNexusIntegrationView {...props} ui={ui} />,
    open: ({ projectId, selectedId }) => ({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: {
        mode: "thread",
        ...(selectedId ? { target: selectedId } : {}),
        projectId,
      },
    }),
    sessionProvenance: (sessionIds) =>
      nexusSessionProvenance(ui.store.getSnapshot().members, sessionIds),
  };
}

export function ProjectNexusIntegrationView({
  ui,
  mode,
  projectId,
  selectedId,
  onSelect,
}: ProjectIntegrationRenderProps & { ui: ProjectNexusUi }) {
  const snapshot = useSyncExternalStore(
    ui.store.subscribe,
    ui.store.getSnapshot,
    ui.store.getSnapshot,
  );
  const threads = projectThreads(snapshot.threads, projectId, (name) =>
    ui.projectForThread(name),
  );
  const selected =
    threads.find((thread) => thread.name === selectedId)?.name ??
    threads[0]?.name ??
    null;
  const [messages, setMessages] = useState<readonly ProjectThreadMessage[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!snapshot.status && !snapshot.loading) void ui.store.refresh();
  }, [snapshot.loading, snapshot.status, ui]);

  useEffect(() => {
    if (mode !== "expanded" || !selected) {
      setMessages([]);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoadError(null);
    void ui.conversationRows("thread", selected).then(
      (rows) => {
        if (!cancelled) setMessages(dedupeProjectThreadMessages(rows));
      },
      (error) => {
        if (!cancelled) setLoadError(String(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mode, selected, ui]);

  if (threads.length === 0) {
    return (
      <div className="nx-project-empty">
        No Nexus threads are linked to this project.
      </div>
    );
  }

  return (
    <div className="nx-project-threads" data-mode={mode}>
      <div className="nx-project-thread-list">
        {threads.map((thread) => (
          <button
            key={thread.name}
            type="button"
            aria-pressed={selected === thread.name}
            onClick={() => onSelect(thread.name)}
          >
            <span>{thread.name}</span>
            <span>{thread.members.length}</span>
          </button>
        ))}
      </div>
      {mode === "expanded" && selected && (
        <div className="nx-project-thread-conversation" aria-label={selected}>
          {loadError && <div role="alert">{loadError}</div>}
          {messages.map((message) => (
            <article key={message.key}>
              <header>{message.author}</header>
              <p>{message.body}</p>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

function nexusSessionProvenance(
  members: readonly NexusMember[],
  sessionIds: readonly string[],
): ReadonlySet<string> {
  const requested = new Set(sessionIds);
  return new Set(
    members
      .map((member) => member.sessionId)
      .filter((sessionId) => requested.has(sessionId)),
  );
}
