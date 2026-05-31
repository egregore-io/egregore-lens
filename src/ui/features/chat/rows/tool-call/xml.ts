import type { ParsedXml } from "./types";

export function xmlAttr(xml: ParsedXml | null, key: string): string {
  return xml?.attrs.find((attr) => attr.key === key)?.value ?? "";
}

// Match `<tag attr="..." ...>BODY</tag>` — the shape the LLM sees for
// rendered scaffold @operation results. Single top-level tag only.
export function tryParseXml(text: string): ParsedXml | null {
  const m = text.trim().match(/^<([a-zA-Z_][\w-]*)\s*([^>]*?)>([\s\S]*)<\/\1>\s*$/);
  if (!m) return null;
  const [, tag, attrsRaw, body] = m;
  const attrs = Array.from(parseXmlAttrs(attrsRaw), ([key, value]) => ({
    key,
    value,
  }));
  return { tag, attrs, body: body.trim() };
}

export function parseXmlAttrs(attrsRaw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(attrsRaw)) !== null) {
    attrs.set(am[1], decodeXmlEntities(am[2]));
  }
  return attrs;
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
