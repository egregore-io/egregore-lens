import { useSessionRuntimeOptional } from "@/stores/session/sessions/runtime/sessionRuntimeContext";
import { visibleScaffoldNames } from "../scaffoldNames";

// The empty state projects what is ACTUALLY mounted on this session
// (runtime snapshot first, profile as the pre-boot fallback) instead of
// asserting a static list that may be wrong. Contract-rendered chats with no
// session store (nexus threads, simulator) degrade to the generic copy —
// nothing is "mounted" on a conversation that is not session-backed.
export function EmptyState({ booting }: { booting: boolean }) {
  const session = useSessionRuntimeOptional();
  const scaffoldTypes =
    session?.snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    session?.activeProfile?.bundle.scaffolds ??
    [];
  const mounted = visibleScaffoldNames(scaffoldTypes);

  return (
    <div className="lens-history-empty u-stack u-flex-1">
      <p className="lens-history-empty-lead">
        {booting
          ? "Starting the session runtime..."
          : "Start with an instruction."}
      </p>
      {!booting && mounted.length > 0 ? (
        <p className="lens-history-empty-sub">
          Mounted on this session: {mounted.join(", ")}.
        </p>
      ) : null}
    </div>
  );
}
