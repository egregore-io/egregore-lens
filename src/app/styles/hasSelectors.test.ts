// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const files = ["src", "plugins"].flatMap((root) =>
  readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".css") && !name.includes("node_modules")).map((name) => join(root, name)));

type Rule = { file: string; own: string; whole: string };

/** The commas between selectors, not the ones inside brackets. */
function apart(list: string): string[] {
  const parts = [""];
  let deep = 0;
  for (const sign of list) {
    if ("([".includes(sign)) deep += 1;
    if (")]".includes(sign)) deep -= 1;
    if (sign === "," && !deep) parts.push("");
    else parts[parts.length - 1] += sign;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Every rule with all it stands in: a rule inside another one means what both say. */
function rulesOf(file: string): Rule[] {
  const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/"[^"\n]*"|'[^'\n]*'/g, "x");
  const rules: Rule[] = [];
  const inside: string[] = [];
  let word = "";
  for (const sign of css) {
    if (sign === "{") {
      const own = word.trim();
      if (!own.startsWith("@")) for (const one of apart(own)) rules.push({ file, own: one, whole: [...inside, one].join(" ") });
      inside.push(own.startsWith("@") ? "" : own);
      word = "";
    } else if (sign === "}") {
      inside.pop();
      word = "";
    } else word = sign === ";" ? "" : word + sign;
  }
  return rules;
}

/** What a rule means in the end: the part after the last space, `>`, `+` or `~` outside of brackets. */
function meant(selector: string): string {
  let deep = 0;
  let from = 0;
  [...selector].forEach((sign, at) => {
    if ("([".includes(sign)) deep += 1;
    if (")]".includes(sign)) deep -= 1;
    if (!deep && /[\s>+~]/.test(sign)) from = at + 1;
  });
  return selector.slice(from);
}

/** A selector without what stands in its brackets. */
function bare(selector: string): string {
  let deep = 0;
  return [...selector].filter((sign) => {
    if (")]".includes(sign)) deep -= 1;
    const stays = !deep;
    if ("([".includes(sign)) deep += 1;
    return stays;
  }).join("");
}

// `x:has(y) > *`: the browser cannot tell which elements that touches, so it goes through everything in x
// again each time something is written or comes in anywhere below. A few of these made up most of what a
// letter cost. Name what is meant by a class, or put a mark on x.
const ANY = /^(?:\*|:(?!is\(|where\()[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?)+$/;
const PAGE = /(?:^|[\s,}])(?::root|html|body|\.lens-app-shell|\.lens-tiled-root|\.lens-chat-shell-root)(?:\[[^\]]*\]|:not\(\[[^\]]*\]\))*:has\(/;
/** `:has(y)` without a name before it is tried on everything around what is meant, up to the whole window. From
 * then on each part that comes or goes anywhere styles all of the window anew: 27 ms with a long chat in it. */
const UNNAMED = /(?:^|[\s>+~])\*?:has\(/;
const rules = files.flatMap(rulesOf);
const selectors = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "").split(/[{}]/).filter((_part, at, all) => at < all.length - 1).map((part) => part.split(";").at(-1)!.trim());

it("no rule looks into something and then means any element in it", () => {
  const found = rules.filter(({ own, whole }) => whole.includes(":has(") && ANY.test(meant(own))).map(({ file, whole }) => `${file}: ${whole}`);
  expect(found).toEqual([]);
});

it("what is asked what it holds has a name", () => {
  const found = rules.filter(({ own }) => UNNAMED.test(bare(own))).map(({ file, whole }) => `${file}: ${whole}`);
  expect(found).toEqual([]);
});

it("the whole window is not asked what it holds, except on the phone and while Lens opens", () => {
  const found = files.filter((file) => !/mobile|phone/i.test(file)).flatMap((file) => selectors(readFileSync(file, "utf8")).filter((selector) => PAGE.test(` ${selector}`) && !/data-lens-(?:phone|mobile|opening)/.test(selector)).map((selector) => `${file}: ${selector}`));
  expect(found).toEqual([]);
});
