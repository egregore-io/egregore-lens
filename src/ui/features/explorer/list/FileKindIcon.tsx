import {
  Archive, Braces, Code2, FileText, FileType2, Film, Globe, Image, Music, Presentation, Table2,
  type LucideIcon,
} from "lucide-react";
import { contentTypeFor } from "../browserTabs";

export type FileKind =
  | "text" | "code" | "data" | "table" | "picture" | "pdf" | "page" | "slides" | "sound" | "film" | "archive";

const ICONS: Record<FileKind, LucideIcon> = {
  text: FileText, code: Code2, data: Braces, table: Table2, picture: Image, pdf: FileType2,
  page: Globe, slides: Presentation, sound: Music, film: Film, archive: Archive,
};

const BY_EXTENSION: Record<string, FileKind> = {
  csv: "table", tsv: "table",
  json: "data", jsonc: "data", jsonl: "data", yaml: "data", yml: "data", toml: "data", xml: "data", ini: "data", env: "data", lock: "data",
  txt: "text", log: "text", rst: "text",
  svg: "picture", bmp: "picture", ico: "picture",
  mp3: "sound", wav: "sound", ogg: "sound", flac: "sound", m4a: "sound",
  zip: "archive", gz: "archive", tar: "archive", tgz: "archive", "7z": "archive", xz: "archive",
};

/** Pictures and videos: they open in the center, where there is room to look at them. */
export const isMediaPath = (path: string) => ["picture", "film"].includes(fileKind(path));

/** What a file is, by its name: enough to tell a table from a text in a list. */
export function fileKind(path: string): FileKind {
  const name = path.split(/[\\/]/).pop() ?? path;
  const extension = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (!extension) return "text";
  if (extension in BY_EXTENSION) return BY_EXTENSION[extension]!;
  const route = contentTypeFor(name);
  switch (typeof route === "string" ? null : route.fileType) {
    case "markdown": case "document": return "text";
    case "html": return "page";
    case "pdf": return "pdf";
    case "image": return "picture";
    case "video": return "film";
    case "spreadsheet": return "table";
    case "presentation": return "slides";
  }
  return "code";
}

export function FileKindIcon({ path }: { path: string }) {
  const kind = fileKind(path);
  const Icon = ICONS[kind];
  return <Icon aria-hidden="true" data-file-kind={kind} />;
}
