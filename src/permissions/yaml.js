import { LineCounter, isMap, isSeq, parseDocument } from "yaml";
import { PermissionsError, isPlainObject } from "./common.js";

function keyNodeAt(doc, segments) {
  let node = doc.contents;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (isMap(node)) {
      const pair = node.items.find((item) => {
        const key = item.key;
        return key && typeof key.value !== "undefined" && String(key.value) === String(seg);
      });
      if (!pair) return null;
      if (i === segments.length - 1) return pair.key ?? pair.value;
      node = pair.value;
    } else if (isSeq(node)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= node.items.length) return null;
      if (i === segments.length - 1) return node.items[idx];
      node = node.items[idx];
    } else {
      return null;
    }
  }
  return node;
}

function locate(doc, lineCounter, segments) {
  for (let len = segments.length; len >= 0; len--) {
    const node = keyNodeAt(doc, segments.slice(0, len));
    if (node?.range) {
      const pos = lineCounter.linePos(node.range[0]);
      return { line: pos.line, column: pos.col };
    }
  }
  return { line: 1, column: 1 };
}

function aggregateErrors(doc) {
  const errors = [...(doc.errors ?? [])];
  const warnings = [...(doc.warnings ?? [])];
  if (errors.length) return errors[0];
  if (warnings.length) return warnings[0];
  return null;
}

function parserLineColumn(err) {
  const pos = Array.isArray(err?.linePos) ? err.linePos[0] : null;
  return {
    line: pos?.line ?? 1,
    column: pos?.col ?? 1,
  };
}

export function parseYaml(text, filePath) {
  const lineCounter = new LineCounter();
  let doc;
  try {
    doc = parseDocument(text, {
      lineCounter,
      prettyErrors: false,
      uniqueKeys: true,
      strict: true,
      merge: false,
      schema: "core",
    });
  } catch (err) {
    const { line, column } = parserLineColumn(err);
    throw new PermissionsError(
      String(err?.message ?? err).split("\n")[0],
      { line, column },
    );
  }
  const problem = aggregateErrors(doc);
  if (problem) {
    const { line, column } = parserLineColumn(problem);
    const detail = String(problem.message ?? problem).split("\n")[0].replace(/:$/, "");
    throw new PermissionsError(detail, { line, column, filePath });
  }
  // Custom YAML tags are not data here; the core schema is the whole dialect.
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.tag === "string" && node.tag.length > 0) {
      const pos = node.range ? lineCounter.linePos(node.range[0]) : { line: 1, col: 1 };
      throw new PermissionsError(`YAML tag "${node.tag}" is not allowed`, {
        line: pos.line,
        column: pos.col,
        filePath,
      });
    }
    if (isMap(node)) for (const item of node.items) { visit(item.key); visit(item.value); }
    else if (isSeq(node)) for (const item of node.items) visit(item);
  };
  visit(doc.contents);
  let value;
  try {
    value = doc.toJS();
  } catch (err) {
    throw new PermissionsError(String(err?.message ?? err).split("\n")[0], { filePath });
  }
  return { doc, lineCounter, value };
}

export function frameError(doc, lineCounter, segments, detail) {
  const { line, column } = locate(doc, lineCounter, segments);
  const keyPath = segments.length ? segments.join(".") : null;
  return new PermissionsError(detail, { keyPath, line, column });
}
