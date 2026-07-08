export type BrowserContentType =
  | "html"
  | "pdf"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "image"
  | "url"
  | "live";
export type FileDomainType = "code" | "markdown";
export type ContentRoute =
  | BrowserContentType
  | Readonly<{ domain: "files"; fileType: FileDomainType }>;

export type BrowserTabMode = "preview" | "source" | "edit";

export type BrowserTabSource =
  | Readonly<{ kind: "path"; path: string }>
  | Readonly<{ kind: "url"; url: string }>;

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
    if (mime.includes("html")) return "html";
    if (mime.includes("pdf")) return "pdf";
    if (mime.startsWith("image/")) return "image";
    if (mime.includes("spreadsheet") || mime.includes("excel")) return "spreadsheet";
    if (mime.includes("presentation") || mime.includes("powerpoint")) return "presentation";
    if (mime.includes("wordprocessingml") || mime.includes("msword")) return "document";
  }

  const extension = fileExtension(pathOrUrl).toLowerCase();
  if (extension === "md" || extension === "markdown" || extension === "mdx") {
    return { domain: "files", fileType: "markdown" };
  }
  if (extension === "html" || extension === "htm") return "html";
  if (extension === "pdf") return "pdf";
  if (extension === "docx" || extension === "doc") return "document";
  if (extension === "xlsx" || extension === "xls") return "spreadsheet";
  if (extension === "pptx" || extension === "ppt") return "presentation";
  if (["apng", "avif", "gif", "jpeg", "jpg", "png", "webp"].includes(extension)) return "image";
  return { domain: "files", fileType: CODE_EXTENSIONS.has(extension) ? "code" : "code" };
}

export function browserTabFromSource(
  pathOrUrl: string,
  options: { mimeType?: string; dirty?: boolean } = {},
): BrowserTab {
  const sourceKind = isHttpUrl(pathOrUrl) ? "url" : "path";
  const contentType = contentTypeFor(pathOrUrl, options.mimeType);
  if (typeof contentType !== "string") {
    throw new Error("File-domain sources are not browser tabs.");
  }
  return {
    id: `${sourceKind}:${pathOrUrl}`,
    title: titleForSource(pathOrUrl),
    contentType,
    source: sourceKind === "url"
      ? { kind: "url", url: pathOrUrl }
      : { kind: "path", path: pathOrUrl },
    mode: defaultModeFor(contentType),
    dirty: options.dirty ?? false,
    capabilities: capabilitiesFor(contentType),
  };
}

export function capabilitiesFor(contentType: BrowserContentType): BrowserTabCapabilities {
  switch (contentType) {
    case "html":
      return { editable: true, annotatable: false, agentDrivable: false };
    case "pdf":
      return { editable: false, annotatable: true, agentDrivable: false };
    case "document":
    case "spreadsheet":
    case "presentation":
      return { editable: true, annotatable: false, agentDrivable: false };
    case "url":
    case "live":
      return { editable: false, annotatable: false, agentDrivable: true };
    case "image":
      return { editable: false, annotatable: false, agentDrivable: false };
  }
}

function defaultModeFor(contentType: BrowserContentType): BrowserTabMode {
  if (contentType === "spreadsheet" || contentType === "document" || contentType === "presentation") {
    return "edit";
  }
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
