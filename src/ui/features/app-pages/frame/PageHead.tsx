import { useContext, type ReactNode } from "react";
import { LineDrawing, type LineDrawingName } from "@/ui/design/primitives/display/LineDrawing";
import { Picture } from "@/ui/theme-views/Picture";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { usePhonePageName } from "@/ui/workbench/frame/PhonePage";
import { PhonePageParts } from "./PageFrame";
import "./pageFrame.css";

/** The title of a page, with its drawing beside it. */
export function PageHead({ title, say, drawing, signs, inner, children }: {
  title: string; say?: ReactNode; drawing?: LineDrawingName;
  /** On the phone: what stands at the top right. */
  signs?: ReactNode;
  /** One of the things a page lists: the other pages are behind Back. */
  inner?: boolean;
  children?: ReactNode;
}) {
  const phone = usePhoneLayout();
  const parts = useContext(PhonePageParts);
  usePhonePageName(phone ? title : null);
  if (phone) return <>
    <PhoneTitle title={title} line={say} signs={signs} art={<PhoneArt name={drawing ?? "nerve"} />} />
    {inner ? null : parts}
    {children}
  </>;
  return <>
    {drawing ? <Picture kind="backdrop" name="settings" of={drawing} className="lens-page-drawing"><LineDrawing key={drawing} name={drawing} className="lens-page-drawing" /></Picture> : null}
    <header className="lens-page-head" data-drawn={drawing ? true : undefined}>
      <h1>{title}</h1>
      {say ? <p>{say}</p> : null}
      {children}
    </header>
  </>;
}
