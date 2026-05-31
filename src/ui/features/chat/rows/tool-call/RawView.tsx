import type { ReactNode } from "react";
import type { ToolCallChip } from "@/lib/types";
import {
  paramsAsString,
  rawRequestPayload,
} from "./values";

export function RawView({
  chip,
  rawResponse,
  error,
}: {
  chip: ToolCallChip;
  rawResponse: string | null;
  error?: string;
}) {
  const requestPayload = rawRequestPayload(chip);
  return (
    <>
      <Section label="request">
        <CodeBlock>{paramsAsString(requestPayload) || "{}"}</CodeBlock>
      </Section>
      {error && (
        <Section label="error">
          <CodeBlock tone="destructive">{error}</CodeBlock>
        </Section>
      )}
      {rawResponse !== null && (
        <Section label="response">
          <CodeBlock>{rawResponse}</CodeBlock>
        </Section>
      )}
    </>
  );
}

export function Section({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[10px] text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

export function CodeBlock({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: "destructive";
}) {
  const colorCls =
    tone === "destructive"
      ? "border border-destructive/40 bg-destructive/10 text-destructive"
      : "border border-border/30 bg-background/35 text-foreground/80";
  return (
    <pre
      className={`lens-raw-code m-0 max-h-64 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-[11px] leading-snug ${colorCls}`}
    >
      <code>{children}</code>
    </pre>
  );
}
