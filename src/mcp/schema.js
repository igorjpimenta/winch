// schema.js — JSON Schema to zod raw-shape conversion for the MCP tools.
// Objects without declared properties must stay open: generic tool fields
// like capability verb `args` arrive as `{ type: "object" }`, and z.object
// would strip every key before the domain validator sees it.

import * as z from "zod/v4-mini";

export function fieldFromJson(schema) {
  if (!schema || typeof schema !== "object") return z.unknown();
  if (schema.enum && Array.isArray(schema.enum)) return z.enum(schema.enum);
  if (schema.type === "string") return z.string();
  if (schema.type === "integer" || schema.type === "number") return z.number();
  if (schema.type === "boolean") return z.boolean();
  if (schema.type === "array") return z.array(fieldFromJson(schema.items));
  if (schema.type === "object") {
    const shape = shapeFromJson(schema);
    return schema.additionalProperties === false ? z.object(shape) : z.looseObject(shape);
  }
  return z.unknown();
}

export function shapeFromJson(schema) {
  const shape = {};
  const required = new Set(schema.required ?? []);
  for (const [key, sub] of Object.entries(schema.properties ?? {})) {
    const field = fieldFromJson(sub);
    shape[key] = required.has(key) ? field : z.optional(field);
  }
  return shape;
}
