import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { spawnSync } from "node:child_process";

function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

// pi-cache-optimizer dumps stats ("· DS cache 35/36·1.12M/1.17M 95.5%") into its
// status; keep only the compat warning appended to it, drop the rest.
function visibleStatus(key: string, text: string): string {
  const clean = sanitizeStatusText(text);
  if (key !== "pi-cache-stats") return clean;
  return clean.includes("⚠️ compat") ? "⚠️ compat" : "";
}

// Last three path segments in full: /a/b/c/d/e -> …/c/d/e
function abbreviatePath(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length > 3 ? "…/" + parts.slice(-3).join("/") : p;
}

// git status --porcelain (v1) -> "+staged~unstaged?untracked", "" when clean
function parseGitStatus(porcelain: string): string {
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  for (const line of porcelain.split("\n")) {
    if (!line) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?") untracked++;
    else {
      if (x !== " ") staged++;
      if (y !== " ") modified++;
    }
  }
  const parts: string[] = [];
  if (staged) parts.push(`+${staged}`);
  if (modified) parts.push(`~${modified}`);
  if (untracked) parts.push(`?${untracked}`);
  return parts.join("");
}


// Ordinal glyphs for thinking effort: shape carries the level, not a word.
const THINKING_GLYPH: Record<string, string> = {
  off: "○",
  minimal: "◔",
  low: "◑",
  medium: "◕",
  high: "●",
  xhigh: "◆",
  max: "★",
};
const GROUP_GAP = "  ";

function totalCost(ctx: ExtensionContext): number {
  let cost = 0;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant")
      continue;
    cost += entry.message.usage.cost.total;
  }
  return cost;
}

// sync `git status` behind a 5s TTL cache, spawns only when stale
let gitStatusCache: { at: number; text: string } = { at: 0, text: "" };
const GIT_STATUS_TTL_MS = 5_000;
function gitStatus(cwd: string): string {
  const now = Date.now();
  if (now - gitStatusCache.at < GIT_STATUS_TTL_MS) return gitStatusCache.text;
  gitStatusCache.at = now;
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
    timeout: 2_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return (gitStatusCache.text =
    res.status === 0 ? parseGitStatus(res.stdout ?? "") : "");
}

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;

  ctx.ui.setFooter((tui, theme, footerData) => {
    const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

    return {
      dispose: unsubscribe,
      invalidate() {},
      render(width: number): string[] {
        const safeWidth = Math.max(1, width);

        const contextUsage = ctx.getContextUsage();
        const percentNum = contextUsage?.percent ?? 0;
        const hasContext = contextUsage?.percent != null;

        // where am I: cwd, git branch as its qualifier
        const branch = footerData.getGitBranch();
        let place = `📁 ${theme.fg("dim", abbreviatePath(ctx.cwd))}`;
        if (branch) {
          const counts = gitStatus(ctx.cwd);
          const gitText = counts ? `${branch} ${counts}` : branch;
          place += ` 🌿${theme.fg(counts ? "warning" : "dim", gitText)}`;
        }

        // what it costs, what is answering, how hard it is thinking
        const cost = totalCost(ctx);
        const spend = cost ? `💰$${cost.toFixed(2)}` : "";
        const glyph = THINKING_GLYPH[pi.getThinkingLevel()] ?? "";
        const model = theme.fg(
          "dim",
          `🤖${ctx.model?.id ?? "no-model"}${glyph ? ` 🧠${glyph}` : ""}`,
        );

        // extension statuses live on the one line; there is no second row
        const extStatuses = Array.from(footerData.getExtensionStatuses().entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, text]) => visibleStatus(key, text))
          .filter(Boolean)
          .join(" ");
        const head = [place, spend, model, extStatuses]
          .filter(Boolean)
          .join(GROUP_GAP);

        // right corner: context pressure as a bare number
        const chip = hasContext ? `📊 ${percentNum.toFixed(0)}%` : "";
        const chipStyled =
          percentNum > 90
            ? theme.fg("error", chip)
            : percentNum > 70
              ? theme.fg("warning", chip)
              : chip;

        const headWidth = visibleWidth(head);
        const chipWidth = visibleWidth(chipStyled);
        let line: string;
        if (hasContext && headWidth + 1 + chipWidth <= safeWidth) {
          line =
            head + " ".repeat(safeWidth - headWidth - chipWidth) + chipStyled;
        } else if (hasContext && safeWidth > chipWidth + 1) {
          // tight width: the number is the alarm, so it keeps the corner and the
          // head is what gets clipped
          line =
            truncateToWidth(head, safeWidth - chipWidth - 1, "...", false) +
            " " +
            chipStyled;
        } else {
          line = truncateToWidth(
            head + (chipStyled ? ` ${chipStyled}` : ""),
            safeWidth,
            "...",
            true,
          );
        }

        return [line];
      },
    };
  });
}

export default function customFooterExtension(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    installFooter(pi, ctx);
  });
}

if (import.meta.main) {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error("self-check failed: " + msg);
  };
  assert(abbreviatePath("/a/b/c/d/e") === "…/c/d/e", "abbrev 5 segs");
  assert(abbreviatePath("/a/b/c") === "/a/b/c", "abbrev 3 segs");
  assert(abbreviatePath("/") === "/", "abbrev root");
  assert(parseGitStatus("") === "", "clean");
  assert(parseGitStatus(" M a\n?? b\nA  c\nMM d\n") === "+2~2?1", "dirty");
  assert(THINKING_GLYPH.off === "○", "thinking glyph");
  assert(
    visibleStatus("pi-cache-stats", "· DS cache 35/36·1.12M/1.17M 95.5% ⚠️ compat") ===
      "⚠️ compat",
    "cache stats hidden, compat kept",
  );
  assert(visibleStatus("pi-cache-stats", "· DS cache 35/36 95.5%") === "", "cache stats dropped");
  assert(visibleStatus("sandbox", "🔒 Sandbox: 1 domains") === "🔒 Sandbox: 1 domains", "other status kept");
  console.log("footer.ts self-check OK");
}
