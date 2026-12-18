import { UserRound } from "lucide-react";
import { HarnessIcon } from "@/ui/features/references/chips/HarnessIcon";
import "./agents.css";

export { formatHarnessLabel } from "@/ui/features/references/chips/HarnessIcon";

/** Keep the mark and accessible harness name in sync with Lens reference chips. */
export function HarnessMark({
  harness,
  size = 14,
  decorative,
}: {
  harness: string;
  size?: number;
  decorative?: boolean;
}) {
  if (!harness.trim()) return null;
  return (
    <span
      aria-hidden={decorative}
      className="nx-logo nx-harness-glyph"
      style={{ width: size, height: size }}
    >
      {harness === "human" ? (
        <span role="img" aria-label="Human" title="Human">
          <UserRound size={size} aria-hidden="true" />
        </span>
      ) : (
        <HarnessIcon harness={harness} size={size} />
      )}
    </span>
  );
}
