import blue from "./blue.json";
import bubblegum from "./bubblegum.json";
import dracula from "./dracula.json";
import dusk from "./dusk.json";
import ember from "./ember.json";
import graphite from "./graphite.json";
import nocturne from "./nocturne.json";
import oneDark from "./one-dark.json";
import prism from "./prism.json";

/** The palettes that come with Lens, in the order Settings shows them. Each fits every theme. A theme's own colours are called Default. */
export const SHIPPED_PALETTES: Readonly<Record<string, Readonly<{ name: string; /** Three colours it is known by. */ swatches: readonly string[] }>>> = {
  blue, dusk, graphite, prism, nocturne, ember, bubblegum, dracula, "one-dark": oneDark,
};
