/**
 * Live config watcher: watches the files /reload re-reads (user and trusted project settings,
 * keybindings, MCP servers, context files, and resource directories) and reloads the runtime
 * after edits settle. Edits made during a run queue until the agent is idle. Invalid JSON is
 * reported and skipped, so the last good config stays active.
 *
 * models.json is reported but never reloaded: /reload does not re-read it.
 *
 * Self-check: bun ~/.pi/agent/config-watch.test.ts
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const DEBOUNCE_MS = 500;

const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const CONTEXT_SET = new Set(CONTEXT_NAMES);
const PROMPT_NAMES = ["SYSTEM.md", "APPEND_SYSTEM.md"];
const RESOURCE_DIRS = ["extensions", "skills", "prompts", "themes"];
const AGENT_TOP_NAMES = new Set([
  "settings.json",
  "keybindings.json",
  "mcp.json",
  "models.json",
  ...CONTEXT_NAMES,
  ...PROMPT_NAMES,
  ...RESOURCE_DIRS,
]);
const PROJECT_TOP_NAMES = new Set(["settings.json", "mcp.json", ...PROMPT_NAMES, ...RESOURCE_DIRS]);

export interface WatchBase {
  cwd: string;
  trusted: boolean;
  agentDir: string;
}

interface Rule {
  key: string;
  dir: string;
  recursive: boolean;
  match: (name: string) => boolean;
}

export interface WatchPlan {
  base: WatchBase;
  jsonFiles: string[];
  modelsFile: string;
  trackedFiles: string[];
  resourceDirs: string[];
  rules: Rule[];
}

function ancestors(dir: string): string[] {
  const out: string[] = [];
  let cur = resolve(dir);
  for (;;) {
    out.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

export function buildPlan(base: WatchBase): WatchPlan {
  const cwd = resolve(base.cwd);
  const projectDir = join(cwd, CONFIG_DIR_NAME);
  const contextDirs = ancestors(cwd);
  const tracked = new Set<string>();
  const jsonFiles: string[] = [];

  const agentJson = ["settings.json", "keybindings.json", "mcp.json"];
  for (const name of agentJson) {
    tracked.add(join(base.agentDir, name));
    jsonFiles.push(join(base.agentDir, name));
  }
  for (const name of CONTEXT_NAMES) tracked.add(join(base.agentDir, name));
  for (const name of PROMPT_NAMES) tracked.add(join(base.agentDir, name));

  if (base.trusted) {
    for (const name of ["settings.json", "mcp.json"]) {
      tracked.add(join(projectDir, name));
      jsonFiles.push(join(projectDir, name));
    }
    for (const name of PROMPT_NAMES) tracked.add(join(projectDir, name));
  }

  for (const dir of contextDirs) {
    for (const name of CONTEXT_NAMES) tracked.add(join(dir, name));
  }

  const resourceDirs: string[] = [];
  for (const name of RESOURCE_DIRS) resourceDirs.push(join(base.agentDir, name));
  if (base.trusted) {
    for (const name of RESOURCE_DIRS) resourceDirs.push(join(projectDir, name));
  }

  const rules: Rule[] = [
    {
      key: `agent:${base.agentDir}`,
      dir: base.agentDir,
      recursive: false,
      match: (name) => AGENT_TOP_NAMES.has(name),
    },
  ];

  if (base.trusted && existsSync(projectDir)) {
    rules.push({
      key: `project:${projectDir}`,
      dir: projectDir,
      recursive: false,
      match: (name) => PROJECT_TOP_NAMES.has(name),
    });
  }

  for (const dir of contextDirs) {
    const isCwd = dir === cwd;
    rules.push({
      key: `ctx:${dir}`,
      dir,
      recursive: false,
      match: (name) =>
        CONTEXT_SET.has(name) || (base.trusted && isCwd && name === CONFIG_DIR_NAME),
    });
  }

  for (const dir of resourceDirs) {
    if (!existsSync(dir)) continue;
    rules.push({ key: `res:${dir}`, dir, recursive: true, match: () => true });
  }

  return {
    base,
    jsonFiles,
    modelsFile: join(base.agentDir, "models.json"),
    trackedFiles: [...tracked],
    resourceDirs,
    rules,
  };
}

function hashTree(hash: ReturnType<typeof createHash>, dir: string, depth: number): void {
  if (depth > 8) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    hash.update("<missing>\0");
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      hash.update(`d:${path}\0`);
      hashTree(hash, path, depth + 1);
    } else if (entry.isSymbolicLink()) {
      hash.update(`l:${path}\0`);
    } else {
      try {
        const stat = lstatSync(path);
        hash.update(`f:${path}:${stat.mtimeMs}:${stat.size}\0`);
      } catch {
        hash.update(`?:${path}\0`);
      }
    }
  }
}

export function computeFingerprint(plan: WatchPlan): string {
  const hash = createHash("sha1");
  for (const file of [...new Set(plan.trackedFiles)].sort()) {
    hash.update(`F:${file}\0`);
    try {
      hash.update(readFileSync(file));
    } catch {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  for (const dir of [...new Set(plan.resourceDirs)].sort()) {
    hash.update(`D:${dir}\0`);
    hashTree(hash, dir, 0);
  }
  return hash.digest("hex");
}

export function hashFile(file: string): string {
  try {
    return createHash("sha1").update(readFileSync(file)).digest("hex");
  } catch {
    return "<missing>";
  }
}

export function validateConfigJson(files: string[]): string | undefined {
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      return `${file}: invalid JSON (${(error as Error).message})`;
    }
  }
  return undefined;
}

export default function configWatch(pi: ExtensionAPI) {
  let watchers = new Map<string, FSWatcher>();
  let watchedKeys = "";
  let base: WatchBase | undefined;
  let baseline = "";
  let modelsBaseline = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let active = false;
  let uiCtx: ExtensionContext | undefined;

  const closeWatchers = () => {
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Already closed by the runtime.
      }
    }
    watchers = new Map();
    watchedKeys = "";
  };

  const stop = () => {
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    closeWatchers();
    pending = false;
    uiCtx = undefined;
  };

  const ensureWatchers = (plan: WatchPlan) => {
    if (!active) return;
    const keys = plan.rules.map((rule) => rule.key).join("|");
    if (keys === watchedKeys) return;
    closeWatchers();
    watchedKeys = keys;
    for (const rule of plan.rules) {
      try {
        const watcher = watch(rule.dir, { recursive: rule.recursive }, (_event, filename) => {
          if (!active) return;
          const name = filename ? filename.toString() : "";
          if (!rule.recursive && name && !rule.match(name)) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = undefined;
            checkForChanges();
          }, DEBOUNCE_MS);
        });
        watcher.on("error", () => {});
        watchers.set(rule.key, watcher);
      } catch {
        // Missing or unwatchable directory; a later event on its parent retries.
      }
    }
  };

  const dispatch = () => {
    if (!pending || !active || !uiCtx) return;
    if (!uiCtx.isIdle()) return;
    pending = false;
    try {
      void Promise.resolve(
        pi.sendUserMessage("/config-reload", { expandPromptTemplates: true }),
      ).catch(() => {
        pending = true;
      });
    } catch {
      pending = true;
    }
  };

  const checkForChanges = () => {
    if (!active || !base) return;
    const plan = buildPlan(base);
    ensureWatchers(plan);

    const modelsFingerprint = hashFile(plan.modelsFile);
    if (modelsFingerprint !== modelsBaseline) {
      modelsBaseline = modelsFingerprint;
      uiCtx?.ui.notify(
        "models.json changed; /reload does not re-read it — reopen /model or restart pi",
        "warning",
      );
    }

    const fingerprint = computeFingerprint(plan);
    if (fingerprint === baseline) return;
    const error = validateConfigJson(plan.jsonFiles);
    if (error) {
      uiCtx?.ui.notify(error, "error");
      return;
    }
    baseline = fingerprint;
    pending = true;
    dispatch();
  };

  pi.on("session_start", async (event, ctx) => {
    stop();
    uiCtx = ctx;
    if (!ctx.hasUI) return;
    base = { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), agentDir: getAgentDir() };
    const plan = buildPlan(base);
    baseline = computeFingerprint(plan);
    modelsBaseline = hashFile(plan.modelsFile);
    active = true;
    ensureWatchers(plan);
    if (event.reason === "reload") {
      ctx.ui.notify("Configuration reloaded", "info");
    }
  });

  pi.on("session_shutdown", () => {
    stop();
  });

  pi.on("agent_settled", () => {
    dispatch();
  });

  pi.on("session_compact", () => {
    dispatch();
  });

  pi.registerCommand("config-reload", {
    description: "Reload pi configuration (settings, keybindings, MCP, context, resources)",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const plan = buildPlan({
        cwd: ctx.cwd,
        trusted: ctx.isProjectTrusted(),
        agentDir: getAgentDir(),
      });
      const error = validateConfigJson(plan.jsonFiles);
      if (error) {
        ctx.ui.notify(error, "error");
        return;
      }
      await ctx.reload();
    },
  });
}
