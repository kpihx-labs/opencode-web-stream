import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const bundle = readFileSync(new URL("../../dist/plugin.js", import.meta.url), "utf8");

function extract(name) {
  const start = bundle.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} not found in bundle`);
  let depth = 0;
  let i = bundle.indexOf("{", start);
  for (; i < bundle.length; i++) {
    if (bundle[i] === "{") depth++;
    else if (bundle[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return new Function(`${bundle.slice(start, i + 1)}\nreturn ${name};`)();
}

const isAgentEcho = extract("isAgentEcho");

test("isAgentEcho drops browser STT finals that are the agent's own speech", () => {
  const now = 1_000_000;
  const spoken = [{ text: "Deux plus deux font quatre.", at: now - 1000 }];
  assert.equal(isAgentEcho("2 + 2 font 4", [{ text: "Quatre", at: now - 1000 }], true, now - 500, now), false);
  assert.equal(isAgentEcho("deux plus deux font quatre", spoken, false, 0, now), true);
  assert.equal(isAgentEcho("Deux plus deux font quatre !", spoken, false, 0, now), true);
  assert.equal(isAgentEcho("bonjour comment ça va", spoken, true, now - 500, now), false);
  assert.equal(isAgentEcho("font quatre deux plus", spoken, true, now - 500, now), true);
  assert.equal(isAgentEcho("deux plus deux font quatre", [{ text: "bonjour", at: now - 1000 }], false, 0, now), false);
  assert.equal(isAgentEcho("deux plus deux font quatre", [{ text: "deux plus deux font quatre", at: now - 20000 }], true, now, now), false);
});
