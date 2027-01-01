// tool-surface.js — composition root for the MCP tool grant surface. Tool
// owners contribute adapters here; callers pass the resulting surface to the
// profiles compiler/manager.
import { createToolSurface } from "../permissions/surface.js";
import { createCapabilityGrantAdapter } from "./capability.js";

export function createRuntimeToolSurface({ capabilities, toolDefs } = {}) {
  return createToolSurface({
    ...(toolDefs ? { toolDefs } : {}),
    adapters: [createCapabilityGrantAdapter({ capabilities })],
  });
}
