import { isPlainObject, isJsonValue, deepClone } from "./common.js";
import { frameError } from "./yaml.js";

const CONSTRAINT_KEYS = new Set(["allow", "deny", "allowValues", "denyValues"]);

export function parseConstraint(raw, segments, schema, doc, lineCounter, warnings) {
  if (!isPlainObject(raw)) throw frameError(doc, lineCounter, segments, "constraint must be a map");
  for (const key of Object.keys(raw)) {
    if (!CONSTRAINT_KEYS.has(key)) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, key],
        `unknown constraint key "${key}" (allowed: ${[...CONSTRAINT_KEYS].join(", ")})`,
      );
    }
  }
  const props = schema?.properties ?? {};
  const propNames = Object.keys(props).sort();
  const alternatives = propNames.length
    ? `schema properties: ${propNames.join(", ")}`
    : "schema takes no arguments";
  const checkArgKey = (key, pathSegments) => {
    if (!Object.hasOwn(props, key)) {
      throw frameError(
        doc,
        lineCounter,
        pathSegments,
        `unknown arg "${key}" — ${alternatives}`,
      );
    }
  };
  const parseKeyList = (name) => {
    if (!Object.hasOwn(raw, name)) return null;
    const list = raw[name];
    const listPath = [...segments, name];
    if (!Array.isArray(list)) {
      throw frameError(doc, lineCounter, listPath, `${name} must be a list of argument names`);
    }
    const out = [];
    for (const value of list) {
      if (typeof value !== "string" || value === "") {
        throw frameError(doc, lineCounter, listPath, `${name} entries must be non-empty strings`);
      }
      checkArgKey(value, [...listPath, value]);
      if (!out.includes(value)) out.push(value);
    }
    return out;
  };
  const parseValueMap = (name) => {
    if (!Object.hasOwn(raw, name)) return new Map();
    const map = raw[name];
    const mapPath = [...segments, name];
    if (!isPlainObject(map)) {
      throw frameError(doc, lineCounter, mapPath, `${name} must be a map of arg key to value list`);
    }
    const out = new Map();
    for (const [key, values] of Object.entries(map)) {
      checkArgKey(key, [...mapPath, key]);
      if (!Array.isArray(values)) {
        throw frameError(doc, lineCounter, [...mapPath, key], `${name}.${key} must be a list of JSON values`);
      }
      for (const value of values) {
        if (!isJsonValue(value)) {
          throw frameError(
            doc,
            lineCounter,
            [...mapPath, key],
            `${name}.${key} entries must be JSON-compatible values`,
          );
        }
      }
      out.set(key, deepClone(values));
    }
    return out;
  };

  const allow = parseKeyList("allow");
  const deny = parseKeyList("deny") ?? [];
  const allowValues = parseValueMap("allowValues");
  const denyValues = parseValueMap("denyValues");

  if (allow && allow !== null) {
    const required = schema?.required ?? [];
    const missing = required.filter((key) => !allow.includes(key));
    if (missing.length) {
      throw frameError(
        doc,
        lineCounter,
        [...segments, "allow"],
        `allow must include required arg${missing.length > 1 ? "s" : ""} ${missing.join(", ")} — schema required: ${required.join(", ")}`,
      );
    }
  }

  const denySet = new Set(deny);
  let effectiveAllow = allow;
  if (effectiveAllow) {
    const kept = [];
    for (const key of effectiveAllow) {
      if (denySet.has(key)) {
        warnings.push({
          path: `${segments.join(".")}.allow.${key}`,
          message: `deny wins: ${segments.join(".")}.allow.${key} dropped (deny also forbids ${key})`,
        });
      } else {
        kept.push(key);
      }
    }
    effectiveAllow = kept;
  }
  const effectiveAllowValues = new Map();
  for (const [key, values] of allowValues) {
    if (denySet.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.allowValues.${key}`,
        message: `deny wins: ${segments.join(".")}.allowValues.${key} dropped (deny forbids ${key})`,
      });
      continue;
    }
    if (denyValues.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.allowValues.${key}`,
        message: `deny wins: ${segments.join(".")}.allowValues.${key} dropped (denyValues also constrains ${key})`,
      });
      continue;
    }
    effectiveAllowValues.set(key, values);
  }
  const effectiveDenyValues = new Map();
  for (const [key, values] of denyValues) {
    if (denySet.has(key)) {
      warnings.push({
        path: `${segments.join(".")}.denyValues.${key}`,
        message: `deny wins: ${segments.join(".")}.denyValues.${key} dropped (deny forbids ${key})`,
      });
      continue;
    }
    effectiveDenyValues.set(key, values);
  }

  return {
    allow: effectiveAllow,
    deny: [...denySet],
    allowValues: effectiveAllowValues,
    denyValues: effectiveDenyValues,
  };
}
