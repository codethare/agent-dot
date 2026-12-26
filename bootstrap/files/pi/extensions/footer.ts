import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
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

function statusSummary(statuses: ReadonlyMap<string, string>): string {
  return Array.from(statuses.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, text]) => visibleStatus(key, text))
    .filter(Boolean)
    .join(" ");
}

// Footer callback owns the only handle on extension statuses; the editor asks
// it again on every render.
let statusSource: (() => ReadonlyMap<string, string>) | undefined;

type BorderEditor = {
  borderColor: (text: string) => string;
  renderTopBorder?: (width: number, hiddenLineCount: number) => string;
  __statusBorder?: true;
};

// Top border of the input box shows the statuses on the right, mirroring the
// working spinner on the left. Patches CustomEditor.prototype so every editor
// instance gets the tag, including ones another extension registers during
// session_start (pi-next-suggestion owns its own CustomEditor subclass).
function decorateBorder(proto: any): void {
  const original = proto.renderTopBorder;
  if (!original || proto.__statusBorder) return;
  proto.__statusBorder = true;
  proto.renderTopBorder = function (
    this: BorderEditor,
    width: number,
    hiddenLineCount: number,
  ): string {
    const label = statusSource ? statusSummary(statusSource()) : "";
    const maxLabel = width - 12;
    if (!label || maxLabel < 4) return original.call(this, width, hiddenLineCount);

    const tag = ` ${truncateToWidth(label, maxLabel, "…")} `;
    const suffix = this.borderColor("──");
    return (
      original.call(this, width - visibleWidth(tag) - 2, hiddenLineCount) +
      tag +
      suffix
    );
  };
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

type StatusData = {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
  onBranchChange(callback: () => void): () => void;
};

function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;

  let footerDataRef: StatusData | undefined;

  // No bottom footer: an empty component only keeps the extension statuses and
  // the branch-change trigger in reach.
  ctx.ui.setFooter((tui, _theme, footerData) => {
    statusSource = () => footerData.getExtensionStatuses();
    footerDataRef = footerData;
    const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
    return {
      dispose: unsubscribe,
      invalidate() {},
      render: () => [],
    };
  });

  // Status bar stays pinned to the top of the screen as a non-capturing
  // overlay, with a rule below it separating it from the output.
  void ctx.ui.custom(
    (_tui, theme) => ({
      invalidate() {},
      render(width: number): string[] {
        const safeWidth = Math.max(1, width);
        const footerData = footerDataRef;

        const contextUsage = ctx.getContextUsage();
        const percentNum = contextUsage?.percent ?? 0;
        const hasContext = contextUsage?.percent != null;

        // where am I: cwd, git branch as its qualifier
        const branch = footerData?.getGitBranch() ?? null;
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

        const head = [place, spend, model].filter(Boolean).join(GROUP_GAP);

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

        return [line, theme.fg("border", "─".repeat(safeWidth))];
      },
    }),
    {
      overlay: true,
      overlayOptions: {
        anchor: "top-left",
        row: 0,
        col: 0,
        width: "100%",
        nonCapturing: true,
      },
    },
  );
  decorateBorder(CustomEditor.prototype);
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
  assert(
    statusSummary(
      new Map([
        ["sandbox", "🔒 Sandbox: 1 domains"],
        ["pi-cache-stats", "· DS cache 35/36 95.5% ⚠️ compat"],
      ]),
    ) === "⚠️ compat 🔒 Sandbox: 1 domains",
    "status summary sorts keys and filters",
  );
  statusSource = () =>
    new Map([["sandbox", "🔒 Sandbox: 1 domains"]]);
  const fake: BorderEditor = {
    borderColor: (t) => t,
    renderTopBorder: (w) => "─".repeat(w),
  };
  decorateBorder(fake);
  const border = fake.renderTopBorder!(40, 0);
  assert(
    border.includes("🔒 Sandbox: 1 domains") && visibleWidth(border) === 40,
    "decorate border keeps width and adds status",
  );
  statusSource = undefined;
  console.log("footer.ts self-check OK");
}
