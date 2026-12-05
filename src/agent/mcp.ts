// The agent's only way to reach data: MCP tools, over stdio (CLI) or Streamable HTTP (web).
import { fileURLToPath } from "node:url";
import { MCPAdapter } from "@langchain/mcp-adapters";

const SERVER = "distru";
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** A tool call the server refused. `data` is the server's JSON refusal. */
export class ToolRefusal extends Error {
  constructor(
    readonly tool: string,
    readonly data: { reason?: string; message?: string; [k: string]: unknown },
  ) {
    super(`${tool} refused: ${data.reason ?? "error"}${data.message ? ` (${data.message})` : ""}`);
  }
}

export interface McpTools {
  call<T = any>(tool: string, args?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export type McpConnection =
  | { kind: "stdio"; caller?: string; auditLog?: string }
  | { kind: "http"; url: string; headers?: Record<string, string> };

export async function connectMcp(conn: McpConnection): Promise<McpTools> {
  const adapter = new MCPAdapter({
    servers: {
      [SERVER]:
        conn.kind === "stdio"
          ? {
              transport: "stdio",
              command: process.execPath,
              args: ["--import", "tsx", "src/mcp/server.ts"],
              cwd: REPO_ROOT,
              env: {
                ...(process.env as Record<string, string>),
                MCP_CALLER: conn.caller ?? "restock-agent",
                ...(conn.auditLog ? { AUDIT_LOG: conn.auditLog } : {}),
              },
            }
          : { transport: "http", url: conn.url, ...(conn.headers ? { headers: conn.headers } : {}) },
    },
  });
  const tools = new Map((await adapter.listTools()).map((t) => [t.name.replace(`${SERVER}_`, ""), t]));

  return {
    async call(tool, args = {}) {
      const t = tools.get(tool);
      if (!t) throw new Error(`MCP server has no tool ${tool}`);
      let raw: unknown;
      try {
        raw = await t.invoke(args);
      } catch (err) {
        // The adapter raises a ToolException whose message embeds the server's JSON refusal.
        const msg = err instanceof Error ? err.message : String(err);
        const start = msg.indexOf("{");
        if (start >= 0) {
          try {
            throw new ToolRefusal(tool, JSON.parse(msg.slice(start)));
          } catch (e) {
            if (e instanceof ToolRefusal) throw e;
          }
        }
        throw err;
      }
      return (typeof raw === "string" ? JSON.parse(raw) : raw) as any;
    },
    close: () => adapter.close(),
  };
}
