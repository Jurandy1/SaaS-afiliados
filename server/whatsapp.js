"use strict";

const crypto = require("crypto");
const { getSupabase } = require("./supabase");
const { requireUserId } = require("./auth");
const { fetchWithTimeout } = require("./httpUtil");

const DEFAULT_SEND_INTERVAL_MS = 15_000;
const WORKER_TICK_MS = 2_500;
const MAX_ATTEMPTS = 3;
// Eventos de conexão precisam chegar ao webhook para o status não ficar parado
// em "connected" quando o número cai fora da tela do afiliado.
const SUBSCRIBED_EVENTS = [
  "Message",
  "ReadReceipt",
  "Connected",
  "PairSuccess",
  "Disconnected",
  "LoggedOut",
  "ConnectFailure",
  "StreamReplaced",
  "TemporaryBan",
  "KeepAliveTimeout",
  "KeepAliveRestored",
];
const LOGGED_OUT_MESSAGE = "O WhatsApp encerrou esta conexão. Leia um novo QR Code para reconectar.";
const configuredHmacInstances = new Set();

function baseUrl() {
  const value = String(process.env.WUZAPI_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!value) {
    const err = new Error("Configure WUZAPI_BASE_URL no Railway");
    err.code = "WUZAPI_NOT_CONFIGURED";
    throw err;
  }
  return value;
}

function adminToken() {
  const value = String(process.env.WUZAPI_ADMIN_TOKEN || "").trim();
  if (!value) {
    const err = new Error("Configure WUZAPI_ADMIN_TOKEN no Railway");
    err.code = "WUZAPI_NOT_CONFIGURED";
    throw err;
  }
  return value;
}

function webhookHmacKey() {
  return String(process.env.WUZAPI_WEBHOOK_HMAC_KEY || "").trim();
}

function encryptionKey() {
  const source = String(
    process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY || process.env.WUZAPI_ADMIN_TOKEN || "",
  ).trim();
  if (source.length < 16) {
    const err = new Error("Configure WHATSAPP_TOKEN_ENCRYPTION_KEY com uma chave forte");
    err.code = "WUZAPI_NOT_CONFIGURED";
    throw err;
  }
  return crypto.createHash("sha256").update(source).digest();
}

function encryptToken(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptToken(value) {
  const [version, ivRaw, tagRaw, dataRaw] = String(value || "").split(".");
  if (version !== "v1" || !ivRaw || !tagRaw || !dataRaw) throw new Error("Token da instância inválido");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivRaw, "base64url"));
  decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataRaw, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function tokenHash(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

async function wuzapiRequest(pathname, { method = "GET", token = null, body = null, admin = false } = {}) {
  const auth = admin ? adminToken() : token;
  if (!auth) throw new Error("Token da instância não encontrado");
  const headers = {
    Accept: "application/json",
    Authorization: auth,
  };
  // Mantém compatibilidade com versões anteriores do WuzAPI.
  if (!admin) headers.Token = auth;
  if (body != null) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetchWithTimeout(`${baseUrl()}${pathname}`, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body),
    }, 30_000);
  } catch (err) {
    const wrapped = new Error(err?.name === "AbortError" ? "WuzAPI não respondeu a tempo" : `WuzAPI indisponível: ${err.message}`);
    wrapped.code = "WUZAPI_UNAVAILABLE";
    throw wrapped;
  }
  const raw = await response.text();
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : {}; } catch (_) { parsed = { raw }; }
  if (!response.ok || parsed?.success === false) {
    const err = new Error(parsed?.error || parsed?.message || `WuzAPI HTTP ${response.status}`);
    err.code = response.status === 401 ? "WUZAPI_AUTH_ERROR" : "WUZAPI_ERROR";
    err.status = response.status;
    throw err;
  }
  return parsed;
}

function publicInstance(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone || "",
    jid: row.jid || "",
    status: row.status || "pending",
    connected: row.status === "connected",
    needsQr: row.status === "logged_out",
    lastConnectedAt: row.last_connected_at,
    lastError: row.last_error || "",
    createdAt: row.created_at,
  };
}

