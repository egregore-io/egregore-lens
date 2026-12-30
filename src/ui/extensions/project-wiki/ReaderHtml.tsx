import DOMPurify from "dompurify";
import { fromMarkdown } from "mdast-util-from-markdown";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

// Only Lens owns the frame document, its policy and event listeners. Authors
// provide snippets. No document scripts, links, form submissions or requests.
const shell = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
  '<style>html,body{margin:0;padding:0}body{display:flow-root;color:var(--page-ink);overflow-wrap:anywhere}*{box-sizing:border-box}input,select{font:inherit;color:inherit;background:var(--page-ground)}[hidden]{display:none!important}</style><body></body>';

export function blockContent(source: string) {
  const fragment =
    DOMPurify.sanitize(source, {
      RETURN_DOM_FRAGMENT: true,
      FORCE_BODY: true,
      ALLOWED_TAGS: ("style div span p b i em strong small br hr code pre section article header footer main aside h1 h2 h3 h4 h5 h6 " +
        "details summary ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td label input select option output " +
        "figure figcaption svg title desc g path circle ellipse rect line polyline polygon").split(" "),
      ALLOWED_ATTR: ("class id style role title open scope rowspan colspan type value placeholder selected " +
        "width height viewbox d x y x1 x2 y1 y2 rx ry r cx cy points transform fill fill-rule stroke stroke-width " +
        "stroke-linecap stroke-linejoin stroke-dasharray opacity").split(" "),
    }) ?? document.createDocumentFragment();
  for (const field of fragment.querySelectorAll("input")) {
    if (!field.hasAttribute("data-lens-search")) field.remove();
    else field.type = "search";
  }
  return fragment;
}

export function bindFilters(body: HTMLElement) {
  const search = body.querySelector<HTMLInputElement>("input[data-lens-search]");
  const filter = body.querySelector<HTMLSelectElement>("select[data-lens-filter]");
  const count = body.querySelector<HTMLOutputElement>("output[data-lens-count]");
  const items = Array.from(body.querySelectorAll<HTMLElement>("[data-lens-item]"), node => ({
    node, text: [node.dataset.lensItem, node.textContent].join(" ").toLowerCase(),
    tags: node.dataset.lensTags?.split("|"),
  }));
  function update() {
    const query = search?.value.trim().toLowerCase() ?? "";
    let visible = 0;
    for (const { node, text, tags } of items) {
      node.hidden = !text.includes(query) || !!(filter?.value && !tags?.includes(filter.value));
      if (!node.hidden) visible++;
    }
    if (count) count.value = String(visible);
    for (const empty of body.querySelectorAll<HTMLElement>("[data-lens-empty]")) empty.hidden = visible !== 0;
  }
  search?.addEventListener("input", update);
  filter?.addEventListener("change", update);
  update();
  return () => {
    search?.removeEventListener("input", update);
    filter?.removeEventListener("change", update);
  };
}

const theme = {
  "--page-ink": "--lens-text-normal", "--lens-text-muted": "--lens-text-muted",
  "--page-ground": "--lens-bg-secondary", "--lens-border": "--lens-border-subtle",
  "--lens-accent": "--lens-accent",
};

function HtmlBlock({ source }: { source: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  useEffect(() => {
    const host = frame.current;
    if (!host || !doc?.body) return;
    const { body } = doc;
    body.replaceChildren(blockContent(source));
    host.title = body.querySelector("[aria-label]")?.getAttribute("aria-label") || "Interactive document block";
    const unbind = bindFilters(body);
    const sync = () => {
      const style = getComputedStyle(host);
      for (const [local, token] of Object.entries(theme)) {
        doc.documentElement.style.setProperty(local, style.getPropertyValue(token));
      }
      body.style.fontFamily = style.fontFamily;
      body.style.fontSize = style.fontSize;
      body.style.lineHeight = style.lineHeight;
      doc.documentElement.style.colorScheme = style.colorScheme;
    };
    sync();
    const observer = new MutationObserver(sync);
    for (let node = host.parentElement; node; node = node.parentElement) {
      observer.observe(node, { attributes: true });
    }
    const resize = new ResizeObserver(() => {
      const height = Math.min(2400, Math.max(24, Math.ceil(body.getBoundingClientRect().height)));
      host.style.height = height + "px";
    });
    resize.observe(body);
    return () => { observer.disconnect(); resize.disconnect(); unbind(); };
  }, [doc, source]);
  return <iframe ref={frame} title="Interactive document block" sandbox="allow-same-origin"
    referrerPolicy="no-referrer" srcDoc={shell} onLoad={e => setDoc(e.currentTarget.contentDocument)}
    style={{ display: "block", width: "100%", border: 0, font: "inherit", marginBlock: "1em" }} />;
}

export function withHtmlBlocks(markdown: string, render: (text: string) => ReactNode) {
  if (!markdown.includes("html-lens")) return render(markdown);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const node of fromMarkdown(markdown).children) {
    if (node.type !== "code" || node.lang !== "html-lens" || node.meta || !node.position) continue;
    const { start, end } = node.position;
    if (start.offset == null || end.offset == null) continue;
    const raw = markdown.slice(start.offset, end.offset);
    const fence = raw.match(/^ *(~{3,}|\x60{3,})/)?.[1];
    if (!fence || !raw.slice(raw.lastIndexOf("\n") + 1).trim().match(new RegExp("^" + fence + fence[0] + "*$"))) continue;
    const before = markdown.slice(cursor, start.offset);
    if (before.trim()) parts.push(<Fragment key={cursor}>{render(before)}</Fragment>);
    parts.push(<HtmlBlock key={"html-" + start.offset} source={node.value} />);
    cursor = end.offset;
  }
  if (!cursor) return render(markdown);
  if (markdown.slice(cursor).trim()) parts.push(<Fragment key={cursor}>{render(markdown.slice(cursor))}</Fragment>);
  return parts;
}
