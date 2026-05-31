import type { ProfileBundle } from "@/ports";
import { NumberRow, SelectRow } from "../controls";
import { REASONING_EFFORT_OPTIONS } from "./constants";

export function AgentRuntimeSection({
  agentSettings,
  disabled,
  onChange,
}: {
  agentSettings: ProfileBundle["agent_settings"];
  disabled?: boolean;
  onChange: (name: string, value: unknown) => void;
}) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="text-sm font-medium">Agent runtime</h2>
      </div>
      <div className="divide-y">
        <SelectRow
          label="Thinking budget"
          hint="Maps to Egregore reasoning_effort."
          value={String(agentSettings.reasoning_effort ?? "auto")}
          options={REASONING_EFFORT_OPTIONS.map(([value, label]) => ({
            value,
            label,
          }))}
          disabled={disabled}
          onChange={(value) => onChange("reasoning_effort", value)}
        />
        <NumberRow
          label="Max tool hops"
          hint="Provider to tool to provider hops in one user turn."
          value={agentSettings.max_tool_hops}
          disabled={disabled}
          onChange={(value) => onChange("max_tool_hops", value)}
        />
        <NumberRow
          label="Tool retention"
          hint="Past tool calls/results kept in context."
          value={agentSettings.tool_retention}
          disabled={disabled}
          onChange={(value) => onChange("tool_retention", value)}
        />
        <NumberRow
          label="Token budget"
          hint="Internal context pressure budget. Blank uses provider/model metadata."
          value={agentSettings.token_budget}
          disabled={disabled}
          onChange={(value) => onChange("token_budget", value)}
        />
      </div>
    </section>
  );
}
