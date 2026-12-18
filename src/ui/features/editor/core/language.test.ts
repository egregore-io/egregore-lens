import { EditorState, type Extension } from "@codemirror/state";
import { syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cachedLanguageSupport,
  createLanguageRegistry,
  extractHighlightLanguage,
  languageForPath,
  loadLanguageSupport,
  resetLanguageCacheForTesting,
  syntaxLanguageForFence,
  syntaxLanguageForPath,
  type LanguageLoaderFn,
  type SyntaxLanguage,
} from "./language";
import { lensHighlightStyle } from "./theme";

const ALL_SYNTAX_LANGUAGES: readonly SyntaxLanguage[] = [
  "javascript",
  "typescript",
  "markdown",
  "python",
  "json",
  "yaml",
  "toml",
  "css",
  "scss",
  "html",
  "rust",
  "go",
  "shell",
  "sql",
];

function collectTokens(code: string, extension: Extension): Array<{ text: string; classes: string }> {
  const state = EditorState.create({
    doc: code,
    extensions: [extension, syntaxHighlighting(lensHighlightStyle)],
  });
  const tree = syntaxTree(state);
  const tokens: Array<{ text: string; classes: string }> = [];
  highlightTree(tree, lensHighlightStyle, (from, to, classes) => {
    tokens.push({ text: code.slice(from, to), classes });
  });
  return tokens;
}

afterEach(() => {
  resetLanguageCacheForTesting();
});

describe("syntaxLanguageForPath and languageForPath", () => {
  const cases: ReadonlyArray<readonly [string, SyntaxLanguage]> = [
    // JavaScript
    ["/repo/app.js", "javascript"],
    ["/repo/App.jsx", "javascript"],
    ["/repo/mod.mjs", "javascript"],
    ["/repo/legacy.cjs", "javascript"],
    // TypeScript
    ["/repo/app.ts", "typescript"],
    ["/repo/App.tsx", "typescript"],
    ["/repo/mod.mts", "typescript"],
    ["/repo/legacy.cts", "typescript"],
    ["/repo/types.d.ts", "typescript"],
    // Markdown
    ["/repo/README.md", "markdown"],
    ["/repo/docs.mdx", "markdown"],
    ["/repo/notes.markdown", "markdown"],
    // Python
    ["/repo/main.py", "python"],
    ["/repo/stubs.pyi", "python"],
    // JSON / JSONC
    ["/repo/package.json", "json"],
    ["/repo/tsconfig.jsonc", "json"],
    ["/repo/.eslintrc.json", "json"],
    // YAML
    ["/repo/config.yml", "yaml"],
    ["/repo/workflow.yaml", "yaml"],
    // TOML
    ["/repo/Cargo.toml", "toml"],
    // CSS / SCSS
    ["/repo/styles.css", "css"],
    ["/repo/theme.scss", "scss"],
    // HTML / XML / SVG
    ["/repo/index.html", "html"],
    ["/repo/legacy.htm", "html"],
    ["/repo/feed.xml", "html"],
    ["/repo/logo.svg", "html"],
    // Rust
    ["/repo/lib.rs", "rust"],
    // Go
    ["/repo/server.go", "go"],
    // Shell
    ["/repo/deploy.sh", "shell"],
    ["/repo/init.bash", "shell"],
    ["/repo/env.zsh", "shell"],
    ["/repo/compat.ksh", "shell"],
    // SQL
    ["/repo/schema.sql", "sql"],
  ];

  it.each(cases)("maps %s to %s", (filePath, expected) => {
    expect(syntaxLanguageForPath(filePath)).toBe(expected);
    expect(languageForPath(filePath)).toBe(expected);
  });

  it("matches extensions case-insensitively and across Windows path separators", () => {
    expect(syntaxLanguageForPath("/repo/DATA.JSON")).toBe("json");
    expect(syntaxLanguageForPath("C:\\src\\MAIN.RS")).toBe("rust");
    expect(syntaxLanguageForPath("/repo/QUERY.SQL")).toBe("sql");
    expect(syntaxLanguageForPath("/repo/Config.YAML")).toBe("yaml");
    expect(syntaxLanguageForPath("/repo/Cargo.TOML")).toBe("toml");
    expect(syntaxLanguageForPath("/repo/Build.SH")).toBe("shell");
    expect(syntaxLanguageForPath("/repo/Page.HTML")).toBe("html");
    expect(syntaxLanguageForPath("/repo/Theme.CSS")).toBe("css");
    expect(syntaxLanguageForPath("/repo/Theme.SCSS")).toBe("scss");
    expect(syntaxLanguageForPath("/repo/App.TSX")).toBe("typescript");
    expect(syntaxLanguageForPath("/repo/Server.Go")).toBe("go");
    expect(syntaxLanguageForPath("/repo/Script.Py")).toBe("python");
    expect(syntaxLanguageForPath("/repo/Notes.MD")).toBe("markdown");
  });

  it("returns null (plain) for unknown, plain-text, and extensionless paths", () => {
    const plainPaths = [
      "/repo/notes.txt",
      "/repo/output.log",
      "/repo/README",
      "/repo/Makefile",
      "/repo/archive.unknown",
      "/repo/folder.rs/README",
      "/repo/.json",
      "/repo/trailing.",
      "/repo/file.constructor",
      "/repo/file.__proto__",
      "/repo/file.toString",
      "",
    ];
    for (const filePath of plainPaths) {
      expect(syntaxLanguageForPath(filePath), filePath).toBeNull();
      expect(languageForPath(filePath), filePath).toBe("plain");
    }
  });

  it("ignores Object.prototype keys if forced into loadLanguageSupport", async () => {
    expect(await loadLanguageSupport("constructor" as never)).toBeNull();
    expect(await loadLanguageSupport("__proto__" as never)).toBeNull();
  });
});

