import type { CoverageEvidence } from "@/ui/extensions/host";

export function Evidence({ items }: { items: readonly CoverageEvidence[] }) {
  return <ul>{items.map((item, i) => <li key={i}>{item.kind.replaceAll("_", " ")} · <code>{item.ref}</code>
    {item.version && <> · {item.version}</>}{item.sha256 && <small> · SHA-256 {item.sha256}</small>}</li>)}</ul>;
}
