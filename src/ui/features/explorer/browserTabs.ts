export type BrowserContentType =
  | "url"
  | "live";
export type FileDomainType =
  | "code"
  | "markdown"
  | "html"
  | "pdf"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "image"
  | "video";
export type ContentRoute =
  | BrowserContentType
  | Readonly<{ domain: "files"; fileType: FileDomainType }>;

export type BrowserTabMode = "preview" | "source" | "edit";

export type BrowserTabSource =
  Readonly<{ kind: "url"; url: string }>;

export type BrowserTabCapabilities = Readonly<{
  editable: boolean;
  annotatable: boolean;
  agentDrivable: boolean;
}>;

export type BrowserTab = Readonly<{
  id: string;
  title: string;
  contentType: BrowserContentType;
  source: BrowserTabSource;
  mode: BrowserTabMode;
  dirty: boolean;
  capabilities: BrowserTabCapabilities;
}>;

const CODE_EXTENSIONS = new Set([
  "c",
  "cc",
  "cjs",
  "cpp",
  "css",
  "go",
  "js",
  "json",
  "jsx",
  "mjs",
  "py",
  "rs",
  "ts",
  "tsx",
  "toml",
  "yaml",
  "yml",
]);

export function contentTypeFor(pathOrUrl: string, mimeType?: string): ContentRoute {
  if (isHttpUrl(pathOrUrl)) {
    const url = new URL(pathOrUrl);
    return isLocalhost(url.hostname) ? "live" : "url";
  }

  const mime = mimeType?.toLowerCase() ?? "";
  if (mime) {
    if (mime.includes("markdown")) return { domain: "files", fileType: "markdown" };
    if (mime.includes("html")) return { domain: "files", fileType: "html" };
    if (mime.includes("pdf")) return { domain: "files", fileType: "pdf" };
    if (mime.startsWith("image/")) return { domain: "files", fileType: "image" };
    if (mime.startsWith("video/")) return { domain: "files", fileType: "video" };
    if (mime.includes("spreadsheet") || mime.includes("excel")) {
      return { domain: "files", fileType: "spreadsheet" };
    }
    if (mime.includes("presentation") || mime.includes("powerpoint")) {
      return { domain: "files", fileType: "presentation" };
    }
    if (mime.includes("wordprocessingml") || mime.includes("msword")) {
      return { domain: "files", fileType: "document" };
    }
  }

  const extension = fileExtension(pathOrUrl).toLowerCase();
  if (extension === "md" || extension === "markdown" || extension === "mdx") {
    return { domain: "files", fileType: "markdown" };
  }
  if (extension === "html" || extension === "htm") return { domain: "files", fileType: "html" };
  if (extension === "pdf") return { domain: "files", fileType: "pdf" };
  if (extension === "docx" || extension === "doc") return { domain: "files", fileType: "document" };
  if (extension === "xlsx" || extension === "xls") return { domain: "files", fileType: "spreadsheet" };
  if (extension === "pptx" || extension === "ppt") return { domain: "files", fileType: "presentation" };
  if (["apng", "avif", "gif", "jpeg", "jpg", "png", "webp"].includes(extension)) {
    return { domain: "files", fileType: "image" };
  }
  if (["mp4", "m4v", "webm", "mov", "mkv", "ogv"].includes(extension)) return { domain: "files", fileType: "video" };
  return { domain: "files", fileType: CODE_EXTENSIONS.has(extension) ? "code" : "code" };
}

export function browserTabFromSource(
  pathOrUrl: string,
  options: { mimeType?: string; dirty?: boolean } = {},
): BrowserTab {
  if (!isHttpUrl(pathOrUrl)) {
    throw new Error("Path sources are Files tabs.");
  }
  const contentType = contentTypeFor(pathOrUrl, options.mimeType);
  if (typeof contentType !== "string") {
    throw new Error("Path sources are Files tabs.");
  }
  return {
    id: `url:${pathOrUrl}`,
    title: titleForSource(pathOrUrl),
    contentType,
    source: { kind: "url", url: pathOrUrl },
    mode: defaultModeFor(contentType),
    dirty: options.dirty ?? false,
    capabilities: capabilitiesFor(contentType),
  };
}

export function capabilitiesFor(contentType: BrowserContentType): BrowserTabCapabilities {
  switch (contentType) {
    case "url":
    case "live":
      return { editable: false, annotatable: false, agentDrivable: true };
  }
}

function defaultModeFor(_contentType: BrowserContentType): BrowserTabMode {
  return "preview";
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function titleForSource(value: string): string {
  if (isHttpUrl(value)) return new URL(value).host;
  return value.split(/[\\/]/).pop() || value;
}

function fileExtension(value: string): string {
  const name = value.split(/[\\/]/).pop() ?? value;
  if (!name.includes(".")) return "";
  return name.split(".").pop() ?? "";
}
