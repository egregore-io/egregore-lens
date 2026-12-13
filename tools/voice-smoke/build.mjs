// Isolated test page. No production bundle, account, or microphone required.
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = new URL(".", import.meta.url);
const bundle = await build({
  absWorkingDir: fileURLToPath(here),
  entryPoints: ["fixture.tsx"],
  outfile: "dist/app.js",
  tsconfig: "../../tsconfig.json",
  jsx: "automatic",
  bundle: true,
  minify: true,
  write: false,
  target: "chrome100",
  define: { "process.env.NODE_ENV": '"production"' },
});
const asset = suffix => bundle.outputFiles.find(file => file.path.endsWith(suffix)).text;
await mkdir(new URL("dist/", here), { recursive: true });
await writeFile(new URL("dist/index.html", here), `<!doctype html>
<html lang="en" data-lens-mobile data-lens-phone>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lens voice smoke</title>
<style>
${asset(".css")}
body { background:#141417; color:#eee; font:18px/1.5 system-ui; margin:24px; }
button { background:#353542; color:white; touch-action:manipulation; }
main .nx-message-voice button { background:#353542; width:64px; height:64px; }
output { display:block; white-space:pre-wrap; font:16px/1.5 monospace; }
[data-speaking] { background:#333344; }
</style>
<main></main>
<output aria-live="polite"></output>
<script>${asset(".js").replace(/<\/script/gi, "<\\/script")}</script></html>`);
