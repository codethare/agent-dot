/**
 * Lights up the Herdr agent status ("blocked") while Pi waits on a blocking
 * extension UI prompt, including pi-sandbox permission requests.
 *
 * Self-check: bun ~/.pi/agent/pi-sandbox-herdr.test.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HERDR_BLOCKED_EVENT = "herdr:blocked";
const ATTENTION_EVENT = "request-attention";
const SANDBOX_LABEL = "Sandbox permission required";
const PROMPT_LABEL = "Waiting for your input";

export default function (pi: ExtensionAPI) {
  let pendingLabel: string | undefined;
  let activeLabel: string | undefined;

  pi.events.on(ATTENTION_EVENT, (data: { message?: unknown } | undefined) => {
    const message = typeof data?.message === "string" ? data.message.trim() : "";
    pendingLabel = message || SANDBOX_LABEL;
  });

  pi.on("ui_prompt_start", () => {
    if (activeLabel !== undefined) return;
    activeLabel = pendingLabel ?? PROMPT_LABEL;
    pendingLabel = undefined;
    pi.events.emit(HERDR_BLOCKED_EVENT, { active: true, label: activeLabel });
  });

  pi.on("ui_prompt_end", () => {
    pendingLabel = undefined;
    if (activeLabel === undefined) return;
    activeLabel = undefined;
    pi.events.emit(HERDR_BLOCKED_EVENT, { active: false, label: undefined });
  });
}
