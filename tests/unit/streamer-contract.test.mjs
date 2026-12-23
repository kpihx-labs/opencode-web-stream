import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

/**
 * Regression guard for the observed cause: the streamer used to declare out
 * loud "je t'accorde les permissions", i.e. a spoken permission grant aimed at
 * the human instead of a real authorization between the agent and the system.
 * Wording/judgement lives in the prompt, not in code — so the contract itself
 * must carry the explicit prohibition, in both the repo copy (seeded into new
 * streamer sessions) and the deployed OpenCode agent.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agent", "streamer.md");
const DEPLOYED = join(homedir(), ".config", "opencode", "agents", "streamer.md");

for (const [label, path] of [
  ["repo contract", REPO],
  ["deployed agent", DEPLOYED],
]) {
  test(`${label}: voice channel never speaks a self-granted permission`, () => {
    const text = readFileSync(path, "utf8");
    assert.match(text, /permissions are agent ↔ system, never spoken as self-granted/i);
    assert.match(text, /NEVER.*announce, claim, promise, or narrate a permission/i);
    assert.match(text, /real, current block\*\* of the agent that needs it/i);
    assert.match(text, /following `<say>` must only state the factual outcome/i);
    assert.match(text, /never let an implied or merely spoken authorization stand in for the real action/i);
    assert.match(text, /Silence on routine grants \(MANDATORY\)/i);
    assert.match(text, /emit \*\*only\*\* that tag — \*\*no `<say>`/i);
  });
}

for (const [label, path] of [
  ["repo contract", REPO],
  ["deployed agent", DEPLOYED],
]) {
  test(`${label}: delegation is context-first and context-only mode forbids inject`, () => {
    const text = readFileSync(path, "utf8");
    assert.match(text, /# Delegation disabled \(context-only mode\)/i);
    assert.match(text, /delegation: disabled \(context_only\)/i);
    assert.match(text, /NEVER emit `<inject>`\*\*, whatever the request looks like/i);
    assert.match(text, /\[TURN ACTIONS\]/);
    assert.match(text, /covers everything derivable from/i);
    // No affirmative <inject> instruction inside the context-only section.
    const section = text.split("# Delegation disabled (context-only mode)")[1].split("# Identity, language & delivery")[0];
    assert.doesNotMatch(section, /emit `<inject mode=/i);
    assert.doesNotMatch(section, /Use `<inject mode="interrupt">`/i);
  });
}

test("decision prompt routes questions about shell commands and edits to from-context triage", () => {
  const DECISION = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agent", "decision.prompt.json");
  const prompt = JSON.parse(readFileSync(DECISION, "utf8"));
  assert.match(prompt.voice.fromContext.instructions, /shell commands/i);
  assert.match(prompt.voice.fromContext.instructions, /file edits already made/i);
});
