import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { ScopedLogger } from "../log.js";

const run = promisify(execFile);

/**
 * Trusted composer delivery. A page script cannot emit `isTrusted` input events,
 * so `document.execCommand` + synthetic KeyboardEvent never reach a controlled
 * WASM composer. The only genuine submit mechanism is CDP `Input.insertText`
 * followed by `Input.dispatchKeyEvent` — driven from outside the page through
 * browser-proxy, on the real tab the cockpit is attached to.
 */
export type ComposerGateway = {
  /** Type `text` into the real new-session composer and press Enter. */
  submit(text: string, origin: string): Promise<{ ok: boolean; reason?: string }>;
};

export class BrowserProxyComposer implements ComposerGateway {
  private lastSubmitAt = 0;

  constructor(
    private readonly binary: string,
    private readonly profile: string,
    private readonly log: ScopedLogger,
    private readonly guardMs = 3000,
    private readonly timeoutMs = 20000,
  ) {}

  private async call<T = Record<string, unknown>>(action: string, payload: Record<string, unknown>): Promise<T> {
    // The CLI truncates large JSON on stdout ("… N lines omitted"). Its `-o`
    // option writes the complete envelope to a file: use that and clean up.
    const dir = mkdtempSync(join(tmpdir(), "ows-cdp-"));
    const file = join(dir, `${action}.json`);
    try {
      await run(this.binary, ["do", action, JSON.stringify({ profile: this.profile, ...payload }), "-o", file], {
        timeout: this.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      const env = JSON.parse(readFileSync(file, "utf8")) as { meta?: { status?: string; comment?: string }; data?: T };
      if (env.meta?.status !== "ok") throw new Error(`${action}: ${env.meta?.comment ?? "failed"}`);
      return env.data as T;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async submit(text: string, origin: string): Promise<{ ok: boolean; reason?: string }> {
    if (Date.now() - this.lastSubmitAt < this.guardMs) return { ok: false, reason: "guard" };
    if (!text.trim()) return { ok: false, reason: "empty" };
    if (!origin) return { ok: false, reason: "no-origin" };

    try {
      const listed = await this.call<{ tabs: Array<{ targetId: string; url: string; title?: string }> }>("tab-list", {});
      const target = listed.tabs.find((t) => t.url.startsWith(origin) && !/\/session\//.test(t.url));
      if (!target) return { ok: false, reason: "no-new-session-tab" };

      const selector = 'textarea[aria-label="Text input"]';
      await this.call("page-type", { target_id: target.targetId, selector, text, clear: true });
      const read = await this.call<{ result?: string }>("page-evaluate", {
        target_id: target.targetId,
        expression: `document.querySelector(${JSON.stringify(selector)})?.value ?? ""`,
      });
      if ((read.result ?? "") !== text) {
        this.log.warn("trusted composer: text did not land", { target: target.targetId, got: (read.result ?? "").slice(0, 60) });
        return { ok: false, reason: "type-mismatch" };
      }

      await this.call("page-press", { target_id: target.targetId, key: "Enter" });
      this.lastSubmitAt = Date.now();
      this.log.info("trusted composer: typed decided text and submitted", { target: target.targetId, chars: text.length });
      return { ok: true };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log.error("trusted composer failed", { reason });
      return { ok: false, reason };
    }
  }
}