async function getInstanceRow(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_instances")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

async function createRemoteInstance(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const name = `afiliado-${String(userId).slice(0, 8)}`;
  const webhook = String(process.env.WUZAPI_WEBHOOK_URL || "").trim()
    || (process.env.PUBLIC_BASE_URL ? `${String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, "")}/api/webhooks/wuzapi` : "");
  const payload = {
    name,
    token,
    events: SUBSCRIBED_EVENTS.join(","),
  };
  if (webhook) payload.webhook = webhook;
  if (webhookHmacKey()) payload.hmacKey = webhookHmacKey();
  const remote = await wuzapiRequest("/admin/users", { method: "POST", admin: true, body: payload });
  const remoteId = remote?.id ?? remote?.data?.id;
  if (remoteId == null) throw new Error("WuzAPI não retornou o ID da instância");
  const { data, error } = await getSupabase()
    .from("whatsapp_instances")
    .insert({
      user_id: userId,
      wuzapi_user_id: String(remoteId),
      name,
      token_encrypted: encryptToken(token),
      token_hash: tokenHash(token),
      status: "pending",
    })
    .select("*")
    .single();
  if (error) {
    // Evita deixar usuário órfão caso a gravação local falhe.
    await wuzapiRequest(`/admin/users/${encodeURIComponent(remoteId)}/full`, { method: "DELETE", admin: true }).catch(() => {});
    throw new Error(error.message);
  }
  return data;
}

async function ensureInstance(userId = requireUserId()) {
  return (await getInstanceRow(userId)) || createRemoteInstance(userId);
}

async function ensureInstanceHmac(row) {
  const key = webhookHmacKey();
  if (!key || configuredHmacInstances.has(row.id)) return;
  await wuzapiRequest("/session/hmac/config", {
    method: "POST",
    token: decryptToken(row.token_encrypted),
    body: { hmac_key: key },
  });
  configuredHmacInstances.add(row.id);
}

async function connectInstance() {
  const userId = requireUserId();
  const row = await ensureInstance(userId);
  const token = decryptToken(row.token_encrypted);
  try {
    await wuzapiRequest("/session/connect", {
      method: "POST",
      token,
      body: { Subscribe: SUBSCRIBED_EVENTS, Immediate: true },
    });
    await getSupabase().from("whatsapp_instances").update({
      status: "pairing",
      last_error: null,
      updated_at: new Date().toISOString(),
    }).eq("id", row.id).eq("user_id", userId);
    return { instance: publicInstance({ ...row, status: "pairing", last_error: null }) };
  } catch (err) {
    await getSupabase().from("whatsapp_instances").update({
      status: "error",
      last_error: err.message,
      updated_at: new Date().toISOString(),
    }).eq("id", row.id).eq("user_id", userId);
    throw err;
  }
}

function statusFields(payload) {
  const data = payload?.data || payload || {};
  const connected = Boolean(data.connected ?? data.Connected);
  const loggedIn = Boolean(data.loggedIn ?? data.LoggedIn);
  const jid = String(data.jid || data.JID || "");
  const phone = jid ? jid.split("@")[0].split(":")[0].replace(/\D/g, "") : "";
  return { connected, loggedIn, jid, phone };
}

// Consulta o WuzAPI e grava o status real no Supabase. Usado pela tela e pelo worker.
async function refreshInstanceStatus(row) {
  await ensureInstanceHmac(row);
  const remote = await wuzapiRequest("/session/status", { token: decryptToken(row.token_encrypted) });
  const fields = statusFields(remote);
  let status;
  if (fields.connected && fields.loggedIn) status = "connected";
  else if (fields.connected) status = "pairing";
  // "logged_out" só vem do evento LoggedOut: durante uma reconexão o WuzAPI também
  // responde connected=false, e isso não significa que a sessão foi perdida.
  else if (row.status === "logged_out") status = "logged_out";
  else status = "disconnected";
  const now = new Date().toISOString();
  const updates = {
    status,
    jid: fields.jid || row.jid,
    phone: fields.phone || row.phone,
    last_error: status === "connected" || status === "pairing" ? null : row.last_error || null,
    updated_at: now,
  };
  if (status === "connected") updates.last_connected_at = now;
  await getSupabase().from("whatsapp_instances").update(updates).eq("id", row.id);
  return { ...row, ...updates };
}

async function getInstanceStatus() {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row) return { configured: Boolean(process.env.WUZAPI_BASE_URL && process.env.WUZAPI_ADMIN_TOKEN), instance: null };
  try {
    const updated = await refreshInstanceStatus(row);
    return { configured: true, instance: publicInstance(updated) };
  } catch (err) {
    return { configured: true, instance: publicInstance({ ...row, last_error: err.message }), warning: err.message };
  }
}

async function getQrCode() {
  const userId = requireUserId();
  const row = await ensureInstance(userId);
  const result = await wuzapiRequest("/session/qr", { token: decryptToken(row.token_encrypted) });
  const qrCode = result?.data?.QRCode || result?.data?.qrcode || result?.QRCode || result?.qrcode;
  if (!qrCode) throw new Error("QR Code ainda não está disponível. Aguarde alguns segundos e tente novamente.");
  return { qrCode };
}

