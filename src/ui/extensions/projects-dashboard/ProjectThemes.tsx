import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Ellipsis, Eye, Palette, Plus, Upload, X } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives";
import { currentActionItemsVisit, getProject, updateProject, writeProjectDoc } from "@/ui/extensions/host";
import type { Project } from "@/runtime/types/projects";
import {
  defaultWidgets, widgetLabels, accents, DEFAULT_APPEARANCE, finishes, tabLayouts, themeTabs, parseThemeBundle, readAppearance, resolveProjectTheme,
  type Appearance, type ThemeTab, type ThemeBundle,
} from "./projectAppearance";
import { useLookFamily } from "@/lib/lensTheme";
import { designNames, resolveDesign, type ProjectDesign } from "./projectDesign";
import "./projectThemes.css";

type Props = {
  project: Project;
  active: ThemeTab;
  preview: Appearance;
  change(value: Appearance): void;
  navigate(tab: ThemeTab): void;
  onSaved(project: Project): void;
  close(): void;
};

export const layoutNames = {
  horizon: "Obsidian Starlight", focus: "Focus", workbench: "Workbench", team: "Team",
  spotlight: "Spotlight", library: "Library", sections: "Sections", gallery: "Gallery",
  mosaic: "Mosaic", desk: "Decision Desk", reader: "Reader",
  comfortable: "Comfortable", compact: "Compact", cards: "Cards", conversation: "Conversation",
};

const tabNames = { control: "Control Center", nerve: "Nerve Center", board: "Action Board", jobs: "Jobs", threads: "Threads" };

const layoutsByCode = {
  horizon: "h", spotlight: "b3", focus: "a1", desk: "a2", workbench: "a3", library: "b1",
  sections: "b2", team: "c", mosaic: "d", reader: "e", gallery: "f",
} as const;

// Illustrative thumbnails only. Preview opens the actual project with the proposed layout.
const thumbnails = import.meta.glob<string>("./theme-previews/*.jpg", { eager: true, import: "default" });

const decoShots = import.meta.glob<string>("./theme-previews/deco-*.webp", { eager: true, import: "default" });

