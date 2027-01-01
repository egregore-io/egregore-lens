import type { Content, Drawn, Listed, SourceFile } from "./content";
import shelf from "./nexus/shelf.json";
import shelfDrawing from "./nexus/shelfDrawing.json";
import { knowledgeSection } from "../knowledge/guides";

/** One shelf holds the documentations that belong together: the product itself first, then what is added to it. */
export const SHELF = shelf as unknown as readonly Listed[];
export const SHELF_DRAWING = shelfDrawing as unknown as Drawn;

const FILES = import.meta.glob<{ default: unknown }>("./nexus/*.json");
const read = async <T>(name: string): Promise<T> => (await FILES[`./nexus/${name}.json`]()).default as T;
const held = new Map<string, Promise<Content>>();
/** The pages of one documentation. They are read when somebody opens it, and only once. */
export function contentOf(id: string): Promise<Content> {
  const known = held.get(id);
  if (known) return known;
  const coming = read<Content>(id);
  held.set(id, coming);
  coming.catch(() => held.delete(id));
  return coming;
}
export const sourceFiles = (): Promise<Readonly<Record<string, SourceFile>>> => read("sourceFiles");

/** Where somebody reads: the shelf itself, a documentation from its beginning, or one of its pages. */
export type ReadingPlace = Readonly<{ on: "shelf" } | { on: "beginning"; of: Listed } | { on: "page"; of: Listed; page: string }>;
const ALL = "all";
/** In the address of the Nerve Center, so Back and a restart find it again. An address that names nothing opens the beginning. */
export function readingPlace(section: string): ReadingPlace {
  const [, id, page] = section.split("/");
  if (id === ALL) return { on: "shelf" };
  const of = SHELF.find(one => one.id === id && one.groups.length) ?? SHELF[0];
  const known = of.groups.flatMap(group => group.pages);
  if (page && known.some(entry => entry.id === page)) return { on: "page", of, page };
  // Only the first one has a beginning with a drawing. The others open with their first page.
  const first = known.find(entry => entry.id)?.id;
  return of === SHELF[0] || !first ? { on: "beginning", of } : { on: "page", of, page: first };
}
const HOME: ReadonlyMap<string, string> = new Map(SHELF.flatMap(one => one.groups.flatMap(group => group.pages.flatMap(page => page.id ? [[page.id, one.id] as const] : []))));
export const sectionOfPage = (page: string): string => knowledgeSection(HOME.get(page) ?? SHELF[0].id, page);
export const sectionOf = (documentation: string | null): string => knowledgeSection(documentation ?? ALL);
/** The page before and the page after, within the same documentation. */
export function neighbours(of: Listed, page: string): Readonly<{ before: string | null; after: string | null }> {
  const written = of.groups.flatMap(group => group.pages).flatMap(entry => entry.id ? [entry.id] : []), at = written.indexOf(page);
  return { before: written[at - 1] ?? null, after: written[at + 1] ?? null };
}

export type Found = Readonly<{ of: Listed; page: string; name: string; question: string }>;
const SMALL = new Set(["the", "how", "does", "what", "can", "and", "for", "why", "are", "when", "is", "a", "an", "to", "do", "i", "my", "of", "in"]);
/** Looks in the questions and the names of all pages; what is open now comes first. */
export function search(text: string, open: Listed): Found[] {
  const words = text.toLowerCase().split(/\s+/).filter(word => word && !SMALL.has(word)).map(word => word.replace(/(ing|es|s)$/, "") || word);
  if (!words.length) return [];
  return SHELF.flatMap(of => of.groups.flatMap(group => group.pages.flatMap(page => page.id ? [page.name, ...page.questions].map(question => {
    const heap = `${question} ${page.name}`.toLowerCase();
    return { of, page: page.id!, name: page.name, question, hits: words.filter(word => heap.includes(word)).length };
  }) : [])))
    .filter(found => found.hits > 0)
    .sort((a, b) => b.hits - a.hits || Number(b.of === open) - Number(a.of === open))
    .filter((found, at, all) => all.findIndex(other => other.page === found.page) === at)
    .slice(0, 8);
}