async function disconnectInstance() {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row) return { instance: null };
  await wuzapiRequest("/session/logout", { method: "POST", token: decryptToken(row.token_encrypted) }).catch((err) => {
    if (err.status !== 409) throw err;
  });
  const updates = { status: "disconnected", jid: null, phone: null, updated_at: new Date().toISOString() };
  await getSupabase().from("whatsapp_instances").update(updates).eq("id", row.id).eq("user_id", userId);
  return { instance: publicInstance({ ...row, ...updates }) };
}

async function syncGroups() {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row) throw new Error("Conecte o WhatsApp primeiro");
  const result = await wuzapiRequest("/group/list", { token: decryptToken(row.token_encrypted) });
  const groups = result?.data?.Groups || result?.data?.groups || result?.Groups || [];
  const now = new Date().toISOString();
  const rows = groups.map((group) => ({
    user_id: userId,
    instance_id: row.id,
    jid: String(group.JID || group.jid || ""),
    name: String(group.Name || group.name || "Grupo sem nome"),
    participants_count: Array.isArray(group.Participants || group.participants)
      ? (group.Participants || group.participants).length
      : Number(group.ParticipantsCount || group.participants_count || 0),
    is_admin: Boolean((group.Participants || group.participants || []).find((p) => {
      const jid = String(p.JID || p.jid || "");
      return row.jid && jid.split(":")[0] === String(row.jid).split(":")[0] && Boolean(p.IsAdmin || p.isAdmin || p.IsSuperAdmin);
    })),
    active: true,
    synced_at: now,
    metadata: group,
    updated_at: now,
  })).filter((group) => group.jid.endsWith("@g.us"));
  if (rows.length) {
    const { error } = await getSupabase().from("whatsapp_groups").upsert(rows, { onConflict: "instance_id,jid" });
    if (error) throw new Error(error.message);
  }
  return { groups: await listGroups(userId), count: rows.length };
}

async function listGroups(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_groups")
    .select("id,instance_id,jid,name,participants_count,is_admin,active,synced_at")
    .eq("user_id", userId)
    .eq("active", true)
    .order("name", { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

async function createCampaign(input = {}) {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row || row.status !== "connected") throw new Error("Conecte o WhatsApp antes de criar o disparo");
  const title = String(input.title || "Disparo WhatsApp").trim().slice(0, 120);
  let message = String(input.message || "").trim();
  const link = String(input.link || "").trim();
  if (link && !message.includes(link)) message = `${message}\n\n${link}`.trim();
  if (!message) throw new Error("Digite a mensagem do disparo");
  if (message.length > 4000) throw new Error("A mensagem deve ter no máximo 4.000 caracteres");
  const groupIds = [...new Set((Array.isArray(input.groupIds) ? input.groupIds : []).map(String))];
  if (!groupIds.length) throw new Error("Selecione ao menos um grupo");
  const { data: groups, error: groupError } = await getSupabase()
    .from("whatsapp_groups")
    .select("id,jid,name,instance_id")
    .eq("user_id", userId)
    .eq("instance_id", row.id)
    .in("id", groupIds);
  if (groupError) throw new Error(groupError.message);
  if (!groups || groups.length !== groupIds.length) throw new Error("Um ou mais grupos não pertencem à sua conta");
  const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : new Date();
  if (Number.isNaN(scheduledAt.getTime())) throw new Error("Data de agendamento inválida");
  const campaignId = crypto.randomUUID();
  const now = new Date().toISOString();
  const { error: campaignError } = await getSupabase().from("whatsapp_campaigns").insert({
    id: campaignId,
    user_id: userId,
    instance_id: row.id,
    title,
    message,
    status: "queued",
    scheduled_at: scheduledAt.toISOString(),
    total_targets: groups.length,
    created_at: now,
    updated_at: now,
  });
  if (campaignError) throw new Error(campaignError.message);
  const interval = Math.max(5_000, Number(process.env.WHATSAPP_SEND_INTERVAL_MS || DEFAULT_SEND_INTERVAL_MS));
  const targets = groups.map((group) => ({
    id: crypto.randomUUID(),
    campaign_id: campaignId,
    user_id: userId,
    group_id: group.id,
    group_jid: group.jid,
    group_name: group.name,
  }));
  const jobs = targets.map((target, index) => ({
    id: crypto.randomUUID(),
    campaign_id: campaignId,
    target_id: target.id,
    user_id: userId,
    instance_id: row.id,
    status: "pending",
    attempt_count: 0,
    next_attempt_at: new Date(scheduledAt.getTime() + index * interval).toISOString(),
  }));
  const { error: targetError } = await getSupabase().from("whatsapp_campaign_targets").insert(targets);
  if (targetError) throw new Error(targetError.message);
  const { error: jobError } = await getSupabase().from("whatsapp_send_jobs").insert(jobs);
  if (jobError) throw new Error(jobError.message);
  return { campaignId, status: "queued", totalTargets: groups.length };
}

async function listCampaigns(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_campaigns")
    .select("id,title,message,status,scheduled_at,total_targets,sent_count,failed_count,created_at,completed_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(30);
  if (error) throw new Error(error.message);
  return data || [];
}

async function refreshCampaign(campaignId) {
  const supabase = getSupabase();
  const [{ count: sent }, { count: failed }, { count: pending }] = await Promise.all([
    supabase.from("whatsapp_send_jobs").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).eq("status", "sent"),
    supabase.from("whatsapp_send_jobs").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).eq("status", "failed"),
    supabase.from("whatsapp_send_jobs").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).in("status", ["pending", "processing"]),
  ]);
  const done = Number(pending || 0) === 0;
  const status = done ? (Number(failed || 0) ? (Number(sent || 0) ? "partial" : "failed") : "completed") : "running";
  await supabase.from("whatsapp_campaigns").update({
    status,
    sent_count: Number(sent || 0),
    failed_count: Number(failed || 0),
    completed_at: done ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  }).eq("id", campaignId);
}

