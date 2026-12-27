import type { useMockupOwner } from "./useMockupOwner";

/** Why a page's waiting notes cannot be sent now, in the words shown beside Send. */
export function sendBlocked({ owner, reachable, waiting, unrouted }: {
  owner: Pick<ReturnType<typeof useMockupOwner>, "project" | "standalone" | "delivery" | "ownership">;
  /** This window can hand notes to agents at all. */
  reachable: boolean;
  waiting: number;
  unrouted: number;
}): string | undefined {
  const { project, standalone, delivery, ownership } = owner;
  if (!reachable) return "Agent delivery is unavailable";
  if (!project && !standalone) return "Choose a project to send notes";
  if (!delivery) return "Agent delivery is unavailable";
  if (ownership.saving) return "Saving file owner…";
  if (delivery.loading || ownership.loading) return "Loading recipients…";
  if (waiting && unrouted === waiting) {
    return delivery.unavailableReason ||
      (delivery.targets.length ? "Choose a file owner" : "No agents available for this mock-up.");
  }
  return undefined;
}
