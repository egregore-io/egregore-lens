import {
  Children,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Code2 } from "lucide-react";
import { MermaidFence } from "./MermaidFence";
import { useLensRuntimeOptional } from "@/runtime";
import { toast } from "@/stores/toasts";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { fileLoader } from "@/ui/features/references/chips/referenceLoaders";
import { openFileInApp } from "@/ui/features/references/chips/referenceSource";
import { ChatFileOpenContext, openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import type { Language } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import {
  OperatorCodeRunButton,
  OperatorShellFence,
  resolveOperatorRunLanguage,
} from "./operatorCodeRun";

type ChatCodeBlockProps = ComponentProps<"code"> & {
  "data-block"?: string | boolean;
  "data-filename"?: string;
  "data-lens-shell-fence"?: string;
  node?: unknown;
};

type HighlightRange = {
  className: string;
  from: number;
  to: number;
};

const ITALIC_FONT_STYLE = ["ital", "ic"].join("") as CSSProperties["fontStyle"];

export function ChatCodeBlock(props: ChatCodeBlockProps) {
  const {
    children,
    className,
    node,
    "data-block": dataBlock,
    "data-filename": explicitFileName,
    "data-lens-shell-fence": shellFenceNonce,
    ...codeProps
  } = props;

  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const runtime = useLensRuntimeOptional();
  const layout = useLayoutPortOptional();
  const fromChat = useContext(ChatFileOpenContext);
  const runScope = useContext(OperatorShellFence);
  const languageName = languageNameFromClass(className);
  const fileName = fileNameFromFence(explicitFileName, className, node);
  const [verifiedPath, setVerifiedPath] = useState<string | null>(null);
  useEffect(() => {
    if (!fileName || !runtime?.workspace?.readFile) {
      setVerifiedPath(null);
      return;
    }
    const controller = new AbortController();
    void fileLoader(fileName, runtime)(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (
        result.status === "ready" &&
        typeof result.data.canonicalPath === "string" &&
        result.data.canonicalPath.trim().length > 0
      ) {
        setVerifiedPath(result.data.canonicalPath.trim());
      } else {
        setVerifiedPath(null);
      }
    });
    return () => controller.abort();
  }, [fileName, runtime]);
  const openVerifiedFile = () => {
    if (!verifiedPath) return;
    if (fromChat) openChatFileInRail(verifiedPath);
    else openFileInApp(verifiedPath, layout);
  };
  const code = childrenToText(children).replace(/\n$/, "");

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1300);
    } catch (error) {
      toast({ kind: "error", message: `Could not copy code. ${String(error)}` });
    }
  };

  if (!dataBlock && !languageName) {
    return (
      <code className={className} {...codeProps}>
        {children}
      </code>
    );
  }

  const lines = highlightCodeLines(code, languageName);
  const gutterDigits = String(lines.length).length;
  const runLanguage = resolveOperatorRunLanguage(languageName, code);

  const renderSource = () => (
    <pre className="lens-chat-code-block">
      <code
        className={className}
        data-language={languageName || undefined}
        style={{ "--code-gutter": `${gutterDigits}ch` } as CSSProperties}
        {...codeProps}
      >
        {lines.map((line, index) => (
          <span className="lens-chat-code-line" key={index}>
            <span aria-hidden="true" className="lens-chat-code-lineno">
              {index + 1}
            </span>
            <span className="lens-chat-code-linebody">
              {line.length > 0 ? line : "\n"}
            </span>
          </span>
        ))}
      </code>
    </pre>
  );
  return (
    <div className="lens-chat-code" data-language={languageName || undefined}>
      <div className="lens-chat-code__head">
        <span
          className="lens-chat-code__lang"
          data-has-filename={fileName ? "true" : undefined}
          title={fileName ?? undefined}
        >
          {fileName || languageName || (runLanguage === "shell" ? "shell" : "code")}
        </span>
        {verifiedPath ? (
          <button
            className="lens-chat-code__copy lens-chat-code__open"
            data-testid="chat-code-open-file"
            title={`Open ${fileName}`}
            onClick={openVerifiedFile}
            type="button"
          >
            <Code2 aria-hidden="true" size={12} />
            <span>Open</span>
          </button>
        ) : null}
        {dataBlock && runScope && shellFenceNonce === runScope.nonce && runLanguage
          ? <OperatorCodeRunButton command={code} language={runLanguage} transcript={runScope.transcript} />
          : null}
        <button
          className="lens-chat-code__copy"
          onClick={() => void copyCode()}
          type="button"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {languageName === "mermaid"
        ? <MermaidFence key={code} source={code}>{renderSource()}</MermaidFence>
        : renderSource()}
    </div>
  );
}

/* Per-line highlight output: every fenced code-card renders a numbered gutter
 * (wire dcCodeBlock), so tokens are emitted line by line. A token that
 * spans a newline (block comments, template strings) is split across the
 * lines it covers. */
