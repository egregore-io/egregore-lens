export const DEFAULT_SCAFFOLD_PROFILE_ID = "default";
export const DEFAULT_OVERSEER_PROFILE_ID = "overseer-default";
export const CREATE_AGENT_PROFILE_ID = "__create_agent_profile__";
export const CREATE_OVERSEER_PROFILE_ID = "__create_overseer_profile__";
export const CREATE_SCAFFOLD_PROFILE_ID = "__create_scaffold_profile__";

export const REASONING_EFFORT_OPTIONS = [
  ["auto", "Auto"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["minimal", "Minimal"],
  ["none", "None"],
] as const;

export const OVERSEER_CONTEXT_MODE_OPTIONS = [
  ["summary", "Summary"],
  ["events", "Events"],
] as const;

export const OVERSEER_MODE_OPTIONS = [
  ["wake", "Wake"],
  ["persistent", "Persistent"],
] as const;

export const OVERSEER_CONCURRENCY_OPTIONS = [
  ["concurrent", "Concurrent"],
  ["sequential", "Sequential"],
] as const;

export const DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am taking a step back before continuing.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;

export const DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE =
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;

export const DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am checking back before continuing.
This is a successive wake.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;

export const DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE = `<introspective-thoughts from="{{session_params.worker.id}}">
{{session_params.worker.message}}

When I introspect, check:
- What am I trying to finish right now?
- Did I miss anything from the current cycle?
- Are there stale files, failed tools, or notifications I need to account for?
- Should I add a note, close context, or continue without intervention?

Tool failure guidance:
If a tool fails, inspect whether the failure is caused by tool misuse, scaffold capacity, stale context, or a genuine runtime failure.
If file-manager capacity is high but no files are open, do not conclude the file manager is broken.

If the build fails after many edits, ask what smallest verification step is missing before opening more files.
</introspective-thoughts>`;
