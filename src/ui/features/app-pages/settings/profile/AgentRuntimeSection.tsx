import type { ProfileBundle } from "@/ports";
import { NumberRow, SelectRow, ToggleRow } from "../controls";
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
    <section className="lens-settings-section">
      <div className="lens-settings-section-head">
        <h2 className="lens-settings-section-title">Agent runtime</h2>
      </div>
      <div className="lens-settings-divide">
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
        <NumberRow
          label="Max tool executions"
          hint="Total tool executions allowed in one user turn. Blank = unlimited."
          value={agentSettings.max_tool_executions}
          disabled={disabled}
          onChange={(value) => onChange("max_tool_executions", value)}
        />
        <NumberRow
          label="API call delay"
          hint="Seconds to wait between provider calls. Blank = no throttle."
          value={agentSettings.api_call_delay}
          float
          disabled={disabled}
          onChange={(value) => onChange("api_call_delay", value)}
        />
        <ToggleRow
          label="Tool wait escalation"
          hint="When a tool result wait times out, raise a control request (wait, background, kill) instead of silently deferring."
          checked={Boolean(agentSettings.tool_wait_escalation)}
          disabled={disabled}
          onChange={(value) => onChange("tool_wait_escalation", value)}
        />
      </div>
    </section>
  );
}
