import { useEffect, useState, type ReactNode } from "react";

async function loadRenderer() {
  const { default: mermaid } = await import("mermaid");
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue("--lens-" + name).trim();
  mermaid.initialize({
    startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
    htmlLabels: false, theme: "dark", fontFamily: "Inter, sans-serif",
    themeVariables: { primaryColor: token("bg-tertiary"), primaryTextColor: token("text-primary"),
      primaryBorderColor: token("text-muted"), lineColor: token("text-secondary"), clusterBkg: token("bg-primary") },
  });
  return mermaid;
}

let renderer: ReturnType<typeof loadRenderer> | undefined;
let sequence = 0;

export function MermaidFence({ source, children }: { source: string; children: ReactNode }) {
  const [image, setImage] = useState<{ url: string; width: number } | null>();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let active = true;
    // Coalesce deltas in an unfinished chat fence. Never let a document
    // replace the host's rendering configuration.
    const timer = window.setTimeout(async () => {
      try {
        if (source.length > 50_000 || /^\s*---/.test(source) || /%%\s*\{/.test(source)) {
          setImage(null);
          return;
        }
        const mermaid = await (renderer ??= loadRenderer().catch(error => {
          renderer = undefined;
          throw error;
        }));
        if (!active) return;
        const { svg } = await mermaid.render("lens-mermaid-" + ++sequence, source);
        // Render as an inert image, not interactive HTML in the workbench.
        if (!active) return;
        const viewBox = /<svg\b[^>]*\bviewBox="([^"]+)"/.exec(svg)?.[1];
        const width = Number(viewBox?.trim().split(/[\s,]+/)[2]);
        setImage({ url: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg),
          width: Number.isFinite(width) && width > 0 ? Math.min(width, 12000) : 800 });
      } catch {
        if (active) setImage(null);
      }
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [source]);
  if (!image) return <>
    {image === null && <div role="status">Could not render Mermaid diagram. Showing source.</div>}
    {children}
  </>;
  return <div style={{ overflowX: "auto", background: "var(--lens-bg-primary)", padding: "var(--lens-space-3)" }}>
    <button type="button" onClick={() => setExpanded(value => !value)}
      aria-label={expanded ? "Fit diagram" : "Enlarge diagram"}
      style={{ display: "block", border: 0, padding: 0, background: "transparent", margin: "auto",
        width: expanded ? Math.ceil(image.width * 1.25) : "100%", maxWidth: expanded ? "none" : image.width,
        cursor: expanded ? "zoom-out" : "zoom-in" }}>
      <img src={image.url} alt="Mermaid diagram" onError={() => setImage(null)}
        style={{ display: "block", width: "100%", height: "auto" }} />
    </button>
  </div>;
}
