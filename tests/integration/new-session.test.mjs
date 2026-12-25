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
 * New-session contract: the voice stream is the only origin of the first
 * message. A virgin turn goes through triage + the streamer like any other
 * turn. A greeting is spoken and stops there. Only a decision that commits to
 * a concrete action asks the browser to type the DECIDED words into OpenCode
 * Web's composer and press Send; the web app then creates the session. The
 * daemon never fabricates a main session, and the streamer binding is moved
 * onto the real session instead of being left orphaned.
 */

const DIRECTORY = "/home/user/project";

async function harness(opts = {}) {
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
  // In-page inject_composer is now the default on every browser, so no CDP
  // gateway (and no browser-proxy binary) is needed for new-session actions.
  const daemon = await startDaemon(cfg, { logger: new Logger({ level: "error" }), composer: opts.composer });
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

async function arm(h) {
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  await until(() => h.of("state").length > 0, { label: "armed" });
}

test("live on the new-session page arms without touching the server", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  await arm(h);

  assert.equal(h.of("state")[0].state, "listening");
  assert.equal(h.of("error").length, 0, "an empty session is normal here, not an error");
  assert.equal(h.opencode.prompts.length, 0);
});

test("a greeting on a virgin session is spoken and reaches neither composer nor session", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  await arm(h);
  h.opencode.replyWith("<reply>Bonjour, je vous écoute.</reply>");

  h.send({ type: "transcript", sessionID: "", text: "bonjour", bargeIn: false, directory: DIRECTORY });

  const spoken = await until(() => h.of("speak")[0], { label: "greeting spoken" });
  assert.equal(spoken.utterance.sessionID, "");
  assert.ok(spoken.utterance.text.includes("Bonjour"));
  assert.equal(h.of("inject_composer").length, 0, "a greeting is never injected");
  assert.equal(h.of("navigate").length, 0, "the daemon must not create the session");
  assert.equal(h.opencode.prompts.some((p) => p.async), false, "no server injection");
  assert.equal(h.opencode.sessions.size, 1, "only the streamer session exists");
});

test("a noise turn on a virgin session is dropped by triage without an injection", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  await arm(h);
  h.opencode.replyWith("<quiet/>");

  h.send({ type: "transcript", sessionID: "", text: "euh", bargeIn: false, directory: DIRECTORY });
  await until(() => h.of("heard").some((m) => m.decision === "quiet" || m.decision === "quiet(local)"), { label: "quiet heard" });

  assert.equal(h.of("inject_composer").length, 0);
  assert.equal(h.of("speak").length, 0);
});

test("a committed action on a virgin session injects the DECIDED text, not the raw transcript", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  await arm(h);
  const action = "Ajoute un test sur le découpage des phrases.";
  h.opencode.replyWith(`<inject mode="queue">${action}</inject>`);

  h.send({
    type: "transcript",
    sessionID: "",
    text: "euh ajoute un test sur le découpage stp",
    bargeIn: false,
    directory: DIRECTORY,
  });

  const injected = await until(() => h.of("inject_composer")[0]?.text, { label: "in-page composer submission" });
  assert.equal(injected, action, "the decided action is submitted, not the raw words");
  assert.equal(h.of("navigate").length, 0, "the daemon must not create the session");
  assert.equal(h.opencode.prompts.some((p) => p.async), false, "no server route before a session exists");
});

