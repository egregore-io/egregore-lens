import { useMemo, type ComponentProps } from "react";
import CodeMirrorViewer from "../CodeMirrorViewer";
import { markdownLook, markdownText, type MarkdownDoors } from ".";

/** The editor over a Markdown file: written in place, or as plain text. */
export default function MarkdownEditor({ inPlace, doors, ...editor }: Omit<ComponentProps<typeof CodeMirrorViewer>, "look"> & {
  inPlace: boolean;
  doors: MarkdownDoors;
}) {
  const look = useMemo(
    () => ({ language: markdownText, look: markdownLook(inPlace, doors), asCode: !inPlace }),
    [doors, inPlace],
  );
  return <CodeMirrorViewer {...editor} look={look} />;
}
