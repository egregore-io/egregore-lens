import type { CSSProperties } from "react";
import { tagHighlighter, tags, type Tag } from "@lezer/highlight";

export interface LensSyntaxRole {
  readonly className: string;
  readonly tag: Tag[];
  readonly color: string;
  readonly fontStyle?: CSSProperties["fontStyle"];
  readonly fontWeight?: "500" | "600" | "700";
  readonly textDecoration?: CSSProperties["textDecoration"];
}

/**
 * Single source of truth for syntax-highlighting roles shared by the CodeMirror
 * editor (`lensHighlightStyle`) and rendered Markdown code blocks (`ChatCodeBlock`).
 * Order is priority order when a single token carries multiple `tok-*` classes.
 */
export const LENS_SYNTAX_ROLES: readonly LensSyntaxRole[] = [
  {
    className: "tok-comment",
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--lens-syntax-comment)",
    fontStyle: "italic",
  },
  {
    className: "tok-keyword",
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: "var(--lens-syntax-keyword)",
    fontWeight: "600",
  },
  {
    className: "tok-tagName",
    tag: [tags.tagName],
    color: "var(--lens-syntax-tag)",
    fontWeight: "600",
  },
  {
    className: "tok-attributeName",
    tag: [tags.attributeName],
    color: "var(--lens-syntax-attr)",
  },
  {
    className: "tok-function",
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--lens-syntax-function)",
    fontWeight: "500",
  },
  {
    className: "tok-typeName",
    tag: [tags.definition(tags.name), tags.className, tags.typeName],
    color: "var(--lens-syntax-type)",
    fontWeight: "500",
  },
  {
    className: "tok-propertyName",
    tag: [tags.propertyName],
    color: "var(--lens-syntax-property)",
  },
  {
    className: "tok-escape",
    tag: [tags.regexp, tags.escape],
    color: "var(--lens-syntax-escape)",
  },
  {
    className: "tok-string",
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--lens-syntax-string)",
  },
  {
    className: "tok-number",
    tag: [tags.number],
    color: "var(--lens-syntax-number)",
  },
  {
    className: "tok-atom",
    tag: [tags.bool, tags.atom, tags.null, tags.constant(tags.name)],
    color: "var(--lens-syntax-const)",
  },
  {
    className: "tok-heading",
    tag: [tags.heading, tags.strong],
    color: "var(--lens-text-primary)",
    fontWeight: "700",
  },
  {
    className: "tok-emphasis",
    tag: [tags.emphasis],
    color: "var(--lens-text-secondary)",
    fontStyle: "italic",
  },
  {
    className: "tok-link",
    tag: [tags.link, tags.url],
    color: "var(--lens-md-link)",
    textDecoration: "none",
  },
  {
    className: "tok-quote",
    tag: [tags.quote],
    color: "var(--lens-text-muted)",
  },
  {
    className: "tok-meta",
    tag: [tags.meta],
    color: "var(--lens-syntax-comment)",
  },
  {
    className: "tok-invalid",
    tag: [tags.invalid],
    color: "var(--lens-danger)",
  },
  {
    className: "tok-punctuation",
    tag: [
      tags.punctuation,
      tags.operator,
      tags.separator,
      tags.paren,
      tags.brace,
      tags.squareBracket,
      tags.angleBracket,
    ],
    color: "var(--lens-syntax-punct)",
  },
  {
    className: "tok-variableName",
    tag: [tags.name, tags.variableName],
    color: "var(--lens-syntax-plain)",
  },
];

export const lensCodeHighlighter = tagHighlighter(
  LENS_SYNTAX_ROLES.map((role) => ({
    tag: role.tag,
    class: role.className,
  })),
);

const STYLE_BY_CLASS = new Map<string, CSSProperties>(
  LENS_SYNTAX_ROLES.map((role) => {
    const style: CSSProperties = { color: role.color };
    if (role.fontStyle) style.fontStyle = role.fontStyle;
    if (role.fontWeight) style.fontWeight = Number(role.fontWeight);
    if (role.textDecoration) style.textDecoration = role.textDecoration;
    return [role.className, style];
  }),
);

/** Resolve the highest-priority syntax style for a space-delimited `tok-*` list. */
export function styleForLensTokenClasses(className: string): CSSProperties | undefined {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  for (const role of LENS_SYNTAX_ROLES) {
    if (classes.has(role.className)) {
      return STYLE_BY_CLASS.get(role.className);
    }
  }
  return undefined;
}
