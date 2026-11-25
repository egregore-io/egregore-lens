import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { provenance, verifyVimCoreInstall } from "../verifier.mjs";
import { REPO, fixtureTree } from "./fixtureTree";

const CORE_LOCK = "node_modules/@replit/codemirror-vim-core";
const editJson = (file: string, edit: (value: any) => void) => {
  const value = JSON.parse(readFileSync(file, "utf8"));
  edit(value);
  writeFileSync(file, JSON.stringify(value));
};
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(REPO, "vendor/codemirror-vim-core/verify.mjs"), ...args], { encoding: "utf8" });

describe("the shared vim core verifier", () => {
  it("accepts the real npm install and returns the approved core", () => {
    const { coreSha } = verifyVimCoreInstall(REPO);
    expect(coreSha).toBe(provenance().output.vimJsSha256);
  });

  it("requires an explicit absolute project root", () => {
    expect(() => verifyVimCoreInstall("relative/root")).toThrow(/explicit absolute project root/);
  });

  it("accepts a minimal fixture copy of the install (the base for the negatives)", () => {
    expect(verifyVimCoreInstall(fixtureTree()).coreSha).toBe(provenance().output.vimJsSha256);
  });

  const negatives: Array<[string, (root: string) => void, RegExp]> = [
    ["the lock resolves the core elsewhere", (r) => editJson(path.join(r, "package-lock.json"), (l) => { l.packages[CORE_LOCK].resolved = "https://registry.npmjs.org/x.tgz"; }), /resolves the core to/],
    ["the lock pins another integrity", (r) => editJson(path.join(r, "package-lock.json"), (l) => { l.packages[CORE_LOCK].integrity = "sha512-AAAA"; }), /does not pin the approved tarball integrity/],
    ["the in-tree tarball bytes differ", (r) => writeFileSync(path.join(r, "vendor/codemirror-vim-core/replit-codemirror-vim-core-0.1.0-lens.tgz"), "tampered"), /in-tree tarball does not match/],
    ["a pnpm install", (r) => mkdirSync(path.join(r, "node_modules/.pnpm")), /not an npm install/],
    ["no npm hidden lockfile", (r) => writeFileSync(path.join(r, "node_modules/.package-lock.json"), JSON.stringify({ packages: {} })), /not installed from this lock/],
    ["the hidden lockfile records another core", (r) => editJson(path.join(r, "node_modules/.package-lock.json"), (l) => { l.packages[CORE_LOCK].integrity = "sha512-BBBB"; }), /not installed from this lock/],
    ["the installed core is not the approved one", (r) => writeFileSync(path.join(r, "node_modules/@replit/codemirror-vim-core/vim.js"), "export function initVim() {}\n"), /unapproved core/],
    ["a second copy of @codemirror/state", (r) => { mkdirSync(path.join(r, "node_modules/@replit/codemirror-vim/node_modules/@codemirror/state"), { recursive: true }); writeFileSync(path.join(r, "node_modules/@replit/codemirror-vim/node_modules/@codemirror/state/package.json"), JSON.stringify({ name: "@codemirror/state" })); }, /2 copies of @codemirror\/state/],
    ["the core declares an install script", (r) => editJson(path.join(r, "node_modules/@replit/codemirror-vim-core/package.json"), (p) => { p.scripts = { ...(p.scripts ?? {}), postinstall: "node x.js" }; }), /install script: postinstall/],
  ];
  for (const [label, mutate, reason] of negatives) {
    it(`refuses: ${label}`, () => {
      const root = fixtureTree();
      mutate(root);
      expect(() => verifyVimCoreInstall(root)).toThrow(reason);
    });
  }

  it("the CLI exits 0 on an approved tree and 4 with the reason otherwise", () => {
    expect(cli(REPO).status).toBe(0);
    const root = fixtureTree();
    mkdirSync(path.join(root, "node_modules/.pnpm"));
    const refused = cli(root);
    expect(refused.status).toBe(4);
    expect(refused.stderr).toMatch(/not an npm install/);
    expect(cli().status).toBe(4);
  });
});