describe("createLanguageRegistry lazy loading and caching", () => {
  function makeStubLoaders() {
    const calls: Record<SyntaxLanguage, number> = Object.fromEntries(
      ALL_SYNTAX_LANGUAGES.map((lang) => [lang, 0]),
    ) as Record<SyntaxLanguage, number>;
    const loaders = Object.fromEntries(
      ALL_SYNTAX_LANGUAGES.map((lang) => [
        lang,
        vi.fn<LanguageLoaderFn>(async () => {
          calls[lang] += 1;
          return [];
        }),
      ]),
    ) as Record<SyntaxLanguage, ReturnType<typeof vi.fn<LanguageLoaderFn>>>;
    return { calls, loaders };
  }

  it("does not invoke any loader for plain text and only loads requested languages", async () => {
    const { calls, loaders } = makeStubLoaders();
    const registry = createLanguageRegistry(loaders);

    expect(await registry.load("plain")).toBeNull();
    expect(registry.cached("plain")).toBeNull();
    for (const lang of ALL_SYNTAX_LANGUAGES) {
      expect(calls[lang]).toBe(0);
    }

    const rustExt = await registry.load("rust");
    expect(rustExt).not.toBeNull();
    expect(calls.rust).toBe(1);
    expect(registry.cached("rust")).toBe(rustExt);

    // Repeat loads return the cached extension without calling the loader again.
    expect(await registry.load("rust")).toBe(rustExt);
    expect(calls.rust).toBe(1);

    // Unrequested languages were never loaded.
    expect(calls.sql).toBe(0);
    expect(calls.json).toBe(0);
    expect(calls.go).toBe(0);
  });

  it("deduplicates concurrent loads for the same language", async () => {
    let resolveSql!: (ext: Extension) => void;
    const { loaders } = makeStubLoaders();
    const sqlExt: Extension = [];
    loaders.sql = vi.fn(
      () =>
        new Promise<Extension>((resolve) => {
          resolveSql = resolve;
        }),
    );

    const registry = createLanguageRegistry(loaders);
    const first = registry.load("sql");
    const second = registry.load("sql");
    expect(loaders.sql).toHaveBeenCalledTimes(1);

    resolveSql(sqlExt);
    expect(await first).toBe(sqlExt);
    expect(await second).toBe(sqlExt);
  });

  it("clears in-flight state on failure so a subsequent retry can succeed", async () => {
    const { loaders } = makeStubLoaders();
    let attempt = 0;
    const recovered: Extension = [];
    loaders.toml = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("chunk load failed");
      return recovered;
    });

    const registry = createLanguageRegistry(loaders);
    await expect(registry.load("toml")).rejects.toThrow("chunk load failed");
    expect(registry.cached("toml")).toBeNull();

    expect(await registry.load("toml")).toBe(recovered);
    expect(loaders.toml).toHaveBeenCalledTimes(2);
    expect(registry.cached("toml")).toBe(recovered);
  });
});

