import React from "react";
import ReactDOM from "react-dom/client";
// layer-order.css MUST be the first stylesheet in the bundle — before App's
// transitive feature-shard imports — so the cascade layer order is declared
// before any @layer rule fixes its own position. See layer-order.css.
import "./layer-order.css";
import App from "./App";
import "./styles.css";
// Code-block syntax highlighting — applied to <pre><code class="hljs ...">
// emitted by rehype-highlight inside chat and file viewer markdown.
import "highlight.js/styles/github-dark.css";
import "katex/dist/katex.min.css";
import { installInteractionLogging } from "@/lib/interactionLog";

installInteractionLogging();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
