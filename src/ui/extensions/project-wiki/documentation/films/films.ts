import { lazy, type ComponentType } from "react";

/** The moving drawings of the pages, by the name a page calls them. Each one is loaded when a page with it is opened. */
export const FILMS: Readonly<Record<"life" | "transport" | "harness" | "scene", ComponentType>> = {
  life: lazy(() => import("./MessageOnTheLine")),
  transport: lazy(() => import("./ParcelTravels")),
  harness: lazy(() => import("./OnePlug")),
  scene: lazy(() => import("./QuestionAndAnswer")),
};
