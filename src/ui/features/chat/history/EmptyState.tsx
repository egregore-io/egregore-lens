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
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center select-none">
      <p className="max-w-[42ch] text-sm leading-6 text-muted-foreground">
        {booting
          ? "Starting the session runtime..."
          : "Start with an instruction."}
      </p>
      {!booting && mounted.length > 0 ? (
        <p className="mt-2 max-w-[42ch] text-xs leading-5 text-muted-foreground/70">
          Mounted on this session: {mounted.join(", ")}.
        </p>
      ) : null}
    </div>
  );
}
