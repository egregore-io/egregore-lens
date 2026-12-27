const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { keepSystemMenuAway } = require("./systemMenu.cjs");

test("the window manager's menu is refused on Linux and stays on Windows", () => {
  for (const [platform, wanted] of [["linux", true], ["win32", false]]) {
    const win = new EventEmitter();
    let refused = false;
    keepSystemMenuAway(win, platform);
    win.emit("system-context-menu", { preventDefault() { refused = true; } }, { x: 1, y: 1 });
    assert.equal(refused, wanted, platform);
  }
});
