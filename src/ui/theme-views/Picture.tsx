import { memo, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ThemeView } from "./ThemeView";
import { useThemeViews } from "./themeViews";
import "./picture.css";
import "./picturePlaces.css";

/** What a picture stands for. `name` says which one, where there are several. */
export type PictureOf =
  | { kind: "project"; /** One of the six covers, 0 to 5. */ index: number }
  | { kind: "section"; /** plans, specs, briefs, reports, documents, rcas or decisions */ name: string }
  | { kind: "stage"; /** backlog, todo, in_progress, in_review, done or blocked */ name: string }
  | { kind: "peek"; name: "ticket" | "decision" | "agent" | "channel" | "file" }
  /** Large, behind a page: a new chat, what needs the person, the projects, the guides, the agents, Settings. */
  | { kind: "backdrop"; name: "start" | "today" | "projects" | "guides" | "agents" | "settings"; /** Keeps still behind text. */ calm?: boolean; /** Changes with what is chosen. */ of?: string }
  | { kind: "thread"; name: string }
  /** The round body that the agents of a computer stand around. Its corners stay empty. */
  | { kind: "computer"; name: string };

type Props = PictureOf & { className?: string; style?: CSSProperties; /** What Lens draws when the theme has no picture. */ children?: ReactNode };
const NO_PARTS = {};

/** Whether the theme draws pictures: some places only stand there for one. In CSS it is `:root[data-lens-pictures]`. */
export const usePictures = () => Boolean(useThemeViews().views.picture);

/** A picture of the theme. It only looks nice: nobody reads it, and nothing in it can be pressed. */
export const Picture = memo(function Picture({ className, style, children, ...of }: Props) {
  return <ThemeView place="picture" given={of} components={NO_PARTS} parts={NO_PARTS}
    frame={(view) => <span className={cn("lens-picture", className)} style={style} data-picture={of.kind} aria-hidden="true">{view}</span>}>{children}</ThemeView>;
});
