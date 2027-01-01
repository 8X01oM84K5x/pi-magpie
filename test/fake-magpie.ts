import { createServer, type IncomingMessage } from "node:http";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import type { MagpieAccount, MagpieCatalogModel, MagpieQuotaCard } from "../src/types/magpie.js";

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
    error: undefined as { status: number; message: string } | undefined,
    accountsStatus: 200,
    singleCodexAccount: true,
    routeResponse: undefined as unknown,
    groupProbeStatus: 200,
    refreshUnsupported: false,
    requireApiKeyForReset: false,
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
