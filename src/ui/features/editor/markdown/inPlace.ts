import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags, type Tag } from "@lezer/highlight";
import { LENS_SYNTAX_ROLES } from "../core/syntaxTokens";
import { besideTables } from "./beside";
import { finishedText } from "./finishedText";
import { drawnTables, linesOfTables } from "./tableField";
import { touched } from "./touched";
import { vimLines } from "./vimLines";
import "./inPlace.css";

// Colours are for the code in a code block. The words around it are drawn by
// what they are.
const OF_WORDS: ReadonlySet<Tag> = new Set([tags.heading, tags.strong, tags.emphasis, tags.link, tags.url, tags.quote]);
const codeColours = HighlightStyle.define(
  LENS_SYNTAX_ROLES
    .filter(({ tag }) => !tag.some((one) => OF_WORDS.has(one)))
    .map(({ className: _className, ...spec }) => spec),
);

/** Markdown shown finished while one writes in it. The text itself is never changed by being shown. */
export const writtenInPlace: Extension = [
  EditorView.editorAttributes.of({ class: "lens-md lens-md-written" }),
  touched,
  finishedText,
  drawnTables,
  linesOfTables,
  besideTables,
  vimLines,
  syntaxHighlighting(codeColours),
];

/** The whole text as it is, for a Markdown file one can write in at once. */
export const plainMarkdown: Extension = EditorView.editorAttributes.of({ class: "lens-md" });
