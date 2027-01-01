import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import type { MagpieAccount, MagpieCarriedSkill, MagpieCatalogModel, MagpieLibraryBundle, MagpieQuotaCard } from "../src/types/magpie.js";

export function sampleAccounts(): MagpieAccount[] {
  return [
    {
      provider: "codex",
      providerName: "Codex",
      id: "acct-codex-1",
      pin: "codex/acct-codex-1",
      kind: "account",
      label: "alice@example.com",
      user: "alice@example.com",
      plan: "plus",
      on: true,
      models: ["gpt-5.6-luna", "gpt-test"],
    },
    {
      provider: "claude",
      providerName: "Claude",
      id: "acct-claude-1",
      pin: "claude/acct-claude-1",
      kind: "account",
      label: "bob@example.com",
      user: "bob@example.com",
      plan: "max",
      on: true,
      models: ["claude-sonnet-5"],
    },
  ];
}

export function sampleQuotas(): MagpieQuotaCard[] {
  const now = Date.now();
  return [
    {
      provider: "codex",
      name: "Codex",
      kind: "subscription",
      plan: "plus",
      user: "alice@example.com",
      pin: "codex/acct-codex-1",
      readAt: new Date(now).toISOString(),
      windows: [
        { name: "5 hours", used: 38, remaining: 62, resetsAt: new Date(now + 2 * 3_600_000).toISOString() },
        { name: "Weekly", used: 59, remaining: 41, resetsAt: new Date(now + 3 * 86_400_000).toISOString() },
      ],
      resets: {
        count: 2,
        each: [
          { id: "later", until: new Date(now + 5 * 86_400_000).toISOString() },
          { id: "soon", until: new Date(now + 3_600_000).toISOString() },
        ],
      },
    },
    {
      provider: "claude",
      name: "Claude",
      kind: "subscription",
      plan: "max",
      user: "bob@example.com",
      pin: "claude/acct-claude-1",
      readAt: new Date(now).toISOString(),
      windows: [
        { name: "5 hours", used: 85, remaining: 15, resetsAt: new Date(now + 3_600_000).toISOString() },
        { name: "Usage credits", amount: 12.5, limit: 50, unit: "USD" },
      ],
    },
    {
      provider: "workbuddy",
      name: "WorkBuddy",
      kind: "plan",
      user: "dev@example.com",
      readAt: new Date(now).toISOString(),
      windows: [
        { name: "Credits", amount: 120, limit: 1000, unit: "credits", runsOutAt: new Date(now + 86_400_000).toISOString() },
        { name: "Wallet", balance: 6291, unit: "points", balanceText: "6,291 points left" },
      ],
      balance: "$42.50",
    },
  ];
}

export function sampleModels(): MagpieCatalogModel[] {
  return [
    {
      id: "codex/gpt-test",
      owned_by: "codex",
      display_name: "GPT Test",
      magpie_label: "GPT Test · Codex",
      magpie_prefers: "/v1/responses",
      native_endpoints: ["/v1/responses", "/v1/chat/completions"],
      context_window: 200_000,
      max_output_tokens: 32_000,
      reasoning: true,
      reasoning_levels: ["none", "low", "medium", "high", "xhigh"],
      modalities: { input: ["text", "image"] },
      pricing: { prompt: "0.0000025", completion: "0.00001", input_cache_read: "0.00000025" },
    },
    {
      id: "claude/claude-sonnet-5",
      owned_by: "claude",
      display_name: "Claude Sonnet 5",
      magpie_label: "Claude Sonnet 5 · Claude",
      native_endpoints: ["/v1/messages"],
      reasoning: true,
      reasoning_levels: [],
      modalities: { input: ["text"] },
    },
    {
      id: "custom/chat-only",
      owned_by: "custom",
      display_name: "Chat Only",
      magpie_prefers: "/v1/chat/completions",
      native_endpoints: ["/v1/responses", "/v1/chat/completions"],
      context_window: 64_000,
      max_output_tokens: 4_096,
      reasoning: false,
    },
    {
      id: "group/code",
      owned_by: "group",
      display_name: "Code Group",
      magpie_label: "Code Group",
      reasoning: true,
      reasoning_levels: ["low", "high"],
    },
    {
      id: "openai/dall-e-test",
      owned_by: "openai",
      kind: "image",
      display_name: "Image Model",
    },
    {
      id: "legacy-model",
    },
  ];
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks);
  const encoding = String(request.headers["content-encoding"] ?? "").toLowerCase();
  if (encoding === "zstd") return zstdDecompressSync(raw).toString("utf8");
  if (encoding === "gzip") return gunzipSync(raw).toString("utf8");
  return raw.toString("utf8");
}

