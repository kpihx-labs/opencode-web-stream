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
import { PROTOCOL_VERSION } from "../../dist/shared/protocol.js";

const DIRECTORY = "/tmp/project";

async function setup() {
  const opencode = new FakeOpencode();
  const url = await opencode.listen();
  const dataDir = mkdtempSync(join(tmpdir(), "ows-ctx-"));
  const cfg = {
    ...structuredClone(DEFAULTS),
    host: "127.0.0.1",
    port: 0,
    dataDir,
    logLevel: "error",
    opencode: { ...DEFAULTS.opencode, url },
    decision: { ...DEFAULTS.decision, enabled: false },
    stt: { ...DEFAULTS.stt, mode: "browser", url: "" },
    tts: { ...DEFAULTS.tts, mode: "off", url: "" },
    streamer: { ...DEFAULTS.streamer, injectDelayMs: 20, blockedRepeatMs: 0 },
    beats: { ...DEFAULTS.beats, windowMs: 80, ttlMs: 8000 },
    answer: { ...DEFAULTS.answer, mode: "digest" },
    lexicon: { ...DEFAULTS.lexicon, maxFiles: 10, maxTerms: 40 },
  };
  const daemon = await startDaemon(cfg, { logger: new Logger({ level: "error" }) });
  await opencode.waitForSubscriber();
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws/stream`);
  await new Promise((r, j) => {
    ws.once("open", r);
    ws.once("error", j);
  });
  const msgs = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  return {
    opencode,
    daemon,
    msgs,
    send: (m) => ws.send(JSON.stringify(m)),
    status: async () => (await fetch(`http://127.0.0.1:${daemon.port}/api/status`)).json(),
    async cleanup() {
      ws.close();
      await daemon.stop();
      await opencode.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function promptText(body) {
  return (body.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
}

test("context-only mode blocks every inject deterministically, persists in status, and is reversible", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_ctx", directory: DIRECTORY });
  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.body.noReply), { label: "seeded" });

  // Toggle through the cockpit's prefs message (the chip sends this).
  h.send({ type: "prefs", sessionID: session.id, noDelegate: true });
  await until(async () => (await h.status()).sessions.some((s) => s.sessionID === session.id && s.noDelegate === true), {
    label: "status noDelegate true",
  });
  // A per-session toggle must never mutate the global new-session default.
  assert.equal((await h.status()).defaultNoDelegate, false);

  h.opencode.replyWith(`<inject mode="queue">Lance une recherche web</inject><say>Je ne peux pas le faire.</say>`);
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: session.id, text: "cherche sur le web", bargeIn: false, directory: DIRECTORY });
  await until(() => h.msgs.some((m) => m.type === "heard" && m.decision === "inject:blocked(context_only)"), {
    label: "inject blocked",
  });

  const seenVoice = promptText(h.opencode.prompts.slice(before).find((p) => promptText(p.body).includes("[VOICE]")).body);
  assert.match(seenVoice, /delegation: disabled \(context_only\)/);
  const injected = h.opencode.prompts.slice(before).filter((p) => p.sessionID === session.id && !p.body.noReply);
  assert.equal(injected.length, 0, "no instruction may be injected into the main session in context-only mode");

  // Re-enable via a control action from another cockpit.
  h.send({ type: "control", sessionID: session.id, action: "delegate" });
  await until(async () => (await h.status()).sessions.some((s) => s.sessionID === session.id && s.noDelegate === false), {
    label: "status noDelegate false",
  });
  h.opencode.replyWith(`<inject mode="queue">Fais la recherche</inject><say>Je lance ça.</say>`);
  h.send({ type: "transcript", sessionID: session.id, text: "cherche maintenant", bargeIn: false, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.sessionID === session.id && p.async === true), {
    label: "inject allowed again",
  });
  h.opencode.replyWith("<quiet/>");
});

