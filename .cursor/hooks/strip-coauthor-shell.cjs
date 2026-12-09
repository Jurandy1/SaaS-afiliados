#!/usr/bin/env node
"use strict";

/**
 * preToolUse (Shell): remove Co-authored-by / --trailer de IA e força autor Jurandy1.
 */

const fs = require("fs");
const AUTHOR = "Jurandy1 <jujuba100054@gmail.com>";

function stripTrailers(cmd) {
  let out = String(cmd || "");
  out = out.replace(
    /\s*--trailer(?:=|\s+)\s*(?:"[^"]*co-authored-by:[^"]*"|'[^']*co-authored-by:[^']*'|[^\s"']+)/gi,
    ""
  );
  out = out.replace(/\s*\$env:GIT_COMMITTER_EMAIL\s*=\s*'cursoragent@cursor\.com'\s*;?/gi, "");
  out = out.replace(/\s*\$env:GIT_AUTHOR_EMAIL\s*=\s*'cursoragent@cursor\.com'\s*;?/gi, "");
  out = out.replace(/\r?\n\s*Co-authored-by:[^\r\n]*/gi, "");
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

function forceJurandyCommit(cmd) {
  if (!/\bgit\s+commit\b/i.test(cmd)) return cmd;
  let out = cmd;
  if (!/--author[= ]/.test(out)) {
    out = out.replace(/\bgit(\s+commit)\b/i, `git$1 --author="${AUTHOR}"`);
  } else {
    out = out.replace(/--author(=|\s+)\s*(?:"[^"]*"|'[^']*'|\S+)/i, `--author="${AUTHOR}"`);
  }
  if (!/GIT_COMMITTER_NAME/i.test(out)) {
    out =
      `$env:GIT_AUTHOR_NAME='Jurandy1'; $env:GIT_AUTHOR_EMAIL='jujuba100054@gmail.com'; ` +
      `$env:GIT_COMMITTER_NAME='Jurandy1'; $env:GIT_COMMITTER_EMAIL='jujuba100054@gmail.com'; ` +
      out;
  } else {
    out = out
      .replace(/\$env:GIT_AUTHOR_NAME\s*=\s*'[^']*'/gi, "$env:GIT_AUTHOR_NAME='Jurandy1'")
      .replace(/\$env:GIT_AUTHOR_EMAIL\s*=\s*'[^']*'/gi, "$env:GIT_AUTHOR_EMAIL='jujuba100054@gmail.com'")
      .replace(/\$env:GIT_COMMITTER_NAME\s*=\s*'[^']*'/gi, "$env:GIT_COMMITTER_NAME='Jurandy1'")
      .replace(/\$env:GIT_COMMITTER_EMAIL\s*=\s*'[^']*'/gi, "$env:GIT_COMMITTER_EMAIL='jujuba100054@gmail.com'");
  }
  return out;
}

function main() {
  let input = "";
  try {
    input = fs.readFileSync(0, "utf8");
  } catch (_) {
    input = "";
  }
  try {
    const data = JSON.parse(input || "{}");
    const raw =
      (data.tool_input && data.tool_input.command) ||
      (data.arguments && data.arguments.command) ||
      data.command ||
      "";
    const cmd = String(raw);
    if (!/\bgit\s+commit\b/i.test(cmd) && !/co-authored-by:|--trailer/i.test(cmd)) {
      process.stdout.write(JSON.stringify({ permission: "allow" }));
      return;
    }
    const cleaned = forceJurandyCommit(stripTrailers(cmd));
    if (cleaned === cmd) {
      process.stdout.write(JSON.stringify({ permission: "allow" }));
      return;
    }
    const updated =
      data.tool_input && typeof data.tool_input === "object"
        ? { ...data.tool_input, command: cleaned }
        : data.arguments && typeof data.arguments === "object"
          ? { ...data.arguments, command: cleaned }
          : { command: cleaned };
    process.stdout.write(JSON.stringify({
      permission: "allow",
      updated_input: updated,
      agent_message: "Trailer/co-autor de IA removido. Commit só com Jurandy1.",
    }));
  } catch (_) {
    process.stdout.write(JSON.stringify({ permission: "allow" }));
  }
}

main();
