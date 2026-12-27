import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { readTableWidths, writeTableWidths } from "@/stores/workbench/explorer";
import type { MarkdownDoors } from "@/ui/features/editor/markdown/doors";
import {
  MarkdownLinkOptionsContext,
  MarkdownPathLink,
  resolveDocumentRelativeHref,
} from "@/ui/features/chat/rendering/MarkdownPathLink";
import { resolveMarkdownImageTarget } from "@/ui/features/chat/rendering/markdownWorkspaceImages";

type Follow = Readonly<{ href: string; words: string; id: number }>;

/**
 * The doors of the reading view, for text one writes in: the same pictures
 * by the same rules, and links that open where they open while reading.
 */
export function useMarkdownDoors(path: string, projectRoot: string | null): { doors: MarkdownDoors; links: ReactNode } {
  const artifacts = useLensRuntimeOptional()?.artifacts ?? null;
  const [follow, setFollow] = useState<Follow | null>(null);
  const doors = useMemo<MarkdownDoors>(() => {
    const found = new Map<string, string | null | Promise<string | null>>();
    const picture = (source: string) => {
      const target = resolveMarkdownImageTarget(source, path, projectRoot);
      if (target.kind === "https") return target.url;
      if (target.kind !== "workspace" || !artifacts?.artifactUrlForPath) return null;
      const { resolvedPath, root } = target;
      const address = (async () => {
        await artifacts.registerArtifactRoot?.("project", root, { mode: "images" });
        return artifacts.artifactUrlForPath("project", resolvedPath, root, { mode: "images" });
      })().catch(() => null);
      // Once known it is there at once: the picture does not blink on every key.
      void address.then((known) => { if (known) found.set(source, known); });
      return address;
    };
    return {
      picture: (source) => {
        const known = found.get(source);
        if (known !== undefined) return known;
        const address = picture(source);
        found.set(source, address);
        return address;
      },
      follow: (href, words) => setFollow((last) => ({ href, words, id: (last?.id ?? 0) + 1 })),
      widths: {
        read: (table) => readTableWidths(path, table),
        write: (table, widths) => writeTableWidths(path, table, widths),
      },
    };
  }, [artifacts, path, projectRoot]);
  return {
    doors,
    links: follow ? <FollowLink key={follow.id} {...follow} path={path} onDone={() => setFollow(null)} /> : null,
  };
}

/** The reading view's own link, pressed once. */
function FollowLink({ href, words, path, onDone }: Follow & { path: string; onDone: () => void }) {
  const holder = useRef<HTMLSpanElement>(null);
  const options = useMemo(() => ({ documentPath: path, webLinkTarget: "external" as const }), [path]);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const timer = setTimeout(() => {
      holder.current?.querySelector<HTMLElement>("a, button")?.click();
      done.current();
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  return (
    <span ref={holder} hidden>
      <MarkdownLinkOptionsContext.Provider value={options}>
        <MarkdownPathLink href={resolveDocumentRelativeHref(href, path) ?? href}>{words}</MarkdownPathLink>
      </MarkdownLinkOptionsContext.Provider>
    </span>
  );
}