test("enabling live mid-session seeds [TURN ACTIONS] since the last user prompt and answers from it", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_mid", directory: DIRECTORY });
  const t0 = Date.now() - 10_000;
  h.opencode.addMessage(session.id, {
    info: { id: "m_old", sessionID: session.id, role: "user", time: { created: t0 } },
    parts: [{ id: "p_old", sessionID: session.id, messageID: "m_old", type: "text", text: "prépare le repo" }],
  });
  h.opencode.addMessage(session.id, {
    info: { id: "m_old_tools", sessionID: session.id, role: "assistant", time: { created: t0 + 100 } },
    parts: [
      {
        id: "pt_old",
        sessionID: session.id,
        messageID: "m_old_tools",
        type: "tool",
        tool: "bash",
        callID: "c_old",
        state: { status: "completed", input: { command: "echo stale" }, output: "stale", time: { start: t0 + 100, end: t0 + 200 } },
      },
    ],
  });
  const lastUserAt = t0 + 1000;
  h.opencode.addMessage(session.id, {
    info: { id: "m_last", sessionID: session.id, role: "user", time: { created: lastUserAt } },
    parts: [{ id: "p_last", sessionID: session.id, messageID: "m_last", type: "text", text: "corrige le ledger et lance les tests" }],
  });
  h.opencode.addMessage(session.id, {
    info: { id: "m_work", sessionID: session.id, role: "assistant", time: { created: lastUserAt + 100 } },
    parts: [
      {
        id: "pt_bash",
        sessionID: session.id,
        messageID: "m_work",
        type: "tool",
        tool: "bash",
        callID: "c_bash",
        state: { status: "completed", input: { command: "npm test" }, output: "151 pass", time: { start: lastUserAt + 100, end: lastUserAt + 400 } },
      },
      {
        id: "pt_edit",
        sessionID: session.id,
        messageID: "m_work",
        type: "tool",
        tool: "edit",
        callID: "c_edit",
        state: {
          status: "completed",
          input: { filePath: "src/daemon/core/ledger.ts", oldString: "a", newString: "a\nb" },
          output: "Edited ok",
          time: { start: lastUserAt + 500, end: lastUserAt + 700 },
        },
      },
    ],
  });
  h.opencode.addMessage(session.id, {
    info: { id: "m_ans", sessionID: session.id, role: "assistant", time: { created: lastUserAt + 800, completed: lastUserAt + 900 } },
    parts: [{ id: "p_ans", sessionID: session.id, messageID: "m_ans", type: "text", text: "C'est corrigé." }],
  });

  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  const seed = await until(() => h.opencode.prompts.find((p) => p.body.noReply), { label: "mid-session seed" });
  const seedText = promptText(seed.body);
  assert.match(seedText, /\[TURN ACTIONS\]/);
  assert.match(seedText, /command=npm test/);
  assert.match(seedText, /file=src\/daemon\/core\/ledger\.ts/);
  assert.match(seedText, /diff: \+2\/-1/);
  assert.doesNotMatch(seedText, /echo stale/);

  h.opencode.replyWith(`<reply>J'ai édité ledger.ts après avoir lancé npm test.</reply>`);
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: session.id, text: "quel fichier viens-tu d'éditer ?", bargeIn: false, directory: DIRECTORY });
  await until(() => h.msgs.some((m) => m.type === "heard" && m.decision === "reply"), { label: "replied from context" });

  const voicePrompt = promptText(h.opencode.prompts.slice(before).find((p) => promptText(p.body).includes("[VOICE]")).body);
  assert.match(voicePrompt, /actions_since_last_user_prompt:/);
  assert.match(voicePrompt, /file=src\/daemon\/core\/ledger\.ts/);
  assert.match(voicePrompt, /delegation: enabled/);
  assert.equal(h.opencode.prompts.slice(before).filter((p) => p.sessionID === session.id && !p.body.noReply).length, 0);
});

