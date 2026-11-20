import { describe, expect, it } from "vitest";
import { validateInteropSchema, validateInteropValue } from "../schema/interop";
import { validateRawPluginManifest } from "../schema/generated";

describe("interop schema boundary", () => {
  it.each([Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, 1e100, -0])("rejects nonportable JSON number %s", (value) => {
    expect(() => validateInteropSchema({ type: "number", enum: [value] })).toThrow();
    expect(() => validateInteropValue({ type: "number" }, value)).toThrow();
    expect(() => validateInteropValue({ type: "object" }, { nested: [value] })).toThrow();
  });
  it.each([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, 0.125, Number.MIN_VALUE])("preserves portable JSON number %s", (value) => {
    expect(() => validateInteropValue({ type: "number", enum: [value] }, value)).not.toThrow();
    expect(JSON.parse(JSON.stringify(value))).toBe(value);
  });
  it.each(["constructor", "prototype", "__proto__"])("rejects reserved object key %s in schemas and values", (key) => {
    expect(() => validateInteropSchema({ type: "object", properties: { [key]: { type: "string" } } })).toThrow();
    expect(() => validateInteropValue({ type: "object" }, { nested: { [key]: "value" } })).toThrow();
  });
  it.each(["properties", "required", "additionalProperties"])("rejects explicit null %s", (key) => {
    expect(() => validateInteropSchema({ type: "object", [key]: null })).toThrow();
  });
  it("rejects non-JSON keys", () => {
    expect(() => validateInteropValue({ type: "object" }, { [Symbol("hidden")]: 1 })).toThrow();
  });
  it("rejects accessor and non-enumerable properties without running them", () => {
    let calls = 0;
    const value = Object.defineProperty({}, "read", { enumerable: true, get() { calls++; return 1; } });
    expect(() => validateInteropValue({ type: "object" }, value)).toThrow();
    expect(calls).toBe(0);
    expect(() => validateInteropValue({ type: "object" }, Object.defineProperty({}, "hidden", { value: 1 }))).toThrow();
  });
  it("rejects lone surrogates in property names", () => {
    expect(() => validateInteropSchema({ type: "object", properties: { "\ud800": { type: "string" } } })).toThrow();
  });
  it("rejects sparse arrays", () => {
    expect(() => validateInteropValue({ type: "array", items: { type: "null" } }, new Array(1))).toThrow();
  });
  it("accepts Unicode scalar string lengths and finite JSON", () => {
    expect(() => validateInteropValue({ type: "string", minLength: 1, maxLength: 1 }, "😀")).not.toThrow();
    expect(() => validateInteropValue({ type: "integer", minimum: 1 }, true)).toThrow();
    expect(() => validateInteropValue({ type: "number" }, Infinity)).toThrow();
  });
  it("validates nested constraints", () => {
    const schema = { type: "object", properties: { items: { type: "array", items: { type: "integer", minimum: 1, maximum: 3 }, minItems: 1, maxItems: 2 } }, required: ["items"], additionalProperties: false };
    expect(() => validateInteropValue(schema, { items: [1, 3] })).not.toThrow();
    for (const value of [{}, { items: [] }, { items: [4] }, { items: [1], extra: 1 }]) expect(() => validateInteropValue(schema, value)).toThrow();
  });
  it("bounds entire descriptors independently of each schema", () => {
    const operation = { id: "read", title: "Read", description: "x".repeat(2048), effect: "read", permission: { title: "Read", description: "x".repeat(2048) }, inputSchema: { type: "null" }, outputSchema: { type: "null" }, handler: "backend" };
    const raw = { id: "lens.test", name: "Test", version: "1", interop: { exports: [{ contractId: "example.items", majorVersion: 1, title: "Items", operations: Array.from({ length: 20 }, (_, i) => ({ ...operation, id: `read${i}` })) }] } };
    expect(validateRawPluginManifest("lens.test", raw).error).not.toBeNull();
  });
});
