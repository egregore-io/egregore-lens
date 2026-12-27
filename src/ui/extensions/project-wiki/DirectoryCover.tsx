import type { CSSProperties, ReactNode } from "react";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { DirectoryAuthor } from "./DirectoryAuthor";
import { directoryRow, sectionTone } from "./directoryModel";
import type { PageFrontmatter } from "./pageFormat/types";
import { NerveDecoArt } from "./NerveDecoArt";
import { SectionArt } from "./SectionArt";
import { ArrowUpRight, Ticket } from "lucide-react";
import "./Directory.css";
import "./DirectoryCover.css";

export function DirectoryCover({ doc, section, frontmatter, onOpenTicket, links, byline }: {
  doc: ProjectDocSummary;
  links?: ReactNode;
  byline?: ReactNode;
  section: string;
  frontmatter: PageFrontmatter;
  onOpenTicket: (alias: string) => void;
}) {
  const deco = useThemeScopeProps()["data-pc-design"] === "deco";
  const hue = sectionTone(section);
  // Older readers send the source without its index header. The current
  // file still carries its byline, calendar date and related ticket.
  const header = { ...doc.header };
  for (const key of ["title", "author", "date", "ticket"]) {
    const value = frontmatter.raw[key];
    if (typeof value === "string") header[key] = value;
  }
  const { title, author, ticket, displayDate } = directoryRow({ ...doc, header }, section);
  return (
    <div className={`nerve-directory nd-cover${deco ? " is-deco" : ""}`} data-section={section} style={{ "--hue": hue } as CSSProperties}>
      {deco ? <NerveDecoArt section={section} className="nd-deco-cover-art" /> : <SectionArt section={section} />}
      <div className="nd-kicker">
        {doc.status && <span className="nr-status" data-status={doc.status.toLowerCase()}>{doc.status}</span>}
        {ticket && !doc.related?.includes(ticket) && (/^T-\d+$/.test(ticket)
          ? <button type="button" className="nr-chip" title={`Open ${ticket}`} onClick={() => onOpenTicket(ticket)}>
            <Ticket aria-hidden size={15} />{ticket}<ArrowUpRight aria-hidden size={12} />
          </button>
          : <span>{ticket}</span>)}
        {links}
      </div>
      <h1 className="lens-page-title">{title || doc.title || doc.slug}</h1>
      <div className="nd-cover-meta">
        {(!byline || (author !== "Author unlisted" && author !== (doc.owner || frontmatter.raw.owner || frontmatter.author))) &&
          <DirectoryAuthor name={author} />}
        {byline}
        {(!byline || !doc.updated_at) && displayDate && <span>{displayDate}</span>}
      </div>
    </div>
  );
}
