import type { Plugin, ViteDevServer } from "vite";

// Dev-only HTTP endpoint the in-app <DevInspector> POSTs snapshots to.
// External clients (curl, Claude Code) GET /__inspect/state to read the
// latest layout / CSS-var dump without needing the WebKit Inspector.
//
// Stored in the plugin closure so it lives as long as the dev server. No
// persistence — the latest snapshot wins.
export function inspectorPlugin(): Plugin {
  let latest: { ts: number; data: unknown } | null = null;

  return {
    name: "lens-inspector",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      server.middlewares.use("/__inspect/state", (req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (chunk) => (body += chunk));
          req.on("end", () => {
            try {
              latest = { ts: Date.now(), data: JSON.parse(body) };
              res.statusCode = 204;
              res.end();
            } catch (e) {
              res.statusCode = 400;
              res.end(String(e));
            }
          });
          return;
        }
        if (req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(latest ?? { ts: 0, data: null }, null, 2));
          return;
        }
        res.statusCode = 405;
        res.end("method not allowed");
      });
    },
  };
}
