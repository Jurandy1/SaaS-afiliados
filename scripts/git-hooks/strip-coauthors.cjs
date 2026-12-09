#!/usr/bin/env node
"use strict";

/**
 * prepare-commit-msg / commit-msg:
 * remove co-autor/IA e garante que a mensagem final não tenha trailer.
 * Autor único: Jurandy1.
 */

const fs = require("fs");

const msgFile = process.argv[2];
if (!msgFile) process.exit(0);

let msg = fs.readFileSync(msgFile, "utf8");

const dropLine = (line) => {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^co-authored-by:/i.test(trimmed)) return true;
  if (/^signed-off-by:.*(cursor|cursoragent|claude|anthropic|openai)/i.test(trimmed)) return true;
  if (/^(generated-by|assisted-by|helped-by|acked-by):/i.test(trimmed)) return true;
  if (/\bcursoragent@cursor\.com\b/i.test(trimmed)) return true;
  return false;
};

const lines = msg.split(/\r?\n/);
const filtered = lines.filter((line) => !dropLine(line));
const out = `${filtered.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;

if (out !== msg) {
  fs.writeFileSync(msgFile, out, "utf8");
  process.stderr.write("[git-hook] Removido co-autor / menção de IA. Autor único: Jurandy1.\n");
}

// commit-msg: se ainda sobrar, aborta (não usa --no-verify)
const final = fs.readFileSync(msgFile, "utf8");
if (/co-authored-by:|cursoragent@cursor\.com/i.test(final)) {
  process.stderr.write("[git-hook] BLOQUEADO: mensagem ainda contém co-autor de IA.\n");
  process.exit(1);
}

process.exit(0);
