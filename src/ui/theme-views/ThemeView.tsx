import { Component, createContext, useContext, useMemo, type FunctionComponent, type ReactNode } from "react";
import { ViewComponents, type View, type ViewPart } from "./lens";
import { VIEW_PARTS } from "./viewParts";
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

type Watched = { place: Place; view: View; /** What stands there when the view breaks. */ instead: ReactNode; children: ReactNode };
class Watch extends Component<Watched, { broke: boolean; view: View | null }> {
  state = { broke: false, view: null };
  /** A view that was read again gets another try. */
  static getDerivedStateFromProps({ view }: Watched, last: { view: View | null }) { return view === last.view ? null : { broke: false, view }; }
  static getDerivedStateFromError() { return { broke: true }; }
  componentDidCatch(error: unknown) { viewBroke(this.props.place, this.props.view, error); }
  render() { return this.state.broke ? this.props.instead : this.props.children; }
}

/** Whether the theme draws this place: what Lens lays behind it is then the matter of the view. */
export const useDrawnByTheme = (place: Place) => Boolean(useThemeViews().views[place]);

/** A place that the theme may draw. Without a view, or when it breaks, Lens draws it as always. */
export function ThemeView({ place, given, components, parts, frame = (drawn) => drawn, children }: {
  place: Place;
  /** What the place knows and what one can do there: the props of its component. */
  given: Record<string, unknown>;
  components: Readonly<Record<string, ViewPart>>;
  parts: Readonly<Record<string, ReactNode>>;
  /** What stays around the view whoever draws it. */
  frame?: (drawn: ReactNode) => ReactNode;
  children: ReactNode;
}) {
  const Drawn = useThemeViews().views[place];
  const usable = useMemo(() => ({ ...VIEW_PARTS, ...components }), [components]);
  if (!Drawn) return <>{children}</>;
  return <>{frame(
    <Watch key={place} place={place} view={Drawn} instead={children}>
      <ViewComponents.Provider value={usable}>
        <Parts.Provider value={parts}><Drawn {...given} /></Parts.Provider>
      </ViewComponents.Provider>
    </Watch>)}</>;
}
