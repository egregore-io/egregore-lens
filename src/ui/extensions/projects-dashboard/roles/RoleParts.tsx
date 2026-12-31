import { CopySign } from "@/ui/design/motion/CopyWords";
import { useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { BookOpen, Plus, Puzzle, User, X } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { JobRoleIcon, jobRoleColorVar } from "@/ui/design/patterns/badges/jobRoleVisuals";
import type { JobRoleDefinition } from "@/ui/extensions/host";
import type { RoleSkillEntry } from "@/ui/extensions/host";

export type SkillLibrary =
  | { state: "loading" }
  | { state: "ready"; skills: readonly RoleSkillEntry[] }
  | { state: "unavailable"; reason: string };

/** A role's icon on its colour; "none" and "base" are the two non-role marks. */
export function RoleSwatch({ role, kind, large }: { role?: JobRoleDefinition | null; kind?: "none" | "base"; large?: boolean }) {
  const size = large ? 18 : 12;
  if (!role) {
    return (
      <span className="lens-roles-swatch" data-kind={kind ?? "none"} data-size={large ? "lg" : "sm"} aria-hidden="true">
        {kind === "base" ? <BookOpen size={size} /> : <User size={size} />}
      </span>
    );
  }
  return (
    <span
      className="lens-roles-swatch"
      data-size={large ? "lg" : "sm"}
      style={{ "--roles-tone": jobRoleColorVar(role.color) } as CSSProperties}
      aria-hidden="true"
    >
      <JobRoleIcon icon={role.icon} size={size} />
    </span>
  );
}

export function BootLine({ label, line }: { label: string; line: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="lens-roles-boot" aria-label={label}>
      <span className="lens-roles-boot-label">{label}</span>
      <code className="lens-roles-boot-line" data-testid="roles-boot-line">{line}</code>
      <Button
        size="icon-xs"
        variant="quiet"
        aria-label={copied ? "Copied" : "Copy the boot line"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => {
          try {
            void navigator.clipboard?.writeText(line).then(() => setCopied(true), () => undefined);
          } catch {
            // Clipboard unavailable: nothing to do.
          }
        }}
      >
        <CopySign copied={copied} size={12} />
      </Button>
    </div>
  );
}

export function SectionHead({ title, count, children }: { title: string; count?: number; children?: ReactNode }) {
  return (
    <div className="lens-roles-section-head">
      <h2>{title}</h2>
      {count !== undefined ? <span className="lens-roles-count">{count}</span> : null}
      <span className="lens-roles-spacer" />
      {children}
    </div>
  );
}

function SkillPicker({
  library,
  have,
  onAdd,
}: {
  library: SkillLibrary;
  have: readonly string[];
  onAdd: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const left = library.state === "ready" ? library.skills.filter((skill) => !have.includes(skill.name)) : [];
  function addTyped(event: FormEvent) {
    event.preventDefault();
    const name = typed.trim();
    if (!name || have.includes(name)) return;
    onAdd(name);
    setTyped("");
    setOpen(false);
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline"><Plus size={12} aria-hidden="true" /> Add skill</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="lens-roles-pop" aria-label="Preload a skill">
        <div className="lens-roles-pop-title">Preload a skill</div>
        {library.state === "loading" ? (
          <p className="lens-roles-pop-note">Reading this machine's skills…</p>
        ) : library.state === "unavailable" ? (
          <p className="lens-roles-pop-note">{library.reason}</p>
        ) : left.length === 0 ? (
          <p className="lens-roles-pop-note">Every skill in the library is already preloaded.</p>
        ) : (
          <div className="lens-roles-pop-list" role="list">
            {left.map((skill) => (
              <button
                key={skill.name}
                type="button"
                role="listitem"
                className="lens-roles-pop-row"
                onClick={() => {
                  onAdd(skill.name);
                  setOpen(false);
                }}
              >
                <span className="lens-roles-mono">{skill.name}</span>
                <em>{skill.description}</em>
              </button>
            ))}
          </div>
        )}
        <form className="lens-roles-pop-form" onSubmit={addTyped}>
          <input
            className="lens-roles-input"
            aria-label="Skill name"
            placeholder="or type a skill name"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
          <Button size="xs" variant="outline" type="submit" disabled={!typed.trim()}>Add</Button>
        </form>
        <div className="lens-roles-pop-note">From this machine's skill library</div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The skills preloaded in one place: the locked ones (always loaded: the base
 * skill, a role's own file) and the ones that can be removed.
 */
export function SkillSection({
  title,
  locked,
  skills,
  library,
  removeLabel,
  onAdd,
  onRemove,
}: {
  title: string;
  locked: readonly { name: string; description: string; tip: string }[];
  skills: readonly string[];
  library: SkillLibrary;
  removeLabel: string;
  onAdd: (name: string) => void;
  onRemove: (name: string) => void;
}) {
  const describe = (name: string) =>
    library.state === "ready" ? library.skills.find((skill) => skill.name === name)?.description ?? "" : "";
  return (
    <>
      <SectionHead title={title} count={locked.length + skills.length}>
        <SkillPicker library={library} have={[...locked.map((l) => l.name), ...skills]} onAdd={onAdd} />
      </SectionHead>
      <ul className="lens-roles-rows" aria-label={title}>
        {locked.map((skill) => (
          <li key={skill.name} className="lens-roles-row">
            <BookOpen size={13} className="lens-roles-row-icon" aria-hidden="true" />
            <div className="lens-roles-row-mid">
              <span className="lens-roles-row-title lens-roles-mono">{skill.name}</span>
              <span className="lens-roles-row-sub">{skill.description}</span>
            </div>
            <span className="lens-roles-tag" title={skill.tip}>always</span>
          </li>
        ))}
        {skills.map((name) => (
          <li key={name} className="lens-roles-row">
            <Puzzle size={13} className="lens-roles-row-icon" aria-hidden="true" />
            <div className="lens-roles-row-mid">
              <span className="lens-roles-row-title lens-roles-mono">{name}</span>
              {describe(name) ? <span className="lens-roles-row-sub">{describe(name)}</span> : null}
            </div>
            <Button
              size="icon-xs"
              variant="quiet"
              aria-label={`Stop preloading ${name}`}
              title={removeLabel}
              onClick={() => onRemove(name)}
            >
              <X size={12} aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}
