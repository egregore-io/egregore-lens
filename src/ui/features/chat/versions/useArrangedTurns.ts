// The turns as the chosen version arranges them.
import { useState } from "react";
import type { CodexTurn } from "../history/types";
import type { ChatVersion } from "./chatVersion";
import { createArranger } from "./turns";

export function useArrangedTurns({ turns, version, inFlight }: {
  turns: CodexTurn[];
  version: ChatVersion;
  inFlight: boolean;
}): CodexTurn[] {
  const [arrange] = useState(createArranger);
  return version === "today" ? turns : arrange(turns, { folded: version === "sleek", inFlight });
}
