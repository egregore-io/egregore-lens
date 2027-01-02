import { createHash } from "node:crypto";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { promoteManifest } from "../../plugin/loadManifests";
import { PLUGIN_ID_PATTERN } from "../../plugin/manifest";

const unpack = promisify(gunzip);
const maxCompressed = 16 * 1024 * 1024;
const maxExpanded = 32 * 1024 * 1024;
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "Invalid plugin metadata");
  return value as Record<string, unknown>;
}

function only(obj: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(obj))
    check(allowed.includes(key), "Unsupported plugin field: " + key);
}

function version(text: unknown) {
  check(typeof text === "string" && /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/.test(text),
    "Expected a stable three-part version");
  return text.split(".").reduce((n, component) => n * 100000 + Number(component), 0);
}

/** Only the host supplies catalog data, from a reviewed application resource. */
export function selectReviewedUI(raw: unknown, id: string, target: string, lens: string) {
  const catalog = record(raw);
  only(catalog, ["id", "name", "versions"]);
  check(id.length <= 100 && PLUGIN_ID_PATTERN.test(id) && catalog.id === id, "Wrong plugin ID");
  check(typeof catalog.name === "string" && catalog.name.trim(), "Missing plugin name");
  check(Array.isArray(catalog.versions) && catalog.versions.length <= 100, "Invalid plugin versions");
  version(target);
  const hits = catalog.versions.map(record).filter(r => r.version === target);
  check(hits.length === 1, "No unique reviewed package for this version");
  const r = hits[0];
  only(r, ["version","variant","format","mode","entry","archive","url","size","sha256","minimumLens","beforeLens","kernel","rights"]);
  check(r.variant === "universal" && r.format === 1 && r.mode === "reviewed-ui" &&
        r.entry === "ui/index.mjs" && r.kernel === ">=1 <2", "Unsupported plugin format or API");
  check(Array.isArray(r.rights) && !r.rights.length, "This trial supports UI plugins without additional rights");
  check(version(r.minimumLens) <= version(lens) && version(lens) < version(r.beforeLens),
    "Incompatible Lens version. Requires " + r.minimumLens + " up to but excluding " + r.beforeLens);
  const archive = id + "-" + target + ".tgz";
  check(r.archive === archive, "Unexpected local package name");
  check(typeof r.size === "number" && Number.isSafeInteger(r.size) && r.size > 0 && r.size <= maxCompressed,
    "Invalid package size");
  check(typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256), "Invalid package checksum");
  const url = r.url;
  check(url === undefined || (typeof url === "string" && url.startsWith("https://github.com/egregore-io/")
    && url.endsWith("/" + archive)), "Unsupported plugin download location");
  return Object.freeze({ id, version: target, archive, url, size: r.size, sha256: r.sha256 });
}

// Deliberately accept only the flat, regular-file subset written by the packer.
// No archive path is ever used to write a file on disk.
function filesFromTar(tar: Buffer) {
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let pos = 0;
  while (pos + 512 <= tar.length && tar[pos]) {
    const h = tar.subarray(pos, pos + 512);
    const end = h.indexOf(0);
    check(end > 0 && end < 100 && !h.subarray(end,100).some(Boolean) &&
      h[156] === 48 && !h.subarray(157,257).some(Boolean) &&
      h.toString("latin1",257,263) === "ustar\0" && !h.subarray(345).some(Boolean),
      "Unsupported archive entry");
    const name = h.toString("latin1",0,end);
    check(/^(lens-(plugin|package)\.json|ui\/index\.mjs|assets\/logo\.svg|README\.md|THIRD_PARTY\.md|((core|engine)\/)?LICENSE|notices\/[a-z0-9][a-z0-9._-]*\.txt)$/i.test(name)
      && !/(^|\/)(con|prn|aux|nul|com\d|lpt\d)\./i.test(name), "Unexpected archive path");
    check(names.size < 128 && !names.has(name.toLowerCase()), "Duplicate or excess archive entry");
    names.add(name.toLowerCase());
    const checksum = h.reduce((n,b,i) => n + (i >= 148 && i < 156 ? 32 : b),0);
    check(h.toString("latin1",148,156) === checksum.toString(8).padStart(6,"0")+"\0 ", "Invalid tar checksum");
    const field = h.toString("latin1",124,136);
    check(/^[0-7]{11}\0$/.test(field), "Invalid archive size");
    const size = parseInt(field,8);
    pos += 512;
    const next = pos + Math.ceil(size / 512) * 512;
    check(size > 0 && size <= (name === "ui/index.mjs" ? 12 * 1024 * 1024 : 256 * 1024) &&
      next <= tar.length && !tar.subarray(pos + size, next).some(Boolean), "Invalid package entry size or padding");
    files.set(name, tar.subarray(pos, pos + size));
    pos = next;
  }
  check(pos + 1024 === tar.length && !tar.subarray(pos).some(Boolean), "Invalid archive ending");
  return files;
}

function required(files: Map<string, Buffer>, key: string) {
  const value = files.get(key);
  check(value, "Missing package entry: " + key);
  return value;
}

export async function verifyReviewedUI(pin: ReturnType<typeof selectReviewedUI>, input: Uint8Array) {
  check(input.byteLength === pin.size && pin.size <= maxCompressed, "Plugin package size mismatch");
  const bytes = Buffer.from(input);
  check(createHash("sha256").update(bytes).digest("hex") === pin.sha256, "Plugin checksum mismatch");
  const files = filesFromTar(await unpack(bytes, { maxOutputLength: maxExpanded }));
  const read = (key: string) => required(files, key);
  const descriptor = record(JSON.parse(decode(read("lens-package.json"))));
  only(descriptor, ["format","mode","entry","apiMajor"]);
  check(descriptor.format === 1 && descriptor.mode === "reviewed-ui" &&
    descriptor.entry === "ui/index.mjs" && descriptor.apiMajor === 1, "Unsupported plugin entry");
  const raw = record(JSON.parse(decode(read("lens-plugin.json"))));
  only(raw, ["id","name","version","description","logo","kernel","contributes","activation","capabilities"]);
  only(record(raw.contributes), ["surfaces","panePicker"]);
  check(raw.id === pin.id && raw.version === pin.version && raw.kernel === ">=1 <2",
    "Plugin identity, version or API mismatch");
  check(Array.isArray(raw.capabilities) && !raw.capabilities.length, "Plugin rights differ from review");
  const result = promoteManifest(pin.id, raw);
  check(result.manifest, result.error ?? "Invalid plugin manifest");
  check(result.manifest.logo === "assets/logo.svg", "Unsupported plugin logo");
  return {
    files, manifest: result.manifest,
    entry: decode(read("ui/index.mjs")),
    logo: "data:image/svg+xml;base64," + read("assets/logo.svg").toString("base64"),
  };
}
