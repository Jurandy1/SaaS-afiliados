#!/usr/bin/env node
"use strict";

/** Bloqueia commit que ainda carregue co-autor / trailer de IA (após rewrite). */

const fs = require("fs");
const blocked = /co-authored-by:|--trailer[\s=].*co-authored|cursoragent@cursor\.com|generated-by:|assisted-by:/i;

function main() {
  let input = "";
  try {
    input = fs.readFileSync(0, "utf8");
  } catch (_) {
    input = "";
  }
  try {
    const data = JSON.parse(input || "{}");
    const cmd = String(data.command || "");
    if (/\bgit\s+commit\b/i.test(cmd) && blocked.test(cmd)) {
      process.stdout.write(JSON.stringify({
        permission: "deny",
        user_message: "Commits deste repo são só de Jurandy1 — sem co-autor Cursor/IA.",
        agent_message:
          "O comando ainda tinha Co-authored-by/--trailer. Refaça sem isso. Autor: Jurandy1 <jujuba100054@gmail.com>.",
      }));
      return;
    }
  } catch (_) { /* allow */ }
  process.stdout.write(JSON.stringify({ permission: "allow" }));
}

main();
