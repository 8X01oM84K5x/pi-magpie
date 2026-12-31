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