export function ProjectThemes({ project, active, preview, change, navigate, onSaved, close }: Props) {
  const [mode, setMode] = useState<"gallery" | "preview" | "custom" | "import">("gallery");
  const [basis] = useState(project);
  const [owner] = useState(() => currentActionItemsVisit());
  const [source, setSource] = useState("");
  const importId = useRef(0);
  const [needsReview, setNeedsReview] = useState(false);
  const [proposal, setProposal] = useState<ThemeBundle>();
  const [name, setName] = useState("My theme");
  const [notice, notify] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const activeProject = useRef(project.id);
  useLayoutEffect(() => {
    activeProject.current = project.id;
    return () => {
      activeProject.current = "";
      importId.current++;
    };
  }, [project.id]);
  const lens = useLookFamily();
  const original = readAppearance(basis.metadata?.appearance);
  const layouts = tabLayouts[active];
  const current = preview[active];
  const update = (patch: Partial<typeof current>) => {
    change({ ...preview, [active]: { ...current, ...patch } });
    notify("");
  };
  const widgets = preview.control.widgets ?? defaultWidgets(preview.control.layout);
  function adjust(index: number, offset: number) {
    const next = widgets.slice();
    const item = next[index];
    if (offset) {
      next.splice(index, 1);
      next.splice(index + offset, 0, item);
    } else next[index] = { ...item, size: item.size === "full" ? "half" : "full" };
    change({ ...preview, control: { ...preview.control, widgets: next } });
    navigate("control");
  }
  function review(text: string) {
    try {
      const theme = parseThemeBundle(text, original);
      setName(theme.name);
      setProposal(theme);
      setNeedsReview(false);
      change(theme.appearance);
      notify("Preview only. Review each changed tab before applying.");
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not read the theme.");
    }
  }
  function exportTheme() {
    const bundle = { version: 1, name: name.trim() || "My theme", appearance: preview, templates: proposal?.templates };
    const text = JSON.stringify(bundle, null, 2);
    importId.current++;
    setSource(text);
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const link = document.createElement("a");
    link.download = "project-theme.json";
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function save(template?: NonNullable<ThemeBundle["templates"]>[number], appearance = preview) {
    if (needsReview || pending.current || owner !== currentActionItemsVisit()) return;
    pending.current = true;
    setBusy(true);
    try {
      const latest = (await getProject(basis.id)).project;
      if (owner !== currentActionItemsVisit() || latest.id !== basis.id || activeProject.current !== basis.id ||
          latest.updated_at !== basis.updated_at || latest.status === "archived") {
        notify("This project changed. Close the preview and reopen Themes.");
        return;
      }
      if (template) {
        await writeProjectDoc(basis.id, "templates", template.slug, template.content, { create_only: true });
        notify(`Review ${template.slug} in Nerve Center → Templates before use.`);
        return;
      }
      const saved = await updateProject(basis.id, {
        expected_metadata: latest.metadata ?? {},
        expected_status_revision: latest.status_revision,
        metadata: { ...latest.metadata, appearance },
      });
      if (activeProject.current === basis.id && owner === currentActionItemsVisit() && saved.id === basis.id) onSaved(saved);
    } catch {
      notify(template ? "Could not stage template. Check its name and contents, then try again." : "Could not save. Your preview is still here.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const layoutLabel = (key: keyof typeof layoutNames) => key === "horizon" && resolveDesign(preview, active, lens) === "deco" ? designNames.deco : layoutNames[key];
  const projectStyle = resolveProjectTheme(preview);
  const originalStyle = resolveProjectTheme(original);
  const defaultLabel = originalStyle.accent === "Default" && originalStyle.finish === "Solid" && !original.defaults?.design ? "Lens default" : "project default";
  const saved = original[active];
  const defaults = DEFAULT_APPEARANCE[active];
  const inherited = !saved.design && saved.layout === defaults.layout && saved.accent === defaults.accent &&
    saved.finish === defaults.finish && !("widgets" in saved && saved.widgets);
  const design = resolveDesign(original, active, lens);
  const tabDesign = (design: ProjectDesign | undefined): Appearance => ({
    ...original, [active]: { ...saved, design },
  });
  const previewDesign = (design: ProjectDesign) => {
    change(tabDesign(design));
    navigate(active);
    setMode("preview");
  };
  const selected = saved.layout;
  const ordered = [selected, ...layouts.filter(layout => layout !== selected)];
  function returnToGallery() {
    importId.current++;
    setNeedsReview(false);
    setProposal(undefined);
    setSource("");
    notify("");
    change(original);
    setMode("gallery");
  }

  if (mode === "gallery") return <section className="pc-themes" data-pc-design={design} data-mode="gallery" aria-label="Theme library">
    <header>
      <div><h1>Theme library</h1><p>{basis.name} · Choose a project design or override one tab.</p></div>
      <button type="button" onClick={() => setMode("import")}><Upload size={16} /> Import</button>
      <button type="button" className="pc-create-theme" onClick={() => setMode("custom")}><Plus size={16} /> Create theme</button>
    </header>
    <div className="pc-design-picker" role="group" aria-label="Project design">
      <strong>Project default</strong>
      {([undefined, "deco", "starlight"] as const).map(choice =>
        <button type="button" key={choice ?? "lens"} disabled={busy}
          aria-pressed={choice === original.defaults?.design}
          onClick={() => void save(undefined, { ...original, defaults: { ...original.defaults, design: choice } })}>
          {choice ? designNames[choice] : "Follow Lens"}
        </button>)}
      <small>Applies to tabs without an override.</small>
    </div>
    <div className="pc-center-picker" role="group" aria-label="Theme tabs">
      {themeTabs.map(center =>
        <button type="button" key={center} aria-pressed={center === active}
          onClick={() => navigate(center)}>{tabNames[center]}</button>)}
      {inherited ? <small>{defaultLabel}</small> :
        <button type="button" className="pc-default" disabled={busy}
          title={`Reset ${tabNames[active]} only`}
          onClick={() => void save(undefined, { ...original, [active]: defaults })}>Use {defaultLabel}</button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    <div className="pc-theme-results">
      <div className="pc-layouts pc-designs">
        {(["deco", "starlight"] as const).map(choice => <div key={choice} data-current={design === choice || undefined}>
          <button type="button" className="pc-preview-hit" aria-label={`Preview ${designNames[choice]} on ${tabNames[active]}`}
            disabled={busy} onClick={() => previewDesign(choice)}>
            {choice === "deco" ? <img alt="" src={decoShots[`./theme-previews/deco-${active}.webp`]} /> :
              active === "control" || active === "nerve" ?
                <img alt="" src={thumbnails[`./theme-previews/${active}-h.jpg`]} /> :
                <TabThumbnail tab={active} layout={defaults.layout} />}
            <span><Eye size={16} /> Preview</span>
          </button>
          <div className="pc-layout-meta">
            <div><strong>{designNames[choice]}</strong><small>{design === choice ?
              (saved.design ? "Tab override" : "Inherited") : "Preview on this tab"}</small></div>
            {design === choice ? <span><Check size={14} /> Active</span> :
              <button type="button" disabled={busy} onClick={() => void save(undefined, tabDesign(choice))}
                aria-label={`Use ${designNames[choice]} on ${tabNames[active]}`}>Apply</button>}
          </div>
        </div>)}
        {saved.design && <button disabled={busy} onClick={() => void save(undefined, tabDesign(undefined))}>
          Inherit project design
        </button>}
      </div>
      <h2>Layout</h2>
      <div className="pc-layouts">{ordered.map(key => {
        const label = layoutLabel(key);
        const next = { ...original, [active]: { ...saved, layout: key } };
        const choose = (view: "preview" | "custom") => {
          change(next);
          navigate(active);
          setMode(view);
        };
        return <article key={key}>
          <button type="button" className="pc-preview-hit" aria-label={`Preview ${label}`}
            disabled={busy} onClick={() => choose("preview")}>
            {key === "horizon" && design === "deco" ? <img alt="" src={decoShots[`./theme-previews/deco-${active}.webp`]} /> :
              active !== "control" && active !== "nerve" ? <TabThumbnail tab={active} layout={key} /> :
              <img alt="" loading="lazy" src={thumbnails[`./theme-previews/${active}-${layoutsByCode[key as keyof typeof layoutsByCode]}.jpg`]} />}
            <span><Eye size={16} /> Preview</span>
          </button>
          <div className="pc-layout-meta">
            <div><strong>{label}</strong><small>Built in</small></div>
            {key === selected ? <span><Check size={14} /> Active</span> :
              <button type="button" disabled={busy} aria-label={`Apply ${label}`} onClick={() => void save(undefined, next)}>Apply</button>}
            <button type="button" aria-label={`Customize ${label}`} disabled={busy} onClick={() => choose("custom")}><Ellipsis size={16} /></button>
          </div>
        </article>;
      })}</div>
    </div>
  </section>;

  if (mode === "preview") return <section className="pc-themes" data-mode="preview" aria-label="Theme preview">
    <button type="button" aria-label="Back to themes" disabled={busy} onClick={returnToGallery}>
      <ArrowLeft size={16} /> Themes
    </button>
    <div><strong>{designNames[resolveDesign(preview, active, lens)]}</strong><small>{tabNames[active]} · {current.layout === "horizon" ? "Preview" : layoutNames[current.layout]}</small></div>
    {notice && <p role="status">{notice}</p>}
    <button type="button" disabled={busy} onClick={() => void save()}>Apply</button>
  </section>;

  return <section className="pc-themes" data-mode={mode} aria-label="Theme library">
    <header><Palette size={16} /><strong>{layoutLabel(current.layout)}</strong>
      <span>{basis.name} · Preview</span>
      <Button variant="quiet" size="sm" disabled={busy} onClick={returnToGallery}>Back to themes</Button>
      <Button variant="quiet" size="icon-sm" aria-label="Cancel preview" disabled={busy} onClick={close}><X size={15} /></Button>
    </header>
    <div className="pc-choices">
      {layouts.map(key => <Button key={key} variant="ghost" size="xs" aria-pressed={current.layout === key}
        onClick={() => update({ layout: key })}>{layoutLabel(key)}</Button>)}
    </div>
    <details>
      <summary>Project defaults · {projectStyle.accent} · {projectStyle.finish}</summary>
      <small>Applies to tabs that inherit their accent or card style.</small>
      <div className="pc-choices" role="group" aria-label="Project accent">
        {accents.map(accent => <Button size="xs" variant="ghost" key={accent} data-pc-accent={accent}
          aria-pressed={projectStyle.accent === accent}
          onClick={() => change({ ...preview, defaults: { ...preview.defaults, accent } })}><i className="pc-dot" />{accent}</Button>)}
      </div>
      <div className="pc-choices" role="group" aria-label="Project card style">
        {finishes.map(finish => <Button variant="ghost" size="xs" key={finish} aria-pressed={projectStyle.finish === finish}
          onClick={() => change({ ...preview, defaults: { ...preview.defaults, finish } })}>{finish}</Button>)}
        <Button variant="quiet" size="xs" onClick={() => change({ ...preview, defaults: {} })}>Use Lens defaults</Button>
      </div>
    </details>
    <strong>{tabNames[active]}</strong>
    <div className="pc-choices" role="group" aria-label="Accent">
      <Button size="xs" variant="ghost" aria-pressed={current.accent === "Inherit"}
        onClick={() => update({ accent: "Inherit" })}>Inherit {projectStyle.accent}</Button>
      {accents.map(accent => <Button size="xs" variant="ghost" key={accent} data-pc-accent={accent}
        aria-pressed={current.accent === accent} onClick={() => update({ accent })}><i className="pc-dot" />{accent}</Button>)}
    </div>
    <div className="pc-choices" role="group" aria-label="Card style">
      <Button size="xs" variant="ghost" aria-pressed={current.finish === "Inherit"}
        onClick={() => update({ finish: "Inherit" })}>Inherit {projectStyle.finish}</Button>
      {finishes.map(finish => <Button variant="ghost" size="xs" key={finish} aria-pressed={current.finish === finish}
        onClick={() => update({ finish })}>{finish}</Button>)}
      <Button variant="quiet" size="xs" onClick={() => change({ ...preview, [active]: DEFAULT_APPEARANCE[active] })}>Reset tab</Button>
    </div>
    {active === "control" && <details>
      <summary>Widget order and width</summary>
      {widgets.map(({ id, size }, index) => <div className="pc-choices" key={id}>
        <span style={{ flex: 1 }}>{widgetLabels[id]}</span>
        <Button size="xs" variant="quiet" aria-label={`Move ${widgetLabels[id]} up`}
          disabled={!index} onClick={() => adjust(index, -1)}>Up</Button>
        <Button size="xs" variant="quiet" aria-label={`Move ${widgetLabels[id]} down`}
          disabled={index === widgets.length - 1} onClick={() => adjust(index, 1)}>Down</Button>
        <Button size="xs" variant="ghost" aria-label={`Half width for ${widgetLabels[id]}`}
          aria-pressed={size === "half"} onClick={() => adjust(index, 0)}>Half width</Button>
      </div>)}
      <small>Narrow panes use the full width.</small>
    </details>}
    <details open={mode === "import"}>
      <summary>Create, share or review a theme</summary>
      <Input value={name} maxLength={80} aria-label="Theme name" onChange={e => setName(e.target.value)} />
      <div className="pc-choices">
        <Button size="xs" variant="quiet" onClick={exportTheme}>Export JSON</Button>
        <label>Import <input type="file" accept=".json" onChange={async event => {
          const file = event.target.files?.[0];
          if (!file) return;
          const request = ++importId.current;
          setNeedsReview(true);
          setSource("");
          if (file.size > 524288) { notify("Choose a smaller theme file."); return; }
          try {
            const text = await file.text();
            if (request !== importId.current) return;
            setSource(text);
            review(text);
          }
          catch { if (request === importId.current) notify("File could not be read."); }
        }} /></label>
      </div>
      <textarea value={source} aria-label="Theme JSON" rows={4} placeholder="Paste a proposed Lens theme here"
        onChange={e => {
          importId.current++;
          setSource(e.target.value);
          setNeedsReview(true);
          notify("Preview your edits before applying.");
        }} maxLength={131072} />
      <Button size="xs" variant="quiet" onClick={() => review(source)}>Preview edits</Button>
    </details>
    {(originalStyle.accent !== projectStyle.accent || originalStyle.finish !== projectStyle.finish) &&
      <p><b>Project defaults</b> <del>{originalStyle.accent} · {originalStyle.finish}</del> → {projectStyle.accent} · {projectStyle.finish}</p>}
    {themeTabs.map(center => {
      const label = (item: Appearance[ThemeTab]) => [layoutNames[item.layout], item.accent, item.finish,
        ...("widgets" in item && item.widgets ? item.widgets.map(w => widgetLabels[w.id] + (w.size === "half" ? " ½" : "")) : []),
      ].join(" · ");
      return label(original[center]) !== label(preview[center]) &&
        <p key={center}><b>{tabNames[center]}</b> <del>{label(original[center])}</del> → {label(preview[center])}</p>;
    })}
    {proposal?.templates?.map(t => <details key={t.slug}>
      <summary>Template · {t.slug}</summary><pre>{t.content}</pre>
      <Button disabled={busy || needsReview} size="xs" onClick={() => void save(t)}>Stage for separate review</Button>
    </details>)}
    {notice && <p role="status">{notice}</p>}
    <footer className="pc-choices">
      <Button size="sm" variant="quiet" disabled={busy} onClick={close}>{proposal ? "Reject" : "Cancel"}</Button>
      <Button size="sm" disabled={busy || needsReview} onClick={() => void save()}>{proposal ? "Accept appearance" : "Apply"}</Button>
    </footer>
  </section>;
}

// Token-based miniature layouts contain no project data. Preview itself opens
// the live tab with the candidate settings, including the Board's own view.
function TabThumbnail({ tab, layout }: { tab: "board" | "jobs" | "threads"; layout: keyof typeof layoutNames }) {
  const compact = layout === "compact";
  const focus = layout === "focus";
  const cards = layout === "cards";
  const accents = ["var(--lens-project-blue)", "var(--lens-good)", "var(--lens-warning)"];
  const count = compact ? 8 : 5;
  const pitch = compact ? 18 : 29;
  return <svg aria-hidden="true" viewBox="0 0 316 200" className="pc-tab-thumbnail" fill="currentColor">
    <rect x="15" y="15" width="63" height="9" rx="4" />
    <rect x="256" y="13" width="45" height="14" rx="5" />
    <rect x="15" y="32" width="92" height="3" rx="1.5" opacity=".35" />
    {tab !== "threads" ? Array.from({ length: count }, (_, index) =>
      <g key={index} transform={`translate(15 ${45 + pitch * index})`}>
        {cards ? <rect width="286" height="25" rx="6" opacity=".08" /> :
          <path d="M0 0h286" stroke="currentColor" opacity=".12" />}
        {tab === "jobs" ? <g transform={`translate(11 ${pitch / 2 - 1})`} fill="none" stroke={accents[index % 3]}>
          <circle r="5" /><path d="M0 -3V0L2 1" />
        </g> : <circle cx="11" cy={pitch / 2 - 1} r="3" fill={accents[index % 3]} />}
        <rect x="21" y={pitch / 2 - 3} width={94 + index % 3 * 21} height="4" rx="2" opacity=".78" />
        <rect x="190" y={pitch / 2 - 7} width="43" height="11" rx="4" opacity=".42" fill={accents[index % 3]} />
        <rect x="248" y={pitch / 2 - 3} width="28" height="4" rx="2" opacity=".34" />
      </g>) : <>
      {Array.from({ length: count }, (_, index) =>
        <g key={index} transform={`translate(15 ${45 + pitch * index})`}>
          {index === 0 && <rect width="71" height={pitch - 1} rx="5" opacity=".11" />}
          <rect x="6" y={pitch / 2 - 6} width={38 + index % 3 * 7} height="4" rx="2" opacity=".8" />
          <rect x="6" y={pitch / 2 + 1} width="55" height="3" rx="1.5" opacity=".33" />
        </g>)}
      <g transform="translate(98 46)">
        {accents.map((accent, index) => <g key={accent} transform={`translate(0 ${index * (compact ? 23 : 32)})`}>
          <rect width="26" height="8" rx="3" fill={accent} opacity=".75" />
          <rect y="13" width={(focus ? 186 : 106) - index * 8} height="3" rx="1.5" opacity=".6" />
          {!compact && <rect y="19" width={52 + index * 11} height="3" rx="1.5" opacity=".4" />}
        </g>)}
        <rect y="100" width={focus ? 203 : 120} height="38" rx="5" opacity=".1" />
        <rect x={focus ? 170 : 87} y="121" width="26" height="11" rx="4" />
      </g>
      {!focus && accents.map((accent, i) => <g key={accent} transform={`translate(230 ${45 + i * 45})`}>
        <rect width="71" height="38" rx="5" opacity=".08" />
        <rect x="7" y="7" width="26" height="4" rx="2" opacity=".65" />
        <rect x="7" y="18" width="12" height="12" rx="4" fill={accent} opacity=".6" />
        <rect x="25" y="21" width="38" height="4" rx="2" opacity=".42" />
      </g>)}
    </>}
  </svg>;
}
