import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { fakeMagpie } from "./fake-magpie.js";

const exec = promisify(execFile);
const PI_BIN = resolve("node_modules/.bin/pi");

it("loads in Pi, lists dynamic magpie models without models.json, and retains catalog offline", async () => {
  const server = await fakeMagpie();
  const output = resolve(".test-output");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "pi-load-"));
  let closed = false;
  try {
    const agentDir = join(directory, "agent");
    const args = [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
      "-e", resolve("."), "--list-models", "magpie",
    ];
    const options = {
      cwd: directory,
      timeout: 30_000,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        MAGPIE_URL: server.baseUrl,
        MAGPIE_API_KEY: "smoke-token",
        PI_OFFLINE: undefined,
        NO_COLOR: "1",
      },
    };
    const online = await exec(PI_BIN, args, options);
    expect(online.stderr).toBe("");
    expect(online.stdout).toContain("magpie");
    expect(online.stdout).toContain("codex/gpt-test");
    expect(online.stdout).toContain("claude/claude-sonnet-5");
    expect(online.stdout).toContain("group/code");
    expect(online.stdout).not.toContain("openai/dall-e-test");
    // Must never create or touch models.json.
    expect(existsSync(join(agentDir, "models.json"))).toBe(false);
    expect(server.state.requests.some(r => r.path === "/v1/models" && r.authorization === "Bearer smoke-token")).toBe(true);
    // Must never send a plain GET probe to /backend-api/codex/responses.
    expect(server.state.requests.some(r => r.path === "/backend-api/codex/responses" && r.method === "GET")).toBe(false);

    await server.close();
    closed = true;
    const offline = await exec(PI_BIN, args, options);
    expect(offline.stdout).toContain("codex/gpt-test");
    expect(offline.stdout).toContain("claude/claude-sonnet-5");
    expect(existsSync(join(agentDir, "models.json"))).toBe(false);
  } finally {
    if (!closed) await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 65_000);
