// capability-grants.js — capability-dispatch adapter for the generic profile
// tool surface. Capability metadata owns verbs, classes and action schemas;
// the profile compiler consumes only the descriptor assembled here.
import { CAPABILITY_TOOL_META } from "./definitions.js";
import { createToolSurface } from "../profiles/surface.js";

export function createCapabilityGrantAdapter({ capabilities } = {}) {
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error("winch: capability grant adapter requires the runtime capability registry");
  }
  const entityNames = Object.keys(capabilities);
  return {
    toolNames: Object.keys(CAPABILITY_TOOL_META),
    entityLabel: "capability",
    actionLabel: "verb",
    entityReason: "capability_not_granted",
    actionReason: "verb_not_granted",
    detailKeys: { entity: "capability", action: "verb" },
    defaultEnvelopeLabel: "default read envelope",
    toolSpec(toolName) {
      const meta = CAPABILITY_TOOL_META[toolName];
      if (!meta) return null;
      return {
        selectorPath: [meta.capabilityArg],
        actionPath: ["verb"],
        actionArgsPath: ["args"],
        class: meta.class,
        defaultEnvelopeAction: meta.class === "read" ? "read" : null,
      };
    },
    entities() {
      return entityNames.map((name) => {
        const verbs = capabilities[name]?.meta?.verbs ?? {};
        return {
          name,
          actions: Object.entries(verbs).map(([verb, meta]) => ({
            name: verb,
            schema: meta.args,
            class: meta.class ?? null,
          })),
        };
      });
    },
    admitsAction(spec, _entity, action) {
      return action.class === spec.class;
    },
  };
}

export function createRuntimeToolSurface({ capabilities, toolDefs } = {}) {
  return createToolSurface({
    ...(toolDefs ? { toolDefs } : {}),
    adapters: [createCapabilityGrantAdapter({ capabilities })],
  });
}
