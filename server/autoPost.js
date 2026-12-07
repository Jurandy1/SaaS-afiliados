"use strict";

// Disparo automático: a cada intervalo, dentro do horário escolhido, pega a próxima oferta nova do
// catálogo global, gera o link com o afiliado do cliente e cria um disparo para os grupos dele.

const { getSupabase } = require("./supabase");
const { requireUserId, runWithUser } = require("./auth");

const TICK_MS = 60_000;
const MAX_TRIES_PER_TICK = 5;
const REPOST_AFTER_MS = 24 * 3600_000;
const FIRST_LOOKBACK_MS = 2 * 3600_000;

const DEFAULT_TEMPLATE = [
  "🔥 *{titulo}*",
  "",
  "🛍️ {loja}",
  "❌ De: ~{preco_antigo}~",
  "✅ Por: *{preco}* {pagamento}",
  "🎟️ Use o cupom: *{cupom}*",
  "🚚 {frete}",
  "",
  "🔗 {link}",
  "",
  "🎟️ Pegue os cupons da Shopee: {link_cupons}",
  "",
  "_O preço pode mudar a qualquer momento._",
].join("\n");

const VARIABLES = [
  { key: "titulo", label: "Nome do produto" },
  { key: "loja", label: "Loja" },
  { key: "preco", label: "Preço" },
  { key: "preco_antigo", label: "Preço antigo (só se for maior)" },
  { key: "desconto", label: "Desconto em %" },
  { key: "pagamento", label: "Forma de pagamento (no PIX, em 5x)" },
  { key: "cupom", label: "Cupom" },
  { key: "frete", label: "Frete grátis" },
  { key: "link", label: "Seu link de afiliado" },
  { key: "link_cupons", label: "Seu link de cupons da Shopee" },
];

const STORE_NAMES = { shopee: "Shopee", mercadolivre: "Mercado Livre", amazon: "Amazon", aliexpress: "AliExpress", magalu: "Magalu" };

function money(value) {
  const n = Number(value || 0);
  return n > 0 ? n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }) : "";
}

function offerVariables(offer, link, couponUrl) {
  const price = Number(offer.price || 0);
  const old = Number(offer.old_price || 0);
  return {
    titulo: offer.title || "",
    loja: STORE_NAMES[offer.store] || offer.store || "",
    preco: money(price),
    preco_antigo: old > price ? money(old) : "",
    desconto: old > price && price > 0 ? `-${Math.round((1 - price / old) * 100)}%` : "",
    pagamento: offer.payment_option || "",
    cupom: offer.coupon || "",
    frete: offer.free_shipping ? "Frete grátis" : "",
    link: link || "",
    link_cupons: couponUrl || "",
  };
}

