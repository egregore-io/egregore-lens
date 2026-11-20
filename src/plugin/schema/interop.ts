/** Mirror of lens.plugin.interop_schema; neutral descriptor definitions are generated. */
type RecordValue = Record<string, any>;
const own = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);
const TYPE_KEYS: Record<string, string[]> = {
  object: ["properties", "required", "additionalProperties"],
  array: ["items", "minItems", "maxItems"], string: ["minLength", "maxLength"],
  number: ["minimum", "maximum"], integer: ["minimum", "maximum"], boolean: [], null: [],
};
const record = (v: unknown): v is RecordValue => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
  && !Object.is(v, -0) && (!Number.isInteger(v) || Number.isSafeInteger(v));
const RESERVED_KEYS = new Set(["constructor", "prototype", "__proto__"]);
function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function matches(kind: string, v: unknown): boolean {
  switch (kind) {
    case "object": return record(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "number": return number(v);
    case "integer": return number(v) && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: return false;
  }
}
const length = (value: string): number => [...value].length;
function plain(value: unknown, maxBytes = 262144): void {
  let nodes = 0;
  function walk(v: unknown, depth: number): void {
    requireValue(depth <= 32 && ++nodes <= 10000, "JSON structure exceeds limits");
    if (record(v)) {
      requireValue(Reflect.ownKeys(v).every(key => typeof key === "string"), "JSON keys must be strings");
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
        requireValue(!RESERVED_KEYS.has(key), "reserved JSON object key");
        requireValue(descriptor.enumerable && own(descriptor, "value"), "JSON needs enumerable data properties");
        walk(key, depth + 1); walk(descriptor.value, depth + 1);
      }
    }
    else if (Array.isArray(v)) for (const item of v) walk(item, depth + 1);
    else requireValue(v === null || typeof v === "boolean" || typeof v === "string" || number(v), "plain finite JSON required");
    if (typeof v === "string") requireValue(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v), "valid JSON Unicode required");
  }
  walk(value, 0);
  requireValue(new TextEncoder().encode(JSON.stringify(value)).length <= maxBytes, "JSON bytes exceed limit");
}

export function validateInteropSchema(schema: unknown): void {
  plain(schema, 65536);
  let nodes = 0;
  function walk(s: unknown, depth: number): void {
    requireValue(depth <= 8 && ++nodes <= 256, "schema exceeds depth/node limit");
    requireValue(record(s) && typeof s.type === "string" && own(TYPE_KEYS, s.type), "schema needs one supported type");
    const kind = s.type;
    requireValue(Object.keys(s).every(k => ["type", "enum", ...TYPE_KEYS[kind]].includes(k)), "unsupported schema keyword");
    if (kind === "object") {
      const props = own(s, "properties") ? s.properties : {};
      requireValue(record(props) && Object.keys(props).length <= 64, "invalid schema properties");
      requireValue(Object.keys(props).every(k => length(k) > 0 && length(k) <= 128), "invalid property name");
      const required = own(s, "required") ? s.required : [];
      requireValue(Array.isArray(required) && required.every(k => typeof k === "string"), "invalid required keys");
      requireValue(new Set(required).size === required.length && required.every(k => own(props, k)), "required keys must be unique declared properties");
      requireValue(typeof (own(s, "additionalProperties") ? s.additionalProperties : true) === "boolean", "additionalProperties must be boolean");
      for (const child of Object.values(props)) walk(child, depth + 1);
    }
    if (kind === "array") {
      requireValue(own(s, "items"), "array schema requires items");
      walk(s.items, depth + 1);
    }
    for (const [low, high] of [["minItems", "maxItems"], ["minLength", "maxLength"]]) {
      for (const key of [low, high]) if (own(s, key)) requireValue(Number.isInteger(s[key]) && s[key] >= 0 && s[key] <= 1000000, "invalid schema size bound");
      requireValue((s[low] ?? 0) <= (s[high] ?? 1000000), "reversed schema bounds");
    }
    for (const key of ["minimum", "maximum"]) if (own(s, key)) requireValue(number(s[key]), "schema numeric bound must be finite");
    if (own(s, "minimum") && own(s, "maximum")) requireValue(s.minimum <= s.maximum, "reversed schema bounds");
    if (own(s, "enum")) {
      const values = s.enum;
      requireValue(Array.isArray(values) && values.length >= 1 && values.length <= 64, "invalid enum");
      for (const [i, v] of values.entries()) {
        requireValue(kind !== "object" && kind !== "array" && matches(kind, v), "enum must contain matching scalar values");
        requireValue(!values.slice(0, i).includes(v), "duplicate enum value");
        validateValue(s, v, false);
      }
    }
  }
  walk(schema, 0);
}

