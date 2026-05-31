import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Bot, Check, Eye, Loader2, Shield, Sparkles, X } from "lucide-react";
import {
  onOverseerEvent,
  resolveStepSimulatorChoice,
  setStepSimulatorRuntimeMode,
  type OverseerEvent,
} from "@/lib/ipc";
import { useStepSimulatorMode } from "@/stores/sessions/stepSimulatorMode";
import { cn } from "@/lib/utils";
import { useLayoutMax } from "@/shell/LayoutMaxContext";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

type StepChoice = "simulation" | "sandbox";

interface VisibleStep {
  id: string;
  triggerId: string | null;
  phase: string;
  kind: string;
  reason: string | null;
  eventIds: string[];
  taskId: string | null;
  startedAt: number;
  durationMs: number | null;
  error: string | null;
  result: Record<string, unknown> | null;
}

export function StepSimulatorChatBar() {
  const [enabled, setEnabled] = useStepSimulatorMode();
  const { sessionId } = useWorkspace();
  const { sideOpen, toggleSide } = useLayoutMax();
  const [step, setStep] = useState<VisibleStep | null>(null);
  const [choice, setChoice] = useState<StepChoice | null>(null);

  useEffect(() => {
    if (!enabled) {
      setStep(null);
      setChoice(null);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    void setStepSimulatorRuntimeMode(true, sessionId).catch(() => {});
  }, [enabled, sessionId]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onOverseerEvent((event) => {
      if (!enabled) return;
      if (event.session_id && sessionId && event.session_id !== sessionId) return;
      setStep((current) => mergeStepEvent(current, event));
      if (event.phase === "start") setChoice(null);
    }).then((dispose) => {
      unlisten = dispose;
    });
    return () => unlisten?.();
  }, [enabled, sessionId]);

  const summary = useMemo(() => {
    if (!enabled) return null;
    if (!step) return "Step simulator is listening for auxiliary triggers.";
    if (step.phase === "start") {
      return `${labelForKind(step.kind)} triggered. Choose how Lens should continue.`;
    }
    if (step.phase === "error") return `${labelForKind(step.kind)} errored.`;
    if (step.phase === "skip") return `${labelForKind(step.kind)} skipped.`;
    return `${labelForKind(step.kind)} completed.`;
  }, [enabled, step]);

  if (!enabled) return null;

  const openContextExplorer = () => {
    if (!sideOpen) toggleSide();
    const activate = () => {
      window.dispatchEvent(
        new CustomEvent("lens:activate-surface", {
          detail: { surfaceId: "context_explorer", reveal: true },
        }),
      );
    };
    activate();
    window.requestAnimationFrame(activate);
  };

  const choose = (nextChoice: StepChoice) => {
    setChoice(nextChoice);
    if (!step?.triggerId) return;
    void resolveStepSimulatorChoice(step.triggerId, nextChoice).catch(() => {
      setChoice(null);
    });
  };

  const disable = () => {
    setEnabled(false);
    void setStepSimulatorRuntimeMode(false, sessionId).catch(() => {});
  };

  return (
    <div className="relative z-10 mx-auto -mb-2 w-[calc(100%-2.75rem)] max-w-[42rem] rounded-t-[18px] border border-b-0 border-border/70 bg-card/90 px-3 py-2 text-xs shadow-[0_-18px_38px_-24px_rgba(0,0,0,0.9)] ring-1 ring-black/25 backdrop-blur-xl">
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-foreground">
          {step?.phase === "start" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Bot className="size-3.5" />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-medium text-foreground">Step simulator</span>
            {step ? (
              <span className="truncate text-muted-foreground">
                {step.reason ?? step.kind}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate text-muted-foreground">{summary}</div>

          {step ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <ChoiceButton
                active={choice === "simulation"}
                icon={<Sparkles className="size-3.5" />}
                onClick={() => choose("simulation")}
              >
                Simulation
              </ChoiceButton>
              <ChoiceButton
                active={choice === "sandbox"}
                icon={<Shield className="size-3.5" />}
                onClick={() => choose("sandbox")}
              >
                Sandbox
              </ChoiceButton>
              <button
                type="button"
                onClick={openContextExplorer}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                title="Inspect this step in Context Explorer"
              >
                <Eye className="size-3.5" />
                Context
              </button>
              {choice ? (
                <span className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-muted-foreground">
                  <Check className="size-3.5" />
                  {choice === "sandbox" ? "Live auxiliary calls" : "Inspect-only path"}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          title="Disable step simulator"
          aria-label="Disable step simulator"
          onClick={disable}
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

function ChoiceButton({
  active,
  children,
  icon,
  onClick,
}: {
  active: boolean;
  children: string;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-md border px-2 hover:bg-accent hover:text-foreground",
        active
          ? "border-ring bg-secondary text-foreground"
          : "border-border text-muted-foreground",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function mergeStepEvent(current: VisibleStep | null, event: OverseerEvent): VisibleStep {
  const id = current && current.taskId === event.task_id ? current.id : stepId(event);
  const base: VisibleStep =
    current && current.id === id
      ? current
      : {
          id,
          triggerId: event.trigger_id ?? null,
          phase: event.phase,
          kind: event.kind ?? "auxiliary",
          reason: event.reason ?? null,
          eventIds: event.event_ids ?? [],
          taskId: event.task_id ?? null,
          startedAt: event.timestamp_ms ?? Date.now(),
          durationMs: null,
          error: null,
          result: null,
        };
  return {
    ...base,
    phase: event.phase || base.phase,
    kind: event.kind ?? base.kind,
    triggerId: event.trigger_id ?? base.triggerId,
    reason: event.reason ?? base.reason,
    eventIds: event.event_ids ?? base.eventIds,
    taskId: event.task_id ?? base.taskId,
    durationMs: event.duration_ms ?? base.durationMs,
    error: event.error ?? base.error,
    result: event.result ?? base.result,
  };
}

function stepId(event: OverseerEvent): string {
  if (event.trigger_id) return event.trigger_id;
  return [
    event.session_id ?? "session",
    event.task_id ?? "task",
    event.kind ?? "auxiliary",
    event.timestamp_ms ?? Date.now(),
  ].join(":");
}

function labelForKind(kind: string): string {
  if (!kind) return "Auxiliary";
  return kind
    .split(/[_:-]+/g)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}
