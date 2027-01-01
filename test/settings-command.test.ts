import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeOverrides, getRuntimeOverrides, loadConfig, setRuntimeOverrides } from "../src/config.js";
import { registerMagpieCommand } from "../src/extensions/command-magpie/command.js";
import { MagpieClient } from "../src/lib/client.js";
import { UsageStore } from "../src/lib/usage.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "magpie-settings-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  vi.stubEnv("MAGPIE_API_KEY", "environment-only");
  vi.stubEnv("MAGPIE_MCP", undefined);
});

afterEach(async () => {
  clearRuntimeOverrides();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const pi = {
    registerCommand(_name: string, command: { handler: typeof handler }) { handler = command.handler; },
  } as unknown as ExtensionAPI;
  const config = await loadConfig(root);
  const onStateChanged = vi.fn();
  registerMagpieCommand(pi, {
    store: new UsageStore(new MagpieClient(config)), groups: new Map(),
    getRoute: () => undefined, setCodexEnabled: vi.fn(), onStateChanged,
  });
  const ui = { custom: vi.fn(), notify: vi.fn() };
  const reload = vi.fn();
  const ctx = { cwd: root, mode: "tui", hasUI: true, isIdle: () => true, ui, reload };
  const run = () => handler("settings", ctx as unknown as ExtensionCommandContext);
  return { config, onStateChanged, ui, reload, run, path: join(root, "extensions", "magpie.json") };
}

it("applies only saved display changes immediately and never persists resolved credentials", async () => {
  const { config, onStateChanged, ui, reload, run, path } = await setup();
  await run();
  expect(existsSync(path)).toBe(false);
  expect(onStateChanged).not.toHaveBeenCalled();

  ui.custom.mockResolvedValueOnce({ usageStatus: false, statusMode: "compact", quotaDisplay: "used" });
  await run();
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    usageStatus: false,
    statusMode: "compact",
    quotaDisplay: "used",
  });
  expect(config).toMatchObject({ usageStatus: false, statusMode: "compact", quotaDisplay: "used" });
  expect(onStateChanged).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
});

it("clears only edited routing overrides and reloads once", async () => {
  setRuntimeOverrides({ mcpRouter: true, skillsMode: "direct" });
  const { ui, reload, run } = await setup();
  ui.custom.mockResolvedValueOnce({ mcpRouter: false, showProvider: false });
  await run();
  expect(getRuntimeOverrides()).toEqual({ skillsMode: "direct" });
  expect(reload).toHaveBeenCalledOnce();
  expect(await loadConfig(root)).toMatchObject({ mcpRouter: false, showProvider: false });
});
