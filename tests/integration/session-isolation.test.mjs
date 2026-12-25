import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeOpencode } from "../helpers/fake-opencode.mjs";
import { DEFAULTS } from "../../dist/daemon/config.js";
import { Logger } from "../../dist/daemon/log.js";
import { OpencodeClient } from "../../dist/daemon/opencode/client.js";
import { Registry } from "../../dist/daemon/core/registry.js";
import { Orchestrator } from "../../dist/daemon/core/orchestrator.js";

/**
 * High-level regression suite for:
 *  1. Strict 1-to-1 isolation between main sessions and streamer sessions.
 *  2. Exact directory correlation (stale client hints never misplace streamers).
 *  3. Abandoned virgin-session virtual streamers never leaking into other sessions.
 *  4. Browser-side `injectIntoRuneComposer` (PC + phone) and `resetSession()` on switch.
 */

const bundle = readFileSync(new URL("../../dist/plugin.js", import.meta.url), "utf8");

async function setup(replyText) {
  const dir = mkdtempSync(join(tmpdir(), "ows-isolation-"));
  const fake = new FakeOpencode();
  const url = await fake.listen();
  fake.replyWith(replyText);

  const cfg = {
    ...structuredClone(DEFAULTS),
    dataDir: dir,
    logLevel: "error",
    opencode: { ...DEFAULTS.opencode, url },
    streamer: { ...DEFAULTS.streamer, model: "mock/streamer", models: [] },
    inject: { ...DEFAULTS.inject, graceMs: 20 },
  };

  const logger = new Logger("error");
  const client = new OpencodeClient({ baseUrl: url, log: logger.scope("oc") });
  const registry = new Registry(dir, 5);
  const sent = [];
  const out = {
    toSession(sessionID, msg) {
      sent.push({ sessionID, msg });
    },
    speak(sessionID, utterance) {
      sent.push({ sessionID, speak: utterance });
    },
    rebind(from, to, msg) {
      sent.push({ rebind: [from, to], msg });
    },
    isVisible: () => true,
    hasLiveClient: () => true,
  };
  const orch = new Orchestrator(cfg, client, registry, out, logger);

  return {
    fake,
    orch,
    registry,
    sent,
    cleanup: async () => {
      orch.dispose?.();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("two main sessions in the same directory get strictly distinct 1-to-1 streamers with zero cross-bleed", async () => {
  const ctx = await setup("<say>OK.</say>");
  try {
    ctx.fake.addSession({ id: "ses_A", directory: "/work/proj", title: "Session A" });
    ctx.fake.addSession({ id: "ses_B", directory: "/work/proj", title: "Session B" });

    await ctx.orch.setLive("ses_A", true, "/work/proj");
    await ctx.orch.onTranscript("ses_A", "talk about session alpha", {});
    const bindA = ctx.registry.binding("ses_A");
    assert.ok(bindA?.streamerID, "session A must have its own streamer");
    assert.equal(bindA.directory, "/work/proj");

    // Close live on A, move to B, start live on B.
    await ctx.orch.setLive("ses_A", false, "/work/proj");
    await ctx.orch.setLive("ses_B", true, "/work/proj");
    await ctx.orch.onTranscript("ses_B", "talk about session beta", {});
    const bindB = ctx.registry.binding("ses_B");
    assert.ok(bindB?.streamerID, "session B must have its own streamer");
    assert.equal(bindB.directory, "/work/proj");
    assert.notEqual(bindA.streamerID, bindB.streamerID, "sessions A and B must never share a streamer");

    // Verify streamer prompts never crossed sessions.
    const textOfPrompt = (p) => JSON.stringify(p.body ?? p);
    const promptsA = ctx.fake.prompts.filter((p) => p.sessionID === bindA.streamerID).map(textOfPrompt);
    const promptsB = ctx.fake.prompts.filter((p) => p.sessionID === bindB.streamerID).map(textOfPrompt);
    assert.ok(promptsA.some((t) => t.includes("talk about session alpha")));
    assert.ok(!promptsA.some((t) => t.includes("talk about session beta")));
    assert.ok(promptsB.some((t) => t.includes("talk about session beta")));
    assert.ok(!promptsB.some((t) => t.includes("talk about session alpha")));

    // Verify per-session persisted feed history: returning to A restores A's transcript,
    // B has only B's transcript, and a brand-new session C has empty history.
    const histA = await ctx.orch.historyFor("ses_A");
    const histB = await ctx.orch.historyFor("ses_B");
    const histC = await ctx.orch.historyFor("ses_C_never_live");
    assert.ok(histA.some((e) => e.kind === "heard" && e.raw === "talk about session alpha"));
    assert.ok(histA.some((e) => e.kind === "say" && e.text === "OK."));
    assert.ok(!histA.some((e) => e.raw === "talk about session beta"));
    assert.ok(histB.some((e) => e.kind === "heard" && e.raw === "talk about session beta"));
    assert.ok(!histB.some((e) => e.raw === "talk about session alpha"));
    assert.deepEqual(histC, []);
  } finally {
    await ctx.cleanup();
  }
});

test("streamer is always created in the main session's authoritative directory even when client hint is stale", async () => {
  const ctx = await setup("<say>Got it.</say>");
  try {
    ctx.fake.addSession({ id: "ses_real_dir", directory: "/work/real-project", title: "Real Dir Session" });

    // Simulate a stale browser directoryHint from a previous workspace.
    await ctx.orch.setLive("ses_real_dir", true, "/work/stale-previous-dir");
    await ctx.orch.onTranscript("ses_real_dir", "what is the status", {});

    const binding = ctx.registry.binding("ses_real_dir");
    assert.ok(binding?.streamerID, "streamer must be created");
    assert.equal(binding.directory, "/work/real-project", "streamer must bind to authoritative OpenCode directory");
    const createdStreamer = ctx.fake.sessions.get(binding.streamerID);
    assert.equal(createdStreamer?.directory, "/work/real-project", "created streamer session must live in main session's directory");
  } finally {
    await ctx.cleanup();
  }
});

test("turning live off on a virgin session discards its virtual streamer so it never leaks into another session", async () => {
  const ctx = await setup("<say>Listening.</say>");
  try {
    ctx.fake.addSession({ id: "ses_existing", directory: "/work/dirA", title: "Existing Session" });

    // Arm live on new-session page, speak (creates virtual streamer), then turn live off.
    await ctx.orch.setLive("", true, "/work/dirA");
    await ctx.orch.onTranscript("", "hello new session", { directory: "/work/dirA" });
    const virtualBefore = ctx.registry.binding("");
    assert.ok(virtualBefore?.streamerID, "virtual streamer created during virgin turn");

    await ctx.orch.setLive("", false, "/work/dirA");
    assert.equal(ctx.registry.binding(""), undefined, "virtual binding must be cleared on live off");

    // Now open an existing session in the same directory: it must get its OWN fresh streamer.
    await ctx.orch.setLive("ses_existing", true, "/work/dirA");
    await ctx.orch.onTranscript("ses_existing", "work on existing", {});
    const existingBind = ctx.registry.binding("ses_existing");
    assert.ok(existingBind?.streamerID);
    assert.notEqual(existingBind.streamerID, virtualBefore.streamerID, "existing session must never inherit abandoned virtual streamer");
  } finally {
    await ctx.cleanup();
  }
});

test("Registry.bind enforces strict 1-to-1 streamerID ownership", () => {
  const dir = mkdtempSync(join(tmpdir(), "ows-reg-"));
  try {
    const reg = new Registry(dir, 5);
    reg.bind("ses_1", { streamerID: "str_shared", directory: "/a", createdAt: 1, prompts: 0, lastSeedAt: 0 });
    reg.bind("ses_2", { streamerID: "str_shared", directory: "/a", createdAt: 2, prompts: 0, lastSeedAt: 0 });
    assert.equal(reg.binding("ses_1"), undefined, "previous owner must be unbound when streamerID moves");
    assert.equal(reg.binding("ses_2")?.streamerID, "str_shared");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browser bundle fixes Rune inject_composer (PC + phone) and hydrates per-session history on switch", () => {
  // Must target Rune's real non-inert Prompt textarea AND mobile [role="textbox"][aria-label="Prompt"] activation.
  assert.match(bundle, /textarea\[aria-label="Prompt"\]:not\(\[inert\]\)/);
  assert.match(bundle, /\[role="textbox"\]\[aria-label="Prompt"\]/);
  // Must verify ClipboardEvent paste acceptance before submitting via Send / Enter.
  assert.match(bundle, /new ClipboardEvent\("paste"/);
  assert.match(bundle, /accepted = !ta\.dispatchEvent\(pasteEv\)/);
  // Browser STT mode must never open getUserMedia alongside SpeechRecognition (exclusive mic on Android/Linux).
  assert.match(bundle, /using browser recognition \(exclusive mic\)/);
  // Speech playback speed chip present and uniform (no is-on).
  assert.match(bundle, /data-act="rate"/);
  assert.match(bundle, /cycleRate\(\)/);
  // Must load persisted per-session history from daemon (never wipe permanent history) and stop audio immediately on switch.
  assert.match(bundle, /case "history":/);
  assert.match(bundle, /loadHistory\(/);
  assert.match(bundle, /history\.replaceState/);
  assert.match(bundle, /this\.recentSpoken = \[\]/);
  // Top-right anchored dock above composer (no internal top:53px overlap).
  assert.match(bundle, /data-opencode-composer-bar/);
  assert.doesNotMatch(bundle, /top:53px/);
});