function validateValue(schema: RecordValue, value: any, checkEnum = true): void {
  const kind = schema.type;
  requireValue(matches(kind, value), "value does not match schema type");
  if (checkEnum && own(schema, "enum")) requireValue(schema.enum.includes(value), "value not in enum");
  if (kind === "object") {
    const props = schema.properties ?? {};
    requireValue((schema.required ?? []).every((k: string) => own(value, k)), "missing required property");
    requireValue(schema.additionalProperties !== false || Object.keys(value).every(k => own(props, k)), "undeclared property");
    for (const key of Object.keys(value)) if (own(props, key)) validateValue(props[key], value[key]);
  } else if (kind === "array") {
    requireValue(value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? 1000000), "array size mismatch");
    for (const item of value) validateValue(schema.items, item);
  } else if (kind === "string") {
    requireValue(length(value) >= (schema.minLength ?? 0) && length(value) <= (schema.maxLength ?? 1000000), "string size mismatch");
  } else if (kind === "number" || kind === "integer") requireValue(value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity), "number outside bounds");
}

export function validateInteropValue(schema: unknown, value: unknown): void {
  validateInteropSchema(schema);
  plain(value);
  validateValue(schema as RecordValue, value);
}

export function validateInterop(value: unknown, definitions: RecordValue): string | null {
  function walk(spec: RecordValue, item: any): void {
    if (spec.$ref) {
      const name = spec.$ref.split("/").pop();
      if (name === "interopValueSchema") validateInteropSchema(item);
      else walk(definitions[name], item);
      return;
    }
    const kind = spec.type;
    requireValue(matches(kind, item), "invalid interop field type");
    if (spec.enum) requireValue(spec.enum.includes(item), "invalid interop enum");
    if (kind === "object") {
      const props = spec.properties;
      requireValue(Object.keys(item).every(k => own(props, k)), "unsupported interop field");
      requireValue((spec.required ?? []).every((k: string) => own(item, k)), "missing interop field");
      if (spec.oneOf) requireValue(own(item, "pluginId") !== own(item, "provider"), "choose pluginId or provider");
      for (const key of Object.keys(item)) walk(props[key], item[key]);
    } else if (kind === "array") {
      requireValue(item.length >= (spec.minItems ?? 0) && item.length <= spec.maxItems, "invalid interop list size");
      for (const child of item) walk(spec.items, child);
      if (spec.uniqueItems) requireValue(new Set(item).size === item.length, "duplicate requested operation");
    } else if (kind === "string") {
      requireValue(length(item) >= (spec.minLength ?? 0) && length(item) <= (spec.maxLength ?? 128), "invalid interop string size");
      if (spec.pattern) requireValue(new RegExp(spec.pattern.replace(/\$$/, "$(?![\\s\\S])")).test(item), "invalid interop identifier");
    } else if (kind === "integer") requireValue(item >= spec.minimum && item <= spec.maximum, "invalid interop version");
  }
  try {
    plain(value, 65536);
    walk(definitions.interop, value);
    const v = value as RecordValue;
    const exports = new Set<string>();
    for (const exp of v.exports ?? []) {
      const key = JSON.stringify([exp.contractId, exp.majorVersion]);
      requireValue(!exports.has(key), "duplicate exported contract"); exports.add(key);
      const ids = exp.operations.map((op: RecordValue) => op.id);
      requireValue(new Set(ids).size === ids.length, "duplicate exported operation");
    }
    const dependencies = new Set<string>();
    for (const dep of v.dependencies ?? []) {
      const key = JSON.stringify([dep.pluginId ?? null, dep.contractId, dep.majorVersion]);
      requireValue(!dependencies.has(key), "duplicate dependency"); dependencies.add(key);
    }
  } catch (error) { return error instanceof Error ? error.message : "invalid interop declaration"; }
  return null;
}
