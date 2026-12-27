import type { ReactNode } from "react";
import { LineDrawing, type LineDrawingName } from "@/ui/design/primitives/display/LineDrawing";
import "./pageFrame.css";

/** The title of a page, with its drawing beside it. */
export function PageHead({ title, say, drawing, children }: { title: ReactNode; say?: ReactNode; drawing?: LineDrawingName; children?: ReactNode }) {
  return <>
    {drawing ? <LineDrawing key={drawing} name={drawing} className="lens-page-drawing" /> : null}
    <header className="lens-page-head" data-drawn={drawing ? true : undefined}>
      <h1>{title}</h1>
      {say ? <p>{say}</p> : null}
      {children}
    </header>
  </>;
}