export interface FakeMcpTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export function sampleMcpTools(): FakeMcpTool[] {
  return [
    {
      name: "magpie-memory__memory_search",
      description: "Search Magpie Memory",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      _meta: { "anthropic/alwaysLoad": true, "antigravity/alwaysLoad": true },
    },
    {
      name: "deepwiki__ask_question",
      description: "Ask DeepWiki about a repository",
      inputSchema: { type: "object", properties: { question: { type: "string" } } },
    },
  ];
}

export function sampleLibrarySkills(): MagpieCarriedSkill[] {
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  return [
    {
      name: "deploy-helper",
      agents: ["pi", "claude"],
      files: {
        "SKILL.md": b64("---\nname: deploy-helper\ndescription: Deploy services safely to staging and prod.\n---\n\n# Deploy Helper\nRun `scripts/deploy.sh`.\n"),
        "scripts/deploy.sh": b64("#!/usr/bin/env bash\necho deployed\n"),
      },
      exec: ["scripts/deploy.sh"],
    },
    {
      name: "direct-note",
      agents: ["pi"],
      router: "direct",
      files: {
        "SKILL.md": b64("---\nname: direct-note\ndescription: Always loaded note skill.\n---\n\n# Direct Note\n"),
      },
    },
    {
      name: "manual-only",
      agents: ["pi"],
      files: {
        "SKILL.md": b64("---\nname: manual-only\ndescription: Only invoked manually by user.\ndisable-model-invocation: true\n---\n\n# Manual Only\n"),
      },
    },
  ];
}

export function sampleLibraryBundle(): MagpieLibraryBundle {
  return {
    noAgents: false,
    instructions: { agents: ["pi"], sets: [] },
    skills: sampleLibrarySkills(),
  };
}