test("streamer-unavailable fallback never injects raw speech in context-only mode", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_fail", directory: DIRECTORY });
  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.body.noReply), { label: "seeded" });
  h.send({ type: "prefs", sessionID: session.id, noDelegate: true });
  await until(async () => (await h.status()).sessions.some((s) => s.sessionID === session.id && s.noDelegate === true), {
    label: "status noDelegate true",
  });

  h.opencode.failNextPrompt = 500;
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: session.id, text: "cherche ce fichier", bargeIn: false, directory: DIRECTORY });
  await until(() => h.msgs.some((m) => m.type === "heard" && m.decision === "quiet(context_only:streamer_unavailable)"), {
    label: "fallback blocked",
  });
  assert.equal(h.opencode.prompts.slice(before).filter((p) => p.sessionID === session.id && !p.body.noReply).length, 0);
});

test("context-only default carries over to a virgin new-session voice turn and blocks inject_composer", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  h.send({ type: "prefs", sessionID: "", noDelegate: true });
  await until(async () => (await h.status()).defaultNoDelegate === true, { label: "default noDelegate" });
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  h.opencode.replyWith(`<inject mode="queue">Ouvre le projet</inject><say>Je ne peux pas le faire.</say>`);
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: "", text: "ouvre le projet", bargeIn: false, directory: DIRECTORY });
  await until(() => h.msgs.some((m) => m.type === "heard" && m.sessionID === "" && m.decision === "inject:blocked(context_only)"), {
    label: "virgin inject blocked",
  });
  const voice = h.opencode.prompts.slice(before).find((p) => promptText(p.body).includes("[VOICE]"));
  assert.match(promptText(voice.body), /delegation: disabled \(context_only\)/);
  assert.equal(h.msgs.filter((m) => m.type === "inject_composer").length, 0);
});

test("a pending inject is cancelled when no_delegate toggles in the same decision block", async (t) => {
  const h = await setup({ streamer: { injectDelayMs: 120 } });
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_race", directory: DIRECTORY });
  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.body.noReply), { label: "seeded" });
  h.opencode.replyWith(`<inject mode="queue">Lance une action</inject><control action="no_delegate"/><say>Je reste sur le contexte.</say>`);
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: session.id, text: "fais une action", bargeIn: false, directory: DIRECTORY });
  await until(async () => (await h.status()).sessions.some((s) => s.sessionID === session.id && s.noDelegate === true), {
    label: "noDelegate toggled",
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(h.opencode.prompts.slice(before).filter((p) => p.sessionID === session.id && p.async === true).length, 0);
  // The pending banner emitted before <control> is closed with an explicit cancel.
  assert.ok(h.msgs.some((m) => m.type === "inject_done" && m.sessionID === session.id && m.ok === false && m.error === "context_only"));
});

test("hydrate bounds [TURN ACTIONS] when the last user prompt predates the fetch window", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_long", directory: DIRECTORY });
  const base = Date.now() - 60_000;
  h.opencode.addMessage(session.id, {
    info: { id: "m_user_old", sessionID: session.id, role: "user", time: { created: base } },
    parts: [{ id: "p_user_old", sessionID: session.id, messageID: "m_user_old", type: "text", text: "ancien prompt" }],
  });
  // More than 40 assistant tool messages so the last user message falls outside
  // hydrate's 40-message fetch window.
  for (let i = 0; i < 45; i++) {
    const id = `m_tool_${i}`;
    h.opencode.addMessage(session.id, {
      info: { id, sessionID: session.id, role: "assistant", time: { created: base + 1000 + i * 100 } },
      parts: [
        {
          id: `pt_${i}`,
          sessionID: session.id,
          messageID: id,
          type: "tool",
          tool: "bash",
          callID: `c_${i}`,
          state: { status: "completed", input: { command: `echo ${i}` }, output: `out ${i}`, time: { start: base + 1000 + i * 100, end: base + 1000 + i * 100 + 10 } },
        },
      ],
    });
  }
  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: session.id, enabled: true, directory: DIRECTORY });
  const seed = await until(() => h.opencode.prompts.find((p) => p.body.noReply), { label: "bounded seed" });
  const text = promptText(seed.body);
  assert.match(text, /\[TURN ACTIONS\]/);
  assert.match(text, /since_user_prompt:/);
  assert.match(text, /actions: \d+/);
  assert.doesNotMatch(text, /since_user_prompt: 1970-01-01/);
});

