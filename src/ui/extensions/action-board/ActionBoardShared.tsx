import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  IconButton,
  Select,
} from "@/ui/design/primitives";
import type { ActionStatus } from "./actionBoardModel";

export function ViewButton({
  active,
  children,
  label,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <IconButton
      type="button"
      title={label}
      aria-label={label}
      variant="ghost"
      size="icon"
      className={cn(
        "flex size-8 items-center justify-center rounded-md border border-border",
        active
          ? "bg-[var(--lens-surface-selected)] text-foreground"
          : "text-muted-foreground hover:bg-[var(--lens-surface-hover-strong)]",
      )}
      onClick={onClick}
    >
      {children}
    </IconButton>
  );
}

export function Field({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <label className="mb-3 block">
      <span className="mb-1.5 block text-xs font-medium text-muted-foreground">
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
        className="h-9 w-full rounded-md border border-input bg-[var(--lens-surface-control)] px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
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
  if (status === "doing") return "bg-sky-400";
  if (status === "review") return "bg-amber-400";
  if (status === "done") return "bg-emerald-400";
  return "bg-muted-foreground";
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
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px]",
        tone === "amber"
          ? "border-amber-400/40 text-amber-300"
          : tone === "blue"
            ? "border-sky-400/40 text-sky-300"
            : tone === "green"
              ? "border-emerald-400/40 text-emerald-300"
              : "border-border text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}
