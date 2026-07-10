// The session-brief extension seam (completion-spec Track D): plugins claim
// brief TARGETS (e.g. nexus agent sessions) and supply the lane that renders
// them; unclaimed targets fall through to the kernel egregore filler.
//
// Deviation from the spec sketch (flagged for the gate): registrations carry
// a lane COMPONENT rather than a contract-returning function — real fillers
// are hook-driven (gateway snapshots, live stores), which a plain function
// cannot be. The SessionBriefContract stays the data shape every lane fills.
import type { ComponentType } from "react";

export type SessionBriefTarget = {
  sessionId?: string;
  agentName?: string;
};

export type SessionBriefLaneProps = { target: SessionBriefTarget };
export type SessionBriefLane = ComponentType<SessionBriefLaneProps>;

type Registration = {
  matcher: (target: SessionBriefTarget) => boolean;
  Lane: SessionBriefLane;
};

const registrations: Registration[] = [];

/** Register a brief lane for targets the matcher claims. First registration
 * wins on overlap. Returns the unregister handle (call on deactivate). */
export function provideSessionBrief(
  matcher: Registration["matcher"],
  Lane: SessionBriefLane,
): () => void {
  const entry: Registration = { matcher, Lane };
  registrations.push(entry);
  return () => {
    const index = registrations.indexOf(entry);
    if (index >= 0) registrations.splice(index, 1);
  };
}

/** The lane claiming this target, or null → kernel egregore filler. A
 * matcher that throws is skipped: one broken plugin must not take the ⓘ
 * pane down for every session. */
export function resolveSessionBrief(
  target: SessionBriefTarget,
): SessionBriefLane | null {
  for (const { matcher, Lane } of registrations) {
    try {
      if (matcher(target)) return Lane;
    } catch {
      // Skip broken matchers; the next registration may still claim.
    }
  }
  return null;
}
