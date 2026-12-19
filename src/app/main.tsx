import React from "react";
import ReactDOM from "react-dom/client";
// layer-order.css MUST be the first stylesheet in the bundle — before App's
// transitive feature-shard imports — so the cascade layer order is declared
// before any @layer rule fixes its own position. See layer-order.css.
import "./layer-order.css";
import App from "./App";
import "./styles.css";
import { installInteractionLogging } from "@/lib/interactionLog";
import { installRendererLogging } from "@/lib/rendererLog";
import { installResponsivenessObserver } from "@/lib/responsivenessObserver";

installRendererLogging();
installInteractionLogging();
installResponsivenessObserver();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
