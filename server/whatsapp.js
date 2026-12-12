"use strict";

const crypto = require("crypto");
const { getSupabase } = require("./supabase");
const { logWhatsAppError } = require("./whatsappErrorLog");
const { requireUserId } = require("./auth");
const { fetchWithTimeout } = require("./httpUtil");

const DEFAULT_SEND_INTERVAL_MS = 30_000;
const MIN_SEND_INTERVAL_MS = 30_000;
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
    const err = new Error("Serviço do WhatsApp não configurado no servidor");
    err.code = "WUZAPI_NOT_CONFIGURED";
    throw err;
  }
  return value;
}

function adminToken() {
  const value = String(process.env.WUZAPI_ADMIN_TOKEN || "").trim();
  if (!value) {
    const err = new Error("Serviço do WhatsApp não configurado no servidor");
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
    console.warn("[whatsapp serviço]", err?.message || err);
    const wrapped = new Error(err?.name === "AbortError" ? "O serviço do WhatsApp não respondeu a tempo" : "Serviço do WhatsApp indisponível no momento");
    wrapped.code = "WUZAPI_UNAVAILABLE";
    throw wrapped;
  }
  const raw = await response.text();
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : {}; } catch (_) { parsed = { raw }; }
  if (!response.ok || parsed?.success === false) {
    const err = new Error(parsed?.error || parsed?.message || `Serviço do WhatsApp respondeu com erro (${response.status})`);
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
    // Só pede QR "com alerta" quando o WhatsApp deslogou sozinho (não quando o afiliado desconectou).
    needsQr: row.status === "logged_out" && Boolean(row.last_error),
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
  if (remoteId == null) throw new Error("O serviço do WhatsApp não criou a conexão. Tente de novo.");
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "already connected" não é erro: o cliente já está de pé no WuzAPI (aguardando QR ou logado).
function isAlreadyConnected(err) {
  return /already connected/i.test(String(err?.message || ""));
}

async function startSession(token) {
  try {
    await wuzapiRequest("/session/connect", {
      method: "POST",
      token,
      body: { Subscribe: SUBSCRIBED_EVENTS, Immediate: true },
    });
  } catch (err) {
    if (!isAlreadyConnected(err)) throw err;
  }
}

async function connectInstance() {
  const userId = requireUserId();
  const row = await ensureInstance(userId);
  const token = decryptToken(row.token_encrypted);
  try {
    await startSession(token);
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
    void logWhatsAppError({ userId, error: err, source: "whatsapp.instance.status", context: { phase: "refresh_status" }, severity: "warning" });
    return { configured: true, instance: publicInstance({ ...row, last_error: err.message }), warning: err.message };
  }
}

async function getQrCode() {
  const userId = requireUserId();
  const row = await ensureInstance(userId);
  const token = decryptToken(row.token_encrypted);
  // O WuzAPI leva alguns segundos para gerar o QR depois do /session/connect e responde
  // vazio até lá. Espera aqui (até ~12s) em vez de jogar o erro para o afiliado.
  let restarted = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    let result;
    try {
      result = await wuzapiRequest("/session/qr", { token });
    } catch (err) {
      const msg = String(err?.message || "");
      if (/already logged in/i.test(msg)) return { qrCode: null, loggedIn: true };
      // Sem cliente ativo (ex.: depois de desconectar): sobe a sessão de novo e tenta outra vez.
      if (!restarted && /not connected|no session/i.test(msg)) {
        restarted = true;
        await startSession(token);
        await sleep(1000);
        continue;
      }
      throw err;
    }
    const qrCode = result?.data?.QRCode || result?.data?.qrcode || result?.QRCode || result?.qrcode;
    if (qrCode) return { qrCode };
    await sleep(1000);
  }
  throw new Error("O WhatsApp ainda não gerou o QR Code. Clique em Atualizar QR em alguns segundos.");
}

// Desloga de verdade o número salvo no WuzAPI. Se a sessão já tinha caído, o logout falha
// ("could not perform logout") e o login continua salvo: no próximo Conectar o WuzAPI
// religaria o número antigo sozinho e o afiliado não conseguiria ler o QR de outro número.
// Por isso sobe a sessão, espera ela logar e só então desloga.
async function logoutSession(token) {
  const logout = () => wuzapiRequest("/session/logout", { method: "POST", token });
  try {
    await logout();
    return;
  } catch (err) {
    if (err.code === "WUZAPI_UNAVAILABLE" || err.code === "WUZAPI_AUTH_ERROR") throw err;
  }
  await startSession(token).catch(() => {});
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(800);
    const remote = await wuzapiRequest("/session/status", { token }).catch(() => null);
    const fields = statusFields(remote);
    if (fields.connected && fields.loggedIn) {
      await logout().catch(() => {});
      return;
    }
    // Conectado mas sem login depois de alguns segundos: não havia sessão salva.
    if (fields.connected && attempt >= 3) break;
  }
  await wuzapiRequest("/session/disconnect", { method: "POST", token }).catch(() => {});
}

async function disconnectInstance() {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row) return { instance: null };
  await logoutSession(decryptToken(row.token_encrypted));
  // logged_out: a próxima conexão precisa de QR novo (o número anterior foi deslogado).
  const updates = { status: "logged_out", jid: null, phone: null, last_error: null, updated_at: new Date().toISOString() };
  await getSupabase().from("whatsapp_instances").update(updates).eq("id", row.id).eq("user_id", userId);
  return { instance: publicInstance({ ...row, ...updates }) };
}

