import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyRuntimeOverrides,
  clearRuntimeOverrides,
  loadConfig,
  normalizeMagpieAddr,
  setRuntimeOverrides,
} from "../src/config.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-magpie-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearRuntimeOverrides();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("magpie config", () => {
  it("uses defaults (port 3425, openaiCodex/mcpRouter/skillsRouter on) and does not seed files", async () => {
    const root = await makeTempDir();
    const cfg = await loadConfig(join(root, "proj"), join(root, "agent"), {}, root);
    expect(cfg).toEqual({
      baseUrl: "http://127.0.0.1:3425",
      apiKey: undefined,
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
  });

  it("reads port and localKey from Magpie settings.json without modifying anything", async () => {
    const root = await makeTempDir();
    const magpieDir = join(root, ".config", "magpie");
    await mkdir(magpieDir, { recursive: true });
    await writeFile(join(magpieDir, "settings.json"), JSON.stringify({ port: 4567, localKey: true }));
    const localKey = "local-0123456789abcdef0123456789abcdef0123456789abcdef";
    await writeFile(join(magpieDir, "local-key"), `${localKey}\n`);

    const cfg = await loadConfig(root, join(root, "agent"), {}, root);
    expect(cfg.baseUrl).toBe("http://127.0.0.1:4567");
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.authToken).toBe(`${localKey}-pi`);
  });

  it("merges global then project config with env winning and strips trailing /v1", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    const projectDir = join(root, "project");
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await mkdir(join(projectDir, ".pi"), { recursive: true });
    await writeFile(
      join(agentDir, "extensions", "magpie.json"),
      JSON.stringify({
        baseUrl: "http://10.0.0.1:3425",
        usageStatus: false,
        openaiCodex: false,
        mcpRouter: false,
        mcpScope: "pi",
        skillsRouter: false,
        skillsMode: "direct",
        skillsScope: "pi",
      }),
    );
    await writeFile(
      join(projectDir, ".pi", "magpie.json"),
      JSON.stringify({ baseUrl: "http://10.0.0.2:3425/v1/", quotaWarnings: false }),
    );

    const cfg = await loadConfig(projectDir, agentDir, {
      MAGPIE_GW_URL: "https://magpie.example.com/v1///",
      MAGPIE_KEY: "sk-magpie-secret",
      MAGPIE_OPENAI_CODEX: "true",
      MAGPIE_MCP: "on",
      MAGPIE_MCP_SCOPE: "all",
      MAGPIE_SKILLS: "on",
      MAGPIE_SKILLS_MODE: "router",
      MAGPIE_SKILLS_SCOPE: "all",
    }, root);
    expect(cfg).toEqual({
      baseUrl: "https://magpie.example.com",
      apiKey: "sk-magpie-secret",
      authToken: "sk-magpie-secret",
      usageStatus: false,
      quotaWarnings: false,
      openaiCodex: true,
      mcpRouter: true,
      mcpScope: "all",
      skillsRouter: true,
      skillsMode: "router",
      skillsScope: "all",
    });

    setRuntimeOverrides({ mcpRouter: false, skillsMode: "direct", openaiCodex: false });
    const overridden = applyRuntimeOverrides(cfg);
    expect(overridden.mcpRouter).toBe(false);
    expect(overridden.skillsMode).toBe("direct");
    expect(overridden.openaiCodex).toBe(false);
    clearRuntimeOverrides();
    expect(applyRuntimeOverrides(cfg).mcpRouter).toBe(true);
  });

  it("normalizes MAGPIE_ADDR forms", () => {
    expect(normalizeMagpieAddr(":3425")).toBe("http://127.0.0.1:3425");
    expect(normalizeMagpieAddr("0.0.0.0:4000")).toBe("http://127.0.0.1:4000");
    expect(normalizeMagpieAddr("[::]:4001")).toBe("http://127.0.0.1:4001");
    expect(normalizeMagpieAddr("127.0.0.1:5000")).toBe("http://127.0.0.1:5000");
    expect(normalizeMagpieAddr("https://gw.test")).toBe("https://gw.test");
  });

  it("rejects malformed JSON and unsupported URL schemes", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "magpie.json"), "{broken");
    await expect(loadConfig(root, join(root, "agent"), {}, root)).rejects.toThrow("Invalid magpie settings");

    await writeFile(join(root, ".pi", "magpie.json"), JSON.stringify({ baseUrl: "ftp://example.com" }));
    await expect(loadConfig(root, join(root, "agent"), {}, root)).rejects.toThrow("HTTP(S)");
  });
});