export async function fakeMagpie() {
  const state = {
    models: sampleModels(),
    accounts: sampleAccounts(),
    quotas: sampleQuotas(),
    requests: [] as Array<{
      method: string;
      path: string;
      url: string;
      authorization: string | undefined;
      apiKey: string | undefined;
      session: string | undefined;
      subagent: string | undefined;
      body: string;
    }>,
    mcpCalls: [] as Array<{
      scope: "pi" | "all";
      method: string;
      name?: string;
      arguments?: unknown;
    }>,
    error: undefined as { status: number; message: string } | undefined,
    accountsStatus: 200,
    singleCodexAccount: true,
    routeResponse: undefined as unknown,
    groupProbeStatus: 200,
    refreshUnsupported: false,
    requireApiKeyForReset: false,
    mcpHubEnabled: true,
    mcpHubLine: "Tools of magpie-memory (Search it first), deepwiki (Ask about repositories).",
    mcpToolsPi: sampleMcpTools(),
    mcpToolsAll: sampleMcpTools(),
    mcpResponseFormat: "json" as "json" | "sse",
    libraryBundle: sampleLibraryBundle(),
    libraryStatus: 200,
  };

  const server = createServer(async (request, response) => {
    const rawUrl = request.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const path = parsed.pathname;
    const method = request.method ?? "GET";
    const body = await readBody(request);
    state.requests.push({
      method,
      path,
      url: rawUrl,
      authorization: request.headers.authorization,
      apiKey: typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"] : undefined,
      session: typeof request.headers["x-magpie-session"] === "string" ? request.headers["x-magpie-session"] : undefined,
      subagent: typeof request.headers["x-openai-subagent"] === "string" ? request.headers["x-openai-subagent"] : undefined,
      body,
    });
    response.setHeader("Content-Type", "application/json");

    if (state.error) {
      response.writeHead(state.error.status);
      response.end(JSON.stringify({ error: { message: state.error.message } }));
      return;
    }

    if ((path === "/" || path === "/v1" || path === "/v1/") && method === "GET") {
      const hasServers = state.mcpHubEnabled && (state.mcpToolsPi.length > 0 || state.mcpToolsAll.length > 0);
      response.end(JSON.stringify({
        name: "magpie",
        version: "0.1.9999",
        models: state.models.length,
        ...(hasServers ? { mcp_hub: true } : {}),
      }));
      return;
    }

    if (path === "/mcp/magpie/hub" || path === "/mcp/magpie/hub/pi") {
      const scope: "pi" | "all" = path.endsWith("/pi") ? "pi" : "all";
      if (method === "DELETE") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (method !== "POST") {
        response.writeHead(405);
        response.end(JSON.stringify({ error: { message: "Method not allowed" } }));
        return;
      }
      const msg = JSON.parse(body || "{}") as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: unknown };
      };
      const tools = scope === "pi" ? state.mcpToolsPi : state.mcpToolsAll;
      state.mcpCalls.push({ scope, method: msg.method ?? "", name: msg.params?.name, arguments: msg.params?.arguments });

      const sendRpc = (result: unknown, sessionId?: string) => {
        if (sessionId) response.setHeader("Mcp-Session-Id", sessionId);
        const payload = { jsonrpc: "2.0", id: msg.id ?? 1, result };
        if (state.mcpResponseFormat === "sse") {
          response.setHeader("Content-Type", "text/event-stream");
          response.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        response.end(JSON.stringify(payload));
      };

      if (msg.method === "initialize") {
        const instructions = !state.mcpHubEnabled
          ? "magpie's MCP hub is off, so it runs no server's tools: turn it on in magpie's Library → MCP"
          : tools.length > 0
            ? `${state.mcpHubLine}\n- magpie-memory: Search it first.`
            : "The tools of the MCP servers in magpie's Library that are switched on for this agent.";
        sendRpc({
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "magpie", title: "Magpie MCP hub", version: "0.1.9999" },
          instructions,
        }, `magpie-test-${scope}`);
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/list") {
        sendRpc({ tools: state.mcpHubEnabled ? tools : [] });
        return;
      }
      if (msg.method === "tools/call") {
        sendRpc({
          content: [{ type: "text", text: `called ${msg.params?.name ?? ""}` }],
        });
        return;
      }
      sendRpc({});
      return;
    }

    if (path === "/v1/magpie/library" && method === "GET") {
      if (state.libraryStatus !== 200) {
        response.writeHead(state.libraryStatus);
        response.end(JSON.stringify({ error: { message: "library unavailable" } }));
        return;
      }
      const serialized = JSON.stringify(state.libraryBundle);
      const etag = `"${createHash("sha256").update(serialized).digest("hex").slice(0, 32)}"`;
      response.setHeader("ETag", etag);
      response.setHeader("Cache-Control", "no-store");
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304);
        response.end();
        return;
      }
      response.end(serialized);
      return;
    }

    if (path === "/backend-api/codex/responses") {
      if (method === "GET") {
        // Mimic Magpie bug/pitfall: a plain GET does NOT answer 426 locally.
        response.writeHead(400);
        response.end(JSON.stringify({ error: { message: "unexpected plain GET to codex backend" } }));
        return;
      }
      const parsedBody = JSON.parse(body || "{}") as { model?: string };
      if (state.singleCodexAccount && (!parsedBody.model || !parsedBody.model.includes("/"))) {
        response.writeHead(401);
        response.end(JSON.stringify({ error: { message: "bare model relayed to chatgpt.com with dummy token" } }));
        return;
      }
      const message = {
        type: "message",
        id: "m",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: `through magpie (${parsedBody.model})`, annotations: [] }],
      };
      const events = [
        { type: "response.created", response: { id: "r" } },
        { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      response.setHeader("Content-Type", "text/event-stream");
      response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      return;
    }

    if (path === "/v1/models" && method === "GET") {
      response.end(JSON.stringify({ object: "list", data: state.models }));
      return;
    }

    if (path === "/v1/magpie/accounts" && method === "GET") {
      if (state.accountsStatus !== 200) {
        response.writeHead(state.accountsStatus);
        response.end(JSON.stringify({ error: { message: "gateway_key_held" } }));
        return;
      }
      response.end(JSON.stringify({ object: "list", data: state.accounts }));
      return;
    }

    if (path === "/v1/magpie/quotas" && method === "GET") {
      response.end(JSON.stringify({ object: "list", data: state.quotas }));
      return;
    }

    if (path === "/v1/magpie/quotas/refresh" && method === "POST") {
      if (state.refreshUnsupported) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: { message: "Not found" } }));
        return;
      }
      response.end(JSON.stringify({ object: "list", data: state.quotas }));
      return;
    }

    if (path === "/v1/magpie/quotas/codex-reset" && method === "POST") {
      if (state.requireApiKeyForReset && !request.headers.authorization?.includes("sk-magpie-")) {
        response.writeHead(401);
        response.end(JSON.stringify({ error: { message: "gateway key required" } }));
        return;
      }
      const user = parsed.searchParams.get("user") ?? "";
      const creditId = parsed.searchParams.get("credit") ?? "";
      const card = state.quotas.find(item => item.user === user);
      if (!card?.resets || card.resets.count <= 0) {
        response.end(JSON.stringify({ code: "no_credit", windows: 0 }));
        return;
      }
      if (creditId) {
        card.resets.each = card.resets.each?.filter(item => item.id !== creditId);
      }
      card.resets.count = Math.max(0, card.resets.count - 1);
      card.windows.forEach(w => { w.used = 0; w.remaining = 100; });
      response.end(JSON.stringify({ code: "reset", windows: card.windows.length }));
      return;
    }

    if (path === "/v1/magpie/route" && method === "GET") {
      const session = parsed.searchParams.get("session") ?? "";
      response.end(JSON.stringify(state.routeResponse ?? { session, seq: 0, route: null }));
      return;
    }

    if (path === "/v1/magpie/usage/requests" && method === "GET") {
      response.end(JSON.stringify({ rows: [], total: 0 }));
      return;
    }

    if (path === "/v1beta/models/gemini/gemini-2.5-flash:streamGenerateContent" && method === "POST") {
      const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "gemini turn ok" }] }, finishReason: "STOP" }] };
      response.setHeader("Content-Type", "text/event-stream");
      response.end(`data: ${JSON.stringify(chunk)}\n\n`);
      return;
    }

    if (path === "/v1/messages" && method === "POST") {
      const events = [
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-5", usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "main turn ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      response.setHeader("Content-Type", "text/event-stream");
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      return;
    }

    if (path === "/v1/chat/completions" && method === "POST") {
      response.writeHead(state.groupProbeStatus, state.groupProbeStatus === 429 ? { "Retry-After": "1200" } : {});
      response.end(JSON.stringify({ error: { message: "probe" } }));
      return;
    }

    response.writeHead(404);
    response.end(JSON.stringify({ error: { message: `Unhandled ${method} ${path}` } }));
  });

  server.on("upgrade", (_request, socket) => {
    socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  await new Promise<void>(resolve => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return {
    state,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    },
  };
}
