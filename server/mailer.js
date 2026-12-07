"use strict";

// Envio de e-mails pelo Amazon SES (API v2, e-mail "raw" para poder anexar arquivos).
// Variáveis: AWS_SES_ACCESS_KEY_ID, AWS_SES_SECRET_ACCESS_KEY, AWS_SES_REGION (padrão sa-east-1)
// e MAIL_FROM (ex.: "notas@shoplytics.com.br", de um domínio verificado no SES).

const crypto = require("crypto");

let client = null;

function mailConfig() {
  const accessKeyId = String(process.env.AWS_SES_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(process.env.AWS_SES_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || "").trim();
  const region = String(process.env.AWS_SES_REGION || "sa-east-1").trim();
  const from = String(process.env.MAIL_FROM || "").trim();
  return { accessKeyId, secretAccessKey, region, from, ready: Boolean(accessKeyId && secretAccessKey && from) };
}

function isMailConfigured() {
  return mailConfig().ready;
}

function sesClient() {
  if (client) return client;
  const cfg = mailConfig();
  const { SESv2Client } = require("@aws-sdk/client-sesv2");
  client = new SESv2Client({ region: cfg.region, credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } });
  return client;
}

// Cabeçalhos com acento precisam de "encoded-word" (RFC 2047).
function encodeHeader(value) {
  const text = String(value || "").replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

function address(name, email) {
  const cleanEmail = String(email || "").replace(/[\r\n<>]/g, "").trim();
  return name ? `${encodeHeader(String(name).replace(/["\\]/g, ""))} <${cleanEmail}>` : cleanEmail;
}

function wrap76(base64) {
  return base64.replace(/.{1,76}/g, "$&\r\n").trim();
}

function buildRawEmail({ fromName, from, to, replyTo, subject, text, html, attachments = [] }) {
  const mixed = `mix_${crypto.randomBytes(12).toString("hex")}`;
  const alt = `alt_${crypto.randomBytes(12).toString("hex")}`;
  const lines = [
    `From: ${address(fromName, from)}`,
    `To: ${address("", to)}`,
    ...(replyTo ? [`Reply-To: ${address("", replyTo)}`] : []),
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Date: ${new Date().toUTCString()}`,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    "",
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(text || "", "utf8").toString("base64")),
    "",
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(html || "", "utf8").toString("base64")),
    "",
    `--${alt}--`,
  ];
  for (const file of attachments) {
    const name = String(file.filename || "anexo").replace(/["\r\n]/g, "");
    lines.push(
      "",
      `--${mixed}`,
      `Content-Type: ${file.contentType || "application/octet-stream"}; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrap76(Buffer.from(file.content).toString("base64")),
    );
  }
  lines.push("", `--${mixed}--`, "");
  return Buffer.from(lines.join("\r\n"), "utf8");
}

async function sendEmail(message) {
  const cfg = mailConfig();
  if (!cfg.ready) {
    const err = new Error("E-mail não configurado: defina AWS_SES_ACCESS_KEY_ID, AWS_SES_SECRET_ACCESS_KEY e MAIL_FROM.");
    err.code = "MAIL_NOT_CONFIGURED";
    throw err;
  }
  const to = String(message.to || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    const err = new Error("E-mail do destinatário inválido.");
    err.code = "MAIL_INVALID_RECIPIENT";
    throw err;
  }
  const raw = buildRawEmail({ ...message, from: cfg.from, to });
  const { SendEmailCommand } = require("@aws-sdk/client-sesv2");
  const result = await sesClient().send(new SendEmailCommand({
    FromEmailAddress: cfg.from,
    Destination: { ToAddresses: [to] },
    Content: { Raw: { Data: raw } },
  }));
  return { messageId: result.MessageId || "" };
}

module.exports = { sendEmail, isMailConfigured, buildRawEmail };
