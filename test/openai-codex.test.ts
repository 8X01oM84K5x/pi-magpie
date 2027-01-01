import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { MagpieClient } from "../src/lib/client.js";
import { codexToken, rewriteCodexPayload } from "../src/providers/openai-codex.js";
import { fakeMagpie } from "./fake-magpie.js";

const exec = promisify(execFile);
const PI_BIN = resolve("node_modules/.bin/pi");
const MODEL = "openai-codex/gpt-5.6-luna";

it("signs an atob-safe dummy JWT without embedding the secret", () => {
  const [header, payload, signature] = codexToken("secret-key").split(".") as [string, string, string];
  const claims = JSON.parse(atob(payload)) as Record<string, { chatgpt_account_id: string }>;
  expect(claims["https://api.openai.com/auth"]?.chatgpt_account_id).toBe("magpie");
  expect(signature).toBe(createHmac("sha256", "secret-key").update(`${header}.${payload}`).digest("base64url"));
  expect(Buffer.from(payload, "base64url").toString()).not.toContain("secret-key");
});

it("rewrites bare openai-codex model ids to <codexProvider>/<model> and leaves namespaced ids alone", () => {
  expect(rewriteCodexPayload({ model: "gpt-5.6-luna", input: [] }, "codex")).toEqual({
    model: "codex/gpt-5.6-luna",
    input: [],
  });
  expect(rewriteCodexPayload({ model: "codex/gpt-5.6-luna" }, "codex")).toBeUndefined();
  expect(rewriteCodexPayload({ type: "other" }, "codex")).toBeUndefined();
});

it("detects Codex availability via /v1/magpie/accounts (with /v1/models fallback on 403) without GET codex probe", async () => {
  const server = await fakeMagpie();
  try {
    const client = new MagpieClient({
      baseUrl: server.baseUrl,
      authToken: "magpie-pi",
      usageStatus: true,
      quotaWarnings: true,
      openaiCodex: true,
      mcpRouter: true,
      mcpScope: "auto",
      skillsRouter: true,
      skillsMode: "router",
      skillsScope: "auto",
    });
    expect(await client.canServeCodex()).toBe(true);
    expect(client.codexProvider).toBe("codex");
    expect(server.state.requests.some(r => r.path === "/backend-api/codex/responses")).toBe(false);

    // When /v1/magpie/accounts returns 403 (held gateway key), fall back to /v1/models.
    server.state.accountsStatus = 403;
    expect(await client.canServeCodex()).toBe(true);

    // When no Codex account is enabled, return false.
    server.state.accountsStatus = 200;
    server.state.accounts = server.state.accounts.map(a => ({ ...a, on: false }));
    expect(await client.canServeCodex()).toBe(false);
  } finally {
    await server.close();
  }
});

it.each([
  ["no", undefined],
  ["a valid", Date.now() + 3_600_000],
  ["an expired", 1],
])("routes openai-codex through Magpie single-account pool with %s stored ChatGPT login", async (_name, expires) => {
  const server = await fakeMagpie();
  const output = resolve(".test-output");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "pi-codex-"));
  try {
    const agent = join(directory, "agent");
    await mkdir(agent);
    const login = { type: "oauth", access: codexToken("own-login"), refresh: "own", expires, accountId: "own" };
    const authPath = join(agent, "auth.json");
    if (expires) await writeFile(authPath, JSON.stringify({ "openai-codex": login }));
    const running = exec(PI_BIN, [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
      "--no-session", "-e", resolve("."), "--model", MODEL, "-p", "hello",
    ], {
      cwd: directory,
      timeout: 30_000,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: undefined,
        NO_COLOR: "1",
        MAGPIE_URL: server.baseUrl,
        MAGPIE_API_KEY: "smoke-token",
        MAGPIE_OPENAI_CODEX: "1",
      },
    });
    running.child.stdin?.end();
    const { stdout } = await running;
    expect(stdout).toContain("through magpie (codex/gpt-5.6-luna)");
    const calls = server.state.requests.filter(r => r.path === "/backend-api/codex/responses");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(call => call.method === "POST")).toBe(true);
    expect(calls.at(-1)?.apiKey).toBe("smoke-token");
    expect(calls.at(-1)?.authorization).toBe(`Bearer ${codexToken("smoke-token")}`);
    if (expires) {
      expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({ "openai-codex": login });
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

it("routes hidden openai-codex/codex-auto-review side calls through Magpie with guardian header even when active model is another provider", async () => {
  const server = await fakeMagpie();
  const output = resolve(".test-output");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "pi-codex-review-"));
  try {
    const agent = join(directory, "agent");
    await mkdir(agent);
    // Simulates @buyong/pi-codex-auto-review cloning gpt-5.6-luna into codex-auto-review
    // and calling ctx.modelRegistry.streamSimple() while the active model is magpie/claude/*.
    const reviewerExt = join(directory, "auto-review-sim.ts");
    await writeFile(reviewerExt, [
      "export default function (pi) {",
      "  pi.on('session_start', async (_event, ctx) => {",
      "    const source = ctx.modelRegistry.find('openai-codex', 'gpt-5.6-luna');",
      "    if (!source) throw new Error('missing openai-codex/gpt-5.6-luna');",
      "    const reviewModel = { ...source, id: 'codex-auto-review', name: 'Codex Auto Review (openai-codex)' };",
      "    const result = await ctx.modelRegistry.streamSimple(",
      "      reviewModel,",
      "      { messages: [{ role: 'user', content: 'review', timestamp: Date.now() }] },",
      "      { reasoning: 'low', cacheRetention: 'none', disableContinuation: true },",
      "    ).result();",
      "    console.log('REVIEW_RESULT:' + JSON.stringify({ provider: result.provider, model: result.model, stopReason: result.stopReason, text: result.content.map(c => c.text ?? '').join('') }));",
      "  });",
      "}",
    ].join("\n"));

    const printRun = exec(PI_BIN, [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
      "--no-session", "-e", resolve("."), "-e", reviewerExt, "--model", "magpie/claude/claude-sonnet-5",
      "-p", "hi",
    ], {
      cwd: directory,
      timeout: 30_000,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: undefined,
        NO_COLOR: "1",
        MAGPIE_URL: server.baseUrl,
        MAGPIE_API_KEY: "smoke-token",
        MAGPIE_OPENAI_CODEX: "1",
      },
    });
    printRun.child.stdin?.end();
    const printed = await printRun;
    const line = `${printed.stdout}\n${printed.stderr}`.split("\n").find(entry => entry.startsWith("REVIEW_RESULT:"));
    expect(line).toBeDefined();
    const payload = JSON.parse(line!.slice("REVIEW_RESULT:".length)) as {
      provider: string;
      model: string;
      stopReason: string;
      text: string;
    };
    expect(payload).toMatchObject({
      provider: "openai-codex",
      model: "codex-auto-review",
      stopReason: "stop",
      text: "through magpie (codex/codex-auto-review)",
    });
    expect(printed.stdout).toContain("main turn ok");
    const calls = server.state.requests.filter(r => r.path === "/backend-api/codex/responses" && r.method === "POST");
    expect(calls.length).toBeGreaterThan(0);
    const reviewCall = calls.find(c => c.body.includes("codex/codex-auto-review"));
    expect(reviewCall).toBeDefined();
    expect(reviewCall?.apiKey).toBe("smoke-token");
    expect(reviewCall?.subagent).toBe("guardian");
    expect(reviewCall?.authorization).toBe(`Bearer ${codexToken("smoke-token")}`);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);