describe("built-in lazy language grammars produce syntax tokens without warnings", () => {
  const samples: Readonly<Record<SyntaxLanguage, { code: string; expectedTokens: readonly string[] }>> = {
    javascript: {
      code: '// js\nconst count = 42;\nexport function greet(name) { return "hi"; }',
      expectedTokens: ["// js", "const", "42", '"hi"'],
    },
    typescript: {
      code: '// ts\ninterface User { id: number; }\nconst ok: boolean = true;',
      expectedTokens: ["// ts", "interface", "const", "true"],
    },
    markdown: {
      code: "# Heading\n\nSome **bold** text and [link](https://example.com).",
      expectedTokens: ["Heading", "bold", "https://example.com"],
    },
    python: {
      code: '# py\ndef compute(n):\n    return True if n > 0 else "none"\n',
      expectedTokens: ["# py", "def", "return", "True", '"none"'],
    },
    json: {
      code: '{\n  // jsonc note\n  "name": "lens",\n  "count": 3,\n  "enabled": true,\n  "empty": null\n}',
      expectedTokens: ["// jsonc note", '"name"', '"lens"', "3", "true", "null"],
    },
    yaml: {
      code: "---\n# config\nservice: lens\nport: 1463\nenabled: true\nscript: |\n  echo hello\n",
      expectedTokens: ["---", "# config", "service", "1463", "true", "  echo hello"],
    },
    toml: {
      code: '# cargo\n[package]\nname = "lens"\nversion = 2\nactive = true\ndesc = """\nmulti\nline"""\n',
      expectedTokens: ["# cargo", "package", "name", '"lens"', "2", "true"],
    },
    css: {
      code: "/* style */\n.panel { display: grid; gap: 12px; color: inherit; }\n",
      expectedTokens: ["/* style */", "display", "12"],
    },
    scss: {
      code: "// SCSS theme\n$accent: blue;\n@mixin badge {\n  /* block */\n  &:hover { color: $accent; padding: 8px; }\n}\n.card { @include badge; }\n",
      expectedTokens: ["// SCSS theme", "$accent", "@mixin", "/* block */", "color", "8px", "@include"],
    },
    html: {
      code: '<!-- doc -->\n<svg viewBox="0 0 10 10"><path d="M0 0" /></svg>\n',
      expectedTokens: ["<!-- doc -->", "svg", "viewBox", '"0 0 10 10"'],
    },
    rust: {
      code: '/* outer /* nested */ */\n#[derive(Debug)]\npub fn main() -> Option<usize> {\n    let s = r#"raw"#;\n    println!("ok");\n    Some(42usize)\n}\n',
      expectedTokens: ["/* outer /* nested */ */", "pub", "fn", "Option", "usize", 'r#"raw"#', "Some", "42usize"],
    },
    go: {
      code: '// go\npackage main\nfunc run() error {\n\tmsg := `raw`\n\treturn nil\n}\n',
      expectedTokens: ["// go", "package", "func", "error", "`raw`", "return", "nil"],
    },
    shell: {
      code: '#!/usr/bin/env bash\n# deploy\nexport MODE="prod"\nif true; then\n  echo --verbose $MODE\nfi\n',
      expectedTokens: ["#!/usr/bin/env bash", "# deploy", "export", "MODE", '"prod"', "if", "true", "echo", "--verbose", "$MODE", "fi"],
    },
    sql: {
      code: "-- query\nSELECT id, COUNT(*) FROM users WHERE active = TRUE AND name != 'guest' LIMIT 10;\n",
      expectedTokens: ["-- query", "SELECT", "COUNT", "FROM", "WHERE", "TRUE", "'guest'", "LIMIT", "10"],
    },
  };

  it.each(ALL_SYNTAX_LANGUAGES)("loads and tokenizes %s cleanly", async (language) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(cachedLanguageSupport(language)).toBeNull();
      const extension = await loadLanguageSupport(language);
      expect(extension).not.toBeNull();
      expect(cachedLanguageSupport(language)).toBe(extension);

      const { code, expectedTokens } = samples[language];
      const tokens = collectTokens(code, extension!);
      expect(tokens.length).toBeGreaterThan(0);

      for (const expected of expectedTokens) {
        const matched = tokens.some((token) => token.text.includes(expected));
        expect(matched, `${language}: expected highlighted token containing ${JSON.stringify(expected)}`).toBe(true);
      }
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("handles unterminated constructs and arbitrary punctuation cleanly without stalling", async () => {
    const gnarly = '/* unterminated\n"""unterminated\nr###"raw\n\'single\n`backtick\n:::[[[###$$$';
    for (const language of ALL_SYNTAX_LANGUAGES) {
      const extension = await loadLanguageSupport(language);
      expect(extension).not.toBeNull();
      const tokens = collectTokens(gnarly, extension!);
      expect(Array.isArray(tokens)).toBe(true);
    }
  });

  it("resumes normal shell tokenization after quoted, unquoted, escaped, and tab-stripped heredocs", async () => {
    const extension = await loadLanguageSupport("shell");
    expect(extension).not.toBeNull();

    const control = collectTokens("export MODE=prod\necho done\n", extension!);
    const exportClass = control.find((t) => t.text === "export")?.classes;
    const echoClass = control.find((t) => t.text === "echo")?.classes;
    expect(exportClass).toBeTruthy();
    expect(echoClass).toBeTruthy();

    const heredocCases: ReadonlyArray<readonly [string, string]> = [
      [
        "single-quoted delimiter with apostrophe in body",
        "cat <<'EOF'\nIt's literal text\nEOF\nexport MODE=prod\necho done\n",
      ],
      [
        "double-quoted delimiter with unclosed double quote in body",
        'cat <<"EOF"\n"unclosed literal\nEOF\nexport MODE=prod\necho done\n',
      ],
      [
        "tab-stripped quoted delimiter (<<-'EOF')",
        "cat <<-'EOF'\n\tIt's indented literal\n\tEOF\nexport MODE=prod\necho done\n",
      ],
      [
        "tab-stripped unquoted delimiter (<<-EOF) ignores space-indented lookalike",
        "cat <<-EOF\n  EOF\n\tIt's still inside\n\tEOF\nexport MODE=prod\necho done\n",
      ],
      [
        "backslash-escaped delimiter (<<\\EOF)",
        "cat <<\\EOF\nIt's escaped\nEOF\nexport MODE=prod\necho done\n",
      ],
      [
        "piped heredoc opener and blank line inside body",
        "cat <<'EOF' | grep literal\n\nIt's literal text\nEOF\nexport MODE=prod\necho done\n",
      ],
      [
        "here-string (<<<) does not start a heredoc",
        'grep x <<< "it\'s inline"\nexport MODE=prod\necho done\n',
      ],
    ];

    for (const [label, script] of heredocCases) {
      const tokens = collectTokens(script, extension!);
      expect(tokens.find((t) => t.text === "export")?.classes, label).toBe(exportClass);
      expect(tokens.find((t) => t.text === "echo")?.classes, label).toBe(echoClass);
    }
  });

  it("highlights SCSS single-line comments with the same comment style as block comments", async () => {
    const extension = await loadLanguageSupport("scss");
    expect(extension).not.toBeNull();

    const tokens = collectTokens(
      "// SCSS theme\n/* block comment */\n$accent: blue;\n@use 'sass:math';\n",
      extension!,
    );
    const lineComment = tokens.find((t) => t.text === "// SCSS theme");
    const blockComment = tokens.find((t) => t.text === "/* block comment */");
    expect(lineComment?.classes).toBeTruthy();
    expect(lineComment?.classes).toBe(blockComment?.classes);
  });

  it("maps Markdown code-fence aliases and extracts a parser Language for all 14 built-in grammars", async () => {
    const aliasCases: ReadonlyArray<readonly [string, SyntaxLanguage | null]> = [
      ["bash", "shell"],
      ["sh", "shell"],
      ["zsh", "shell"],
      ["shell", "shell"],
      ["shellscript", "shell"],
      ["console", "shell"],
      ["JSON", "json"],
      ["jsonc", "json"],
      ["yml", "yaml"],
      ["yaml", "yaml"],
      ["toml", "toml"],
      ["css", "css"],
      ["scss", "scss"],
      ["html", "html"],
      ["xml", "html"],
      ["svg", "html"],
      ["rs", "rust"],
      ["rust", "rust"],
      ["go", "go"],
      ["golang", "go"],
      ["sql", "sql"],
      ["py", "python"],
      ["python", "python"],
      ["ts", "typescript"],
      ["tsx", "typescript"],
      ["typescript", "typescript"],
      ["js", "javascript"],
      ["jsx", "javascript"],
      ["javascript", "javascript"],
      ["md", "markdown"],
      ["markdown", "markdown"],
      ["text", null],
      ["plaintext", null],
      ["", null],
      ["constructor", null],
      ["__proto__", null],
    ];
    for (const [fence, expected] of aliasCases) {
      expect(syntaxLanguageForFence(fence), fence).toBe(expected);
    }

    for (const lang of ALL_SYNTAX_LANGUAGES) {
      const ext = await loadLanguageSupport(lang);
      const parsed = extractHighlightLanguage(ext);
      expect(parsed, lang).not.toBeNull();
      expect(typeof parsed!.parser.parse, lang).toBe("function");
    }
    expect(extractHighlightLanguage(null)).toBeNull();
  });
});