// Apaga a conexão por completo: a conta no serviço do WhatsApp (sessão, número e histórico),
// o cadastro da instância e tudo que o usuário tem nas tabelas do WhatsApp.
const WA_USER_TABLES = ["whatsapp_send_jobs", "whatsapp_campaigns", "whatsapp_groups", "whatsapp_webhook_events", "whatsapp_templates", "whatsapp_automations"];
async function resetInstance() {
  const userId = requireUserId();
  const supabase = getSupabase();
  const row = await getInstanceRow(userId);
  if (row) {
    let token = "";
    try { token = decryptToken(row.token_encrypted); } catch (_) { /* token de outra chave: segue para apagar a conta */ }
    if (token) await logoutSession(token).catch(() => {});
    try {
      await wuzapiRequest(`/admin/users/${encodeURIComponent(row.wuzapi_user_id)}/full`, { method: "DELETE", admin: true });
    } catch (err) {
      // Já não existe lá: segue. Qualquer outro erro para tudo, para não apagar o cadastro e perder a referência.
      const gone = err.status === 404 || /not found|no user|não encontrad/i.test(String(err.message || ""));
      if (!gone) {
        const wrapped = new Error("Não foi possível apagar a conta no serviço do WhatsApp. Nada foi apagado; tente de novo.");
        wrapped.code = err.code || "WUZAPI_ERROR";
        throw wrapped;
      }
    }
  }
  for (const table of WA_USER_TABLES) {
    const { error } = await supabase.from(table).delete().eq("user_id", userId);
    if (error) throw new Error(error.message);
  }
  if (row) {
    const { error: evErr } = await supabase.from("whatsapp_webhook_events").delete().eq("instance_id", row.id);
    if (evErr) throw new Error(evErr.message);
    const { error } = await supabase.from("whatsapp_instances").delete().eq("id", row.id).eq("user_id", userId);
    if (error) throw new Error(error.message);
  }
  return { instance: null, reset: true };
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
    description: String(group.Topic || group.topic || "").slice(0, 2000),
    group_created_at: validDate(group.GroupCreated || group.groupCreated),
    active: true,
    synced_at: now,
    metadata: group,
    updated_at: now,
  })).filter((group) => group.jid.endsWith("@g.us"));
  if (rows.length) {
    const { error } = await getSupabase().from("whatsapp_groups").upsert(rows, { onConflict: "instance_id,jid" });
    if (error) throw new Error(error.message);
    // Grupos que não voltaram na lista: o número saiu ou foi removido.
    const quoted = rows.map((r) => `"${r.jid.replace(/"/g, "")}"`).join(",");
    await getSupabase().from("whatsapp_groups")
      .update({ active: false, updated_at: now })
      .eq("instance_id", row.id)
      .not("jid", "in", `(${quoted})`);
  }
  return { groups: await listGroups(userId), count: rows.length };
}

function validDate(value) {
  if (!value) return null;
  const d = new Date(value);
  // whatsmeow manda "0001-01-01T00:00:00Z" quando não sabe a data.
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 ? null : d.toISOString();
}

async function listGroups(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_groups")
    .select("id,instance_id,jid,name,participants_count,is_admin,active,archived,description,group_created_at,last_message_at,synced_at")
    .eq("user_id", userId)
    .order("name", { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

const MEDIA_TYPES = new Set(["text", "image", "video", "audio", "document"]);
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

function cleanMedia(input = {}) {
  const mediaType = MEDIA_TYPES.has(String(input.mediaType)) ? String(input.mediaType) : "text";
  if (mediaType === "text") return { media_type: "text", media_url: null, media_name: null };
  const url = String(input.mediaData || input.mediaUrl || "").trim();
  if (!url) throw new Error("Envie o arquivo de mídia ou escolha um produto com imagem");
  if (url.startsWith("data:")) {
    if (!/^data:[\w.+-]+\/[\w.+-]+;base64,/.test(url)) throw new Error("Arquivo de mídia inválido");
    if (url.length * 0.75 > MAX_MEDIA_BYTES) throw new Error("A mídia deve ter no máximo 16 MB");
  } else if (!/^https:\/\//i.test(url)) {
    throw new Error("Link da mídia inválido");
  }
  return { media_type: mediaType, media_url: url, media_name: String(input.mediaName || "").slice(0, 200) || null };
}

function cleanProduct(product) {
  if (!product || typeof product !== "object") return null;
  return {
    itemId: String(product.itemId || ""),
    nome: String(product.nome || "").slice(0, 300),
    preco: Number(product.preco || 0),
    precoOriginal: Number(product.precoOriginal || 0),
    desconto_pct: Number(product.desconto_pct || 0),
    imagem: String(product.imagem || "").slice(0, 1000),
    loja: String(product.loja || "").slice(0, 200),
  };
}

async function createCampaign(input = {}) {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  const isDraft = Boolean(input.draft);
  if (!isDraft && (!row || row.status !== "connected")) throw new Error("Conecte o WhatsApp antes de criar o disparo");
  if (!row) throw new Error("Conecte o WhatsApp antes de salvar campanhas");
  const title = String(input.title || "Disparo WhatsApp").trim().slice(0, 120);
  let message = String(input.message || "").trim();
  const link = String(input.link || "").trim();
  if (link && !message.includes(link)) message = `${message}\n\n${link}`.trim();
  const media = isDraft && !input.mediaData && !input.mediaUrl ? { media_type: String(input.mediaType || "text"), media_url: null, media_name: null } : cleanMedia(input);
  if (!MEDIA_TYPES.has(media.media_type)) media.media_type = "text";
  if (!message && !isDraft && media.media_type === "text") throw new Error("Digite a mensagem do disparo");
  if (message.length > 4000) throw new Error("A mensagem deve ter no máximo 4.000 caracteres");
  const groupIds = [...new Set((Array.isArray(input.groupIds) ? input.groupIds : []).map(String))];
  const draftId = input.draftId ? String(input.draftId) : null;
  const extra = { ...media, link: link || null, product: cleanProduct(input.product) };
  if (isDraft) {
    const now = new Date().toISOString();
    const scheduled = input.scheduledAt ? new Date(input.scheduledAt) : new Date();
    const record = {
      user_id: userId,
      instance_id: row.id,
      title,
      message,
      status: "draft",
      scheduled_at: Number.isNaN(scheduled.getTime()) ? now : scheduled.toISOString(),
      total_targets: groupIds.length,
      draft_group_ids: groupIds,
      ...extra,
      updated_at: now,
    };
    if (draftId) {
      const { error } = await getSupabase().from("whatsapp_campaigns").update(record).eq("id", draftId).eq("user_id", userId).eq("status", "draft");
      if (error) throw new Error(error.message);
      return { campaignId: draftId, status: "draft", totalTargets: groupIds.length };
    }
    const id = crypto.randomUUID();
    const { error } = await getSupabase().from("whatsapp_campaigns").insert({ id, ...record, created_at: now });
    if (error) throw new Error(error.message);
    return { campaignId: id, status: "draft", totalTargets: groupIds.length };
  }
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
    ...extra,
    created_at: now,
    updated_at: now,
  });
  if (campaignError) throw new Error(campaignError.message);
  const interval = Math.max(MIN_SEND_INTERVAL_MS, Number(process.env.WHATSAPP_SEND_INTERVAL_MS || DEFAULT_SEND_INTERVAL_MS));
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
  if (draftId) {
    await getSupabase().from("whatsapp_campaigns").delete().eq("id", draftId).eq("user_id", userId).eq("status", "draft");
  }
  return { campaignId, status: "queued", totalTargets: groups.length };
}

async function getCampaign(campaignId, userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_campaigns")
    .select("*")
    .eq("id", String(campaignId))
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Campanha não encontrada");
  const { data: targets } = await getSupabase()
    .from("whatsapp_campaign_targets")
    .select("group_id,group_name")
    .eq("campaign_id", data.id);
  return { campaign: { ...data, targets: targets || [] } };
}

async function cancelCampaign(campaignId, userId = requireUserId()) {
  const id = String(campaignId);
  const { data } = await getSupabase().from("whatsapp_campaigns").select("id,status").eq("id", id).eq("user_id", userId).maybeSingle();
  if (!data) throw new Error("Campanha não encontrada");
  if (!["queued", "running"].includes(data.status)) throw new Error("Só é possível cancelar campanhas agendadas ou em envio");
  const now = new Date().toISOString();
  await getSupabase().from("whatsapp_send_jobs").update({ status: "cancelled", updated_at: now })
    .eq("campaign_id", id).eq("user_id", userId).eq("status", "pending");
  await getSupabase().from("whatsapp_campaigns").update({ status: "cancelled", completed_at: now, updated_at: now })
    .eq("id", id).eq("user_id", userId);
  return { cancelled: true };
}

async function deleteCampaign(campaignId, userId = requireUserId()) {
  const id = String(campaignId);
  const { data } = await getSupabase().from("whatsapp_campaigns").select("id,status").eq("id", id).eq("user_id", userId).maybeSingle();
  if (!data) throw new Error("Campanha não encontrada");
  if (data.status === "running") throw new Error("Cancele a campanha antes de excluir");
  if (data.status === "queued") await cancelCampaign(id, userId);
  const { error } = await getSupabase().from("whatsapp_campaigns").delete().eq("id", id).eq("user_id", userId);
  if (error) throw new Error(error.message);
  return { deleted: true };
}

// ---------- Gestão de grupos (ações reais no WhatsApp via WuzAPI) ----------
async function groupContext(groupId, userId = requireUserId()) {
  const row = await getInstanceRow(userId);
  if (!row || row.status !== "connected") throw new Error("Conecte o WhatsApp primeiro");
  const { data: group, error } = await getSupabase()
    .from("whatsapp_groups")
    .select("*")
    .eq("id", String(groupId))
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!group) throw new Error("Grupo não encontrado");
  return { row, group, token: decryptToken(row.token_encrypted) };
}

