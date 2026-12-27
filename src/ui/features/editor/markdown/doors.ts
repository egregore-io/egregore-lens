import { Facet } from "@codemirror/state";

/**
 * What the text needs from the pane that shows it. The editor itself loads
 * and opens nothing.
 */
export type MarkdownDoors = Readonly<{
  /** The address of a picture, by the rules of the reading view; null when it is not shown. */
  picture(source: string): string | null | Promise<string | null>;
  follow(href: string, words: string): void;
  /** The widths of a table's columns, kept outside the file. */
  widths: Readonly<{
    read(table: string): readonly number[] | null;
    write(table: string, widths: readonly number[]): void;
  }>;
}>;

const CLOSED: MarkdownDoors = {
  picture: () => null,
  follow: () => undefined,
  widths: { read: () => null, write: () => undefined },
};

export const markdownDoors = Facet.define<MarkdownDoors, MarkdownDoors>({
  combine: (given) => given[0] ?? CLOSED,
});
