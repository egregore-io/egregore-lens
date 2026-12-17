// T-1773: the inspector (edit-element-v1). Desktop: docked on the right in the Notes panel's place
// (option 1). Phone: a bottom sheet behind section chips, with 44 px targets. Every field makes one
// change in the change set; nothing here writes a file.
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Copy,
  Link2,
  MessageSquare,
  Minus,
  MousePointer2,
  Plus,
  Trash2,
  Undo2,
  Unlink2,
  X,
} from "lucide-react";
import {
  arrangeChange,
  changedSections,
  FIXED,
  LENS_SWATCHES,
  px,
  pxWords,
  sidesWords,
  SPACING_STEPS,
  stepFrom,
  styleChange,
  swatchName,
  swatchValue,
  textChange,
  type ChangeContext,
  type EditDraft,
  type EditOp,
  type EditSection,
  type ElementInfo,
  type StyleMap,
  type Swatch,
} from "./elementEditModel";
import "./elementEdit.css";

export const SECTION_LABELS: Record<EditSection, string> = {
  text: "Text", size: "Size", colour: "Colour", spacing: "Spacing", arrange: "Arrange",
};
const FALLBACK_SIZES = [12, 13, 14, 15, 16, 18, 20, 24];

export type InspectorProps = {
  info: ElementInfo;
  draft: EditDraft;
  ctx: ChangeContext;
  /** Lens's status and accent tokens, resolved to their values now. */
  lens: Swatch[];
  onChange: (op: EditOp) => void;
  onRevertSection: (section: EditSection) => void;
  onSelect: (selector: string) => void;
  /** Phone: only this section. */
  only?: EditSection;
};

function Stepper(props: { label: string; value: string; changed?: boolean; onStep: (delta: 1 | -1) => void; onFocus?: () => void; big?: boolean }) {
  return (
    <div className={`ee-step${props.changed ? " is-changed" : ""}${props.big ? " is-big" : ""}`} role="group" aria-label={props.label} onFocus={props.onFocus}>
      <button type="button" className="ee-b" aria-label={`Less ${props.label.toLowerCase()}`} onClick={() => props.onStep(-1)}><Minus aria-hidden /></button>
      <span aria-live="polite">{props.value}</span>
      <button type="button" className="ee-b" aria-label={`More ${props.label.toLowerCase()}`} onClick={() => props.onStep(1)}><Plus aria-hidden /></button>
    </div>
  );
}

