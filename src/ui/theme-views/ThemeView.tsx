import { Component, createContext, useContext, type FunctionComponent, type ReactNode } from "react";
import { ViewComponents, type View, type ViewPart } from "./compileView";
import { useThemeViews, viewBroke, type Place } from "./themeViews";

/** The parts of a place as Lens draws them. A view puts them where it likes. */
const Parts = createContext<Readonly<Record<string, ReactNode>>>({});

/** Makes one component for each named part. They keep their identity, so a part keeps its state while the view is drawn again. */
export function namedParts<Name extends string>(...names: Name[]): Record<Name, FunctionComponent> {
  const made = {} as Record<Name, FunctionComponent>;
  for (const name of names) {
    made[name] = () => <>{useContext(Parts)[name]}</>;
    made[name].displayName = name;
  }
  return made;
}

class Watch extends Component<{ place: Place; view: View; children: ReactNode }, { broke: boolean }> {
  state = { broke: false };
  static getDerivedStateFromError() { return { broke: true }; }
  componentDidCatch(error: unknown) { viewBroke(this.props.place, this.props.view, error); }
  render() { return this.state.broke ? null : this.props.children; }
}

/** A place that the theme may draw. Without a view, or when it breaks, Lens draws it as always. */
export function ThemeView({ place, given, components, parts, frame, children }: {
  place: Place;
  /** What the place knows and what one can do there: `props` in the MDX file. */
  given: Record<string, unknown>;
  components: Readonly<Record<string, ViewPart>>;
  parts: Readonly<Record<string, ReactNode>>;
  /** What stays around the view whoever draws it. */
  frame: (drawn: ReactNode) => ReactNode;
  children: ReactNode;
}) {
  const Drawn = useThemeViews().views[place];
  if (!Drawn) return <>{children}</>;
  return <>{frame(
    <Watch key={place} place={place} view={Drawn}>
      <ViewComponents.Provider value={components}>
        <Parts.Provider value={parts}><Drawn {...given} /></Parts.Provider>
      </ViewComponents.Provider>
    </Watch>)}</>;
}
