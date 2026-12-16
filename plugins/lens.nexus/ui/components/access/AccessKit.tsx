// Access flows kit (T-1544): the pieces only Devices, Remote access, Machines,
// pairing and passkey pages use. Generic page parts live in ../kit.
import { useMemo, type HTMLAttributes, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { cn } from "@/lib/utils";
import { buildQrSvgGeometry } from "../../qrSvg";
import { Panel, SegmentedTabs } from "../kit";
import "./access.css";

export type AccessTab = "devices" | "reach" | "machines";

const ACCESS_TABS: readonly { id: AccessTab; label: string }[] = [
  { id: "devices", label: "Devices" },
  { id: "reach", label: "Remote access" },
  { id: "machines", label: "Machines" },
];

/** Devices | Remote access | Machines, under every Access page title. */
export function AccessTabs({
  value,
  onChange,
  reselectable = false,
}: {
  value: AccessTab;
  onChange: (tab: AccessTab) => void;
  /** On a detail page the current tab leads back to its list. */
  reselectable?: boolean;
}) {
  return (
    <SegmentedTabs
      ariaLabel="Access"
      items={ACCESS_TABS}
      value={value}
      onChange={onChange}
      reselectable={reselectable}
    />
  );
}

/** Three marks joined by dotted lines; the middle one is the route. */
export function NodeDiagram({
  nodes,
  live = true,
  label,
}: {
  nodes: readonly [ReactNode, ReactNode, ReactNode];
  /** The middle mark is lit only while the route is up. */
  live?: boolean;
  label?: string;
}) {
  return (
    <div
      className="nx-ax-node"
      data-live={live ? "true" : "false"}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <span>{nodes[0]}</span>
      <i />
      <span>{nodes[1]}</span>
      <i />
      <span>{nodes[2]}</span>
    </div>
  );
}

/** The lead card: eyebrow, headline, note and an action on the left; a diagram or
 * readings on the right. Shared by Access and Manager pages. */
export function AccessLead({
  eyebrow,
  title,
  body,
  action,
  diagram,
  testId,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  eyebrow?: ReactNode;
  title: ReactNode;
  body?: ReactNode;
  action?: ReactNode;
  diagram?: ReactNode;
  testId?: string;
}) {
  return (
    <section {...rest} className={cn("nx-ax-lead", className)} data-testid={testId ?? (rest as Record<string, string>)["data-testid"]}>
      <div className="nx-ax-lead-copy">
        {eyebrow ? <div className="nx-page-eyebrow">{eyebrow}</div> : null}
        <h2>{title}</h2>
        {body ? <p>{body}</p> : null}
        {action ? <div className="nx-ax-line">{action}</div> : null}
      </div>
      {diagram ? <div>{diagram}</div> : null}
    </section>
  );
}

/** The narrow centred step card of pairing, invites and passkeys. */
export function CenteredStepPanel({
  icon,
  title,
  note,
  children,
  footer,
  testId,
  step,
}: {
  icon: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  testId?: string;
  /** Which state of a multi-step flow is showing (data-step). */
  step?: string;
}) {
  return (
    <div className="nx-ax-mid">
      <section className="nx-panel nx-ax-step" data-testid={testId} data-step={step}>
        <div>
          <div className="nx-ax-stamp" aria-hidden="true">
            {icon}
          </div>
          <h1>{title}</h1>
          {note ? <p className="nx-ax-note">{note}</p> : null}
        </div>
        {children}
        {footer ? <div className="nx-ax-foot">{footer}</div> : null}
      </section>
    </div>
  );
}

/** One labelled checkbox or radio with a line of description. */
export function ChoiceLine({
  type,
  name,
  title,
  description,
  checked,
  disabled,
  onChange,
  testId,
}: {
  type: "checkbox" | "radio";
  name?: string;
  title: ReactNode;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  testId?: string;
}) {
  return (
    <label className="nx-ax-choice" data-testid={testId}>
      <div>
        <b>{title}</b>
        {description ? <div className="nx-ax-choice-desc">{description}</div> : null}
      </div>
      <input
        type={type}
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}

/** A quiet inset box: an inline confirm, a result, a revealed code.
 * layout: "row" spreads note and action across the box; "inline" keeps the
 * action right after the note; "stacked" puts the action under the note. */
export function InsetBox({
  children,
  className,
  testId,
  layout = "row",
  ...rest
}: HTMLAttributes<HTMLDivElement> & { testId?: string; layout?: "row" | "inline" | "stacked" }) {
  return (
    <div
      {...rest}
      className={cn("nx-ax-inset", className)}
      data-layout={layout === "row" ? undefined : layout}
      data-testid={testId ?? (rest as Record<string, string>)["data-testid"]}
    >
      {children}
    </div>
  );
}

/** A scannable QR tile for a link. Renders nothing for a value it can't encode. */
export function QrTile({
  value,
  label,
  testId,
}: {
  value: string;
  label: string;
  testId?: string;
}) {
  const geometry = useMemo(() => {
    try {
      return buildQrSvgGeometry(value);
    } catch {
      return null;
    }
  }, [value]);
  if (!geometry) return null;
  return (
    <div className="nx-ax-qr">
      <svg
        viewBox={`0 0 ${geometry.total} ${geometry.total}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label={label}
        data-testid={testId}
        data-qr-value={value}
      >
        <path d={geometry.pathData} fill="currentColor" />
      </svg>
    </div>
  );
}

/** "← Devices": the back button above a detail page title. */
export function BackButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button variant="outline" onClick={onClick}>
      <ArrowLeft size={16} aria-hidden="true" />
      {label}
    </Button>
  );
}

/** A confirm card: icon and question, consequence, Cancel and the action. */
export function ConfirmCard({
  icon,
  title,
  body,
  actions,
  testId,
}: {
  icon: ReactNode;
  title: ReactNode;
  body: ReactNode;
  actions: ReactNode;
  testId?: string;
}) {
  return (
    <Panel className="nx-ax-confirm" data-testid={testId}>
      <div className="nx-ax-line">
        <span className="nx-ax-confirm-icon" aria-hidden="true">
          {icon}
        </span>
        <h2>{title}</h2>
      </div>
      <p>{body}</p>
      <div className="nx-ax-line nx-ax-confirm-actions">{actions}</div>
    </Panel>
  );
}

/** "Two", "three"… for counts in sentences; digits past twelve. */
export function countWord(n: number, capital = false): string {
  const words = [
    "no",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
  ];
  const word = n >= 0 && n < words.length ? words[n]! : String(n);
  return capital ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}
