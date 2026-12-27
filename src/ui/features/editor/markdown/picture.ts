import { EditorView, WidgetType } from "@codemirror/view";
import { markdownDoors, type MarkdownDoors } from "./doors";

/** A picture, or the words the reading view has when it does not show one. */
export function pictureElement(source: string, words: string, doors: MarkdownDoors, onSize: () => void): HTMLElement {
  const holder = document.createElement("span");
  holder.className = "lens-md-picture";
  const show = (address: string | null) => {
    if (!address) {
      holder.dataset.blocked = "";
      holder.textContent = `[Image blocked: ${words || "No description"}]`;
    } else {
      const image = document.createElement("img");
      image.alt = words;
      image.addEventListener("load", onSize);
      image.addEventListener("error", onSize);
      image.src = address;
      holder.replaceChildren(image);
    }
  };
  const address = doors.picture(source);
  if (address instanceof Promise) {
    void address.catch(() => null).then((found) => {
      show(found);
      onSize();
    });
  } else show(address);
  return holder;
}

export class PictureWidget extends WidgetType {
  constructor(readonly source: string, readonly words: string, readonly doors: MarkdownDoors) {
    super();
  }
  eq(other: PictureWidget) {
    return other.source === this.source && other.words === this.words && other.doors === this.doors;
  }
  toDOM(view: EditorView) {
    return pictureElement(this.source, this.words, view.state.facet(markdownDoors), () => view.requestMeasure());
  }
  ignoreEvent() {
    return false;
  }
}
