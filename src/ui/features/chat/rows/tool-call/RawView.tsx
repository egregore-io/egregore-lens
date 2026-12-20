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
  const requestText = paramsAsString(requestPayload);
  return (
    <>
      {chip.detailsOmitted && rawResponse === null && (
        <Section label="details">
          <CodeBlock>
            Full tool arguments and output are not stored in local cache and load on demand from saved transcript history.
          </CodeBlock>
        </Section>
      )}
      <Section label="request">
        <CodeBlock>{requestText || "{}"}</CodeBlock>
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
    <div className="u-stack u-gap-1">
      <span className="lens-tool-section-label">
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
  return (
    <pre className="lens-raw-code" data-tone={tone}>
      <code>{children}</code>
    </pre>
  );
}
