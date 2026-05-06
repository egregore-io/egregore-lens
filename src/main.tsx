import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
// Code-block syntax highlighting — applied to <pre><code class="hljs ...">
// emitted by rehype-highlight inside ChatTurn / FileViewer markdown.
import "highlight.js/styles/github-dark.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