test("when the web app creates the session the virtual streamer binding is transferred, not orphaned", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  await arm(h);
  h.opencode.replyWith('<inject mode="queue">Ajoute un test.</inject>');

  h.send({ type: "transcript", sessionID: "", text: "ajoute un test", bargeIn: false, directory: DIRECTORY });
  const injected = await until(() => h.of("inject_composer")[0]?.text, { label: "in-page composer submission" });
  const virtual = h.daemon.registry.binding("");
  assert.ok(virtual, "a streamer exists for the virgin turn");
  const streamerCount = () => [...h.opencode.sessions.values()].filter((s) => /streamer/i.test(s.title)).length;
  assert.equal(streamerCount(), 1);

  const session = h.opencode.addSession({ id: "ses_web_created", directory: DIRECTORY });
  h.opencode.emit(DIRECTORY, "session.created", { info: session });

  await until(() => h.daemon.registry.binding(session.id)?.streamerID === virtual.streamerID, { label: "binding transferred" });
  assert.equal(h.daemon.registry.binding(""), undefined, "no orphan binding on the empty id");
  assert.equal(streamerCount(), 1, "no second streamer session was created");
  await until(() => h.of("navigate")[0], { label: "navigate" });
  assert.equal(h.of("navigate")[0].sessionID, session.id);
  assert.ok(injected.includes("Ajoute un test"));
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
  await arm(h);
  h.send({ type: "live", sessionID: "", enabled: false });
  await new Promise((r) => setTimeout(r, 100));
  h.opencode.replyWith('<inject mode="queue">Fais quelque chose.</inject>');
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

test("without a directory the daemon says so instead of crashing", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  h.send({ type: "live", sessionID: "", enabled: true });
  await until(() => h.of("error").length > 0, { label: "error" });
  assert.equal(h.of("error")[0].message, "no_directory");

  h.opencode.replyWith('<inject mode="queue">Fais quelque chose.</inject>');
  h.send({ type: "transcript", sessionID: "", text: "fais quelque chose", bargeIn: false });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.of("inject_composer").length, 0, "nothing is injected without a workspace");
});

test("a refused live re-arms once the directory arrives, then the streamer decides", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());

  h.send({ type: "live", sessionID: "", enabled: true });
  await until(() => h.of("error").length > 0, { label: "no_directory" });
  assert.equal(h.of("error")[0].message, "no_directory");
  assert.equal(h.of("navigate").length, 0);

  h.opencode.replyWith('<inject mode="queue">Lance la vérification.</inject>');
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  h.send({ type: "transcript", sessionID: "", text: "lance la vérification", bargeIn: false, directory: DIRECTORY });
  const injected = await until(() => h.of("inject_composer")[0]?.text, { label: "in-page composer submission after re-arm" });
  assert.ok(injected.includes("vérification"));
  assert.equal(h.of("navigate").length, 0);
});

test("press Live on a build session never calls the server agent-switch route", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_build", directory: DIRECTORY, agent: "build" });
  h.send({
    type: "live",
    sessionID: session.id,
    enabled: true,
    directory: DIRECTORY,
    agent: "Build",
    modelLabel: "Hy4 flash",
  });
  await until(() => h.daemon.orchestrator.sessions.get(session.id)?.live === true, { label: "live on" });
  // Let any async meta sync settle before asserting on HTTP traffic.
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(
    h.opencode.requests.filter((r) => r.method === "POST" && /\/agent$/.test(r.path)).length,
    0,
    "the cockpit must never overwrite the server session agent from a DOM label"
  );
  assert.equal(h.opencode.sessions.get(session.id).agent, "build", "the session stays on its canonical build agent");
});

test("once a real session exists, a committed action follows the server route only", async (t) => {
  const h = await harness();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_live", directory: DIRECTORY });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  await until(() => h.daemon.orchestrator.sessions.get(session.id)?.live === true, { label: "live on" });

  h.opencode.replyWith('<inject mode="queue">Réponds à la question.</inject>');
  h.send({ type: "transcript", sessionID: session.id, text: "fais le", bargeIn: false, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.async && p.sessionID === session.id), { label: "server injection" });

  assert.equal(h.of("inject_composer").length, 0, "no DOM fallback once a session id exists");
  const injections = h.opencode.prompts.filter((p) => p.async && p.sessionID === session.id);
  assert.equal(injections.length, 1, "exactly one injection, no duplicate");
  assert.ok(injections[0].body.parts.some((p) => p.text.includes("Réponds à la question")));
});

test("an optional CDP composer failure falls back to in-page inject_composer, never silent ENOENT", async (t) => {
  const composer = {
    submissions: [],
    submit: async (text) => {
      composer.submissions.push(text);
      return { ok: false, reason: "spawn browser-proxy ENOENT" };
    },
  };
  const h = await harness({ composer });
  t.after(() => h.cleanup());
  await arm(h);
  const action = "Consulte le projet fluid et résume-le.";
  h.opencode.replyWith(`<inject mode="queue">${action}</inject>`);

  h.send({ type: "transcript", sessionID: "", text: "regarde le projet fluid", bargeIn: false, directory: DIRECTORY });

  const injected = await until(() => h.of("inject_composer")[0]?.text, { label: "in-page fallback" });
  assert.equal(injected, action, "the decided text reaches the cockpit even when CDP fails");
  assert.equal(h.of("error").length, 0, "no silent composer error is emitted");
});
