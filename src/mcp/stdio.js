// stdio.js — stdio MCP server exposing the backlog tools. stdout is the
// JSON-RPC channel: every log line goes to stderr, and nothing else may be
// written to stdout.
//
// Request `_meta` surfaces on the handler's second argument (`extra._meta`,
// the original request's params._meta — see the SDK's RequestHandlerExtra).
// `extra._meta.winch` is the trusted companion-plugin channel; models cannot
// forge it because the plugin overwrites it unconditionally.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4-mini";
import { createToolHandlers } from "../tools/index.js";
import { createPermissionPromptHandler, PERMISSION_PROMPT_DEF } from "../tools/permission-prompt.js";
import { toMcpResult } from "../tools/shared.js";
import { resolveIdentity, resolveWakeIdentity, identitySessionKey, assertDeclaration } from "../identity/index.js";
import { VERSION } from "../version.js";

// JSON Schema → zod raw shape for the subset the tool defs use (string,
// boolean, string arrays, nested objects, string enums). zod is the MCP
// SDK's required peer dependency, not a direct winch dependency.
function fieldFromJson(schema) {
  if (!schema || typeof schema !== "object") return z.unknown();
  if (schema.enum && Array.isArray(schema.enum)) return z.enum(schema.enum);
  if (schema.type === "string") return z.string();
  if (schema.type === "integer" || schema.type === "number") return z.number();
  if (schema.type === "boolean") return z.boolean();
  if (schema.type === "array") return z.array(fieldFromJson(schema.items));
  if (schema.type === "object") return z.object(shapeFromJson(schema));
  return z.unknown();
}

function shapeFromJson(schema) {
  const shape = {};
  const required = new Set(schema.required ?? []);
  for (const [key, sub] of Object.entries(schema.properties ?? {})) {
    const field = fieldFromJson(sub);
    shape[key] = required.has(key) ? field : z.optional(field);
  }
  // Identity is a transport concern, not a tool-domain one — like _meta, it
  // rides every call without belonging to any tool's vocabulary. Declared
  // here (optional, so schemas stay backward compatible) rather than in each
  // TOOL_DEF: companions that can only mutate args (e.g. opencode's hook)
  // stamp these, and resolveIdentity reads them — plus args._meta.winch for
  // twins whose hook output lands inside arguments — when _meta is
  // unreachable.
  // Sound only over stdio, where the spawner is the sole peer; a companion
  // overwrites them unconditionally, so model-supplied values never survive.
  // The _meta passthrough below is load-bearing, not laxity: without a
  // declared slot the SDK strips the twin's stamp before the handler runs,
  // and the args._meta channel silently never fires.
  shape.winch_agent = z.optional(z.string());
  shape.winch_session = z.optional(z.string());
  shape.winch_consumer = z.optional(z.string());
  shape.winch_instance = z.optional(z.string());
  shape._meta = z.optional(z.unknown());
  return shape;
}

/**
 * Unexpected failures — anything handle() throws, including a poisoned
 * caller identity — become tool-error results. Domain rejections keep their
 * own content; the call fails, the server survives the request.
 */
export function toolErrorResult(err) {
  const message = `winch: tool failed: ${String(err?.message ?? err)}`;
  // keep stdio clean: diagnostics would corrupt the JSON-RPC stream
  if (process.env.WINCH_MCP_DEBUG) {
    console.error(message);
  }
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

export async function startMcpServer({ store, base, logger }) {
  // Identity is refused, never defaulted, at both layers: an undeclared
  // server will not start, and an unstamped, unusable, or mismatched call
  // will not run. No path mints a key the trail cannot attribute — failure
  // happens at the boundary, never as poison downstream.
  const declared = assertDeclaration(base);
  const { TOOL_DEFS, handle } = createToolHandlers(store, logger);
  const permissionPrompt = createPermissionPromptHandler({ store, logger });
  const server = new McpServer({ name: "winch", version: VERSION });

  for (const def of TOOL_DEFS) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: z.object(shapeFromJson(def.inputSchema)) },
      async (args, extra) => {
        try {
          const identity = resolveIdentity({ meta: extra?._meta, args, base: declared });
          logger?.info?.(`winch: ${def.name} from ${identitySessionKey(identity)}`);
          // Per-call config overlay rides the same trusted meta channel as
          // agent/session; malformed knobs refuse the call, never the server.
          const res = await handle(def.name, args, identity, extra?._meta);
          return toMcpResult(res);
        } catch (err) {
          return toolErrorResult(err);
        }
      }
    );
  }

  server.registerTool(
    PERMISSION_PROMPT_DEF.name,
    {
      description: PERMISSION_PROMPT_DEF.description,
      inputSchema: z.object({
        tool_name: z.optional(z.string()),
        input: z.optional(z.unknown()),
        tool_use_id: z.optional(z.string()),
        winch_agent: z.optional(z.string()),
        winch_session: z.optional(z.string()),
        winch_consumer: z.optional(z.string()),
        winch_instance: z.optional(z.string()),
      }),
    },
    async (args, extra) => {
      try {
        let identity;
        try {
          identity = resolveIdentity({ meta: extra?._meta, args, base: declared, env: process.env });
        } catch (err) {
          identity = resolveWakeIdentity({ store, base: declared, env: process.env });
          if (!identity) throw err;
        }
        logger?.info?.(`winch: permission_prompt from ${identitySessionKey(identity)}`);
        const res = await permissionPrompt.handle(args, identity, extra?._meta);
        return res;
      } catch (err) {
        return toolErrorResult(err);
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger?.info?.("winch: MCP server connected on stdio");
  return server;
}
