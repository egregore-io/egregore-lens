const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { scanJs, scanPy, group, compare } = require("./check-hot-paths.cjs");

test("Electron sync imports, renderer IPC, XHR and unbounded JSON", () => {
  const main = scanJs("electron/main.cjs", `
    const { readFileSync: read } = require("fs");
    read(path); cp.execSync(cmd); await fs.promises.readFile(path);`);
  assert.deepEqual(main.map(f => f[3]), ["readFileSync","execSync"]);
  const ui = scanJs("src/chat.ts", `
    ipcRenderer.sendSync("req"); xhr.open("GET", path, false);
    JSON.parse(payload); JSON.stringify(rows); JSON.parse("{}");
    xhr.open("GET", path, true); // JSON.parse(payload)
  `);
  assert.deepEqual(ui.map(f => f[2]), ["sync-ipc","sync-xhr","renderer-json","renderer-json"]);
});

test("blocking calls in async and decorated Python handlers, excluding worker handoff", t => {
  const dir = mkdtempSync(join(tmpdir(), "lens-check-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, "api.py");
  writeFileSync(file, `import subprocess as sp
from time import sleep as pause
async def load():
    pause(1)
    await asyncio.to_thread(sp.run, argv)
    db.execute("SELECT 1")
@router.get("/")
def handler():
    sp.run(argv)
`);
  assert.deepEqual(scanPy([file]).map(f => f[1]), [4,6,9]);
});

test("line shifts are harmless, duplicate, substituted and retired calls fail", () => {
  const snapshot = s => group(scanJs("src/chat.ts", s));
  const baseline = snapshot("JSON.parse(rows)");
  assert.equal(compare(snapshot("\n\nJSON.parse(rows)"), baseline).added.length, 0);
  assert.equal(compare(snapshot("JSON.parse(rows); JSON.parse(rows)"), baseline).added.length, 1);
  assert.equal(compare(snapshot("JSON.parse(other)"), baseline).added.length, 1);
  assert.equal(compare(snapshot(""), baseline).retired.length, 1);
  assert.equal(compare(baseline, snapshot("")).added.length, 1);
});
