import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { fakeMagpie } from "./fake-magpie.js";

const exec = promisify(execFile);
const PI_BIN = resolve("node_modules/.bin/pi");

it("loads from an isolated copy without node_modules in bundled Pi (models, openai-codex, MCP, skills)", async () => {
  const server = await fakeMagpie();
  // A shared gateway key gets no routing hints.
  for (const model of server.state.models) {
    delete model.magpie_prefers;
    delete model.native_endpoints;
  }
  server.state.models.push({ id: "gemini/gemini-2.5-flash", owned_by: "gemini" });
  const directory = await mkdtemp(join(tmpdir(), "pi-magpie-isolated-"));
  let closed = false;
  try {
    const extCopyDir = join(directory, "ext-copy");
    await mkdir(extCopyDir, { recursive: true });
    await cp(resolve("src"), join(extCopyDir, "src"), { recursive: true });
    await cp(resolve("package.json"), join(extCopyDir, "package.json"));

    const agentDir = join(directory, "agent");
    const cacheDir = join(directory, "cache");
    const args = [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
      "-e", extCopyDir, "--list-models", "magpie",
    ];
    const options = {
      cwd: directory,
      timeout: 30_000,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        XDG_CACHE_HOME: cacheDir,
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
    // Must never create or touch models.json, mcp.json, or skills.
    expect(existsSync(join(agentDir, "models.json"))).toBe(false);
    expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    expect(existsSync(join(agentDir, "skills"))).toBe(false);
    expect(server.state.requests.some(r => r.path === "/v1/models" && r.authorization === "Bearer smoke-token")).toBe(true);
    // Must never send a plain GET probe to /backend-api/codex/responses.
    expect(server.state.requests.some(r => r.path === "/backend-api/codex/responses" && r.method === "GET")).toBe(false);

    // Stream openai-codex/gpt-5.6-luna from the isolated node_modules-free copy to verify
    // openai-codex-responses resolves purely via VIRTUAL_MODULES["@earendil-works/pi-ai"].
    const codexRun = exec(PI_BIN, [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-session",
      "-e", extCopyDir,
      "--model", "openai-codex/gpt-5.6-luna",
      "-p", "hi",
    ], { ...options, timeout: 15_000 });
    codexRun.child.stdin?.end();
    const codexPrinted = await codexRun;
    expect(codexPrinted.stdout).toContain("through magpie (codex/gpt-5.6-luna)");

    const geminiRun = exec(PI_BIN, [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-session",
      "-e", extCopyDir, "--model", "magpie/gemini/gemini-2.5-flash", "-p", "hi",
    ], { ...options, timeout: 15_000 });
    geminiRun.child.stdin?.end();
    expect((await geminiRun).stdout).toContain("gemini turn ok");
    const gemini = server.state.requests.find(r => r.path === "/v1beta/models/gemini/gemini-2.5-flash:streamGenerateContent");
    expect(JSON.parse(gemini!.body)).toMatchObject({ contents: expect.any(Array) });

    // End-to-end check: MCP router & skills router load dynamically in a real Pi print run without mutating agentDir.
    const probeExt = join(directory, "probe.ts");
    await writeFile(probeExt, [
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";`,
      `export default function probe(pi: ExtensionAPI) {`,
      `  pi.on("before_agent_start", async (event) => {`,
      `    const mcpServers = typeof pi.getMcpServers === "function" ? pi.getMcpServers().map(s => ({ name: s.name, url: s.config.url, toolExposure: s.config.toolExposure })) : [];`,
      `    console.log("PROBE_MCP=" + JSON.stringify(mcpServers));`,
      `    console.log("PROBE_HAS_ROUTER_SKILL=" + String(event.systemPrompt.includes("<name>magpie-skills</name>")));`,
      `    console.log("PROBE_HAS_DIRECT_SKILL=" + String(event.systemPrompt.includes("<name>direct-note</name>")));`,
      `    console.log("PROBE_HAS_STUB_SKILL=" + String(event.systemPrompt.includes("<name>deploy-helper</name>")));`,
      `    console.log("PROBE_HAS_MANUAL_SKILL=" + String(event.systemPrompt.includes("<name>manual-only</name>")));`,
      `  });`,
      `}`,
    ].join("\n"));

    const printRun = exec(PI_BIN, [
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-session",
      "-e", extCopyDir,
      "-e", probeExt,
      "--model", "magpie/claude/claude-sonnet-5", "--thinking", "high",
      "-p", "hi",
    ], { ...options, timeout: 15_000 });
    printRun.child.stdin?.end();
    const printed = await printRun.catch(error => {
      const err = error as { stdout?: string; stderr?: string; killed?: boolean; signal?: string; message?: string };
      throw new Error(
        `pi -p failed (killed=${err.killed}, signal=${err.signal}): ${err.message}\n` +
        `STDOUT: ${err.stdout ?? ""}\n` +
        `STDERR: ${err.stderr ?? ""}\n` +
        `REQUESTS: ${server.state.requests.map(r => `${r.method} ${r.path}`).join(", ")}\n` +
        `MCP_CALLS: ${server.state.mcpCalls.map(c => `${c.scope}:${c.method}`).join(", ")}`,
      );
    });
    const combined = `${printed.stdout}\n${printed.stderr}`;
    expect(combined).not.toContain("no loaded extension connects MCP servers");
    expect(combined).toContain(`"name":"magpie"`);
    expect(combined).toContain(`${server.baseUrl}/mcp/magpie/hub/pi`);
    expect(combined).toContain(`"magpie-memory__memory_search":"direct"`);
    expect(combined).toContain("PROBE_HAS_ROUTER_SKILL=true");
    expect(combined).toContain("PROBE_HAS_DIRECT_SKILL=true");
    expect(combined).toContain("PROBE_HAS_STUB_SKILL=false");
    expect(combined).toContain("PROBE_HAS_MANUAL_SKILL=false");
    expect(combined).toContain("main turn ok");
    // Gateway keys strip endpoint hints from the catalog, but Claude must still use the
    // native Anthropic endpoint with the original model ID and Anthropic request format.
    const anthropicRequests = server.state.requests.filter(r => r.method === "POST" && r.path === "/v1/messages");
    expect(anthropicRequests).toHaveLength(1);
    expect(anthropicRequests[0]!.apiKey).toBe("smoke-token");
    expect(JSON.parse(anthropicRequests[0]!.body)).toMatchObject({
      model: "claude/claude-sonnet-5",
      max_tokens: expect.any(Number),
      messages: expect.any(Array),
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      stream: true,
    });
    expect(server.state.requests.some(r => r.path === "/v1/chat/completions")).toBe(false);
    // Verify Pi's built-in MCP client connected to our dynamically registered Magpie hub.
    expect(server.state.mcpCalls.filter(c => c.scope === "pi" && c.method === "initialize").length).toBeGreaterThanOrEqual(3);
    expect(existsSync(join(agentDir, "models.json"))).toBe(false);
    expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    expect(existsSync(join(agentDir, "skills"))).toBe(false);
    expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
    if (existsSync(join(agentDir, "auth.json"))) {
      const authRaw = await readFile(join(agentDir, "auth.json"), "utf8");
      expect(authRaw).not.toContain("magpie");
      expect(authRaw).not.toContain("smoke-token");
    }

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