function Seg<T extends string>(props: { label: string; options: readonly T[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="ee-seg" role="group" aria-label={props.label}>
      {props.options.map((option) => (
        <button key={option} type="button" className={`ee-b${props.value === option ? " is-on" : ""}`} aria-pressed={props.value === option}
          onClick={() => props.value !== option && props.onChange(option)}>{option[0]!.toUpperCase() + option.slice(1)}</button>
      ))}
    </div>
  );
}

function Head(props: { title: string; changed: boolean; onRevert: () => void; extra?: ReactNode }) {
  return (
    <div className="ee-ih">
      <span>{props.title}</span>
      {props.extra}
      {props.changed ? (
        <span className="ee-chgd">Changed
          <button type="button" className="ee-b" aria-label={`Revert ${props.title.toLowerCase()}`} title="Revert" onClick={props.onRevert}><Undo2 aria-hidden /></button>
        </span>
      ) : null}
    </div>
  );
}

function Swatches(props: { label: string; list: Swatch[]; on: string | null; was?: string | null; onPick: (swatch: Swatch) => void }) {
  if (!props.list.length) return null;
  return (
    <div className="ee-swg">
      <span className="ee-gl">{props.label}</span>
      <div className="ee-sw">
        {props.list.map((swatch) => (
          <button key={`${swatch.token ?? ""}${swatch.value}`} type="button" title={`${swatchName(swatch)}${swatch.token ? ` · ${swatch.token}` : ""}`}
            aria-label={swatchName(swatch)} aria-pressed={props.on === swatch.value}
            className={`ee-swatch${props.on === swatch.value ? " is-on" : ""}${props.was === swatch.value ? " is-was" : ""}`}
            style={{ background: swatch.value }} onClick={() => props.onPick(swatch)} />
        ))}
      </div>
    </div>
  );
}

/** The inspector's sections for one element. */
export function InspectorSections(props: InspectorProps) {
  const { info, draft, ctx, onChange } = props;
  const changed = changedSections(draft, info.selector);
  const show = (section: EditSection) => !props.only || props.only === section;
  const [text, setText] = useState(info.text ?? "");
  const typing = useRef(false);
  useEffect(() => {
    if (!typing.current) setText(info.text ?? "");
  }, [info.selector, info.text]);
  const [spaceField, setSpaceField] = useState<"padding" | "margin" | "gap">("padding");
  const [linked, setLinked] = useState({ padding: true, margin: true });
  const [colourTarget, setColourTarget] = useState<"color" | "fill">(info.text !== null ? "color" : "fill");
  useEffect(() => setColourTarget(info.text !== null ? "color" : "fill"), [info.selector]); // eslint-disable-line react-hooks/exhaustive-deps

  const style = (prop: string, set: StyleMap, before: StyleMap, labels: { before: string; after: string }, section: EditSection) =>
    onChange(styleChange(info, prop, set, before, labels, ctx, section));

  // Size.
  const sizes = info.palette.sizes.length >= 2 ? info.palette.sizes : FALLBACK_SIZES;
  const setFont = (value: number) => {
    if (value === info.fontSize) return;
    style("font-size", { "font-size": px(value) }, { "font-size": px(info.fontSize) }, { before: `${pxWords(info.fontSize)}`, after: `${value} px` }, "size");
  };
  const setDim = (prop: "width" | "height", mode: "auto" | "fill" | typeof FIXED) => {
    const now = info[prop];
    const value = mode === "auto" ? "auto" : mode === "fill" ? "100%" : px(now.px);
    style(prop, { [prop]: value }, { [prop]: now.mode === FIXED ? px(now.px) : now.mode === "fill" ? "100%" : "auto" },
      { before: now.mode === FIXED ? `${now.px} px` : now.mode, after: mode === FIXED ? `${now.px} px` : mode }, "size");
  };

  // Spacing.
  const sides = (prop: "padding" | "margin", values: number[]): StyleMap => ({
    [`${prop}-top`]: px(values[0]!), [`${prop}-right`]: px(values[1]!), [`${prop}-bottom`]: px(values[2]!), [`${prop}-left`]: px(values[3]!),
  });
  const setSides = (prop: "padding" | "margin", next: number[]) => {
    const now = info[prop];
    if (next.every((v, i) => v === now[i])) return;
    style(prop, sides(prop, next), sides(prop, now), { before: `${sidesWords(now)} px`, after: `${sidesWords(next)} px` }, "spacing");
  };
  const stepSides = (prop: "padding" | "margin", delta: 1 | -1, axis?: "v" | "h") => {
    const [t, r, b, l] = info[prop];
    if (!axis) {
      const next = stepFrom(delta > 0 ? Math.max(t, r, b, l) : Math.min(t, r, b, l), delta);
      setSides(prop, [next, next, next, next]);
      return;
    }
    if (axis === "v") {
      const v = stepFrom(t, delta);
      setSides(prop, [v, r, v, l]);
    } else {
      const h = stepFrom(r, delta);
      setSides(prop, [t, h, b, h]);
    }
  };
  const setGap = (value: number) => {
    if (info.gap === null || value === info.gap) return;
    style("gap", { gap: px(value) }, { gap: px(info.gap) }, { before: `${pxWords(info.gap)}`, after: `${value} px` }, "spacing");
  };
  const stepChip = (value: number) => {
    if (spaceField === "gap") setGap(value);
    else setSides(spaceField, [value, value, value, value]);
  };

  // Colour.
  const pickColour = (swatch: Swatch, target: "color" | "fill", lens: boolean) => {
    const prop = target === "fill" ? "background-color" : "color";
    const now = info[target];
    if (now.value === swatch.value && now.token === swatch.token) return;
    const was: Swatch = { name: now.token ?? now.value, value: now.value, token: now.token };
    style(prop, { [prop]: swatchValue(swatch, lens) }, { [prop]: now.token ? `var(${now.token})` : now.value },
      { before: swatchName(was), after: swatchName(swatch) }, "colour");
  };
  const wasOf = (prop: string) => {
    const first = draft.ops.find((op) => op.selector === info.selector && op.kind === "style" && op.set && prop in op.set);
    const before = first && typeof first.before === "object" && first.before ? first.before[prop] : null;
    const m = before ? /^var\((--[\w-]+)\)$/.exec(before) : null;
    if (!m) return before;
    return [...info.palette.fills, ...info.palette.texts].find((s) => s.token === m[1])?.value ?? null;
  };

  const sectionText = info.text !== null ? (
    <section className="ee-isec" aria-label="Text">
      <Head title="Text" changed={changed.has("text")} onRevert={() => props.onRevertSection("text")} />
      <input className="ee-input" aria-label="Text" value={text}
        onFocus={() => { typing.current = true; }}
        onBlur={() => { typing.current = false; }}
        onChange={(event) => {
          setText(event.target.value);
          onChange(textChange(info, event.target.value, ctx));
        }} />
      <p className="ee-isub">Plain text.{info.icons ? ` The ${info.icons === 1 ? "icon" : "icons"} inside ${info.icons === 1 ? "stays" : "stay"}.` : ""}</p>
    </section>
  ) : (
    <section className="ee-isec" aria-label="Contents">
      <Head title="Contents" changed={false} onRevert={() => undefined} />
      <p className="ee-isub">
        {info.childCount ? `A group of ${info.childCount} item${info.childCount === 1 ? "" : "s"}${info.children.length ? `: ${info.children.join(", ")}` : ""}. Select one to edit its text.` : "No text of its own."}
      </p>
    </section>
  );

  return (
    <>
      {show("text") ? sectionText : null}
      {show("size") ? (
        <section className="ee-isec" aria-label="Size">
          <Head title="Size" changed={changed.has("size")} onRevert={() => props.onRevertSection("size")} />
          {info.text !== null ? (
            <>
              <div className="ee-frow">
                <label>Font size</label>
                <Stepper label="Font size" value={`${pxWords(info.fontSize)} px`} big={Boolean(props.only)}
                  onStep={(delta) => setFont(stepFrom(info.fontSize, delta, sizes))} />
                <span className="ee-val">page scale</span>
              </div>
              <div className="ee-chips"><small>Page sizes</small>
                {sizes.map((size) => (
                  <button key={size} type="button" className={`ee-b${Math.round(info.fontSize) === size ? " is-on" : ""}`} onClick={() => setFont(size)}>{size}</button>
                ))}
              </div>
            </>
          ) : null}
          <div className="ee-frow"><label>Width</label>
            <Seg label="Width" options={["auto", "fill", FIXED] as const} value={info.width.mode} onChange={(mode) => setDim("width", mode)} />
            <span className="ee-val">{info.size[0]} px</span></div>
          <div className="ee-frow"><label>Height</label>
            <Seg label="Height" options={["auto", FIXED] as const} value={info.height.mode === "fill" ? "auto" : info.height.mode} onChange={(mode) => setDim("height", mode)} />
            <span className="ee-val">{info.size[1]} px</span></div>
        </section>
      ) : null}
      {show("colour") ? (
        <section className="ee-isec" aria-label="Colour">
          <Head title="Colour" changed={changed.has("colour")} onRevert={() => props.onRevertSection("colour")} />
          {info.text !== null ? (
            <div className="ee-frow"><label>Text</label>
              <button type="button" className={`ee-cur${colourTarget === "color" ? " is-target" : ""}`} aria-pressed={colourTarget === "color"} onClick={() => setColourTarget("color")}>
                <i style={{ background: info.color.value }} /><span>{swatchName({ name: "", ...info.color })}</span>
              </button></div>
          ) : null}
          <div className="ee-frow"><label>Fill</label>
            <button type="button" className={`ee-cur${colourTarget === "fill" ? " is-target" : ""}`} aria-pressed={colourTarget === "fill"} onClick={() => setColourTarget("fill")}>
              <i style={{ background: info.fill.value }} /><span>{swatchName({ name: "", ...info.fill })}</span>
            </button></div>
          <Swatches label="Fills on this page" list={info.palette.fills} on={info.fill.value} was={wasOf("background-color")}
            onPick={(swatch) => pickColour(swatch, "fill", false)} />
          <Swatches label="Text colours" list={info.palette.texts} on={info.color.value} was={wasOf("color")}
            onPick={(swatch) => pickColour(swatch, info.text !== null ? "color" : "fill", false)} />
          <Swatches label="Status and accent (Lens)" list={props.lens} on={null} onPick={(swatch) => pickColour(swatch, colourTarget, true)} />
          <p className="ee-isub">Only the page's own colours and Lens tokens.</p>
        </section>
      ) : null}
      {show("spacing") ? (
        <section className="ee-isec" aria-label="Spacing">
          <Head title="Spacing" changed={changed.has("spacing")} onRevert={() => props.onRevertSection("spacing")} />
          {props.only ? null : (
            <div className="ee-bm" aria-hidden>
              <span className="ee-k">Margin</span>
              <span className="ee-t">{pxWords(info.margin[0])}</span><span className="ee-r">{pxWords(info.margin[1])}</span>
              <span className="ee-bt">{pxWords(info.margin[2])}</span><span className="ee-l">{pxWords(info.margin[3])}</span>
              <div className="ee-pad">
                <span className="ee-k">Padding</span>
                <span className="ee-t">{pxWords(info.padding[0])}</span><span className="ee-r">{pxWords(info.padding[1])}</span>
                <span className="ee-bt">{pxWords(info.padding[2])}</span><span className="ee-l">{pxWords(info.padding[3])}</span>
                <div className="ee-core">{info.size[0]} × {info.size[1]}</div>
              </div>
            </div>
          )}
          {(["padding", "margin"] as const).map((prop) => (
            <div key={prop} className="ee-frow">
              <label>{prop === "padding" ? "Padding" : "Margin"}</label>
              {linked[prop] ? (
                <Stepper label={prop === "padding" ? "Padding" : "Margin"} value={sidesWords(info[prop])} big={Boolean(props.only)}
                  onFocus={() => setSpaceField(prop)} onStep={(delta) => { setSpaceField(prop); stepSides(prop, delta); }} />
              ) : (
                <div className="ee-pair">
                  <Stepper label={`${prop} top and bottom`} value={`↕ ${pxWords(info[prop][0])}`} onStep={(delta) => { setSpaceField(prop); stepSides(prop, delta, "v"); }} />
                  <Stepper label={`${prop} left and right`} value={`↔ ${pxWords(info[prop][1])}`} onStep={(delta) => { setSpaceField(prop); stepSides(prop, delta, "h"); }} />
                </div>
              )}
              <button type="button" className="ee-b ee-ic" aria-pressed={linked[prop]} title={linked[prop] ? "Sides linked" : "Sides apart"}
                aria-label={linked[prop] ? `Unlink ${prop} sides` : `Link ${prop} sides`}
                onClick={() => setLinked((l) => ({ ...l, [prop]: !l[prop] }))}>{linked[prop] ? <Link2 aria-hidden /> : <Unlink2 aria-hidden />}</button>
            </div>
          ))}
          {info.gap !== null ? (
            <div className="ee-frow"><label>Between</label>
              <Stepper label="Space between items" value={`${pxWords(info.gap)} px`} big={Boolean(props.only)}
                changed={draft.ops.some((op) => op.selector === info.selector && op.merge === "style:gap")}
                onFocus={() => setSpaceField("gap")} onStep={(delta) => { setSpaceField("gap"); setGap(stepFrom(info.gap!, delta)); }} />
              <span className="ee-val">{(() => {
                const first = draft.ops.find((op) => op.selector === info.selector && op.merge === "style:gap");
                const before = first && typeof first.before === "object" && first.before ? first.before.gap : null;
                return before ? `was ${pxWords(parseFloat(before))}` : "";
              })()}</span></div>
          ) : null}
          <div className="ee-chips"><small>Steps</small>
            {SPACING_STEPS.map((step) => {
              const current = spaceField === "gap" ? info.gap : Math.max(...info[spaceField]) === Math.min(...info[spaceField]) ? info[spaceField][0] : null;
              return (
                <button key={step} type="button" className={`ee-b${current === step ? " is-on" : ""}`}
                  aria-label={`${spaceField === "gap" ? "Space between" : spaceField[0]!.toUpperCase() + spaceField.slice(1)} ${step} px`} onClick={() => stepChip(step)}>{step}</button>
              );
            })}
          </div>
        </section>
      ) : null}
      {show("arrange") ? (
        <section className="ee-isec" aria-label="Arrange">
          <Head title="Arrange" changed={changed.has("arrange")} onRevert={() => props.onRevertSection("arrange")}
            extra={<span className="ee-ihx">{info.index + 1} of {info.siblings} in {info.parentName}</span>} />
          <div className="ee-grid2">
            <button type="button" className="ee-b ee-btn" disabled={info.index <= 0} onClick={() => onChange(arrangeChange(info, "move", ctx, -1))}><ArrowUp aria-hidden />Move up</button>
            <button type="button" className="ee-b ee-btn" disabled={info.index >= info.siblings - 1} onClick={() => onChange(arrangeChange(info, "move", ctx, 1))}><ArrowDown aria-hidden />Move down</button>
            <button type="button" className="ee-b ee-btn" onClick={() => onChange(arrangeChange(info, "duplicate", ctx))}><Copy aria-hidden />Duplicate</button>
            <button type="button" className="ee-b ee-btn is-danger" onClick={() => onChange(arrangeChange(info, "remove", ctx))}><Trash2 aria-hidden />Remove</button>
          </div>
        </section>
      ) : null}
    </>
  );
}

/** The element's name, size and clickable path, with Parent and First child. */
export function ElementHead(props: { info: ElementInfo; onSelect: (selector: string) => void; compact?: boolean }) {
  const { info } = props;
  return (
    <>
      <div className="ee-elname"><span className="ee-tagk">{info.tag}</span><b className="ee-clip">{info.name}</b><small>{info.size[0]} × {info.size[1]}</small></div>
      {props.compact ? null : (
        <>
          <nav className="ee-crumbs" aria-label="Path">
            {info.crumbs.map((crumb, i) => (
              <span key={`${crumb.selector}-${i}`} className="ee-crumb">
                {i ? <ChevronRight aria-hidden /> : null}
                <button type="button" className={`ee-b${i === info.crumbs.length - 1 ? " is-on" : ""}`} aria-current={i === info.crumbs.length - 1 ? "true" : undefined}
                  disabled={crumb.selector === "body"} onClick={() => props.onSelect(crumb.selector)}>{crumb.name}</button>
              </span>
            ))}
          </nav>
          <div className="ee-pickrow">
            <button type="button" className="ee-b ee-btn" disabled={!info.parent} onClick={() => info.parent && props.onSelect(info.parent)}><ArrowUp aria-hidden />Parent</button>
            <button type="button" className="ee-b ee-btn" disabled={!info.firstChild} onClick={() => info.firstChild && props.onSelect(info.firstChild)}><ArrowDown aria-hidden />First child</button>
            <small className="ee-keys"><kbd>↑</kbd> <kbd>↓</kbd></small>
          </div>
        </>
      )}
    </>
  );
}

export type EditPanelProps = Omit<InspectorProps, "info" | "only"> & {
  info: ElementInfo | null;
  fromNote: { number: number; text: string } | null;
  count: number;
  onClose: () => void;
  onBackToNotes: () => void;
  onSave: () => void;
};

/** Desktop: the inspector docked on the right edge of the pane. */
export function EditPanel(props: EditPanelProps) {
  const { info, count } = props;
  const foot = count ? (
    <div className="ee-ifoot"><small><i className="ee-dot" aria-hidden />{count} unsaved change{count === 1 ? "" : "s"}</small>
      <button type="button" className="ee-b ee-btn is-primary" onClick={props.onSave}>Save as new version</button></div>
  ) : (
    <div className="ee-ifoot"><small>No changes yet. The reviewed file is never edited.</small></div>
  );
  if (!info) {
    return (
      <aside className="ee-insp" aria-label="Edit">
        <div className="ee-itop"><div className="ee-between"><h2>Edit</h2>
          <button type="button" className="ee-b ee-ic" aria-label="Done editing" title="Done (Esc)" onClick={props.onClose}><X aria-hidden /></button></div></div>
        <div className="ee-ibody ee-empty">
          <MousePointer2 aria-hidden />
          <b>Select an element to edit</b>
          <span>Click anything on the board. <kbd>↑</kbd> <kbd>↓</kbd> widen or narrow the selection.</span>
          <span>Or use <b>Edit element</b> on a note.</span>
        </div>
        {foot}
      </aside>
    );
  }
  return (
    <aside className="ee-insp" aria-label="Edit element">
      <div className="ee-itop">
        <div className="ee-between"><h2>Edit element</h2>
          <button type="button" className="ee-b ee-ic" aria-label="Done editing" title="Done (Esc)" onClick={props.onClose}><X aria-hidden /></button></div>
        {props.fromNote ? (
          <div className="ee-fromnote">
            <div className="ee-between"><span className="ee-row"><MessageSquare aria-hidden /><b>From note #{props.fromNote.number}</b></span>
              <button type="button" className="ee-b ee-lk" onClick={props.onBackToNotes}>Back to notes</button></div>
            <p>{props.fromNote.text}</p>
          </div>
        ) : null}
        <ElementHead info={info} onSelect={props.onSelect} />
      </div>
      <div className="ee-ibody"><InspectorSections {...props} info={info} /></div>
      {foot}
    </aside>
  );
}

/** Phone: the small bar above the tapped element. */
export function PhoneEditBar(props: { info: ElementInfo; onEdit: () => void; onParent: () => void; onDuplicate: () => void; onRemove: () => void }) {
  return (
    <div className="ee-pbar" role="toolbar" aria-label="Edit element">
      <button type="button" className="ee-b is-on" onClick={props.onEdit}><PencilIcon />Edit</button>
      <button type="button" className="ee-b" disabled={!props.info.parent} onClick={props.onParent}><ArrowUp aria-hidden />Parent</button>
      <button type="button" className="ee-b" aria-label="Duplicate" title="Duplicate" onClick={props.onDuplicate}><Copy aria-hidden /></button>
      <button type="button" className="ee-b is-danger" aria-label="Remove" title="Remove" onClick={props.onRemove}><Trash2 aria-hidden /></button>
    </div>
  );
}

function PencilIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

/** Phone: the bottom-sheet inspector, one section at a time behind chips. */
export function PhoneEditSheet(props: Omit<InspectorProps, "only"> & {
  count: number;
  onClose: () => void;
  onUndo: () => void;
  canUndo: boolean;
  onReview: () => void;
  onSave: () => void;
}) {
  const sections: EditSection[] = ["text", "size", "colour", "spacing", "arrange"];
  const [on, setOn] = useState<EditSection>(props.info.text !== null ? "text" : "size");
  const changed = changedSections(props.draft, props.info.selector);
  return (
    <div className="ee-psheet" role="dialog" aria-label="Edit element">
      <div className="ee-grab" aria-hidden />
      <div className="ee-between ee-phead">
        <ElementHead info={props.info} onSelect={props.onSelect} compact />
        <div className="ee-row">
          <button type="button" className="ee-b ee-ic44" aria-label="Parent" disabled={!props.info.parent} onClick={() => props.info.parent && props.onSelect(props.info.parent)}><ArrowUp aria-hidden /></button>
          <button type="button" className="ee-b ee-ic44" aria-label="Close editor" onClick={props.onClose}><X aria-hidden /></button>
        </div>
      </div>
      <div className="ee-pchips" role="tablist" aria-label="Sections">
        {sections.map((section) => (
          <button key={section} type="button" role="tab" aria-selected={on === section} className={`ee-b${on === section ? " is-on" : ""}${changed.has(section) ? " is-changed" : ""}`}
            onClick={() => setOn(section)}>{SECTION_LABELS[section]}</button>
        ))}
      </div>
      <div className="ee-pbody"><InspectorSections {...props} only={on} /></div>
      <div className="ee-pfoot">
        {props.count ? (
          <>
            <button type="button" className="ee-b ee-ic44" aria-label="Undo" disabled={!props.canUndo} onClick={props.onUndo}><Undo2 aria-hidden /></button>
            <button type="button" className="ee-b ee-preview" onClick={props.onReview}>
              <b><i className="ee-dot" aria-hidden />{props.count} unsaved</b><small>Tap to review</small></button>
            <button type="button" className="ee-b ee-btn is-primary" onClick={props.onSave}>Save</button>
          </>
        ) : (
          <>
            <small className="ee-grow">No changes yet</small>
            <button type="button" className="ee-b ee-btn" onClick={props.onClose}>Done</button>
          </>
        )}
      </div>
    </div>
  );
}

/** Lens's status and accent tokens with the colours they have now (the page gets the value as a fallback). */
export function lensSwatches(): Swatch[] {
  if (typeof document === "undefined") return [];
  const probe = document.createElement("i");
  probe.style.display = "none";
  document.body.appendChild(probe);
  const out: Swatch[] = [];
  for (const { token } of LENS_SWATCHES) {
    probe.style.color = "";
    probe.style.color = `var(${token})`;
    const value = toHex(getComputedStyle(probe).color);
    if (value) out.push({ name: token, token, value });
  }
  probe.remove();
  return out;
}

function toHex(value: string): string | null {
  if (!value || value.startsWith("var(")) return null;
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(value);
  if (m) return `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, "0")).join("")}`;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = value;
    return /^#[0-9a-f]{6}$/i.test(ctx.fillStyle) ? ctx.fillStyle : null;
  } catch {
    return null;
  }
}
