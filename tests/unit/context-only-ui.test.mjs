import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Regression guards for the browser-side context-only chip: the global
 * localStorage default must never be contaminated by a per-session toggle or
 * by a control echo, and the chip must stay pending until the daemon supplies
 * the authoritative per-session value.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const main = readFileSync(join(ROOT, "src", "browser", "main.ts"), "utf8");
const ui = readFileSync(join(ROOT, "src", "browser", "ui.ts"), "utf8");
const bundle = readFileSync(join(ROOT, "dist", "plugin.js"), "utf8");

test("every write to the global noDelegate flag is scoped to the new-session page", () => {
  const writes = [...main.matchAll(/writeFlag\(NO_DELEGATE_KEY,[^\n]+/g)].map((m) => m[0]);
  assert.ok(writes.length >= 3, "expected global default writes in status, toggle and control paths");
  for (const line of writes) {
    const idx = main.indexOf(line);
    const preceding = main.slice(Math.max(0, idx - 120), idx);
    assert.match(preceding, /if \(!this\.sessionID\)|if \(!sessionID\)/, `unguarded global write: ${line}`);
  }
  // The session-switch path must never guess from the global flag.
  const switchBody = main.split("private applySessionSwitch(")[1].split("private refreshDirState(")[0];
  assert.doesNotMatch(switchBody, /NO_DELEGATE_KEY/);
  assert.match(switchBody, /noDelegatePending: true/);
});

test("control messages carry the session id so echoes cannot rewrite the global default", () => {
  assert.match(main, /this\.applyControl\(msg\.action, msg\.sessionID\)/);
  assert.match(main, /private applyControl\(action: string, sessionID = ""\)/);
});

test("the chip stays pending until authoritative state and is painted through observer-safe helpers", () => {
  assert.match(ui, /noDelegatePending\?: boolean/);
  assert.match(ui, /if \(!this\.state\.noDelegatePending\) this\.callbacks\.onToggleNoDelegate\(\)/);
  const paint = ui.split("private paint()")[1].split("queueMicrotask")[0];
  const chip = paint.split('[data-act="no-delegate"]')[1];
  assert.match(chip, /setText\(noDelegateChip/);
  assert.match(chip, /setAttr\(noDelegateChip/);
  assert.match(chip, /noDelegatePending/);
  assert.match(bundle, /noDelegatePending/);
  assert.match(bundle, /aria-disabled/);
});
