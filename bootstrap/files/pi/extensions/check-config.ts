/**
 * Validates the pi agent config at session start: JSON files parse, every
 * package and extension in settings.json exists on disk, and every tool name
 * AGENTS.md names is in the live tool registry. Warns once per finding.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT = join(process.env.HOME ?? "", ".pi/agent");

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const stripped = text
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l))
      .join("\n")
      .replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(stripped);
  }
}

function readJson(path: string, findings: string[]): any {
  if (!existsSync(path)) return undefined;
  try {
    return parseJson(readFileSync(path, "utf8"));
  } catch (err) {
    findings.push(`${path}: invalid JSON (${(err as Error).message})`);
    return undefined;
  }
}

function packageDir(source: string): string | undefined {
  if (source.startsWith("npm:")) return join(AGENT, "npm/node_modules", source.slice(4));
  if (source.startsWith("git:")) return join(AGENT, "git", source.slice(4));
  return undefined;
}

export function checkConfig(toolNames: Set<string>): string[] {
  const findings: string[] = [];
  for (const name of [
    "settings.json",
    "mcp.json",
    "web-search.json",
    "keybindings.json",
    "sandbox.json",
    "pi-ntfy.json",
    "commandcode-models.json",
  ]) {
    readJson(join(AGENT, name), findings);
  }
  const lensConfig = join(process.env.HOME ?? "", ".pi-lens/config.json");
  readJson(lensConfig, findings);

  const settings = readJson(join(AGENT, "settings.json"), findings);
  if (settings) {
    for (const pkg of settings.packages ?? []) {
      const source = typeof pkg === "string" ? pkg : pkg.source;
      const dir = packageDir(source);
      if (dir && !existsSync(dir)) {
        findings.push(`settings.packages: ${source} is not installed (${dir})`);
        continue;
      }
      if (!dir || typeof pkg === "string") continue;
      for (const key of ["extensions", "skills", "prompts"]) {
        for (const rel of pkg[key] ?? []) {
          const file = join(dir, rel.replace(/^[+-]/, ""));
          if (!existsSync(file)) findings.push(`settings.packages: ${source} ${key} ${rel} missing`);
        }
      }
    }
    for (const entry of settings.extensions ?? []) {
      const rel = entry.replace(/^[+-]/, "");
      if (rel.startsWith("builtin:")) continue;
      if (!existsSync(join(AGENT, rel))) findings.push(`settings.extensions: ${entry} missing`);
    }
  }

  const mcp = readJson(join(AGENT, "mcp.json"), findings);
  for (const [name, server] of Object.entries<any>(mcp?.mcpServers ?? {})) {
    if (server.enabled === false) findings.push(`mcp.json: ${name} is disabled; remove the entry`);
    if (!server.url && !server.command) findings.push(`mcp.json: ${name} has neither url nor command`);
  }

  const web = readJson(join(AGENT, "web-search.json"), findings);
  if (web?.enabledTools) findings.push("web-search.json: enabledTools is not a config key; use tools.<name>.enabled");

  const log = join(process.env.HOME ?? "", ".pi-lens/extension.log");
  if (existsSync(log)) {
    const recent = readFileSync(log, "utf8").split("\n").slice(-400).join("\n");
    const cutoff = Date.now() - 120_000;
    for (const line of recent.split("\n")) {
      if (!line.includes("PILENS_CFG_")) continue;
      const m = line.match(/"ts":"([^"]+)"/);
      if (m && Date.parse(m[1]) >= cutoff) findings.push(`pi-lens: ${line.slice(0, 200)}`);
    }
  }

  const agents = join(AGENT, "AGENTS.md");
  if (existsSync(agents)) {
    const toolish = /^(lsp_|lens_|ast_grep|shiori_|pi_lens_|ctx_|mcp__|read_|symbol_|project_|module_|effective_|tool_|web_|fetch_|get_search|source_|subagent|advisor)/;
    for (const [, tok] of readFileSync(agents, "utf8").matchAll(/`([^`\n]+)`/g)) {
      if (!/^[a-z][a-z0-9_]*$/.test(tok) || !toolish.test(tok)) continue;
      if (!toolNames.has(tok)) findings.push(`AGENTS.md: \`${tok}\` is not a registered tool`);
    }
  }
  return [...new Set(findings)];
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    try {
      const names = new Set(pi.getAllTools().map((t) => t.name));
      const findings = checkConfig(names);
      if (findings.length > 0) {
        ctx.ui.notify(`pi config check: ${findings.length} problem(s)\n${findings.join("\n")}`, "warning");
      }
    } catch (err) {
      ctx.ui.notify(`pi config check failed: ${(err as Error).message}`, "warning");
    }
  });
}