function highlightCodeLines(code: string, languageName: string): ReactNode[][] {
  const lines: ReactNode[][] = [[]];
  let key = 0;
  const pushText = (text: string, className?: string) => {
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (!part) return;
      const line = lines[lines.length - 1]!;
      line.push(
        className ? (
          <span
            className={className}
            key={key++}
            style={styleForTokenClasses(className)}
          >
            {part}
          </span>
        ) : (
          part
        ),
      );
    });
  };

  const language = languageForName(languageName);
  const ranges: HighlightRange[] = [];
  if (language) {
    highlightTree(
      language.parser.parse(code),
      classHighlighter,
      (from, to, className) => {
        ranges.push({ className, from, to });
      },
    );
  }
  if (ranges.length === 0) {
    pushText(code);
    return lines;
  }

  let cursor = 0;
  ranges
    .sort((left, right) => left.from - right.from || right.to - left.to)
    .forEach((range) => {
      if (range.to <= cursor) return;
      const from = Math.max(range.from, cursor);
      if (from > cursor) {
        pushText(code.slice(cursor, from));
      }
      pushText(code.slice(from, range.to), range.className);
      cursor = range.to;
    });
  if (cursor < code.length) {
    pushText(code.slice(cursor));
  }
  return lines;
}

function childrenToText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return childrenToText(child.props.children);
      }
      return "";
    })
    .join("");
}

function languageNameFromClass(className: string | undefined): string {
  const match = /\blanguage-([\w+-]+)/.exec(className ?? "");
  return match?.[1]?.toLowerCase() ?? "";
}

function fileNameFromFence(
  explicit: string | undefined,
  className: string | undefined,
  node: unknown,
): string | null {
  if (explicit && explicit.trim()) return explicit.trim();
  const classMatch = /\blanguage-[\w+-]+:([^\s]+)/.exec(className ?? "");
  if (classMatch?.[1]) return classMatch[1].trim();
  if (node && typeof node === "object") {
    const data = (node as { data?: { meta?: unknown } }).data;
    const meta = typeof data?.meta === "string" ? data.meta : "";
    const metaMatch = /(?:^|\s)(?:title|file|path)=["']?([^\s"']+)["']?/.exec(meta);
    if (metaMatch?.[1]) return metaMatch[1].trim();
  }
  return null;
}

function languageForName(name: string): Language | null {
  if (/^(js|javascript|jsx|mjs|cjs)$/.test(name)) {
    return javascript({ jsx: true }).language;
  }
  if (/^(ts|typescript|tsx)$/.test(name)) {
    return javascript({ jsx: true, typescript: true }).language;
  }
  if (/^(py|python)$/.test(name)) return python().language;
  if (/^(md|markdown|mdx)$/.test(name)) return markdown().language;
  return null;
}

/* The wire's 12-role token map (dcCode): every role rides a --lens-syntax-*
 * token so themes restyle code wholesale. Order matters — a lezer span can
 * carry several tok-* classes (e.g. "tok-function tok-variableName"), and
 * the more specific role must win. */
function styleForTokenClasses(className: string): CSSProperties | undefined {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  const style: CSSProperties = {};

  if (classes.has("tok-comment")) {
    style.color = "var(--lens-syntax-comment)";
    style.fontStyle = ITALIC_FONT_STYLE;
  } else if (classes.has("tok-keyword")) {
    style.color = "var(--lens-syntax-keyword)";
    style.fontWeight = 600;
  } else if (classes.has("tok-tagName")) {
    style.color = "var(--lens-syntax-tag)";
    style.fontWeight = 600;
  } else if (classes.has("tok-attributeName")) {
    style.color = "var(--lens-syntax-attr)";
  } else if (classes.has("tok-function")) {
    style.color = "var(--lens-syntax-function)";
    style.fontWeight = 500;
  } else if (classes.has("tok-className") || classes.has("tok-typeName")) {
    style.color = "var(--lens-syntax-type)";
    style.fontWeight = 500;
  } else if (classes.has("tok-propertyName")) {
    style.color = "var(--lens-syntax-property)";
  } else if (classes.has("tok-string") || classes.has("tok-string2")) {
    style.color = "var(--lens-syntax-string)";
  } else if (classes.has("tok-escape")) {
    style.color = "var(--lens-syntax-escape)";
  } else if (classes.has("tok-number")) {
    style.color = "var(--lens-syntax-number)";
  } else if (
    classes.has("tok-bool") ||
    classes.has("tok-atom") ||
    classes.has("tok-null")
  ) {
    style.color = "var(--lens-syntax-const)";
  } else if (classes.has("tok-variableName")) {
    style.color = "var(--lens-syntax-plain)";
  } else if (classes.has("tok-heading") || classes.has("tok-strong")) {
    style.color = "var(--lens-text-primary)";
    style.fontWeight = 700;
  } else if (classes.has("tok-emphasis")) {
    style.color = "var(--lens-text-secondary)";
    style.fontStyle = ITALIC_FONT_STYLE;
  } else if (classes.has("tok-link") || classes.has("tok-url")) {
    style.color = "var(--lens-md-link)";
  } else if (classes.has("tok-invalid")) {
    style.color = "var(--lens-danger)";
  } else if (classes.has("tok-meta")) {
    style.color = "var(--lens-syntax-comment)";
  } else if (
    classes.has("tok-punctuation") ||
    classes.has("tok-operator") ||
    classes.has("tok-separator") ||
    classes.has("tok-paren") ||
    classes.has("tok-brace") ||
    classes.has("tok-squareBracket") ||
    classes.has("tok-angleBracket")
  ) {
    style.color = "var(--lens-syntax-punct)";
  }

  return Object.keys(style).length > 0 ? style : undefined;
}
