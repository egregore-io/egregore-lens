import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Select } from "@/ui/design/primitives";
import type { ActionStatus } from "./actionBoardModel";

export function Field({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <label className="lens-board-field-wrap">
      <span className="lens-board-field-label">
        {label}
      </span>
      {children}
    </label>
  );
}

export function SelectField<T extends string>({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: T) => void;
  options: Record<T, string>;
  value: T;
}) {
  return (
    <Field label={label}>
      <Select
        className="lens-board-control"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {Object.entries(options).map(([optionValue, labelText]) => (
          <option key={optionValue} value={optionValue}>
            {labelText as string}
          </option>
        ))}
      </Select>
    </Field>
  );
}

export function statusTone(
  status: ActionStatus,
): "default" | "amber" | "blue" | "green" {
  if (status === "doing") return "blue";
  if (status === "review") return "amber";
  if (status === "done") return "green";
  return "default";
}

export function statusDotClass(status: ActionStatus) {
  return cn(
    "lens-board-status-dot",
    status === "doing"
      ? "lens-board-status-dot--doing"
      : status === "review"
        ? "lens-board-status-dot--review"
        : status === "done"
          ? "lens-board-status-dot--done"
          : "lens-board-status-dot--todo",
  );
}

export function Pill({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "amber" | "blue" | "green";
}) {
  return (
    <span
      className="lens-board-pill"
      data-tone={tone}
    >
      {children}
    </span>
  );
}