test("voice <control action='no_delegate'> on the new-session page persists the global default", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  h.send({ type: "live", sessionID: "", enabled: true, directory: DIRECTORY });
  h.opencode.replyWith(`<control action="no_delegate"/><say>Je reste sur le contexte.</say>`);
  h.send({ type: "transcript", sessionID: "", text: "reste sur le contexte", bargeIn: false, directory: DIRECTORY });
  await until(async () => (await h.status()).defaultNoDelegate === true, { label: "voice default toggled" });
  const state = await h.status();
  assert.equal(state.defaultNoDelegate, true);

  // The next virgin voice turn now sees delegation cancelled in [VOICE].
  h.opencode.replyWith(`<reply>Je n'ai pas cette information dans le contexte.</reply>`);
  const before = h.opencode.prompts.length;
  h.send({ type: "transcript", sessionID: "", text: "cherche ailleurs", bargeIn: false, directory: DIRECTORY });
  await until(() => h.opencode.prompts.slice(before).some((p) => promptText(p.body).includes("[VOICE]")), { label: "second virgin turn" });
  const voice = promptText(h.opencode.prompts.slice(before).find((p) => promptText(p.body).includes("[VOICE]")).body);
  assert.match(voice, /delegation: disabled \(context_only\)/);
});

test("attach sends each session's own noDelegate state so chip state cannot bleed across sessions", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const a = h.opencode.addSession({ id: "ses_a", directory: DIRECTORY });
  const b = h.opencode.addSession({ id: "ses_b", directory: DIRECTORY });
  h.send({ type: "attach", sessionID: a.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "live", sessionID: a.id, enabled: true, directory: DIRECTORY });
  await until(() => h.opencode.prompts.some((p) => p.body.noReply), { label: "A seeded" });
  h.send({ type: "prefs", sessionID: a.id, noDelegate: true });
  await until(async () => (await h.status()).sessions.some((s) => s.sessionID === a.id && s.noDelegate === true), { label: "A context-only" });

  const before = h.msgs.length;
  h.send({ type: "attach", sessionID: b.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  await until(() => h.msgs.slice(before).some((m) => m.type === "state" && m.sessionID === b.id), { label: "B state" });
  const bState = h.msgs.slice(before).find((m) => m.type === "state" && m.sessionID === b.id);
  assert.equal(bState.noDelegate, false);

  const beforeA = h.msgs.length;
  h.send({ type: "attach", sessionID: a.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  await until(() => h.msgs.slice(beforeA).some((m) => m.type === "state" && m.sessionID === a.id), { label: "A state" });
  const aState = h.msgs.slice(beforeA).find((m) => m.type === "state" && m.sessionID === a.id);
  assert.equal(aState.noDelegate, true);
});

test("a second cockpit on a non-live session sees noDelegate toggles via status broadcast", async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());
  const session = h.opencode.addSession({ id: "ses_nonlive", directory: DIRECTORY });
  const ws2 = new WebSocket(`ws://127.0.0.1:${h.daemon.port}/ws/stream`);
  await new Promise((r, j) => {
    ws2.once("open", r);
    ws2.once("error", j);
  });
  const msgs2 = [];
  ws2.on("message", (d) => msgs2.push(JSON.parse(d.toString())));
  const send2 = (m) => ws2.send(JSON.stringify(m));

  send2({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  h.send({ type: "attach", sessionID: session.id, directory: DIRECTORY, protocol: PROTOCOL_VERSION, visible: true });
  await until(() => msgs2.some((m) => m.type === "state" && m.sessionID === session.id), { label: "ws2 state" });

  const before = msgs2.length;
  h.send({ type: "prefs", sessionID: session.id, noDelegate: true });
  await until(
    () =>
      msgs2.slice(before).some((m) => m.type === "status" && m.status.sessions.some((s) => s.sessionID === session.id && s.noDelegate === true)),
    { label: "ws2 status without re-attach" },
  );
  ws2.close();
});
