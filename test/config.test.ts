import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyRuntimeOverrides,
  clearRuntimeOverrides,
  loadConfig,
  loadSettings,
  normalizeMagpieAddr,
  saveSettings,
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
      statusMode: "adaptive",
      showProvider: true,
      quotaDisplay: "remaining",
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
      statusMode: "adaptive",
      showProvider: true,
      quotaDisplay: "remaining",
    });

    setRuntimeOverrides({ mcpRouter: false, skillsMode: "direct", openaiCodex: false });
    const overridden = applyRuntimeOverrides(cfg);
    expect(overridden.mcpRouter).toBe(false);
    expect(overridden.skillsMode).toBe("direct");
    expect(overridden.openaiCodex).toBe(false);
    clearRuntimeOverrides();
    expect(applyRuntimeOverrides(cfg).mcpRouter).toBe(true);
  });

  it("fills statusMode, showProvider and quotaDisplay from valid project/global values with adaptive/true/remaining defaults", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    const projectDir = join(root, "project");
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await mkdir(join(projectDir, ".pi"), { recursive: true });

    await writeFile(
      join(agentDir, "extensions", "magpie.json"),
      JSON.stringify({ statusMode: "compact", showProvider: false, quotaDisplay: "used" }),
    );
    let cfg = await loadConfig(projectDir, agentDir, {}, root);
    expect(cfg.statusMode).toBe("compact");
    expect(cfg.showProvider).toBe(false);
    expect(cfg.quotaDisplay).toBe("used");

    await writeFile(
      join(projectDir, ".pi", "magpie.json"),
      JSON.stringify({ statusMode: "classic", showProvider: true, quotaDisplay: "remaining" }),
    );
    cfg = await loadConfig(projectDir, agentDir, {}, root);
    expect(cfg.statusMode).toBe("classic");
    expect(cfg.showProvider).toBe(true);
    expect(cfg.quotaDisplay).toBe("remaining");

    await writeFile(
      join(projectDir, ".pi", "magpie.json"),
      JSON.stringify({ statusMode: "bogus", showProvider: "nope", quotaDisplay: "bogus" }),
    );
    cfg = await loadConfig(projectDir, agentDir, {}, root);
    expect(cfg.statusMode).toBe("compact");
    expect(cfg.showProvider).toBe(false);
    expect(cfg.quotaDisplay).toBe("used");
  });

  it("reports project and effective env locks with env winning", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(join(projectDir, ".pi"), { recursive: true });
    await writeFile(
      join(projectDir, ".pi", "magpie.json"),
      JSON.stringify({
        usageStatus: false,
        quotaWarnings: true,
        openaiCodex: true,
        mcpRouter: true,
        mcpScope: "pi",
        skillsRouter: false,
        skillsMode: "direct",
        skillsScope: "pi",
        statusMode: "compact",
        showProvider: false,
        quotaDisplay: "used",
      }),
    );

    const { locked } = await loadSettings(projectDir, join(root, "agent"), {
      MAGPIE_OPENAI_CODEX: "",
      MAGPIE_MCP: "on",
      MAGPIE_MCP_SCOPE: "all",
      MAGPIE_SKILLS_MODE: "bogus",
    });
    expect(locked).toEqual({
      usageStatus: ".pi/magpie.json",
      quotaWarnings: ".pi/magpie.json",
      openaiCodex: ".pi/magpie.json",
      mcpRouter: "MAGPIE_MCP",
      mcpScope: "MAGPIE_MCP_SCOPE",
      skillsRouter: ".pi/magpie.json",
      skillsMode: ".pi/magpie.json",
      skillsScope: ".pi/magpie.json",
      statusMode: ".pi/magpie.json",
      showProvider: ".pi/magpie.json",
      quotaDisplay: ".pi/magpie.json",
    });
  });

  it("ignores invalid env values and missing project config when computing locks", async () => {
    const root = await makeTempDir();
    const { locked } = await loadSettings(join(root, "project"), join(root, "agent"), {
      MAGPIE_MCP_SCOPE: "invalid",
      MAGPIE_SKILLS: "off",
      MAGPIE_SKILLS_MODE: "direct",
    });
    expect(locked).toEqual({
      skillsRouter: "MAGPIE_SKILLS",
      skillsMode: "MAGPIE_SKILLS_MODE",
    });
  });

  it("extracts only the 11 non-secret settings with defaults", async () => {
    const root = await makeTempDir();
    const { values } = await loadSettings(join(root, "project"), join(root, "agent"), { MAGPIE_API_KEY: "secret" });
    expect(Object.keys(values).sort()).toEqual([
      "mcpRouter",
      "mcpScope",
      "openaiCodex",
      "quotaDisplay",
      "quotaWarnings",
      "showProvider",
      "skillsMode",
      "skillsRouter",
      "skillsScope",
      "statusMode",
      "usageStatus",
    ]);
    expect(values.statusMode).toBe("adaptive");
    expect(values.showProvider).toBe(true);
    expect(values.quotaDisplay).toBe("remaining");
    expect(values).not.toHaveProperty("baseUrl");
    expect(values).not.toHaveProperty("apiKey");
    expect(values).not.toHaveProperty("authToken");
  });

  it("saves settings while preserving existing fields and writes atomically with 0600", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    const dir = join(agentDir, "extensions");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "magpie.json");
    await writeFile(
      path,
      JSON.stringify({
        baseUrl: "http://keep.example:3425",
        apiKey: "sk-existing-secret",
        authToken: "keep-token",
        unknownField: { nested: true },
        usageStatus: false,
      }),
    );

    await saveSettings({ statusMode: "minimal", showProvider: false, quotaDisplay: "used", mcpScope: "pi" }, agentDir);

    const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(saved).toEqual({
      baseUrl: "http://keep.example:3425",
      apiKey: "sk-existing-secret",
      authToken: "keep-token",
      unknownField: { nested: true },
      usageStatus: false,
      statusMode: "minimal",
      showProvider: false,
      quotaDisplay: "used",
      mcpScope: "pi",
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(["magpie.json"]);

    const cfg = await loadConfig(join(root, "project"), agentDir, {}, root);
    expect(cfg.statusMode).toBe("minimal");
    expect(cfg.showProvider).toBe(false);
    expect(cfg.quotaDisplay).toBe("used");
    expect(cfg.mcpScope).toBe("pi");
    expect(cfg.usageStatus).toBe(false);
  });

  it("does not touch files for empty patches", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    await saveSettings({}, agentDir);
    await saveSettings({ statusMode: undefined, showProvider: undefined }, agentDir);
    await expect(stat(join(agentDir, "extensions"))).rejects.toThrow();
  });

  it("rejects malformed global JSON without overwriting it", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    const dir = join(agentDir, "extensions");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "magpie.json");
    await writeFile(path, "{broken");

    await expect(saveSettings({ statusMode: "bar" }, agentDir)).rejects.toThrow("Invalid magpie settings");
    expect(await readFile(path, "utf8")).toBe("{broken");
    expect(await readdir(dir)).toEqual(["magpie.json"]);
  });

  it("writes only allowlisted settings and no resolved env/project secrets", async () => {
    const root = await makeTempDir();
    const agentDir = join(root, "agent");
    const projectDir = join(root, "project");
    await mkdir(join(projectDir, ".pi"), { recursive: true });
    await writeFile(
      join(projectDir, ".pi", "magpie.json"),
      JSON.stringify({ apiKey: "proj-secret", statusMode: "compact" }),
    );
    const { values } = await loadSettings(
      projectDir,
      agentDir,
      { MAGPIE_KEY: "sk-env-secret", MAGPIE_MCP_SCOPE: "pi", MAGPIE_SKILLS_MODE: "direct" },
    );
    expect(values.statusMode).toBe("compact");
    expect(values.showProvider).toBe(true);
    expect(values.quotaDisplay).toBe("remaining");
    expect(values.mcpScope).toBe("pi");
    expect(values.skillsMode).toBe("direct");

    const patch = {
      ...values,
      baseUrl: "http://evil.example",
      apiKey: "extra-secret",
      authToken: "token-secret",
      unknown: 1,
    };
    await saveSettings(patch, agentDir);

    const path = join(agentDir, "extensions", "magpie.json");
    const raw = await readFile(path, "utf8");
    const saved = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(Object.keys(values).sort());
    expect(raw).not.toContain("proj-secret");
    expect(raw).not.toContain("sk-env-secret");
    expect(raw).not.toContain("evil");
    expect(raw).not.toContain("token-secret");
    expect(saved).not.toHaveProperty("baseUrl");
    expect(saved).not.toHaveProperty("apiKey");
    expect(saved).not.toHaveProperty("authToken");
    expect(saved.statusMode).toBe("compact");
    expect(saved.quotaDisplay).toBe("remaining");
    expect(saved.mcpScope).toBe("pi");
    expect(saved.skillsMode).toBe("direct");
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
