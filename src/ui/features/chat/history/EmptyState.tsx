import { useChatPort } from "@/stores/session/sessions";
import { visibleScaffoldNames } from "../scaffoldNames";

// The empty state projects what is ACTUALLY mounted on this session
// (runtime snapshot first, profile as the pre-boot fallback) instead of
// asserting a static list that may be wrong.
export function EmptyState({ booting }: { booting: boolean }) {
  const { activeProfile, snapshot } = useChatPort();
  const scaffoldTypes =
    snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    activeProfile?.bundle.scaffolds ??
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
