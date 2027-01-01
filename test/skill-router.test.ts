import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearRuntimeOverrides, type MagpieConfig } from "../src/config.js";
import { buildArgumentCompletions } from "../src/extensions/command-magpie/command.js";
import { MagpieClient } from "../src/lib/client.js";
import {
  buildRouterDescription,
  parseSkillFrontmatter,
  ROUTER_SKILL_NAME,
  SkillRouterController,
} from "../src/lib/skill-router.js";
import { UsageStore } from "../src/lib/usage.js";
import { fakeMagpie } from "./fake-magpie.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-magpie-skills-"));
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

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

afterEach(async () => {
  clearRuntimeOverrides();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("Magpie skills router", () => {
  it("parses frontmatter variants and keeps router description <= 1024 UTF-16 units with CJK/many skills", () => {
    const meta = parseSkillFrontmatter(
      '---\nname: My Skill\ndescription: >\n  First line\n  second line.\nargument-hint: "[env]"\ndisable-model-invocation: true\nuser-invocable: false\n---\nBody\n',
    );
    expect(meta).toEqual({
      name: "My Skill",
      description: "First line second line.",
      argumentHint: "[env]",
      disableModelInvocation: true,
      userInvocable: false,
    });

    const many = Array.from({ length: 140 }, (_, i) => ({
      name: `skill-number-${i}`,
      description: `這是一個測試技能描述 ${i} 用於驗證長度截斷與 Unicode 處理。`,
    }));
    const { description, unnamed } = buildRouterDescription(many);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(unnamed).toBeGreaterThan(0);
    expect(description).toContain("each listed in this skill's SKILL.md.");
  });

  it("materializes router layout, executable scripts, /skill:* stubs, direct skills, and ETag/304 cache without touching agentDir/cwd", async () => {
    const server = await fakeMagpie();
    try {
      const root = await makeTempDir();
      const agentDir = join(root, "agent");
      const projDir = join(root, "proj");
      const cacheBase = join(root, "cache");
      const client = new MagpieClient(makeConfig(server.baseUrl));
      const controller = new SkillRouterController(client, client.config, {
        agentDir,
        home: root,
        baseDir: cacheBase,
      });

      const first = await controller.sync(projDir);
      expect(first.changed).toBe(true);
      expect(first.dir).toBeDefined();
      expect(controller.getStatus().source).toBe("network");
      expect(controller.getStatus().routedCount).toBe(1);
      expect(controller.getStatus().directCount).toBe(2);
      expect(controller.getStatus().stubCount).toBe(1);

      // Must never write into agentDir or projDir.
      expect(existsSync(join(agentDir, "skills"))).toBe(false);
      expect(existsSync(join(projDir, ".pi", "skills"))).toBe(false);

      // Router SKILL.md and hidden .skills/<name>/SKILL.md + executable script.
      const routerMd = await readFile(join(first.dir!, ROUTER_SKILL_NAME, "SKILL.md"), "utf8");
      expect(routerMd).toContain("name: magpie-skills");
      expect(routerMd).toContain("## deploy-helper");
      expect(routerMd).toContain(join(first.dir!, ROUTER_SKILL_NAME, ".skills", "deploy-helper", "SKILL.md"));

      const scriptPath = join(first.dir!, ROUTER_SKILL_NAME, ".skills", "deploy-helper", "scripts", "deploy.sh");
      const scriptStat = await stat(scriptPath);
      expect((scriptStat.mode & 0o111) !== 0).toBe(true);

      // Slash stub has disable-model-invocation: true.
      const stubMd = await readFile(join(first.dir!, "deploy-helper", "SKILL.md"), "utf8");
      expect(stubMd).toContain("disable-model-invocation: true");
      expect(stubMd).toContain(join(first.dir!, ROUTER_SKILL_NAME, ".skills", "deploy-helper", "SKILL.md"));

      // Direct & manual-only skills are top-level.
      expect(existsSync(join(first.dir!, "direct-note", "SKILL.md"))).toBe(true);
      expect(existsSync(join(first.dir!, "manual-only", "SKILL.md"))).toBe(true);

      // Second sync uses ETag -> 304 Not Modified.
      const second = await controller.sync(projDir);
      expect(second.changed).toBe(false);
      expect(controller.getStatus().source).toBe("304");

      // Switch to direct mode.
      await controller.setMode("direct");
      const directSync = await controller.sync(projDir);
      expect(directSync.changed).toBe(true);
      expect(existsSync(join(directSync.dir!, ROUTER_SKILL_NAME))).toBe(false);
      expect(existsSync(join(directSync.dir!, "deploy-helper", "SKILL.md"))).toBe(true);
      expect(existsSync(join(directSync.dir!, "deploy-helper", "scripts", "deploy.sh"))).toBe(true);

      // Completions
      const store = new UsageStore(client);
      const top = buildArgumentCompletions("sk", { store });
      expect(top?.map(i => i.label)).toContain("skills");
      const sub = buildArgumentCompletions("skills ", { store });
      expect(sub?.map(i => i.label)).toEqual(["status", "on", "off", "refresh", "router", "direct", "pi", "all"]);
    } finally {
      await server.close();
    }
  });

  it("avoids collisions with valid local skills while ignoring broken symlinks", async () => {
    const server = await fakeMagpie();
    try {
      const root = await makeTempDir();
      const agentDir = join(root, "agent");
      const projDir = join(root, "proj");
      const cacheBase = join(root, "cache");
      const localSkills = join(agentDir, "skills");
      await mkdir(join(localSkills, "direct-note"), { recursive: true });
      await writeFile(
        join(localSkills, "direct-note", "SKILL.md"),
        "---\nname: direct-note\ndescription: Local override.\n---\n",
      );
      // Broken symlink with same name as deploy-helper should NOT block it.
      await symlink(join(root, "nonexistent-target"), join(localSkills, "deploy-helper"));

      const client = new MagpieClient(makeConfig(server.baseUrl));
      const controller = new SkillRouterController(client, client.config, {
        agentDir,
        home: root,
        baseDir: cacheBase,
      });

      const res = await controller.sync(projDir);
      expect(controller.getStatus().skippedCollisions).toContain("direct-note");
      expect(existsSync(join(res.dir!, "direct-note"))).toBe(false);
      // deploy-helper stub IS still generated because local symlink is broken.
      expect(existsSync(join(res.dir!, "deploy-helper", "SKILL.md"))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("handles path traversal entries and auto-includes skills when Magpie bundle does not mention pi", async () => {
    const server = await fakeMagpie();
    try {
      server.state.libraryBundle = {
        noAgents: false,
        instructions: { agents: ["claude"], sets: [] },
        skills: [
          {
            name: "shared-skill",
            agents: ["claude"],
            files: {
              "SKILL.md": b64("---\nname: shared-skill\ndescription: Shared from remote Magpie.\n---\n"),
              "../escape.txt": b64("bad"),
              "/abs.txt": b64("bad"),
            },
          },
        ],
      };

      const root = await makeTempDir();
      const cacheBase = join(root, "cache");
      const client = new MagpieClient(makeConfig(server.baseUrl, { skillsScope: "auto" }));
      const controller = new SkillRouterController(client, client.config, {
        agentDir: join(root, "agent"),
        home: root,
        baseDir: cacheBase,
      });

      const res = await controller.sync(join(root, "proj"));
      expect(controller.getStatus().routedCount).toBe(1);
      expect(existsSync(join(res.dir!, ROUTER_SKILL_NAME, ".skills", "shared-skill", "SKILL.md"))).toBe(true);
      expect(existsSync(join(res.dir!, ROUTER_SKILL_NAME, ".skills", "escape.txt"))).toBe(false);
      expect(existsSync(join(root, "escape.txt"))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
