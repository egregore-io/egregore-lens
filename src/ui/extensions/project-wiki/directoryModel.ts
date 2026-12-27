import type { ProjectDocSummary } from "@/ui/extensions/host";
import { nerveByline } from "./projectWikiModel";

export const collectionTones: Record<string, string> = {
  plans: "var(--lens-section-plans)",
  specs: "var(--lens-section-specs)",
  briefs: "var(--lens-section-briefs)",
  reports: "var(--lens-section-reports)",
  documents: "var(--lens-section-documents)",
  rcas: "var(--lens-section-rcas)",
};

export function sectionTone(id: string): string {
  if (id === "decisions") return "var(--lens-section-decisions)";
  return collectionTones[id] ?? collectionTones.documents;
}

export function isDirectory(id: string) {
  return Object.prototype.hasOwnProperty.call(collectionTones, id);
}

export function directoryRow(doc: ProjectDocSummary, section: string) {
  const field = (key: string) => {
    const value = doc.header?.[key] ?? doc.metadata?.[key];
    return typeof value === "string" ? value.trim() : "";
  };
  const author = nerveByline(doc) || "Author unlisted";
  const ticket = field("ticket") || doc.related?.find(ref => /^T-\d+$/.test(ref)) || doc.title.match(/\bT-\d+\b/)?.[0] || "";
  const cause = section === "rcas" ? field("cause") || field("root_cause") : "";
  const date = doc.date || field("date");
  // A written calendar date has no timezone. Parse the mock's display format
  // in UTC too, so midnight in Manila never shifts into the previous day.
  const calendar = date && /^\d{1,2} [A-Za-z]{3,9} \d{4}$/.test(date) ? date + " UTC" : date;
  const instant = new Date(calendar || doc.updated_at || NaN);
  const timestamp = instant.getTime();
  const displayDate = Number.isFinite(timestamp) ? instant.toLocaleDateString("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: date ? "UTC" : undefined,
  }) : date;
  const rawTitle = field("title") || doc.title;
  const title = rawTitle.replace(/ · \d+ [A-Za-z]+ \d{4}$/, "");
  const search = [rawTitle, author, ticket, displayDate, cause, ...(doc.related ?? [])].join(" ").toLowerCase();
  return { doc, title, author, ticket, cause, displayDate, timestamp: timestamp || 0, search };
}