// Linhas com alguma variável vazia somem (ex.: sem cupom, a linha do cupom não aparece).
function renderTemplate(template, vars) {
  const lines = String(template || DEFAULT_TEMPLATE).split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    let empty = false;
    const rendered = line.replace(/\{([a-z_]+)\}/g, (match, key) => {
      if (!(key in vars)) return match;
      if (!vars[key]) empty = true;
      return vars[key];
    });
    if (!empty) out.push(rendered.replace(/[ \t]+$/, ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function brtClock(date = new Date()) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
}

function cleanClock(value, fallback) {
  const m = String(value || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return fallback;
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

function insideWindow(settings, now = new Date()) {
  const clock = brtClock(now);
  const on = cleanClock(settings.turn_on, "08:00");
  const off = cleanClock(settings.turn_off, "23:00");
  return on <= off ? clock >= on && clock < off : clock >= on || clock < off;
}

// ---------- API do painel ----------
async function getAutoPost(userId = requireUserId()) {
  const db = getSupabase();
  const [{ data: settings }, { data: groups, error }, { data: rules }, { data: log }, { data: instance }] = await Promise.all([
    db.from("auto_post_settings").select("*").eq("user_id", userId).maybeSingle(),
    db.from("whatsapp_groups").select("id,name,participants_count,active").eq("user_id", userId).order("name", { ascending: true }).limit(1000),
    db.from("auto_post_groups").select("*").eq("user_id", userId),
    db.from("auto_post_log").select("title,store,link,groups_count,status,reason,created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(30),
    db.from("whatsapp_instances").select("status").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (error) throw new Error(error.message);
  const byGroup = new Map((rules || []).map((r) => [r.group_id, r]));
  return {
    settings: {
      enabled: Boolean(settings?.enabled),
      intervalMinutes: settings?.interval_minutes || 5,
      turnOn: settings?.turn_on || "08:00",
      turnOff: settings?.turn_off || "23:00",
      template: settings?.template || DEFAULT_TEMPLATE,
      lastRunAt: settings?.last_run_at || null,
      lastError: settings?.last_error || "",
    },
    defaultTemplate: DEFAULT_TEMPLATE,
    variables: VARIABLES,
    whatsappStatus: instance?.status || "none",
    groups: (groups || []).filter((g) => g.active !== false).map((g) => {
      const rule = byGroup.get(g.id);
      return {
        id: g.id,
        name: g.name || "Grupo",
        participants: g.participants_count || 0,
        active: Boolean(rule?.active),
        onlyAchadinhos: Boolean(rule?.only_achadinhos),
        stores: rule?.stores || [],
      };
    }),
    log: log || [],
  };
}

async function saveAutoPost(input = {}, userId = requireUserId()) {
  const db = getSupabase();
  const { data: current } = await db.from("auto_post_settings").select("enabled,cursor_at").eq("user_id", userId).maybeSingle();
  const enabled = Boolean(input.enabled);
  const template = String(input.template || "").trim().slice(0, 3000) || DEFAULT_TEMPLATE;
  if (!/\{link\}/.test(template)) throw new Error("O texto de disparo precisa ter {link}, senão a oferta sai sem o seu link.");
  const record = {
    user_id: userId,
    enabled,
    interval_minutes: Math.min(240, Math.max(2, Math.trunc(Number(input.intervalMinutes) || 5))),
    turn_on: cleanClock(input.turnOn, "08:00"),
    turn_off: cleanClock(input.turnOff, "23:00"),
    template,
    last_error: "",
    updated_at: new Date().toISOString(),
  };
  // Ao ligar, começa pelas ofertas das últimas 2 horas (não despeja o catálogo inteiro).
  if (enabled && (!current?.enabled || !current?.cursor_at)) record.cursor_at = new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString();
  const { error } = await db.from("auto_post_settings").upsert(record, { onConflict: "user_id" });
  if (error) throw new Error(error.message);

  if (Array.isArray(input.groups)) {
    const ids = input.groups.map((g) => String(g.id || "")).filter(Boolean);
    const { data: owned } = ids.length
      ? await db.from("whatsapp_groups").select("id").eq("user_id", userId).in("id", ids)
      : { data: [] };
    const valid = new Set((owned || []).map((g) => g.id));
    const rows = input.groups.filter((g) => valid.has(String(g.id))).map((g) => ({
      user_id: userId,
      group_id: String(g.id),
      active: Boolean(g.active),
      only_achadinhos: Boolean(g.onlyAchadinhos),
      stores: Array.isArray(g.stores) ? g.stores.map(String).filter((s) => STORE_NAMES[s]).slice(0, 10) : [],
      updated_at: new Date().toISOString(),
    }));
    if (rows.length) {
      const { error: groupError } = await db.from("auto_post_groups").upsert(rows, { onConflict: "user_id,group_id" });
      if (groupError) throw new Error(groupError.message);
    }
  }
  if (enabled) {
    const { count } = await db.from("auto_post_groups").select("group_id", { count: "exact", head: true }).eq("user_id", userId).eq("active", true);
    if (!count) throw new Error("Salvo, mas marque ao menos um grupo para o disparo automático postar.");
  }
  return getAutoPost(userId);
}

function previewAutoPost(input = {}) {
  const sample = {
    title: "Kit 3 Refletores LED 200W Branco Frio IP67",
    store: "mercadolivre",
    price: 60,
    old_price: 157,
    coupon: "PROMO10",
    free_shipping: true,
    payment_option: "em 5x",
  };
  return { text: renderTemplate(input.template, offerVariables(sample, "https://meli.la/seu-link", "")) };
}

// ---------- Robô ----------
function groupsForOffer(offer, rules) {
  return rules.filter((r) => {
    if (r.only_achadinhos && !offer.is_achadinho) return false;
    if (r.stores?.length && !r.stores.includes(offer.store)) return false;
    return true;
  });
}

async function logPost(userId, offer, fields) {
  await getSupabase().from("auto_post_log").insert({
    user_id: userId,
    offer_id: offer?.id || null,
    title: String(offer?.title || "").slice(0, 300),
    store: offer?.store || "",
    ...fields,
  });
}

async function runUser(settings) {
  const db = getSupabase();
  const userId = settings.user_id;
  const { data: rules } = await db.from("auto_post_groups").select("*").eq("user_id", userId).eq("active", true);
  if (!rules?.length) return { skipped: "sem_grupos" };

  const since = settings.cursor_at || new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString();
  const { data: offers, error } = await db.from("catalog_offers")
    .select("*").eq("status", "active").gt("last_seen_at", since)
    .order("last_seen_at", { ascending: true }).limit(MAX_TRIES_PER_TICK * 4);
  if (error) throw new Error(error.message);

  const { buildAffiliateLink, shopeeCouponLink } = require("./affiliateStores");
  const { createCampaign } = require("./whatsapp");
  let cursor = since;
  let tries = 0;
  let result = { skipped: "sem_ofertas_novas" };
  for (const offer of offers || []) {
    if (tries >= MAX_TRIES_PER_TICK) break;
    cursor = offer.last_seen_at;
    const targets = groupsForOffer(offer, rules);
    if (!targets.length) continue;
    const { data: recent } = await db.from("auto_post_log").select("id").eq("user_id", userId).eq("offer_id", offer.id)
      .eq("status", "sent").gt("created_at", new Date(Date.now() - REPOST_AFTER_MS).toISOString()).limit(1);
    if (recent?.length) continue;
    tries += 1;

    const linkResult = await runWithUser({ id: userId }, () => buildAffiliateLink(offer.product_url, { userId }));
    if (!linkResult.affiliated) {
      await logPost(userId, offer, { status: "skipped", reason: linkResult.reason || "sem_link" });
      continue;
    }
    const couponUrl = offer.store === "shopee" ? await runWithUser({ id: userId }, () => shopeeCouponLink(userId)) : "";
    const message = renderTemplate(settings.template, offerVariables(offer, linkResult.url, couponUrl));
    try {
      const campaign = await runWithUser({ id: userId }, () => createCampaign({
        title: `Automático: ${String(offer.title).slice(0, 90)}`,
        message,
        link: linkResult.url,
        mediaType: offer.image_url ? "image" : "text",
        mediaUrl: offer.image_url || undefined,
        groupIds: targets.map((t) => t.group_id),
        product: { itemId: offer.id, nome: offer.title, preco: offer.price, precoOriginal: offer.old_price, imagem: offer.image_url, loja: offer.store },
      }));
      await logPost(userId, offer, { status: "sent", link: linkResult.url, groups_count: targets.length, campaign_id: campaign.campaignId });
      result = { sent: true, title: offer.title, groups: targets.length };
    } catch (err) {
      await logPost(userId, offer, { status: "error", reason: String(err.message || err).slice(0, 300) });
      // WhatsApp desconectado: não avança o cursor, tenta a mesma oferta na próxima vez.
      if (/Conecte o WhatsApp/i.test(err.message || "")) {
        cursor = since;
        result = { error: err.message };
      }
    }
    break;
  }
  await db.from("auto_post_settings").update({
    cursor_at: cursor,
    last_run_at: new Date().toISOString(),
    last_error: result.error || "",
  }).eq("user_id", userId);
  return result;
}

let running = false;
async function tick(now = new Date()) {
  if (running) return;
  running = true;
  try {
    const { data: list } = await getSupabase().from("auto_post_settings").select("*").eq("enabled", true);
    for (const settings of list || []) {
      if (!insideWindow(settings, now)) continue;
      const last = settings.last_run_at ? new Date(settings.last_run_at).getTime() : 0;
      if (now.getTime() - last < settings.interval_minutes * 60_000 - 5_000) continue;
      try {
        const out = await runUser(settings);
        if (out.sent) console.log("[disparo automático] postou:", String(out.title).slice(0, 60), "em", out.groups, "grupo(s)");
      } catch (err) {
        console.warn("[disparo automático]", err.message || err);
      }
    }
  } finally {
    running = false;
  }
}

let timer = null;
// Só roda no servidor de produção (ou com AUTO_POST_WORKER=1): o preview local usa o mesmo banco.
function startAutoPostWorker() {
  if (timer || process.env.AUTO_POST_WORKER === "0" || !process.env.WUZAPI_BASE_URL) return;
  const onRailway = process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID;
  if (!onRailway && process.env.AUTO_POST_WORKER !== "1") return;
  timer = setInterval(() => tick().catch(() => {}), TICK_MS);
  timer.unref?.();
  console.log("[disparo automático] robô iniciado");
}

module.exports = {
  getAutoPost,
  saveAutoPost,
  previewAutoPost,
  startAutoPostWorker,
  _test: { renderTemplate, offerVariables, insideWindow, groupsForOffer, runUser, DEFAULT_TEMPLATE },
};
