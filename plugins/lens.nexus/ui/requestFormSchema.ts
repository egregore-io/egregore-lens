import { humanizeEnumToken } from "@/lib/humanLabels";
import type {
  ControlRequestFormField,
  ControlRequestFormFieldOption,
  ControlRequestFormOtherField,
  ControlRequestFormPrompt,
} from "@/ui/workbench/contracts/types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `_meta.isSecret === true` on a requested-schema property. */
function isSecretProp(value: unknown): boolean {
  return isPlainObject(value) && isPlainObject(value._meta) && value._meta.isSecret === true;
}

/**
 * An unpaired `<base>_other` free-text field (its base has no choices) is secret when its base
 * question is secret, independently of choice pairing.
 */
function isWriteInOf(properties: Record<string, unknown>, id: string): boolean {
  if (!id.endsWith("_other")) return false;
  const baseId = id.slice(0, -"_other".length);
  return baseId.length > 0 && Object.hasOwn(properties, baseId);
}

function isSecretBaseOfOther(properties: Record<string, unknown>, id: string): boolean {
  if (!id.endsWith("_other")) return false;
  const baseId = id.slice(0, -"_other".length);
  return baseId.length > 0 && Object.hasOwn(properties, baseId) && isSecretProp(properties[baseId]);
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readOptionDescription(rec: Record<string, unknown>): string | undefined {
  const direct = trimmedString(rec.description);
  if (direct) return direct;
  if (isPlainObject(rec._meta)) {
    return trimmedString(rec._meta.description);
  }
  return undefined;
}

function readChoiceArray(raw: unknown): ControlRequestFormFieldOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ControlRequestFormFieldOption[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.const !== "string") continue;
    const description = readOptionDescription(item);
    out.push({
      value: item.const,
      label: trimmedString(item.title) ?? item.const,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function readSchemaOptions(prop: Record<string, unknown>): ControlRequestFormFieldOption[] {
  const fromOneOf = readChoiceArray(prop.oneOf);
  if (fromOneOf.length > 0) return fromOneOf;
  const fromAnyOf = readChoiceArray(prop.anyOf);
  if (fromAnyOf.length > 0) return fromAnyOf;
  if (Array.isArray(prop.enum)) {
    const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
    const out: ControlRequestFormFieldOption[] = [];
    for (let i = 0; i < prop.enum.length; i += 1) {
      const value = prop.enum[i];
      if (typeof value !== "string") continue;
      out.push({
        value,
        label: trimmedString(names[i]) ?? value,
      });
    }
    if (out.length > 0) return out;
  }
  return [];
}

function isPlainTextOtherProp(raw: unknown): raw is Record<string, unknown> {
  if (!isPlainObject(raw)) return false;
  if (raw.type !== undefined && raw.type !== "string") return false;
  return readSchemaOptions(raw).length === 0;
}

export function isQuestionSchemaProperties(properties: Record<string, unknown>): boolean {
  return Object.keys(properties).some((field) => /^question_\d+$/.test(field));
}

export function parseRequestedSchema(schema: Record<string, unknown> | undefined): {
  prompt: ControlRequestFormPrompt;
  hasExoticSchema: boolean;
} {
  let hasExoticSchema = false;
  const properties = isPlainObject(schema?.properties) ? schema.properties : {};
  if (schema && schema.properties !== undefined && !isPlainObject(schema.properties)) {
    hasExoticSchema = true;
  }
  const requiredSet = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );

  // Detect Slice 2C paired `<id>` + `<id>_other` companion fields so they render as one logical question.
  const pairedOtherByBase = new Map<string, ControlRequestFormOtherField>();
  const pairedOtherIds = new Set<string>();
  for (const [id, rawProp] of Object.entries(properties)) {
    if (!isPlainObject(rawProp)) continue;
    const isSingle = readSchemaOptions(rawProp).length > 0;
    const isMulti =
      rawProp.type === "array" && isPlainObject(rawProp.items) && readSchemaOptions(rawProp.items).length > 0;
    if (!isSingle && !isMulti) continue;
    const otherId = `${id}_other`;
    if (!Object.hasOwn(properties, otherId)) continue;
    const otherRaw = properties[otherId];
    if (!isPlainTextOtherProp(otherRaw)) continue;
    const description = trimmedString(otherRaw.description);
    // The free-text companion of a secret question is secret too.
    const otherSecret = isSecretProp(otherRaw) || isSecretProp(rawProp);
    pairedOtherByBase.set(id, {
      id: otherId,
      label: trimmedString(otherRaw.title) ?? `${trimmedString(rawProp.title) ?? humanizeEnumToken(id, "Field")} (Other)`,
      ...(description ? { description } : {}),
      ...(otherSecret ? { secret: true } : {}),
    });
    pairedOtherIds.add(otherId);
  }

  const fields: ControlRequestFormField[] = [];
  const initialValues: Record<string, unknown> = {};

  for (const [id, rawProp] of Object.entries(properties)) {
    if (pairedOtherIds.has(id)) continue;
    const required = requiredSet.has(id);
    if (!isPlainObject(rawProp)) {
      hasExoticSchema = true;
      fields.push({ id, label: humanizeEnumToken(id, "Field"), type: "text", required });
      continue;
    }
    const label = trimmedString(rawProp.title) ?? humanizeEnumToken(id, "Field");
    const description = trimmedString(rawProp.description);
    const otherField = pairedOtherByBase.get(id);
    // an Other box starts empty. A provider default there would be posted as if the
    // operator had typed it, overriding the base question's own default.

    const singleOptions = readSchemaOptions(rawProp);
    if (singleOptions.length > 0) {
      fields.push({
        id,
        label,
        type: "single",
        required,
        ...(description ? { description } : {}),
        options: singleOptions,
        ...(otherField ? { otherField } : {}),
      });
      if (typeof rawProp.default === "string") initialValues[id] = rawProp.default;
      continue;
    }

    if (rawProp.type === "array") {
      const multiOptions = isPlainObject(rawProp.items) ? readSchemaOptions(rawProp.items) : [];
      if (multiOptions.length > 0) {
        fields.push({
          id,
          label,
          type: "multi",
          required,
          ...(description ? { description } : {}),
          options: multiOptions,
          ...(otherField ? { otherField } : {}),
        });
        if (Array.isArray(rawProp.default)) {
          initialValues[id] = rawProp.default.filter((item): item is string => typeof item === "string");
        }
        continue;
      }
      hasExoticSchema = true;
      fields.push({
        id,
        label,
        type: "text",
        required,
        ...(description ? { description } : {}),
      });
      continue;
    }

    if (rawProp.type === "boolean") {
      fields.push({
        id,
        label,
        type: "bool",
        required,
        ...(description ? { description } : {}),
      });
      if (typeof rawProp.default === "boolean") initialValues[id] = rawProp.default;
      continue;
    }

    if (rawProp.type === "number" || rawProp.type === "integer") {
      fields.push({
        id,
        label,
        type: "number",
        required,
        ...(description ? { description } : {}),
      });
      if (typeof rawProp.default === "number" && Number.isFinite(rawProp.default)) {
        initialValues[id] = rawProp.default;
      }
      continue;
    }

    if (rawProp.type !== undefined && rawProp.type !== "string") {
      hasExoticSchema = true;
    }
    const writeIn = isWriteInOf(properties, id);
    fields.push({
      id,
      label,
      type: "text",
      required,
      ...(description ? { description } : {}),
      ...(isSecretProp(rawProp) || isSecretBaseOfOther(properties, id) ? { secret: true } : {}),
      ...(writeIn ? { writeIn: true } : {}),
    });
    // An unpaired write-in starts empty too; ordinary text fields keep their default.
    if (!writeIn && typeof rawProp.default === "string") initialValues[id] = rawProp.default;
  }

  return {
    prompt: {
      fields,
      layout: isQuestionSchemaProperties(properties) ? "questions" : "form",
      ...(Object.keys(initialValues).length > 0 ? { initialValues } : {}),
    },
    hasExoticSchema,
  };
}

const indirectSchemaKeys = [
  "$ref", "$dynamicRef", "$recursiveRef", "allOf", "not", "if", "then", "else",
  "dependentSchemas", "patternProperties",
];
const scalarLateFieldTypes = new Set<unknown>(["string", "boolean", "number", "integer"]);

function hasIndirectSchema(schema: Record<string, unknown>): boolean {
  return indirectSchemaKeys.some((key) => Object.hasOwn(schema, key));
}

function hasKnownSecretFlag(prop: Record<string, unknown>): boolean {
  return !Object.hasOwn(prop, "_meta") ||
    (isPlainObject(prop._meta) &&
      (!Object.hasOwn(prop._meta, "isSecret") || typeof prop._meta.isSecret === "boolean"));
}

function isKnownLateField(prop: unknown): prop is Record<string, unknown> {
  if (!isPlainObject(prop) || hasIndirectSchema(prop) || !hasKnownSecretFlag(prop)) return false;
  for (const choices of [prop.oneOf, prop.anyOf]) {
    if (choices !== undefined &&
        (!Array.isArray(choices) || !choices.length ||
          !choices.every((item) => isPlainObject(item) && !hasIndirectSchema(item) &&
            hasKnownSecretFlag(item) && !isSecretProp(item) && typeof item.const === "string"))) {
      return false;
    }
  }
  return prop.enum === undefined ||
    (Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.every((value) => typeof value === "string"));
}

/** Copy display fields only, with a known secrecy flag even for choices and write-ins. */
export function lateAnswerForm(schema: Record<string, unknown> | undefined): ControlRequestFormPrompt | undefined {
  if (!schema || hasIndirectSchema(schema) || schema.oneOf !== undefined || schema.anyOf !== undefined ||
      !hasKnownSecretFlag(schema) || isSecretProp(schema) ||
      (schema.type !== undefined && schema.type !== "object") || !isPlainObject(schema.properties)) {
    return undefined;
  }
  const properties = schema.properties;
  const props = Object.values(properties);
  if (!props.length || !props.every((prop) =>
    isKnownLateField(prop) &&
    (prop.type === "array"
      ? isKnownLateField(prop.items) && !isSecretProp(prop.items) &&
        (prop.items.type === undefined || prop.items.type === "string")
      : scalarLateFieldTypes.has(prop.type) || (prop.type === undefined && readSchemaOptions(prop).length > 0)),
  )) return undefined;

  const { prompt, hasExoticSchema } = parseRequestedSchema(schema);
  if (hasExoticSchema) return undefined;
  return {
    fields: prompt.fields.map(({ id, label, type, required, options, otherField, writeIn }) => ({
      id, label, type, required,
      secret: isSecretProp(properties[id]) || isSecretBaseOfOther(properties, id),
      ...(options ? { options: options.map(({ value, label }) => ({ value, label })) } : {}),
      ...(otherField ? { otherField: { id: otherField.id, label: otherField.label, secret: otherField.secret === true } } : {}),
      ...(writeIn ? { writeIn } : {}),
    })),
    ...(prompt.layout ? { layout: prompt.layout } : {}),
  };
}
