// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync("src/app/styles/shell-base.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, , body]) => body!.includes("-webkit-app-region: no-drag"))![1]!;

it("keeps everything that can be pressed out of the window's drag area", () => {
  document.body.innerHTML = '<a href="#x"></a><summary></summary><div contenteditable></div><button></button><input><select></select><textarea></textarea>' +
    ["button", "tab", "link", "menuitem", "switch", "checkbox", "separator"].map(role => `<div role="${role}"></div>`).join("");
  expect([...document.body.children].filter(control => !control.matches(rule)).map(control => control.outerHTML)).toEqual([]);
  document.body.innerHTML = "<div></div><span></span>";
  expect([...document.body.children].some(part => part.matches(rule))).toBe(false);
});
