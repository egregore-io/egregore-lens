import {
  Children,
  isValidElement,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import type { Language } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";

type ChatCodeBlockProps = ComponentProps<"code"> & {
  "data-block"?: string | boolean;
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
    ...codeProps
  } = props;
  void node;

  const languageName = languageNameFromClass(className);
  const code = childrenToText(children).replace(/\n$/, "");
  if (!dataBlock && !languageName) {
    return (
      <code className={className} {...codeProps}>
        {children}
      </code>
    );
  }

  return (
    <div className="lens-chat-code" data-language={languageName || undefined}>
      {languageName ? (
        <div className="lens-chat-code__head">
          <span className="lens-chat-code__lang">{languageName}</span>
        </div>
      ) : null}
      <pre className="lens-chat-code-block">
        <code
          className={className}
          data-language={languageName || undefined}
          {...codeProps}
        >
          {highlightCode(code, languageName)}
        </code>
      </pre>
    </div>
  );
}

function highlightCode(code: string, languageName: string) {
  const language = languageForName(languageName);
  if (!language) return code;

  const ranges: HighlightRange[] = [];
  highlightTree(language.parser.parse(code), classHighlighter, (from, to, className) => {
    ranges.push({ className, from, to });
  });
  if (ranges.length === 0) return code;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  ranges
    .sort((left, right) => left.from - right.from || right.to - left.to)
    .forEach((range, index) => {
      if (range.to <= cursor) return;
      const from = Math.max(range.from, cursor);
      if (from > cursor) {
        nodes.push(code.slice(cursor, from));
      }
      nodes.push(
        <span
          className={range.className}
          key={`${range.from}:${range.to}:${index}`}
          style={styleForTokenClasses(range.className)}
        >
          {code.slice(from, range.to)}
        </span>,
      );
      cursor = range.to;
    });
  if (cursor < code.length) {
    nodes.push(code.slice(cursor));
  }
  return nodes;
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

function styleForTokenClasses(className: string): CSSProperties | undefined {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  const style: CSSProperties = {};

  if (classes.has("tok-comment")) {
    style.color = "var(--lens-text-faint)";
    style.fontStyle = ITALIC_FONT_STYLE;
  } else if (classes.has("tok-keyword")) {
    style.color = "var(--lens-accent-hover)";
    style.fontWeight = 600;
  } else if (classes.has("tok-variableName") || classes.has("tok-propertyName")) {
    style.color = "var(--lens-text-secondary)";
  } else if (classes.has("tok-className") || classes.has("tok-typeName")) {
    style.color = "var(--lens-syntax-type)";
    style.fontWeight = 600;
  } else if (classes.has("tok-string") || classes.has("tok-string2")) {
    style.color = "var(--lens-syntax-string)";
  } else if (classes.has("tok-number") || classes.has("tok-bool")) {
    style.color = "var(--lens-syntax-number)";
  } else if (classes.has("tok-heading") || classes.has("tok-strong")) {
    style.color = "var(--lens-text-primary)";
    style.fontWeight = 700;
  } else if (classes.has("tok-emphasis")) {
    style.color = "var(--lens-text-secondary)";
    style.fontStyle = ITALIC_FONT_STYLE;
  } else if (classes.has("tok-link") || classes.has("tok-url")) {
    style.color = "var(--lens-accent-hover)";
  } else if (classes.has("tok-invalid")) {
    style.color = "var(--lens-danger)";
  } else if (
    classes.has("tok-atom") ||
    classes.has("tok-meta") ||
    classes.has("tok-punctuation")
  ) {
    style.color = "var(--lens-text-muted)";
  }

  return Object.keys(style).length > 0 ? style : undefined;
}