let workerBusy = false;
let workerTimer = null;

async function processNextJob() {
  if (workerBusy || !process.env.WUZAPI_BASE_URL) return;
  workerBusy = true;
  let activeJob = null;
  try {
    const supabase = getSupabase();
    const { data: job, error } = await supabase
      .from("whatsapp_send_jobs")
      .select("*")
      .eq("status", "pending")
      .lte("next_attempt_at", new Date().toISOString())
      .order("next_attempt_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error || !job) return;
    const { data: claimed } = await supabase.from("whatsapp_send_jobs").update({
      status: "processing",
      attempt_count: Number(job.attempt_count || 0) + 1,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id).eq("status", "pending").select("id").maybeSingle();
    if (!claimed) return;
    activeJob = { ...job, attempt_count: Number(job.attempt_count || 0) + 1 };
    const [{ data: instance }, { data: campaign }, { data: target }] = await Promise.all([
      supabase.from("whatsapp_instances").select("*").eq("id", job.instance_id).single(),
      supabase.from("whatsapp_campaigns").select("message").eq("id", job.campaign_id).single(),
      supabase.from("whatsapp_campaign_targets").select("group_jid").eq("id", job.target_id).single(),
    ]);
    if (!instance || !campaign || !target) throw new Error("Dados do disparo incompletos");
    if (instance.status !== "connected") {
      // O status salvo pode estar velho: confirma no WuzAPI antes de falhar o envio.
      const live = await refreshInstanceStatus(instance).catch(() => instance);
      if (live.status !== "connected") {
        const err = new Error(live.status === "logged_out" ? LOGGED_OUT_MESSAGE : "WhatsApp desconectado");
        err.code = live.status === "logged_out" ? "WHATSAPP_LOGGED_OUT" : "WHATSAPP_DISCONNECTED";
        throw err;
      }
    }
    const result = await wuzapiRequest("/chat/send/text", {
      method: "POST",
      token: decryptToken(instance.token_encrypted),
      body: { Phone: target.group_jid, Body: campaign.message },
    });
    const messageId = result?.data?.Id || result?.data?.id || result?.Id || null;
    await supabase.from("whatsapp_send_jobs").update({
      status: "sent",
      message_id: messageId,
      sent_at: new Date().toISOString(),
      last_error: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id);
    await refreshCampaign(job.campaign_id);
  } catch (err) {
    console.warn("[whatsapp worker]", err.message || err);
    try {
      const supabase = getSupabase();
      if (activeJob) {
        // Sem sessão não adianta tentar de novo: só um novo QR resolve.
        const retry = err.code !== "WHATSAPP_LOGGED_OUT" && Number(activeJob.attempt_count || 0) < MAX_ATTEMPTS;
        await supabase.from("whatsapp_send_jobs").update({
          status: retry ? "pending" : "failed",
          last_error: String(err.message || err).slice(0, 1000),
          next_attempt_at: retry ? new Date(Date.now() + 60_000 * Number(activeJob.attempt_count || 1)).toISOString() : new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("id", activeJob.id).eq("status", "processing");
        await refreshCampaign(activeJob.campaign_id);
      }
    } catch (updateErr) {
      console.warn("[whatsapp worker update]", updateErr.message || updateErr);
    }
  } finally {
    workerBusy = false;
  }
}

function startWhatsAppWorker() {
  if (workerTimer || !process.env.WUZAPI_BASE_URL || process.env.VERCEL) return;
  const recoverBefore = new Date(Date.now() - 10 * 60_000).toISOString();
  getSupabase().from("whatsapp_send_jobs").update({
    status: "pending",
    last_error: "Job retomado após reinício do serviço",
    next_attempt_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("status", "processing").lt("updated_at", recoverBefore).then(() => {}).catch(() => {});
  workerTimer = setInterval(() => processNextJob().catch(() => {}), WORKER_TICK_MS);
  workerTimer.unref?.();
  console.log("[whatsapp] worker de disparos iniciado");
}

function verifyWebhookSignature(rawBody, signature) {
  const key = String(process.env.WUZAPI_WEBHOOK_HMAC_KEY || "").trim();
  if (!key) return false;
  const received = String(signature || "").replace(/^sha256=/i, "").trim();
  const expected = crypto.createHmac("sha256", key).update(rawBody).digest("hex");
  if (!received || received.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

// Traduz eventos de conexão do WuzAPI/whatsmeow para o status da instância.
function connectionUpdate(eventType, payload = {}) {
  const now = new Date().toISOString();
  switch (eventType) {
    case "Connected":
    case "PairSuccess":
    case "KeepAliveRestored": {
      const jid = String(payload.event?.ID || payload.event?.JID || payload.jid || "");
      const updates = { status: "connected", last_error: null, last_connected_at: now };
      if (jid.includes("@")) {
        updates.jid = jid;
        updates.phone = jid.split("@")[0].split(":")[0].replace(/\D/g, "");
      }
      return updates;
    }
    case "LoggedOut":
      return { status: "logged_out", last_error: LOGGED_OUT_MESSAGE };
    case "TemporaryBan":
      return { status: "error", last_error: "O WhatsApp aplicou um bloqueio temporário neste número. Pause os disparos e tente mais tarde." };
    case "StreamReplaced":
      return { status: "disconnected", last_error: "Esta sessão foi aberta em outro lugar. Reconecte pelo SaaS." };
    case "ConnectFailure":
      return { status: "disconnected", last_error: "Falha ao conectar ao WhatsApp. O servidor tentará reconectar." };
    case "Disconnected":
    case "KeepAliveTimeout":
      return { status: "disconnected", last_error: "Conexão com o WhatsApp caiu. O servidor tentará reconectar sozinho." };
    default:
      return null;
  }
}

async function applyConnectionEvent(instanceId, eventType, payload) {
  const updates = connectionUpdate(eventType, payload);
  if (!updates) return;
  const now = new Date().toISOString();
  await getSupabase().from("whatsapp_instances").update({
    ...updates,
    last_event_at: now,
    updated_at: now,
  }).eq("id", instanceId);
}

async function handleWebhook(rawBody, headers = {}) {
  if (!verifyWebhookSignature(rawBody, headers["x-hmac-signature"])) {
    const err = new Error("Assinatura do webhook inválida");
    err.code = "INVALID_SIGNATURE";
    throw err;
  }
  const payload = JSON.parse(rawBody.toString("utf8") || "{}");
  const token = String(payload.token || payload.Token || "");
  const hash = token ? tokenHash(token) : "";
  let instance = null;
  if (hash) {
    const result = await getSupabase().from("whatsapp_instances").select("id,user_id").eq("token_hash", hash).maybeSingle();
    instance = result.data || null;
  }
  const eventType = String(payload.type || payload.event?.Type || payload.event?.type || "unknown").slice(0, 120);
  await getSupabase().from("whatsapp_webhook_events").insert({
    id: crypto.randomUUID(),
    user_id: instance?.user_id || null,
    instance_id: instance?.id || null,
    event_type: eventType,
    payload,
    received_at: new Date().toISOString(),
  });
  if (instance) await applyConnectionEvent(instance.id, eventType, payload).catch((err) => {
    console.warn("[whatsapp webhook status]", err.message || err);
  });
  return { accepted: true };
}

module.exports = {
  connectInstance,
  getInstanceStatus,
  getQrCode,
  disconnectInstance,
  syncGroups,
  listGroups,
  createCampaign,
  listCampaigns,
  startWhatsAppWorker,
  handleWebhook,
  _test: { connectionUpdate },
};
