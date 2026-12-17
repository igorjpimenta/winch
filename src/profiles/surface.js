// surface.js — the tool grant surface shared by the profile compiler and
// authorizer. Direct tools map to one flat grant; dispatched tools delegate
// their action catalogue and argument schema to a tool-owner adapter supplied
// at composition time. This module knows no capability domain.
import { TOOL_DEFS } from "../tools/definitions.js";

function stringPath(value, label, toolName) {
  if (!Array.isArray(value) || value.length === 0 || value.some((part) => typeof part !== "string" || !part)) {
    throw new Error(`winch: tool grant adapter for ${toolName} must declare ${label} as a non-empty string path`);
  }
  return [...value];
}

export function createToolSurface({ toolDefs = TOOL_DEFS, adapters = [] } = {}) {
  const defsByName = new Map(toolDefs.map((def) => [def.name, def]));
  const toolNames = toolDefs.map((def) => def.name);
  const dispatchByTool = new Map();

  for (const adapter of adapters) {
    if (
      !adapter ||
      !Array.isArray(adapter.toolNames) ||
      typeof adapter.toolSpec !== "function" ||
      typeof adapter.entities !== "function"
    ) {
      throw new Error("winch: tool grant adapter must provide toolNames, toolSpec(toolName) and entities()");
    }
    const entities = adapter.entities().map((entity) => ({
      name: String(entity.name),
      actions: (entity.actions ?? []).map((action) => ({
        name: String(action.name),
        schema: action.schema ?? { type: "object", properties: {} },
        class: action.class ?? null,
      })),
    }));
    for (const toolName of adapter.toolNames) {
      if (!defsByName.has(toolName)) {
        throw new Error(`winch: tool grant adapter declared unknown tool ${JSON.stringify(toolName)}`);
      }
      if (dispatchByTool.has(toolName)) {
        throw new Error(`winch: multiple tool grant adapters claim ${JSON.stringify(toolName)}`);
      }
      const spec = adapter.toolSpec(toolName);
      if (!spec || typeof spec !== "object") {
        throw new Error(`winch: tool grant adapter returned no spec for ${JSON.stringify(toolName)}`);
      }
      const entityLabel = spec.entityLabel ?? adapter.entityLabel ?? "entity";
      const actionLabel = spec.actionLabel ?? adapter.actionLabel ?? "action";
      const actionMaps = new Map();
      for (const entity of entities) {
        const actions = new Map();
        for (const action of entity.actions) {
          actions.set(action.name, {
            schema: action.schema,
            class: action.class,
            admitted: typeof adapter.admitsAction === "function"
              ? Boolean(adapter.admitsAction(spec, entity, action))
              : true,
          });
        }
        actionMaps.set(entity.name, actions);
      }
      dispatchByTool.set(toolName, {
        toolName,
        selectorPath: stringPath(spec.selectorPath, "selectorPath", toolName),
        actionPath: stringPath(spec.actionPath, "actionPath", toolName),
        actionArgsPath: spec.actionArgsPath === undefined
          ? []
          : spec.actionArgsPath === null
            ? []
            : (Array.isArray(spec.actionArgsPath) ? [...spec.actionArgsPath] : null),
        entityLabel,
        actionLabel,
        entityReason: spec.entityReason ?? adapter.entityReason ?? `${entityLabel}_not_granted`,
        actionReason: spec.actionReason ?? adapter.actionReason ?? `${actionLabel}_not_granted`,
        detailKeys: spec.detailKeys ?? adapter.detailKeys ?? { entity: entityLabel, action: actionLabel },
        defaultEnvelopeLabel: spec.defaultEnvelopeLabel ?? adapter.defaultEnvelopeLabel ?? null,
        defaultEnvelopeAction: spec.defaultEnvelopeAction ?? null,
        entities: actionMaps,
      });
      if (dispatchByTool.get(toolName).actionArgsPath === null) {
        throw new Error(`winch: tool grant adapter for ${toolName} must declare actionArgsPath as an array or null`);
      }
    }
  }

  return {
    toolDefs,
    toolNames,
    defsByName,
    isDispatch(toolName) {
      return dispatchByTool.has(toolName);
    },
    dispatchFor(toolName) {
      return dispatchByTool.get(toolName) ?? null;
    },
  };
}
