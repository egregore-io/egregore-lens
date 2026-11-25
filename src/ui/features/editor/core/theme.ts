import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const lensCodeTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--lens-bg-primary)",
    color: "var(--lens-text-secondary)",
    fontSize: "var(--lens-text-xs)",
  },
  "&.cm-focused": {
    outline:
      "var(--lens-border-width) solid var(--lens-border-focus)",
    outlineOffset: "calc(-1 * var(--lens-border-width))",
  },
  ".cm-scroller": {
    fontFamily: "var(--lens-font-code)",
    lineHeight: "1.65",
  },
  ".cm-content": {
    minHeight: "100%",
    caretColor: "var(--lens-text-primary)",
    padding: "var(--lens-space-3) 0",
  },
  ".cm-line": {
    padding: "0 var(--lens-space-4)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--lens-bg-secondary)",
    borderRight:
      "var(--lens-border-width) solid var(--lens-border-subtle)",
    color: "var(--lens-text-faint)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "3.2ch",
    padding: "0 var(--lens-space-2)",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 var(--lens-space-1)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--lens-bg-active)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--lens-bg-hover)",
    color: "var(--lens-text-muted)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--lens-accent-faint)",
    },
  ".cm-cursor": {
    borderLeftColor: "var(--lens-text-primary)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--lens-accent-faint)",
    outline:
      "var(--lens-border-width) solid var(--lens-border-focus)",
  },
  ".cm-foldPlaceholder": {
    border:
      "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
    backgroundColor: "var(--lens-bg-tertiary)",
    color: "var(--lens-text-muted)",
  },
  ".cm-vim-panel": {
    backgroundColor: "var(--lens-bg-secondary)",
    color: "var(--lens-text-secondary)",
    borderTop: "var(--lens-border-width) solid var(--lens-border-subtle)",
    fontFamily: "var(--lens-font-code)",
    fontSize: "var(--lens-text-xs)",
    padding: "var(--lens-space-1) var(--lens-space-3)",
    display: "flex",
    alignItems: "center",
    gap: "var(--lens-space-2)",
    minHeight: "1.6em",
  },
  ".cm-vim-panel input": {
    backgroundColor: "transparent",
    color: "var(--lens-text-primary)",
    caretColor: "var(--lens-text-primary)",
    fontFamily: "var(--lens-font-code)",
    fontSize: "var(--lens-text-xs)",
    border: "none",
    outline: "none",
    flex: "1",
  },
  ".cm-vimMode .cm-fat-cursor": {
    backgroundColor: "var(--lens-accent)",
    color: "var(--lens-bg-primary)",
    border: "none",
    whiteSpace: "pre",
  },
  "&:not(.cm-focused) .cm-vimMode .cm-fat-cursor": {
    backgroundColor: "transparent",
    outline: "var(--lens-border-width) solid var(--lens-accent)",
    color: "transparent",
  },
  ".code-editor-vim-status": {
    backgroundColor: "var(--lens-bg-secondary)",
    color: "var(--lens-danger)",
    borderTop: "var(--lens-border-width) solid var(--lens-border-subtle)",
    fontFamily: "var(--lens-font-code)",
    fontSize: "var(--lens-text-xs)",
    padding: "var(--lens-space-1) var(--lens-space-3)",
  },
});

export const lensHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--lens-syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: "var(--lens-syntax-keyword)",
    fontWeight: "600",
  },
  {
    tag: [tags.tagName],
    color: "var(--lens-syntax-tag)",
    fontWeight: "600",
  },
  {
    tag: [tags.attributeName],
    color: "var(--lens-syntax-attr)",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--lens-syntax-function)",
    fontWeight: "500",
  },
  {
    tag: [tags.definition(tags.name), tags.className, tags.typeName],
    color: "var(--lens-syntax-type)",
    fontWeight: "500",
  },
  {
    tag: [tags.propertyName],
    color: "var(--lens-syntax-property)",
  },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--lens-syntax-string)",
  },
  {
    tag: [tags.number],
    color: "var(--lens-syntax-number)",
  },
  {
    tag: [tags.bool, tags.atom, tags.null, tags.constant(tags.name)],
    color: "var(--lens-syntax-const)",
  },
  {
    tag: [tags.regexp, tags.escape],
    color: "var(--lens-syntax-escape)",
  },
  {
    tag: [tags.name, tags.variableName],
    color: "var(--lens-syntax-plain)",
  },
  {
    tag: [tags.heading, tags.strong],
    color: "var(--lens-text-primary)",
    fontWeight: "700",
  },
  {
    tag: [tags.emphasis],
    color: "var(--lens-text-secondary)",
    fontStyle: "italic",
  },
  {
    tag: [tags.link, tags.url],
    color: "var(--lens-md-link)",
    textDecoration: "none",
  },
  {
    tag: [tags.quote],
    color: "var(--lens-text-muted)",
  },
  {
    tag: [tags.meta],
    color: "var(--lens-syntax-comment)",
  },
  {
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
    tag: [tags.invalid],
    color: "var(--lens-danger)",
  },
]);
