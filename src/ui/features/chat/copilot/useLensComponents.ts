import { useEffect, useState } from "react";
import type { AbstractAgent } from "@ag-ui/client";
import type { ComponentDTO } from "@/runtime/agui/types";
import { LENS_COMPONENT_EVENT } from "@/runtime/agui/types";

// Subscribe to the agent's `lens.component` CUSTOM events and collect the
// ComponentDTOs keyed by component_id (== the assistant message id they belong
// to). The backend emits one at each structured component's message-close
// (Stage 2 DTO seam); the chat renders them through the type registry.
export function useLensComponents(agent: AbstractAgent): Map<string, ComponentDTO> {
  const [components, setComponents] = useState<Map<string, ComponentDTO>>(
    () => new Map(),
  );

  useEffect(() => {
    setComponents(new Map());
    const subscription = agent.subscribe({
      onCustomEvent({ event }) {
        if (event.name !== LENS_COMPONENT_EVENT) return;
        const dto = event.value as ComponentDTO | undefined;
        if (!dto?.pact_id) return;
        setComponents((prev) => {
          const next = new Map(prev);
          next.set(dto.pact_id, dto);
          return next;
        });
      },
    });
    return () => subscription.unsubscribe();
  }, [agent]);

  return components;
}
