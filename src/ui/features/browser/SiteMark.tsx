import type { CSSProperties } from "react";

/** The first letter of its name (of its host where no page may choose it) in the site's own tone. Lens asks no site for its picture. */
export function SiteMark({ url, title }: { url: string; title?: string }) {
  let host = url;
  try {
    host = new URL(url).host.replace(/^www\./, "");
  } catch {
    // The text itself then stands for the site.
  }
  let tone = 0;
  for (const letter of host) tone = (tone * 31 + letter.codePointAt(0)!) % 360;
  return (
    <span className="site-mark" aria-hidden="true" style={{ "--site-tone": tone } as CSSProperties}>
      {/[\p{L}\p{N}]/u.exec(title || host)?.[0].toUpperCase() ?? "?"}
    </span>
  );
}
