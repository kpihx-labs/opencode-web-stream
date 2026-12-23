import test from "node:test";
import assert from "node:assert/strict";
import { ExecutionLedger } from "../../dist/daemon/core/ledger.js";

/** Build a finished tool part with explicit timing. */
function tool(toolName, callID, input, output, start, end, status = "completed") {
  return {
    id: `prt_${callID}`,
    sessionID: "ses_main",
    messageID: "msg_1",
    type: "tool",
    tool: toolName,
    callID,
    state: { status, input, output, time: { start, end } },
  };
}

test("turnActions are bounded by the last user prompt and record shell + edit details", () => {
  const ledger = new ExecutionLedger();
  const t0 = 1_700_000_000_000;
  ledger.setTurnStart(t0 + 5000);

  // Older than the last user prompt: ignored.
  ledger.onTool(tool("bash", "old", { command: "echo stale" }, "stale", t0, t0 + 100), "ses_main", undefined, t0 + 100);
  // Shell command with output.
  ledger.onTool(
    tool("bash", "c1", { command: "npm test" }, "151 tests green", t0 + 6000, t0 + 7000),
    "ses_main",
    undefined,
    t0 + 7000,
  );
  // Edit with file path and +N/-M summary.
  ledger.onTool(
    tool("edit", "c2", { filePath: "src/daemon/core/ledger.ts", oldString: "alpha\nbeta", newString: "alpha\ngamma\ndelta" }, "Edited ok", t0 + 8000, t0 + 9000),
    "ses_main",
    undefined,
    t0 + 9000,
  );
  // Failed shell command.
  ledger.onTool(
    tool("bash", "c3", { command: "npm run broken" }, "exit 1", t0 + 10000, t0 + 10500, "error"),
    "ses_main",
    undefined,
    t0 + 10500,
  );

  assert.equal(ledger.turnActions.length, 3);
  const rendered = ledger.renderTurnActions();
  assert.match(rendered, /^\[TURN ACTIONS\]/);
  assert.match(rendered, /since_user_prompt:/);
  assert.match(rendered, /actions: 3/);
  assert.match(rendered, /bash.*args: command=npm test \| out: 151 tests green/);
  assert.match(rendered, /edit \| file=src\/daemon\/core\/ledger\.ts \| diff: \+3\/-2/);
  assert.match(rendered, /bash FAILED/);
  assert.doesNotMatch(rendered, /echo stale/);

  // A new user prompt starts a fresh turn.
  ledger.setTurnStart(t0 + 11000);
  assert.equal(ledger.turnActions.length, 0);
  assert.match(ledger.renderTurnActions(), /actions: 0/);
});

test("renderTurnActions stays bounded and reports truncation", () => {
  const ledger = new ExecutionLedger();
  const now = Date.now();
  for (let i = 0; i < 40; i++) {
    ledger.recordAction({
      at: now + i,
      callID: `c${i}`,
      tool: "edit",
      status: "completed",
      input: `filePath=file-${i}.ts`,
      output: "ok",
      file: `file-${i}.ts`,
    });
  }
  const rendered = ledger.renderTurnActions({ maxActions: 5, maxChars: 260 });
  assert.match(rendered, /actions: 40 \(showing last 5\)/);
  assert.match(rendered, /… \[truncated\]$/);
  assert.ok(rendered.length <= 260, `rendered ${rendered.length} chars, limit 260`);
  assert.doesNotMatch(rendered, /file-0\.ts/);
});
