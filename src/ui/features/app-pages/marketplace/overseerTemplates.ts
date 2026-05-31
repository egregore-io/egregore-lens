import type { OverseerTemplateVariable } from "@/ports";

export function renderOverseerTemplatePreview(template: string): string {
  const previewValues: Record<string, unknown> = {
    trigger_reason: "worker completed 3 tool hops",
    trigger_kind: "initial_tool_hop_evaluation",
    worker_system_prompt: "...",
    worker_scaffolds: "...",
    current_cycle_context:
      "User: build the vector image editor now.\nAssistant: I will scaffold the project and run a build check.",
    worker_id: "worker_canvas_13",
    message: "I think I need to recheck my current plan.",
    concurrency: "concurrent",
    session_params: {
      agent: {
        id: "worker_canvas_13",
        token_budget: 112800,
        provider: "same as profile",
        model: "same as profile",
        reasoning_effort: "auto",
        max_tool_hops: null,
      },
      overseer: {
        kind: "overseer",
        concurrency: "concurrent",
        context_mode: "summary",
        mode: "wake",
      },
      wake: {
        trigger_kind: "initial_tool_hop_evaluation",
        trigger_reason: "worker completed 3 tool hops",
      },
      worker: {
        id: "worker_canvas_13",
        system_prompt: "...",
        scaffolds: "...",
        current_cycle_context:
          "User: build the vector image editor now.\nAssistant: I will scaffold the project and run a build check.",
        message: "I think I need to recheck my current plan.",
      },
    },
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, path) =>
    formatTemplateReplacement(resolveTemplatePath(previewValues, String(path))),
  );
}

export function expandOverseerTemplateVariables(
  variables: OverseerTemplateVariable[],
): OverseerTemplateVariable[] {
  const out: OverseerTemplateVariable[] = [];
  for (const variable of variables) {
    if (variable.key === "session_params" && isPlainObject(variable.value)) {
      flattenTemplateVariableValue(
        variable.value,
        variable.key,
        variable.description,
        out,
      );
    } else {
      out.push(variable);
    }
  }
  return out;
}

export function defaultOverseerTemplateVariables(): OverseerTemplateVariable[] {
  return [
    {
      key: "session_params",
      description: "Hierarchical session/profile/runtime parameters.",
      value: {
        agent: {
          token_budget: 112800,
          provider: "same as profile",
          model: "same as profile",
          reasoning_effort: "auto",
          max_tool_hops: null,
        },
        overseer: {
          concurrency: "concurrent",
          context_mode: "summary",
          mode: "wake",
        },
        wake: {
          trigger_kind: "set per wake",
          trigger_reason: "set per wake",
        },
        worker: {
          id: "current worker id",
          system_prompt: "resolved at wake time",
          scaffolds: "resolved at wake time",
          current_cycle_context: "resolved at wake time",
          message: "set per introspection call",
        },
      },
      source: "agent.state",
      readonly: true,
    },
    {
      key: "trigger_reason",
      description: "Why the auxiliary woke for this cycle.",
      value: "set per wake",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "trigger_kind",
      description: "Machine-readable wake type, e.g. initial_tool_hop_evaluation or periodic_tool_hop_evaluation.",
      value: "set per wake",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_system_prompt",
      description: "The worker system prompt moved into ingress.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_scaffolds",
      description: "Current worker scaffolds moved into ingress.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "current_cycle_context",
      description: "The current worker cycle PACT window.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_id",
      description: "The worker branch/runtime id used by introspection requests.",
      value: "current worker id",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "message",
      description: "The worker-authored introspection request body.",
      value: "set per introspection call",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "concurrency",
      description: "Whether the worker continues concurrently or waits for the auxiliary.",
      value: "concurrent",
      source: "agent.state",
      readonly: true,
    },
  ];
}

export function formatAuxVariableValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function resolveTemplatePath(values: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current && typeof current === "object" && key in current) {
      return (current as Record<string, unknown>)[key];
    }
    return "";
  }, values);
}

function formatTemplateReplacement(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return String(value);
}

function flattenTemplateVariableValue(
  value: Record<string, unknown>,
  path: string,
  description: string,
  out: OverseerTemplateVariable[],
) {
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (isPlainObject(child)) {
      flattenTemplateVariableValue(child, childPath, description, out);
    } else {
      out.push({
        key: childPath,
        description,
        value: child,
        source: "agent.state",
        readonly: true,
      });
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
