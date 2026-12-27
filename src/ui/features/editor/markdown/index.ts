import type { Extension } from "@codemirror/state";
import { markdownDoors, type MarkdownDoors } from "./doors";
import { documentMarkdown } from "./grammar";
import { plainMarkdown, writtenInPlace } from "./inPlace";

export type { MarkdownDoors } from "./doors";

export const markdownText: Extension = documentMarkdown;

export function markdownLook(inPlace: boolean, doors: MarkdownDoors): Extension {
  return [markdownDoors.of(doors), inPlace ? writtenInPlace : plainMarkdown];
}
