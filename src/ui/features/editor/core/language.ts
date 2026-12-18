import { Language, LanguageSupport } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import type { EditorLanguage } from "./types";

export type { EditorLanguage };

/** Languages that have a built-in lazy-loaded syntax grammar. */
export type SyntaxLanguage = Exclude<EditorLanguage, "plain">;

export type LanguageLoaderFn = () => Promise<Extension>;

export interface LanguageRegistry {
  cached(language: EditorLanguage): Extension | null;
  load(language: EditorLanguage): Promise<Extension | null>;
  reset(): void;
}

// Map lookup is prototype-safe: suffixes like `.constructor` or `.__proto__`
// never resolve through Object.prototype.
const EXTENSION_TO_LANGUAGE: ReadonlyMap<string, SyntaxLanguage> = new Map<string, SyntaxLanguage>([
  // JavaScript / TypeScript
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  // Markdown
  ["md", "markdown"],
  ["mdx", "markdown"],
  ["markdown", "markdown"],
  // Python
  ["py", "python"],
  ["pyi", "python"],
  // JSON / JSONC
  ["json", "json"],
  ["jsonc", "json"],
  // YAML
  ["yml", "yaml"],
  ["yaml", "yaml"],
  // TOML
  ["toml", "toml"],
  // CSS / SCSS
  ["css", "css"],
  ["scss", "scss"],
  // HTML / XML / SVG
  ["html", "html"],
  ["htm", "html"],
  ["xml", "html"],
  ["svg", "html"],
  // Rust
  ["rs", "rust"],
  // Go
  ["go", "go"],
  // Shell
  ["sh", "shell"],
  ["bash", "shell"],
  ["zsh", "shell"],
  ["ksh", "shell"],
  // SQL
  ["sql", "sql"],
]);

/**
 * Returns the syntax-highlighting language for a file path by extension, or
 * `null` when the file should render as plain text with no grammar loaded.
 */
export function syntaxLanguageForPath(path: string): SyntaxLanguage | null {
  if (!path) return null;
  const lastSlash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const baseName = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const lastDot = baseName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === baseName.length - 1) return null;
  const ext = baseName.slice(lastDot + 1).toLowerCase();
  return EXTENSION_TO_LANGUAGE.get(ext) ?? null;
}

export function languageForPath(path: string): EditorLanguage {
  return syntaxLanguageForPath(path) ?? "plain";
}

const FENCE_ALIASES: ReadonlyMap<string, SyntaxLanguage> = new Map<string, SyntaxLanguage>([
  ...EXTENSION_TO_LANGUAGE.entries(),
  ["javascript", "javascript"],
  ["typescript", "typescript"],
  ["python", "python"],
  ["shell", "shell"],
  ["shellscript", "shell"],
  ["console", "shell"],
  ["rust", "rust"],
  ["golang", "go"],
]);

/**
 * Resolve a Markdown code-fence info language (e.g. `bash`, `ts`, `py`, `json`)
 * to a built-in editor syntax grammar, or `null` when unknown / plain text.
 */
export function syntaxLanguageForFence(fenceLang: string): SyntaxLanguage | null {
  const clean = fenceLang.trim().toLowerCase();
  if (!clean) return null;
  return FENCE_ALIASES.get(clean) ?? null;
}

/** Extract the underlying CodeMirror `Language` (parser) from a loaded editor extension. */
export function extractHighlightLanguage(extension: Extension | null): Language | null {
  if (!extension) return null;
  if (extension instanceof Language) return extension;
  if (extension instanceof LanguageSupport) return extension.language;
  return null;
}

// Each built-in language lives behind a literal dynamic import so Vite emits a
// separate lazy chunk per grammar and keeps initial editor startup lean.
// Syntax highlighting only — no linting or diagnostics extensions are loaded.
const BUILTIN_LOADERS: Readonly<Record<SyntaxLanguage, LanguageLoaderFn>> = {
  javascript: () => import("./languages/javascript").then((m) => m.javascriptLanguage()),
  typescript: () => import("./languages/javascript").then((m) => m.typescriptLanguage()),
  markdown: () => import("./languages/markdown").then((m) => m.markdownLanguage()),
  python: () => import("./languages/python").then((m) => m.pythonLanguage()),
  json: () => import("./languages/json").then((m) => m.jsonLanguage()),
  yaml: () => import("./languages/yaml").then((m) => m.yamlLanguage()),
  toml: () => import("./languages/toml").then((m) => m.tomlLanguage()),
  css: () => import("./languages/css").then((m) => m.cssLanguage()),
  scss: () => import("./languages/scss").then((m) => m.scssLanguage()),
  html: () => import("./languages/html").then((m) => m.htmlLanguage()),
  rust: () => import("./languages/rust").then((m) => m.rustLanguage()),
  go: () => import("./languages/go").then((m) => m.goLanguage()),
  shell: () => import("./languages/shell").then((m) => m.shellLanguage()),
  sql: () => import("./languages/sql").then((m) => m.sqlLanguage()),
};

export function createLanguageRegistry(
  loaders: Readonly<Record<SyntaxLanguage, LanguageLoaderFn>> = BUILTIN_LOADERS,
): LanguageRegistry {
  const resolved = new Map<SyntaxLanguage, Extension>();
  const inFlight = new Map<SyntaxLanguage, Promise<Extension>>();

  return {
    cached(language: EditorLanguage): Extension | null {
      if (language === "plain") return null;
      return resolved.get(language) ?? null;
    },

    load(language: EditorLanguage): Promise<Extension | null> {
      if (language === "plain") return Promise.resolve(null);
      if (!Object.prototype.hasOwnProperty.call(loaders, language)) {
        return Promise.resolve(null);
      }
      const hit = resolved.get(language);
      if (hit !== undefined) return Promise.resolve(hit);
      const pending = inFlight.get(language);
      if (pending) return pending;

      const loader = loaders[language];
      const promise = loader().then(
        (extension) => {
          resolved.set(language, extension);
          inFlight.delete(language);
          return extension;
        },
        (error) => {
          inFlight.delete(language);
          throw error;
        },
      );
      inFlight.set(language, promise);
      return promise;
    },

    reset(): void {
      resolved.clear();
      inFlight.clear();
    },
  };
}

const defaultRegistry = createLanguageRegistry();

export function cachedLanguageSupport(language: EditorLanguage): Extension | null {
  return defaultRegistry.cached(language);
}

export function loadLanguageSupport(language: EditorLanguage): Promise<Extension | null> {
  return defaultRegistry.load(language);
}

export function resetLanguageCacheForTesting(): void {
  defaultRegistry.reset();
}
