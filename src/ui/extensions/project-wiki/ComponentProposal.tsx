// A project component is a reviewed fragment made from declared components.
// Saving a suggestion only creates a template. The editor inserts checked source,
// never a plugin, evaluated code, or markup returned by an untrusted renderer.
import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives";
import { writeProjectDoc } from "@/ui/extensions/host";
import { parsePage } from "./pageFormat/parse";
import { useNerveHomeApi, type NerveTemplate } from "./nerveHomeApi";
import { errorMessage } from "./planCommentStore";

export function ComponentProposal({projectId, plugins, insert, disabled}: {
  projectId:string; plugins:readonly string[]; insert(source:string):void; disabled: boolean;
}) {
  const api = useNerveHomeApi();
  const [entries, setEntries] = useState<readonly NerveTemplate[]>([]);
  const [open, setOpen] = useState(false);
  const [name,setName] = useState("");
  const [body,setBody] = useState("<BottomLine>Summary</BottomLine>");
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState("");
  useEffect(() => {
    let live = true;
    void api.listTemplates(projectId).then(rows => {
      if (live) setEntries(rows.filter(entry => entry.approved && entry.sha256 && entry.id.startsWith("component-")));
    }).catch(() => { if (live) setStatus("Could not read project components."); });
    return () => { live = false; };
  }, [api, projectId]);

  async function propose() {
    if (disabled || busy || !name.trim() || !body.trim()) return;
    const slug = "component-" + name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (slug === "component-" || slug.length > 64) {
      setStatus("Choose a shorter name with letters or numbers.");
      return;
    }
    const parsed = parsePage(body);
    if (parsed.errors.length || !parsed.page.nodes.some(node => node.type === "component")) {
      setStatus(parsed.errors[0]?.message || "Include a component from the palette.");
      return;
    }
    const declarations = plugins.filter(id => /^[a-z0-9.-]+$/i.test(id));
    const source = ["---", "label: " + name.trim(), "section: documents", "plugins: [" + declarations.join(", ") + "]",
      "---", "# {{title}}", "", body, ""].join("\n");
    setBusy(true);
    try {
      await writeProjectDoc(projectId,"templates",slug,source,{create_only:true});
      setOpen(false);
      setName("");
      setStatus("Saved for review. Open Templates to review this component.");
    } catch (err) { setStatus(errorMessage(err,"Cannot propose this component.")); }
    finally { setBusy(false); }
  }

  async function insertApproved(template:NerveTemplate) {
    if (disabled || busy) return;
    setBusy(true);
    try {
      const list = await api.listTemplates(projectId);
      const fresh = list.find(entry => entry.id === template.id && entry.approved);
      if (!fresh?.approved_content || !template.sha256 || fresh.sha256 !== template.sha256) {
        throw new Error("The approved component changed. Review its latest version first.");
      }
      const text = fresh.approved_content;
      const parsed = parsePage(text);
      const missing = parsed.page.frontmatter.plugins.filter(id => !plugins.includes(id));
      if (missing.length) throw new Error("Add the required plugins first: " + missing.join(", "));
      const fragment = text.split(/\r?\n/).slice(parsed.page.bodyStartLine - 1).join("\n").replace(/^\s*# \{\{title\}\}\s*/, "");
      if (parsed.errors.length || !fragment.trim()) throw new Error("This component has no valid content.");
      insert(fragment.trim());
      setStatus("");
    } catch (err) { setStatus(errorMessage(err,"Could not insert this component.")); }
    finally { setBusy(false); }
  }

  return <>
    {entries.map(entry => <button key={entry.id} type="button" className="lens-page-palette-item"
      disabled={disabled || busy} onClick={() => void insertApproved(entry)}>{entry.label}</button>)}
    <button type="button" className="lens-page-palette-item" aria-expanded={open}
      disabled={disabled || busy} onClick={() => { setOpen(!open); setStatus(""); }}>
      <Sparkles aria-hidden="true" className="lens-page-icon" />Make a component
    </button>
    {open && <div className="lens-page-proposal">
      <p>Combine existing components. A reviewer must approve the source before anyone can insert it.</p>
      <Input placeholder="Component name" aria-label="Component name" maxLength={54} disabled={busy}
        value={name} onChange={event => setName(event.target.value)} />
      <textarea aria-label="Component source" value={body} rows={6} disabled={busy} onChange={event => setBody(event.target.value)} />
      <Button size="sm" disabled={busy || disabled || !name.trim() || !body.trim()} onClick={() => void propose()}>Save for review</Button>
    </div>}
    {status && <p role="status">{status}</p>}
  </>;
}
