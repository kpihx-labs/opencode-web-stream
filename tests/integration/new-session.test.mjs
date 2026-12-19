import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { FakeOpencode, until } from "../helpers/fake-opencode.mjs";
import { startDaemon } from "../../dist/daemon/index.js";
import { DEFAULTS } from "../../dist/daemon/config.js";
import { Logger } from "../../dist/daemon/log.js";
import { sessionUrl } from "../../dist/daemon/core/orchestrator.js";

/**
 * New-session contract: the daemon NEVER creates a session from voice. It
 * triages the recognized words and asks the cockpit to type them into OpenCode
 * Web's composer and press Send. The web app then owns session creation, which
 * is what typing and pressing enter does. Daemon-created sessions used to leave
 * an orphan streamer binding behind (the "zombie" sessions).
 */

const DIRECTORY = "/home/user/project";

async function harness() {
  const opencode = new FakeOpencode();
  const url = await opencode.listen();
  const dataDir = mkdtempSync(join(tmpdir(), "ows-new-"));
  const cfg = {
    ...structuredClone(DEFAULTS),
    host: "127.0.0.1",
    port: 0,
    dataDir,
    logLevel: "error",
    opencode: { ...DEFAULTS.opencode, url },
    decision: { ...DEFAULTS.decision, enabled: false },
    stt: { ...DEFAULTS.stt, url: "" },
    tts: { ...DEFAULTS.tts, mode: "off", url: "" },
    streamer: { ...DEFAULTS.streamer, injectDelayMs: 20, blockedRepeatMs: 0 },
    beats: { ...DEFAULTS.beats, windowMs: 60 },
  };
  const daemon = await startDaemon(cfg, { logger: new Logger({ level: "error" }) });
  await opencode.waitForSubscriber();
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws/stream`);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const messages = [];
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  return {
    opencode,
    daemon,
    messages,
    send: (m) => ws.send(JSON.stringify(m)),
    of: (type) => messages.filter((m) => m.type === type),
    async cleanup() {
      ws.close();
      await daemon.stop();
      await opencode.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("live on the new-session page arms without touching the server", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  await until(() => h.of("state").length > 0, { label: "state" });

  assert.equal(h.of("state")[0].state, "listening");
  assert.equal(h.of("error").length, 0, "an empty session is normal here, not an error");
  assert.equal(h.opencode.prompts.length, 0);
});

test("speaking on the new-session page asks the browser to inject the words into the composer", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  await until(() => h.of("state").length > 0, { label: "armed" });

  const text = "ajoute un test sur le découpage des phrases";
  h.send({ type: "transcript", sessionID: "", text, bargeIn: false, directory: DIRECTORY });

  const injected = await until(() => h.of("inject_composer")[0], { label: "inject_composer" });
  assert.equal(injected.text, text);
  assert.equal(injected.sessionID, "");
  assert.equal(h.of("navigate").length, 0, "the daemon must not create the session");
  assert.equal(h.opencode.prompts.length, 0, "no REST prompt on a session that does not exist");
  assert.equal(h.daemon.registry.binding(""), undefined, "no orphan streamer binding");
});

test("a transcript on a live-off session never creates a streamer", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  h.opencode.replyWith("<reply>On démarre.</reply>");
  h.send({
    type: "transcript",
    sessionID: "ses_never_armed",
    text: "réveille-toi",
    bargeIn: false,
    directory: DIRECTORY,
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.of("inject_composer").length, 0);
  assert.equal(h.of("navigate").length, 0);
  assert.equal(h.of("speak").length, 0);
  assert.equal(h.opencode.prompts.length, 0);
  assert.equal(h.daemon.registry.binding("ses_never_armed"), undefined);
});

test("turning live off on a new session stops composer injection", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  await until(() => h.of("state").length > 0, { label: "armed" });
  h.send({ type: "live", sessionID: "", enabled: false });
  await new Promise((r) => setTimeout(r, 100));
  h.send({ type: "transcript", sessionID: "", text: "tu es là ?", bargeIn: false, directory: DIRECTORY });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.of("inject_composer").length, 0, "no injection after live off");
});

test("the url the cockpit is sent to is the one opencode web uses", () => {
  const url = sessionUrl("/home/user/project", "ses_abc");
  const [, dir, , id] = url.split("/");
  assert.equal(Buffer.from(dir, "base64").toString("utf8"), "/home/user/project");
  assert.equal(id, "ses_abc");
});

test("no streamer is bound until the web app creates the session", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  await until(() => h.of("state").length > 0, { label: "armed" });
  h.send({ type: "transcript", sessionID: "", text: "on commence", bargeIn: false, directory: DIRECTORY });
  await until(() => h.of("inject_composer").length > 0, { label: "inject_composer" });
  assert.equal(h.of("navigate").length, 0);
  assert.equal(h.opencode.prompts.some((p) => p.body.noReply), false, "no streamer seeded by the daemon");
  assert.equal(h.daemon.registry.binding(""), undefined);
});

test("without a directory the daemon says so instead of crashing", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  h.send({ type: "live", sessionID: "", enabled: true });
  await until(() => h.of("error").length > 0, { label: "error" });
  assert.equal(h.of("error")[0].message, "no_directory");

  h.send({ type: "transcript", sessionID: "", text: "fais quelque chose", bargeIn: false });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.of("inject_composer").length, 0, "nothing is injected without a workspace");
  assert.equal(h.opencode.prompts.length, 0);
});

test("a refused live re-arms once the directory arrives, then the first word is injected", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  h.send({ type: "live", sessionID: "", enabled: true });
  await until(() => h.of("error").length > 0, { label: "no_directory" });
  assert.equal(h.of("error")[0].message, "no_directory");
  assert.equal(h.of("navigate").length, 0);

  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  h.send({ type: "transcript", sessionID: "", text: "bonjour", bargeIn: false, directory: DIRECTORY });
  const injected = await until(() => h.of("inject_composer")[0], { label: "inject_composer after re-arm" });
  assert.equal(injected.text, "bonjour");
  assert.equal(h.of("navigate").length, 0);
});

test("once a real session exists, the ordinary path still narrates", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_live", directory: DIRECTORY });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  await until(() => h.daemon.orchestrator.sessions.get(session.id)?.live === true, { label: "live on" });

  h.opencode.replyWith("<reply>On démarre.</reply>");
  h.send({ type: "transcript", sessionID: session.id, text: "salut", bargeIn: false, directory: DIRECTORY });
  await until(() => h.of("speak").length > 0, { label: "reply spoken" });
  const spoken = h.of("speak").map((m) => m.utterance);
  assert.ok(spoken.some((u) => u.sessionID === session.id));
});
