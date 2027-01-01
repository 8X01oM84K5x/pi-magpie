import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { clearRuntimeOverrides, type MagpieConfig } from "../src/config.js";
import { buildArgumentCompletions } from "../src/extensions/command-magpie/command.js";
import { MagpieClient } from "../src/lib/client.js";
import { McpRouterController } from "../src/lib/mcp-router.js";
import { UsageStore } from "../src/lib/usage.js";
import { fakeMagpie } from "./fake-magpie.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-magpie-mcp-"));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(baseUrl: string, overrides: Partial<MagpieConfig> = {}): MagpieConfig {
  return {
    baseUrl,
    apiKey: "sk-magpie-test",
    authToken: "sk-magpie-test",
    usageStatus: true,
    quotaWarnings: true,
    openaiCodex: true,
    mcpRouter: true,
    mcpScope: "auto",
    skillsRouter: true,
    skillsMode: "router",
    skillsScope: "auto",
    ...overrides,
  };
}

function mockPi() {
  const servers = new Map<string, Record<string, unknown>>();
  const unregistered: string[] = [];
  const api = {
    registerMcpServer(name: string, config: Record<string, unknown>) {
      servers.set(name, config);
    },
    unregisterMcpServer(name: string) {
      unregistered.push(name);
      servers.delete(name);
    },
  } as unknown as ExtensionAPI;
  return { api, servers, unregistered };
}

afterEach(async () => {
  clearRuntimeOverrides();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("Magpie MCP router", () => {
  it("auto-registers magpie hub with HubLine description and always-loaded direct tools (JSON & SSE)", async () => {
    const server = await fakeMagpie();
    try {
      const root = await makeTempDir();
      const { api, servers } = mockPi();
      const client = new MagpieClient(makeConfig(server.baseUrl));
      const controller = new McpRouterController(api, client, client.config, {
        agentDir: join(root, "agent"),
        cwd: join(root, "proj"),
      });

      await controller.sync();
      expect(controller.registered).toBe(true);
      expect(servers.get("magpie")).toEqual({
        url: `${server.baseUrl}/mcp/magpie/hub/pi`,
        headers: { Authorization: "Bearer sk-magpie-test" },
        timeout: 60,
        description: server.state.mcpHubLine,
        toolExposure: { "magpie-memory__memory_search": "direct" },
      });

      // Also verify SSE framing and session cleanup
      server.state.mcpResponseFormat = "sse";
      await controller.reconnect(join(root, "proj"));
      expect(controller.registered).toBe(true);
      expect(servers.get("magpie")?.toolExposure).toEqual({ "magpie-memory__memory_search": "direct" });
      expect(server.state.requests.some(r => r.method === "DELETE" && r.path === "/mcp/magpie/hub/pi")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("falls back from /mcp/magpie/hub/pi to /mcp/magpie/hub in auto mode when /pi has no servers", async () => {
    const server = await fakeMagpie();
    try {
      server.state.mcpToolsPi = [];
      const root = await makeTempDir();
      const { api, servers } = mockPi();
      const client = new MagpieClient(makeConfig(server.baseUrl, { mcpScope: "auto" }));
      const controller = new McpRouterController(api, client, client.config, {
        agentDir: join(root, "agent"),
        cwd: join(root, "proj"),
      });

      await controller.sync();
      expect(controller.registered).toBe(true);
      expect(controller.activeProbe?.scope).toBe("all");
      expect(servers.get("magpie")?.url).toBe(`${server.baseUrl}/mcp/magpie/hub`);
    } finally {
      await server.close();
    }
  });

  it("skips registration when mcp_hub is off or mcp.json already defines magpie", async () => {
    const server = await fakeMagpie();
    try {
      const root = await makeTempDir();
      const agentDir = join(root, "agent");
      const projDir = join(root, "proj");
      const { api, servers } = mockPi();
      const client = new MagpieClient(makeConfig(server.baseUrl));
      const controller = new McpRouterController(api, client, client.config, { agentDir, cwd: projDir });

      server.state.mcpHubEnabled = false;
      await controller.sync();
      expect(controller.registered).toBe(false);
      expect(servers.size).toBe(0);

      server.state.mcpHubEnabled = true;
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, "mcp.json"),
        JSON.stringify({ mcpServers: { magpie: { url: "http://127.0.0.1:9999/mcp/magpie/hub/pi" } } }),
      );
      await controller.sync();
      expect(controller.registered).toBe(false);
      expect(controller.overriddenByFile).toBe(join(agentDir, "mcp.json"));
      expect(controller.formatStatus()).toContain("deferred to existing");
    } finally {
      await server.close();
    }
  });

  it("supports /magpie mcp scope/toggle and degrades gracefully on older Pi without registerMcpServer", async () => {
    const server = await fakeMagpie();
    try {
      const root = await makeTempDir();
      const { api, servers, unregistered } = mockPi();
      const client = new MagpieClient(makeConfig(server.baseUrl));
      const controller = new McpRouterController(api, client, client.config, {
        agentDir: join(root, "agent"),
        cwd: join(root, "proj"),
      });

      const store = new UsageStore(client);
      const top = buildArgumentCompletions("mc", { store });
      expect(top?.map(i => i.label)).toContain("mcp");
      const sub = buildArgumentCompletions("mcp ", { store });
      expect(sub?.map(i => i.label)).toEqual(["status", "on", "off", "reconnect", "pi", "all"]);

      await controller.setScope("all");
      expect(servers.get("magpie")?.url).toBe(`${server.baseUrl}/mcp/magpie/hub`);

      await controller.setEnabled(false);
      expect(controller.registered).toBe(false);
      expect(unregistered).toContain("magpie");

      await controller.setEnabled(true);
      expect(controller.registered).toBe(true);

      const oldPi = {} as ExtensionAPI;
      const oldController = new McpRouterController(oldPi, client, client.config, {
        agentDir: join(root, "agent"),
        cwd: join(root, "proj"),
      });
      await expect(oldController.sync()).resolves.toBeUndefined();
      expect(oldController.unsupported).toBe(true);
      expect(oldController.formatStatus()).toContain("unsupported");
    } finally {
      await server.close();
    }
  });
});