async function updateGroupRow(id, updates) {
  const { error } = await getSupabase().from("whatsapp_groups")
    .update({ ...updates, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error(error.message);
}

async function renameGroup(groupId, name) {
  const value = String(name || "").trim().slice(0, 100);
  if (!value) throw new Error("Informe o novo nome do grupo");
  const { group, token } = await groupContext(groupId);
  if (!group.is_admin) throw new Error("Só administradores podem alterar o nome do grupo");
  await wuzapiRequest("/group/name", { method: "POST", token, body: { GroupJID: group.jid, Name: value } });
  await updateGroupRow(group.id, { name: value });
  return { groups: await listGroups() };
}

async function setGroupDescription(groupId, description) {
  const value = String(description || "").trim().slice(0, 2000);
  const { group, token } = await groupContext(groupId);
  if (!group.is_admin) throw new Error("Só administradores podem alterar a descrição do grupo");
  await wuzapiRequest("/group/topic", { method: "POST", token, body: { GroupJID: group.jid, Topic: value } });
  await updateGroupRow(group.id, { description: value });
  return { groups: await listGroups() };
}

async function groupInviteLink(groupId) {
  const { group, token } = await groupContext(groupId);
  if (!group.is_admin) throw new Error("Só administradores podem gerar o link de convite");
  const result = await wuzapiRequest(`/group/invitelink?GroupJID=${encodeURIComponent(group.jid)}`, { token });
  const link = result?.data?.InviteLink || result?.data?.inviteLink || result?.InviteLink || "";
  if (!link) throw new Error("O WhatsApp não retornou o link de convite");
  return { link };
}

async function leaveGroup(groupId) {
  const { group, token } = await groupContext(groupId);
  await wuzapiRequest("/group/leave", { method: "POST", token, body: { GroupJID: group.jid } });
  await updateGroupRow(group.id, { active: false });
  return { groups: await listGroups() };
}

async function archiveGroup(groupId, archived = true) {
  const userId = requireUserId();
  const { data } = await getSupabase().from("whatsapp_groups").select("id").eq("id", String(groupId)).eq("user_id", userId).maybeSingle();
  if (!data) throw new Error("Grupo não encontrado");
  await updateGroupRow(data.id, { archived: Boolean(archived) });
  return { groups: await listGroups(userId) };
}

async function createGroup(input = {}) {
  const userId = requireUserId();
  const row = await getInstanceRow(userId);
  if (!row || row.status !== "connected") throw new Error("Conecte o WhatsApp primeiro");
  const name = String(input.name || "").trim().slice(0, 100);
  if (!name) throw new Error("Informe o nome do grupo");
  const participants = [...new Set(String(input.participants || "")
    .split(/[\s,;]+/)
    .map((p) => p.replace(/\D/g, ""))
    .filter((p) => p.length >= 10))];
  if (!participants.length) throw new Error("Informe ao menos um número de participante (com DDI e DDD)");
  await wuzapiRequest("/group/create", { method: "POST", token: decryptToken(row.token_encrypted), body: { Name: name, Participants: participants } });
  return syncGroups();
}

// ---------- Conversas (só individuais) ----------
// Lidas dos eventos "Message" que o webhook já guarda. Grupos ficam de fora.
function isDirectChat(chat) {
  return /^[^@\s]+@(s\.whatsapp\.net|lid)$/.test(String(chat || ""));
}

function messageText(msg = {}) {
  return String(
    msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption
    || msg.videoMessage?.caption || msg.documentMessage?.caption || "",
  ).trim();
}

function messageLabel(msg = {}) {
  const text = messageText(msg);
  if (text) return text;
  if (msg.imageMessage) return "📷 Imagem";
  if (msg.videoMessage) return "🎥 Vídeo";
  if (msg.audioMessage) return "🎤 Áudio";
  if (msg.documentMessage) return "📄 Documento";
  if (msg.stickerMessage) return "Figurinha";
  if (msg.locationMessage) return "📍 Localização";
  if (msg.contactMessage) return "👤 Contato";
  return "Mensagem";
}

function parseMessageEvent(row) {
  const ev = row.payload?.event || {};
  const info = ev.Info || {};
  return {
    id: String(info.ID || row.id),
    chat: String(info.Chat || ""),
    fromMe: Boolean(info.IsFromMe),
    name: String(info.PushName || ""),
    text: messageLabel(ev.Message || {}),
    at: info.Timestamp || row.received_at,
    auto: Boolean(row.payload?.automation),
    alt: String((info.IsFromMe ? info.RecipientAlt : info.SenderAlt) || ""),
  };
}

const messageTime = (m) => {
  const t = new Date(m.at).getTime();
  return Number.isNaN(t) ? 0 : t;
};

// Contatos com LID (123@lid) não mostram o número no chat: ele vem no SenderAlt da mensagem.
function chatPhone(chat, alt = "") {
  const jid = String(chat || "").endsWith("@s.whatsapp.net") ? String(chat) : String(alt || "");
  if (!jid.endsWith("@s.whatsapp.net")) return "";
  return jid.split("@")[0].split(":")[0].replace(/\D/g, "");
}

async function listConversations(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_webhook_events")
    .select("id,payload,received_at")
    .eq("user_id", userId)
    .eq("event_type", "Message")
    .order("received_at", { ascending: false })
    .limit(1500);
  if (error) throw new Error(error.message);
  const chats = new Map();
  // do mais novo para o mais antigo pela hora da própria mensagem
  const messages = (data || []).map(parseMessageEvent).sort((a, b) => messageTime(b) - messageTime(a));
  for (const m of messages) {
    if (!isDirectChat(m.chat)) continue;
    let c = chats.get(m.chat);
    if (!c) {
      c = { chat: m.chat, phone: chatPhone(m.chat, m.alt), name: "", last: m.text, lastFromMe: m.fromMe, lastAt: m.at, pending: 0, answered: false };
      chats.set(m.chat, c);
    }
    if (!c.name && !m.fromMe && m.name) c.name = m.name;
    if (!c.phone && m.alt) c.phone = chatPhone(m.chat, m.alt);
    // Mensagens do contato depois da última resposta = aguardando atendimento.
    if (m.fromMe) c.answered = true;
    else if (!c.answered) c.pending += 1;
  }
  return [...chats.values()].slice(0, 150).map(({ answered, ...c }) => c);
}

async function getConversation(chat, userId = requireUserId()) {
  chat = String(chat || "");
  if (!isDirectChat(chat)) throw new Error("Conversa inválida: só conversas individuais");
  const { data, error } = await getSupabase()
    .from("whatsapp_webhook_events")
    .select("id,payload,received_at")
    .eq("user_id", userId)
    .eq("event_type", "Message")
    .eq("payload->event->Info->>Chat", chat)
    .order("received_at", { ascending: false })
    .limit(200);
  if (error) throw new Error(error.message);
  const seen = new Set();
  const messages = (data || []).map(parseMessageEvent)
    .filter((m) => (seen.has(m.id) ? false : seen.add(m.id)))
    .sort((a, b) => messageTime(a) - messageTime(b));
  return { chat, phone: chatPhone(chat, messages.find((m) => m.alt)?.alt || ""), name: messages.find((m) => !m.fromMe && m.name)?.name || "", messages };
}

// Guarda a mensagem que o Shopylitcs mandou como um evento "Message", para ela aparecer na conversa.
async function recordOutgoingMessage(instance, chat, text, extra = {}) {
  const id = String(extra.messageId || `sl-${crypto.randomUUID()}`);
  await getSupabase().from("whatsapp_webhook_events").insert({
    id: crypto.randomUUID(),
    user_id: instance.user_id,
    instance_id: instance.id,
    event_type: "Message",
    payload: {
      source: "shopylitcs",
      automation: extra.automation || null,
      event: { Info: { ID: id, Chat: chat, IsFromMe: true, Timestamp: new Date().toISOString() }, Message: { conversation: text } },
    },
    received_at: new Date().toISOString(),
  });
}

async function sendDirectText(instance, chat, text) {
  const result = await wuzapiRequest("/chat/send/text", {
    method: "POST",
    token: decryptToken(instance.token_encrypted),
    body: { Phone: chat, Body: text },
  });
  return String(result?.data?.Id || result?.data?.id || "");
}

async function sendConversationMessage(input = {}) {
  const userId = requireUserId();
  const chat = String(input.chat || "");
  const text = String(input.message || "").trim().slice(0, 4000);
  if (!isDirectChat(chat)) throw new Error("Conversa inválida: só conversas individuais");
  if (!text) throw new Error("Escreva a mensagem");
  const row = await getInstanceRow(userId);
  if (!row || row.status !== "connected") throw new Error("Conecte o WhatsApp primeiro");
  const messageId = await sendDirectText(row, chat, text);
  await recordOutgoingMessage(row, chat, text, { messageId });
  return getConversation(chat, userId);
}

// ---------- Automações: respostas automáticas ----------
const AUTOMATION_MATCH = new Set(["contains", "exact", "any"]);

function normalizeText(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function automationKeywords(value) {
  return String(value || "").split(/[,;\n]/).map(normalizeText).filter(Boolean);
}

async function listAutomations(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_automations")
    .select("id,name,match_type,keywords,reply,active,cooldown_hours,hits,last_hit_at,created_at,updated_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

async function saveAutomation(input = {}) {
  const userId = requireUserId();
  const record = {
    name: String(input.name || "").trim().slice(0, 120),
    match_type: AUTOMATION_MATCH.has(String(input.matchType)) ? String(input.matchType) : "contains",
    keywords: String(input.keywords || "").trim().slice(0, 1000),
    reply: String(input.reply || "").trim().slice(0, 4000),
    active: input.active !== false,
    cooldown_hours: Math.min(168, Math.max(1, Math.round(Number(input.cooldownHours) || 24))),
    updated_at: new Date().toISOString(),
  };
  // Só alternar ativo/pausado não precisa mandar o resto.
  if (input.id && input.onlyActive) {
    const { error } = await getSupabase().from("whatsapp_automations")
      .update({ active: record.active, updated_at: record.updated_at }).eq("id", String(input.id)).eq("user_id", userId);
    if (error) throw new Error(error.message);
    return { automations: await listAutomations(userId) };
  }
  if (!record.name) throw new Error("Dê um nome para a automação");
  if (!record.reply) throw new Error("Escreva a resposta automática");
  if (record.match_type !== "any" && !automationKeywords(record.keywords).length) throw new Error("Informe ao menos uma palavra-chave");
  if (input.id) {
    const { error } = await getSupabase().from("whatsapp_automations").update(record).eq("id", String(input.id)).eq("user_id", userId);
    if (error) throw new Error(error.message);
  } else {
    const { error } = await getSupabase().from("whatsapp_automations").insert({ id: crypto.randomUUID(), user_id: userId, ...record, created_at: record.updated_at });
    if (error) throw new Error(error.message);
  }
  return { automations: await listAutomations(userId) };
}

async function deleteAutomation(id) {
  const userId = requireUserId();
  const { error } = await getSupabase().from("whatsapp_automations").delete().eq("id", String(id)).eq("user_id", userId);
  if (error) throw new Error(error.message);
  return { automations: await listAutomations(userId) };
}

function automationMatches(rule, text) {
  if (rule.match_type === "any") return true;
  const words = automationKeywords(rule.keywords);
  if (rule.match_type === "exact") return words.includes(text);
  return words.some((w) => text.includes(w));
}

// Chamado pelo webhook a cada mensagem recebida. Responde no máximo uma regra por mensagem,
// nunca em grupos nem nas mensagens enviadas por você, e respeita o intervalo por contato.
async function runAutomations(instance, payload) {
  const ev = payload?.event || {};
  const info = ev.Info || {};
  const chat = String(info.Chat || "");
  if (!isDirectChat(chat) || info.IsFromMe) return;
  const supabase = getSupabase();
  const { data: rules } = await supabase.from("whatsapp_automations")
    .select("id,match_type,keywords,reply,cooldown_hours,hits")
    .eq("user_id", instance.user_id).eq("active", true)
    .order("created_at", { ascending: true });
  if (!rules?.length) return;
  const text = normalizeText(messageText(ev.Message || {}));
  // Palavras-chave primeiro; "qualquer mensagem" fica como resposta padrão.
  const ordered = [...rules.filter((r) => r.match_type !== "any"), ...rules.filter((r) => r.match_type === "any")];
  const rule = ordered.find((r) => (r.match_type === "any" || text) && automationMatches(r, text));
  if (!rule) return;
  const { data: hit } = await supabase.from("whatsapp_automation_hits")
    .select("last_at").eq("automation_id", rule.id).eq("chat", chat).maybeSingle();
  const cooldownMs = Number(rule.cooldown_hours || 24) * 3_600_000;
  if (hit?.last_at && Date.now() - new Date(hit.last_at).getTime() < cooldownMs) return;
  const { data: row } = await supabase.from("whatsapp_instances").select("*").eq("id", instance.id).maybeSingle();
  if (!row || row.status !== "connected") return;
  const now = new Date().toISOString();
  // Marca antes de enviar: dois eventos iguais chegando juntos não geram resposta dupla.
  await supabase.from("whatsapp_automation_hits").upsert({ automation_id: rule.id, chat, last_at: now }, { onConflict: "automation_id,chat" });
  let messageId;
  try {
    messageId = await sendDirectText(row, chat, rule.reply);
  } catch (err) {
    // Não enviou: devolve o intervalo, para a próxima mensagem do contato ainda ter resposta.
    if (hit?.last_at) await supabase.from("whatsapp_automation_hits").update({ last_at: hit.last_at }).eq("automation_id", rule.id).eq("chat", chat);
    else await supabase.from("whatsapp_automation_hits").delete().eq("automation_id", rule.id).eq("chat", chat);
    throw err;
  }
  await recordOutgoingMessage(row, chat, rule.reply, { messageId, automation: rule.id });
  await supabase.from("whatsapp_automations").update({ hits: Number(rule.hits || 0) + 1, last_hit_at: now }).eq("id", rule.id);
}

// ---------- Modelos de mensagem ----------
async function listTemplates(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_templates")
    .select("id,name,message,link,media_type,created_at,updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false });
  if (error) throw new Error(error.message);
  return data || [];
}

async function saveTemplate(input = {}) {
  const userId = requireUserId();
  const name = String(input.name || "").trim().slice(0, 120);
  const message = String(input.message || "").trim().slice(0, 4000);
  if (!name) throw new Error("Informe o nome do modelo");
  if (!message) throw new Error("Escreva a mensagem do modelo");
  const now = new Date().toISOString();
  const record = {
    name,
    message,
    link: String(input.link || "").trim() || null,
    media_type: MEDIA_TYPES.has(String(input.mediaType)) ? String(input.mediaType) : "text",
    updated_at: now,
  };
  if (input.id) {
    const { error } = await getSupabase().from("whatsapp_templates").update(record).eq("id", String(input.id)).eq("user_id", userId);
    if (error) throw new Error(error.message);
  } else {
    const { error } = await getSupabase().from("whatsapp_templates").insert({ id: crypto.randomUUID(), user_id: userId, ...record, created_at: now });
    if (error) throw new Error(error.message);
  }
  return { templates: await listTemplates(userId) };
}

async function deleteTemplate(id) {
  const userId = requireUserId();
  const { error } = await getSupabase().from("whatsapp_templates").delete().eq("id", String(id)).eq("user_id", userId);
  if (error) throw new Error(error.message);
  return { templates: await listTemplates(userId) };
}

// ---------- Eventos recebidos (webhooks) ----------
function eventSummary(type, payload = {}) {
  const ev = payload.event || {};
  if (type === "ReadReceipt") {
    const ids = Array.isArray(ev.MessageIDs) ? ev.MessageIDs.length : 0;
    return `${payload.state === "Read" ? "Leitura" : "Entrega"} de ${ids} mensagem(ns)${ev.Chat ? ` em ${String(ev.Chat).split("@")[0]}` : ""}`;
  }
  if (type === "Message") {
    const chat = ev.Info?.Chat || "";
    return `Mensagem ${chat.endsWith("@g.us") ? "em grupo" : "individual"}${ev.Info?.IsFromMe ? " (enviada por você)" : ""}`;
  }
  const update = connectionUpdate(type, payload);
  return update?.last_error || (update?.status === "connected" ? "Conexão ativa" : "");
}

async function listEvents(limit = 50, userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_webhook_events")
    .select("id,event_type,payload,received_at")
    .eq("user_id", userId)
    .order("received_at", { ascending: false })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)));
  if (error) throw new Error(error.message);
  return (data || []).map((e) => ({
    id: e.id,
    type: e.event_type,
    receivedAt: e.received_at,
    summary: eventSummary(e.event_type, e.payload || {}),
  }));
}

async function listCampaigns(userId = requireUserId()) {
  const { data, error } = await getSupabase()
    .from("whatsapp_campaigns")
    .select("id,title,message,status,scheduled_at,total_targets,sent_count,failed_count,delivered_count,read_count,media_type,media_name,link,product,draft_group_ids,created_at,completed_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(300);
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

const MEDIA_FALLBACK_MIME = {
  image: "image/jpeg",
  video: "video/mp4",
  audio: "audio/ogg",
  document: "application/octet-stream",
};

// Produtos da Shopee chegam como URL: o WuzAPI só aceita base64.
async function mediaAsDataUrl(url, type) {
  if (String(url).startsWith("data:")) return url;
  const response = await fetchWithTimeout(url, {}, 30_000);
  if (!response.ok) throw new Error(`Não foi possível baixar a mídia (HTTP ${response.status})`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error("A mídia deve ter no máximo 16 MB");
  const mime = String(response.headers.get("content-type") || MEDIA_FALLBACK_MIME[type] || "application/octet-stream").split(";")[0];
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

async function sendCampaignMessage(token, phone, campaign) {
  const type = campaign.media_type || "text";
  const caption = String(campaign.message || "");
  const send = (path, body) => wuzapiRequest(path, { method: "POST", token, body: { Phone: phone, ...body } });
  if (type === "text" || !campaign.media_url) return send("/chat/send/text", { Body: caption });
  const data = await mediaAsDataUrl(campaign.media_url, type);
  if (type === "image") return send("/chat/send/image", { Image: data, Caption: caption });
  if (type === "video") return send("/chat/send/video", { Video: data, Caption: caption });
  // Áudio e documento não têm legenda no WhatsApp: a mensagem vai logo depois.
  const media = type === "audio"
    ? await send("/chat/send/audio", { Audio: data })
    : await send("/chat/send/document", { Document: data, FileName: campaign.media_name || "arquivo" });
  if (caption.trim()) return send("/chat/send/text", { Body: caption });
  return media;
}

let workerBusy = false;
let workerTimer = null;
let staleMonitorTimer = null;

async function processNextJob() {
  if (workerBusy || !process.env.WUZAPI_BASE_URL) return;
  workerBusy = true;
  let activeJob = null;
  try {
    const supabase = getSupabase();
    const { data: queue, error } = await supabase
      .from("whatsapp_send_jobs")
      .select("*")
      .eq("status", "pending")
      .lte("next_attempt_at", new Date().toISOString())
      .order("next_attempt_at", { ascending: true })
      .limit(20);
    if (error) {
      console.warn("[whatsapp worker] falha ao consultar fila:", error.message || error);
      void logWhatsAppError({ error, source: "whatsapp.queue.read", context: { phase: "read_due_jobs" } });
      return;
    }
    if (!queue?.length) return;
    // Só pega envios de instâncias cujo token este serviço consegue abrir. Outro serviço ligado ao
    // mesmo banco com outra chave (ex.: ambiente local) não pode consumir as tentativas do envio real.
    const ids = [...new Set(queue.map((j) => j.instance_id))];
    const { data: owners } = await supabase.from("whatsapp_instances").select("id,token_encrypted").in("id", ids);
    const usable = new Set((owners || []).filter((row) => {
      try { decryptToken(row.token_encrypted); return true; } catch (_) { return false; }
    }).map((row) => row.id));
    const job = queue.find((j) => usable.has(j.instance_id));
    if (!job) return;
    const interval = Math.max(MIN_SEND_INTERVAL_MS, Number(process.env.WHATSAPP_SEND_INTERVAL_MS || DEFAULT_SEND_INTERVAL_MS));
    const { data: lastSent, error: lastSentError } = await supabase.from("whatsapp_send_jobs").select("sent_at")
      .eq("instance_id", job.instance_id).eq("status", "sent").not("sent_at", "is", null)
      .order("sent_at", { ascending: false }).limit(1).maybeSingle();
    if (lastSentError) {
      console.warn("[whatsapp worker] falha ao conferir intervalo de envio:", lastSentError.message || lastSentError);
      void logWhatsAppError({ userId: job.user_id, error: lastSentError, source: "whatsapp.queue.database", context: { phase: "read_last_sent", jobId: job.id, campaignId: job.campaign_id } });
      return;
    }
    const nextAllowedAt = lastSent?.sent_at ? new Date(lastSent.sent_at).getTime() + interval : 0;
    if (Date.now() < nextAllowedAt) return;
    const { data: claimed } = await supabase.from("whatsapp_send_jobs").update({
      status: "processing",
      attempt_count: Number(job.attempt_count || 0) + 1,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id).eq("status", "pending").select("id").maybeSingle();
    if (!claimed) return;
    activeJob = { ...job, attempt_count: Number(job.attempt_count || 0) + 1 };
    const [{ data: instance }, { data: campaign }, { data: target }] = await Promise.all([
      supabase.from("whatsapp_instances").select("*").eq("id", job.instance_id).single(),
      supabase.from("whatsapp_campaigns").select("message,media_type,media_url,media_name").eq("id", job.campaign_id).single(),
      supabase.from("whatsapp_campaign_targets").select("group_jid").eq("id", job.target_id).single(),
    ]);
    if (!instance || !campaign || !target) throw new Error("Dados do disparo incompletos");
    activeJob.group_name = target.group_name || "";
    if (instance.status !== "connected") {
      // O status salvo pode estar velho: confirma no WuzAPI antes de falhar o envio.
      const live = await refreshInstanceStatus(instance).catch(() => instance);
      if (live.status !== "connected") {
        const err = new Error(live.status === "logged_out" ? LOGGED_OUT_MESSAGE : "WhatsApp desconectado");
        err.code = live.status === "logged_out" ? "WHATSAPP_LOGGED_OUT" : "WHATSAPP_DISCONNECTED";
        throw err;
      }
    }
    const result = await sendCampaignMessage(decryptToken(instance.token_encrypted), target.group_jid, campaign);
    const messageId = result?.data?.Id || result?.data?.id || result?.Id || null;
    supabase.from("whatsapp_groups").update({ last_message_at: new Date().toISOString() })
      .eq("instance_id", job.instance_id).eq("jid", target.group_jid).then(() => {}, () => {});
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
    void logWhatsAppError({
      userId: activeJob?.user_id || null,
      error: err,
      source: "whatsapp.worker.send",
      context: {
        phase: activeJob ? "send_campaign_message" : "claim_or_load_job",
        jobId: activeJob?.id,
        campaignId: activeJob?.campaign_id,
        instanceId: activeJob?.instance_id,
        groupName: activeJob?.group_name,
        attemptCount: activeJob?.attempt_count,
      },
    });
    try {
      const supabase = getSupabase();
      if (activeJob) {
        // Sem sessão não adianta tentar de novo: só um novo QR resolve.
        const retry = err.code !== "WHATSAPP_LOGGED_OUT" && Number(activeJob.attempt_count || 0) < MAX_ATTEMPTS;
        const { error: jobUpdateError } = await supabase.from("whatsapp_send_jobs").update({
          status: retry ? "pending" : "failed",
          last_error: String(err.message || err).slice(0, 1000),
          next_attempt_at: retry ? new Date(Date.now() + 60_000 * Number(activeJob.attempt_count || 1)).toISOString() : new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("id", activeJob.id).eq("status", "processing");
        if (jobUpdateError) {
          void logWhatsAppError({ userId: activeJob.user_id, error: jobUpdateError, source: "whatsapp.queue.database", context: { phase: "update_failed_send", jobId: activeJob.id, campaignId: activeJob.campaign_id, attemptCount: activeJob.attempt_count } });
        }
        await refreshCampaign(activeJob.campaign_id);
      }
    } catch (updateErr) {
      console.warn("[whatsapp worker update]", updateErr.message || updateErr);
    }
  } finally {
    workerBusy = false;
  }
}

async function monitorStaleProcessingJobs() {
  const db = getSupabase();
  const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data, error } = await db.from("whatsapp_send_jobs")
    .select("id,user_id,campaign_id,target_id,attempt_count,last_error,updated_at")
    .eq("status", "processing").lt("updated_at", cutoff).limit(200);
  if (error) {
    await logWhatsAppError({ error, source: "whatsapp.queue.database", context: { phase: "monitor_stale_jobs" } });
    return;
  }
  const targetIds = [...new Set((data || []).map((job) => job.target_id).filter(Boolean))];
  let targetsById = new Map();
  if (targetIds.length) {
    const { data: targets, error: targetError } = await db.from("whatsapp_campaign_targets")
      .select("id,group_name").in("id", targetIds);
    if (targetError) await logWhatsAppError({ error: targetError, source: "whatsapp.queue.database", context: { phase: "load_stale_job_targets" } });
    targetsById = new Map((targets || []).map((target) => [target.id, target.group_name]));
  }
  for (const job of data || []) {
    if (String(job.last_error || "").includes("[WA_STUCK_LOGGED:")) continue;
    const incident = await logWhatsAppError({
      userId: job.user_id,
      error: Object.assign(new Error("O envio está em processamento há mais de 10 minutos."), { code: "WA_QUEUE_STALE" }),
      source: "whatsapp.queue.watchdog",
      context: { phase: "processing_timeout", jobId: job.id, campaignId: job.campaign_id, groupName: targetsById.get(job.target_id), attemptCount: job.attempt_count },
      severity: "error",
    });
    const note = `[WA_STUCK_LOGGED:${incident.error_id}]`;
    const oldError = String(job.last_error || "").trim();
    await db.from("whatsapp_send_jobs").update({
      last_error: `${note}${oldError ? ` ${oldError}` : ""}`.slice(0, 1000),
    }).eq("id", job.id).eq("status", "processing").eq("updated_at", job.updated_at);
  }
}

function startWhatsAppWorker() {
  if (workerTimer || process.env.VERCEL) return;
  if (!process.env.WUZAPI_BASE_URL) {
    console.warn("[whatsapp] worker de disparos não iniciado: configure WUZAPI_BASE_URL no serviço SaaS do Railway");
    return;
  }
  const recoverBefore = new Date(Date.now() - 10 * 60_000).toISOString();
  getSupabase().from("whatsapp_send_jobs")
    .select("id,user_id,campaign_id,attempt_count,updated_at")
    .eq("status", "processing").lt("updated_at", recoverBefore).limit(500)
    .then(async ({ data, error }) => {
      if (error) {
        await logWhatsAppError({ error, source: "whatsapp.queue.database", context: { phase: "find_stale_jobs" } });
        return;
      }
      for (const job of data || []) {
        const now = new Date().toISOString();
        await logWhatsAppError({
          userId: job.user_id,
          error: Object.assign(new Error("Um envio permaneceu em processamento por mais de 10 minutos e foi retomado após reinício do serviço."), { code: "WA_QUEUE_STALE" }),
          source: "whatsapp.queue.recovery",
          context: { phase: "startup_recovery", jobId: job.id, campaignId: job.campaign_id, attemptCount: job.attempt_count },
          severity: "warning",
        });
        const { error: updateError } = await getSupabase().from("whatsapp_send_jobs").update({
          status: "pending",
          last_error: "Job retomado após reinício do serviço",
          next_attempt_at: now,
          updated_at: now,
        }).eq("id", job.id).eq("status", "processing").eq("updated_at", job.updated_at);
        if (updateError) await logWhatsAppError({ userId: job.user_id, error: updateError, source: "whatsapp.queue.database", context: { phase: "recover_stale_job", jobId: job.id, campaignId: job.campaign_id } });
      }
    }).catch((error) => logWhatsAppError({ error, source: "whatsapp.queue.database", context: { phase: "startup_recovery" } }));
  workerTimer = setInterval(() => processNextJob().catch(() => {}), WORKER_TICK_MS);
  workerTimer.unref?.();
  if (!staleMonitorTimer) {
    staleMonitorTimer = setInterval(() => monitorStaleProcessingJobs().catch((error) => {
      logWhatsAppError({ error, source: "whatsapp.queue.database", context: { phase: "monitor_stale_jobs" } });
    }), 60_000);
    staleMonitorTimer.unref?.();
    monitorStaleProcessingJobs().catch((error) => logWhatsAppError({ error, source: "whatsapp.queue.database", context: { phase: "monitor_stale_jobs" } }));
  }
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

// Só conta o que o WhatsApp confirmou: entrega (1 por grupo) e leituras
// (1 por participante que abriu a mensagem).
async function applyReceipt(instanceId, payload = {}) {
  const ev = payload.event || {};
  const ids = (Array.isArray(ev.MessageIDs) ? ev.MessageIDs : []).map(String).filter(Boolean);
  if (!ids.length) return;
  const state = String(payload.state || "");
  const isRead = state === "Read" || ev.Type === "read";
  const reader = String(ev.Sender || ev.Chat || "").split("@")[0].split(":")[0];
  const supabase = getSupabase();
  const { data: jobs } = await supabase
    .from("whatsapp_send_jobs")
    .select("id,campaign_id,delivered_at")
    .eq("instance_id", instanceId)
    .in("message_id", ids);
  if (!jobs?.length) return;
  const now = new Date().toISOString();
  const campaigns = new Set();
  for (const job of jobs) {
    campaigns.add(job.campaign_id);
    if (!job.delivered_at) await supabase.from("whatsapp_send_jobs").update({ delivered_at: now }).eq("id", job.id);
    if (isRead && reader) {
      await supabase.from("whatsapp_message_reads").upsert({ job_id: job.id, reader, read_at: now }, { onConflict: "job_id,reader", ignoreDuplicates: true });
      const { count } = await supabase.from("whatsapp_message_reads").select("job_id", { count: "exact", head: true }).eq("job_id", job.id);
      await supabase.from("whatsapp_send_jobs").update({ read_count: Number(count || 0) }).eq("id", job.id);
    }
  }
  for (const campaignId of campaigns) {
    const { data: rows } = await supabase.from("whatsapp_send_jobs").select("delivered_at,read_count").eq("campaign_id", campaignId);
    const delivered = (rows || []).filter((r) => r.delivered_at).length;
    const reads = (rows || []).reduce((sum, r) => sum + Number(r.read_count || 0), 0);
    await supabase.from("whatsapp_campaigns").update({ delivered_count: delivered, read_count: reads, updated_at: now }).eq("id", campaignId);
  }
}

// Baixa a imagem da mensagem pelo WuzAPI (vem criptografada do WhatsApp).
async function downloadMessageImage(instanceId, image) {
  const { data: row } = await getSupabase().from("whatsapp_instances").select("token_encrypted").eq("id", instanceId).maybeSingle();
  if (!row?.token_encrypted) throw new Error("Instância sem token");
  const result = await wuzapiRequest("/chat/downloadimage", {
    method: "POST",
    token: decryptToken(row.token_encrypted),
    body: {
      Url: image.URL || image.url,
      DirectPath: image.directPath,
      MediaKey: image.mediaKey,
      Mimetype: image.mimetype,
      FileEncSHA256: image.fileEncSHA256,
      FileSHA256: image.fileSHA256,
      FileLength: Number(image.fileLength || 0),
    },
  });
  const data = result?.data?.Data || result?.data?.data || result?.Data || "";
  if (!String(data).startsWith("data:")) throw new Error("Imagem não retornada pelo WhatsApp");
  return data;
}

function ingestCatalogFromWebhook(instance, payload) {
  const { ingestCatalogMessage } = require("./catalogIngest");
  ingestCatalogMessage(instance, payload, { downloadImage: (image) => downloadMessageImage(instance.id, image) })
    .then((result) => { if (result?.saved) console.log("[catálogo] oferta salva:", result.store, String(result.title).slice(0, 60)); })
    .catch((err) => {
      console.warn("[catálogo]", err.message || err);
      void logWhatsAppError({ userId: instance.user_id, error: err, source: "whatsapp.webhook.catalog_ingest", context: { phase: "ingest_group_message" } });
    });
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
  // O WuzAPI real não manda o token no corpo, só o userID e o instanceName. Como o corpo já
  // passou pela assinatura HMAC acima, dá para confiar no userID para achar a instância.
  const remoteUserId = String(payload.userID ?? payload.userId ?? "").trim();
  if (!instance && remoteUserId) {
    const result = await getSupabase().from("whatsapp_instances").select("id,user_id").eq("wuzapi_user_id", remoteUserId).maybeSingle();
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
  if (instance) {
    await getSupabase().from("whatsapp_instances").update({ last_event_at: new Date().toISOString() })
      .eq("id", instance.id).then(() => {}, () => {});
  }
  if (instance) await applyConnectionEvent(instance.id, eventType, payload).catch((err) => {
    console.warn("[whatsapp webhook status]", err.message || err);
    void logWhatsAppError({ userId: instance.user_id, error: err, source: "whatsapp.webhook.connection", context: { phase: "apply_connection_event", status: eventType } });
  });
  if (instance && eventType === "ReadReceipt") await applyReceipt(instance.id, payload).catch((err) => {
    console.warn("[whatsapp webhook receipt]", err.message || err);
    void logWhatsAppError({ userId: instance.user_id, error: err, source: "whatsapp.webhook.receipt", context: { phase: "apply_read_receipt" } });
  });
  if (instance && eventType === "Message") {
    // Grupos marcados pelo admin alimentam o catálogo global (não trava o webhook).
    if (String(payload.event?.Info?.Chat || "").endsWith("@g.us")) {
      ingestCatalogFromWebhook(instance, payload);
    }
    await runAutomations(instance, payload).catch((err) => {
      console.warn("[whatsapp automação]", err.message || err);
      void logWhatsAppError({ userId: instance.user_id, error: err, source: "whatsapp.webhook.automation", context: { phase: "run_automation" } });
    });
    const chat = String(payload.event?.Info?.Chat || "");
    if (chat.endsWith("@g.us")) {
      await getSupabase().from("whatsapp_groups").update({ last_message_at: new Date().toISOString() })
        .eq("instance_id", instance.id).eq("jid", chat).then(() => {}, () => {});
    }
  }
  return { accepted: true };
}

module.exports = {
  listConversations,
  getConversation,
  sendConversationMessage,
  listAutomations,
  saveAutomation,
  deleteAutomation,
  connectInstance,
  getInstanceStatus,
  getQrCode,
  disconnectInstance,
  resetInstance,
  syncGroups,
  listGroups,
  createCampaign,
  listCampaigns,
  getCampaign,
  cancelCampaign,
  deleteCampaign,
  renameGroup,
  setGroupDescription,
  groupInviteLink,
  leaveGroup,
  archiveGroup,
  createGroup,
  listTemplates,
  saveTemplate,
  deleteTemplate,
  listEvents,
  startWhatsAppWorker,
  handleWebhook,
  _test: { connectionUpdate, runAutomations, processNextJob, encryptToken },
};
