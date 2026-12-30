import { createContext, createElement, useContext, type ComponentType, type ReactNode } from "react";
import type { VIEW_PARTS } from "./viewParts";

/** A component that a view can use by name. What it takes is its own matter. */
export type ViewPart = (props: never) => ReactNode;
export type View = ComponentType<Record<string, unknown>>;
/** The components that a place offers to its view and to the view's own parts, as `import { Row } from "lens"`. */
export const ViewComponents = createContext<Readonly<Record<string, ViewPart>>>({});

/** Each name of `lens` as one component that looks up what the place around it offers. */
const fromLens = new Map<string, ComponentType<Record<string, unknown>>>();
export const lens = new Proxy({} as Record<string, unknown>, {
  get(_, name) {
    if (typeof name !== "string" || !/^[A-Z]/.test(name)) return undefined;
    const known = fromLens.get(name);
    if (known) return known;
    const Part = (props: Record<string, unknown>) => {
      const Found = useContext(ViewComponents)[name];
      if (!Found) throw new Error(`Lens has no part called ${name} here.`);
      return createElement(Found as ComponentType<Record<string, unknown>>, props);
    };
    Part.displayName = name;
    fromLens.set(name, Part);
    return Part;
  },
});

/** The same `lens` for the themes that come with Lens, with the types of the place: `const { Row, Tickets } = partsOfLens<BoardComponents>()`. */
export const partsOfLens = <Offered extends object>() => lens as unknown as Offered & typeof VIEW_PARTS;
