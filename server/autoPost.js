"use strict";

// Disparo automático: envia ofertas do Radar e Achadinhos Shopee aos grupos compatíveis,
// gerando links com as configurações de afiliado de cada cliente.

const { getSupabase } = require("./supabase");
const { requireUserId, runWithUser } = require("./auth");
const { logWhatsAppError } = require("./whatsappErrorLog");

const TICK_MS = 60_000;
const MAX_TRIES_PER_TICK = 5;
const REPOST_AFTER_MS = 24 * 3600_000;
const ACHADINHO_REPOST_MS = 7 * 24 * 3600_000;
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

const STORE_NAMES = {
  shopee: "Shopee",
  mercadolivre: "Mercado Livre",
  amazon: "Amazon",
  aliexpress: "AliExpress",
  magalu: "Magalu",
  shein: "Shein",
};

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

// Variáveis que só complementam a linha: vazias, somem sem derrubar a linha (ex.: "Por: R$ 10 {pagamento}").
const OPTIONAL_VARS = new Set(["pagamento", "desconto"]);

// Linhas com alguma variável principal vazia somem (ex.: sem cupom, a linha do cupom não aparece).
function renderTemplate(template, vars) {
  const lines = String(template || DEFAULT_TEMPLATE).split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    let empty = false;
    let filled = 0;
    let known = 0;
    const rendered = line.replace(/\{([a-z_]+)\}/g, (match, key) => {
      if (!(key in vars)) return match;
      known += 1;
      if (vars[key]) filled += 1;
      else if (!OPTIONAL_VARS.has(key)) empty = true;
      return vars[key];
    }).replace(/([^ \t])[ \t]{2,}/g, "$1 ");
    if (known && !filled) empty = true;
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
  const store = Object.hasOwn(STORE_NAMES, String(input.store || "")) ? String(input.store) : "shopee";
  const sample = {
    title: "Kit 3 Refletores LED 200W Branco Frio IP67",
    store,
    price: 60,
    old_price: 157,
    coupon: "",
    free_shipping: true,
    payment_option: "em 5x",
  };
  const couponUrl = store === "shopee" ? "https://shopee.com.br/m/cupom-de-desconto" : "";
  return { text: renderTemplate(input.template, offerVariables(sample, "https://seu-link-de-afiliado", couponUrl)), store };
}

// ---------- Robô ----------
function groupsForOffer(offer, rules) {
  const { normalizeStoreId } = require("./affiliateStores");
  const offerStore = normalizeStoreId(offer.store) || offer.store;
  return rules.filter((r) => {
    // Grupos "só achadinhos" recebem os achadinhos da API da Shopee, não as ofertas raspadas.
    if (r.only_achadinhos) return false;
    if (r.stores?.length && !r.stores.includes(offerStore) && !r.stores.includes(offer.store)) return false;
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

// Um achadinho da API da Shopee (link já com o afiliado do usuário) para os grupos "só achadinhos".
async function postAchadinho(settings, achRules) {
  const db = getSupabase();
  const userId = settings.user_id;
  const { data: sentRows } = await db.from("auto_post_log").select("external_id").eq("user_id", userId).eq("status", "sent")
    .not("external_id", "is", null).gt("created_at", new Date(Date.now() - ACHADINHO_REPOST_MS).toISOString()).limit(2000);
  const { pickAchadinhoForAutoPost } = require("./shopeeAchadinhos");
  let offer;
  try {
    offer = await runWithUser({ id: userId }, () => pickAchadinhoForAutoPost(userId, new Set((sentRows || []).map((r) => r.external_id))));
  } catch (err) {
    return { error: err.code === "SHOPEE_CREDS_MISSING" ? "Configure a API da Shopee para postar achadinhos." : String(err.message || err) };
  }
  if (!offer) return { skipped: "sem_achadinhos" };
  const { shopeeCouponLink } = require("./affiliateStores");
  const { createCampaign } = require("./whatsapp");
  const couponUrl = await runWithUser({ id: userId }, () => shopeeCouponLink(userId)).catch(() => "");
  const row = { title: offer.title, store: "shopee", price: offer.price, old_price: offer.oldPrice, image_url: offer.imageUrl };
  const message = renderTemplate(settings.template, offerVariables(row, offer.affiliateUrl, couponUrl));
  const logRow = { title: offer.title, store: "shopee" };
  try {
    const campaign = await runWithUser({ id: userId }, () => createCampaign({
      title: `Automático: ${String(offer.title).slice(0, 90)}`,
      message,
      link: offer.affiliateUrl,
      mediaType: offer.imageUrl ? "image" : "text",
      mediaUrl: offer.imageUrl || undefined,
      groupIds: achRules.map((r) => r.group_id),
      product: { itemId: offer.id, nome: offer.title, preco: offer.price, precoOriginal: offer.oldPrice, imagem: offer.imageUrl, loja: "shopee" },
    }));
    await logPost(userId, logRow, { status: "sent", external_id: offer.id, link: offer.affiliateUrl, groups_count: achRules.length, campaign_id: campaign.campaignId });
    return { sent: true, title: offer.title, groups: achRules.length };
  } catch (err) {
    await logPost(userId, logRow, { status: "error", external_id: offer.id, reason: String(err.message || err).slice(0, 300) });
    void logWhatsAppError({ userId, error: err, source: "whatsapp.auto_post.achadinhos", context: { phase: "create_campaign", attemptCount: 1 } });
    return { error: err.message };
  }
}

async function hasAutomaticCampaignInFlight(db, userId) {
  const { data: recent, error } = await db.from("auto_post_log").select("campaign_id")
    .eq("user_id", userId).not("campaign_id", "is", null)
    .order("created_at", { ascending: false }).limit(50);
  if (error) throw new Error(error.message);
  const campaignIds = [...new Set((recent || []).map((row) => row.campaign_id).filter(Boolean))];
  if (!campaignIds.length) return false;
  const { data: jobs, error: jobError } = await db.from("whatsapp_send_jobs").select("id")
    .eq("user_id", userId).in("campaign_id", campaignIds).in("status", ["pending", "processing"]).limit(1);
  if (jobError) throw new Error(jobError.message);
  return Boolean(jobs?.length);
}

async function postRadarOffer(settings, rules) {
  const db = getSupabase();
  const userId = settings.user_id;
  const since = settings.cursor_at || new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString();
  const [{ data: sharedOffers, error }, { data: listProducts, error: listError }] = await Promise.all([
    db.from("catalog_offers").select("*").eq("status", "active").gt("last_seen_at", since)
      .order("quality_score", { ascending: false }).order("last_seen_at", { ascending: false })
      .limit(MAX_TRIES_PER_TICK * 4),
    db.from("extension_products").select("id,store,name,price,original_price,coupon,info,image_url,product_url,status,created_at,updated_at")
      .eq("user_id", userId).eq("source", "mercadolivre_list").eq("status", "active")
      .gt("updated_at", since).order("updated_at", { ascending: false }).limit(MAX_TRIES_PER_TICK * 4),
  ]);
  if (error) throw new Error(error.message);
  if (listError) throw new Error(listError.message);

  const importedOffers = (listProducts || []).map((row) => {
    const price = Number(row.price || 0);
    const old = Number(row.original_price || 0);
    return {
      id: row.id, store: row.store, title: row.name, price,
      old_price: old > price ? old : 0, coupon: row.coupon || "", free_shipping: false,
      payment_option: "", image_url: row.image_url || "", product_url: row.product_url,
      affiliate_url: "", source: "mercadolivre_list", status: row.status,
      created_at: row.created_at, updated_at: row.updated_at, last_seen_at: row.updated_at,
      quality_score: (old > price ? Math.round((1 - price / old) * 100) : 0) + (row.image_url ? 4 : 0),
    };
  });
  const offers = [...(sharedOffers || []), ...importedOffers]
    .sort((a, b) => Number(b.quality_score || 0) - Number(a.quality_score || 0)
      || String(b.last_seen_at || "").localeCompare(String(a.last_seen_at || "")))
    .slice(0, MAX_TRIES_PER_TICK * 4);

  const { buildAffiliateLink, shopeeCouponLink } = require("./affiliateStores");
  const { createCampaign } = require("./whatsapp");
  const newestSeen = (offers || []).reduce((latest, offer) => {
    const value = String(offer.last_seen_at || "");
    return value > latest ? value : latest;
  }, since);
  // O lote é ordenado por qualidade: envia a melhor oferta nova e avança até
  // o item mais recente avaliado, em vez de despejar todas as mensagens do grupo.
  let cursor = newestSeen;
  let tries = 0;
  let result = { skipped: "sem_ofertas_novas" };
  for (const offer of offers || []) {
    if (tries >= MAX_TRIES_PER_TICK) break;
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
      void logWhatsAppError({ userId, error: err, source: "whatsapp.auto_post.radar", context: { phase: "create_campaign" } });
      // WhatsApp desconectado: não avança o cursor, tenta a mesma oferta na próxima vez.
      if (/Conecte o WhatsApp/i.test(err.message || "")) {
        cursor = since;
        result = { error: err.message };
      }
    }
    break;
  }
  return { ...result, cursor };
}

async function runUser(settings) {
  const db = getSupabase();
  const userId = settings.user_id;
  const { data: allRules, error: rulesError } = await db.from("auto_post_groups").select("*").eq("user_id", userId).eq("active", true);
  if (rulesError) throw new Error(rulesError.message);
  if (!allRules?.length) return { skipped: "sem_grupos" };
  if (await hasAutomaticCampaignInFlight(db, userId)) return { skipped: "fila_em_andamento" };

  // Achadinhos também vão para grupos gerais e grupos Shopee. Grupos limitados a outras lojas
  // ficam fora; a opção "Só achadinhos Shopee" continua excluindo as ofertas do Radar.
  const achRules = allRules.filter((r) => r.only_achadinhos || !r.stores?.length || r.stores.includes("shopee"));
  const radarRules = allRules.filter((r) => !r.only_achadinhos);
  const [{ data: latestLog, error: logError }, { data: current, error: settingError }] = await Promise.all([
    db.from("auto_post_log").select("external_id").eq("user_id", userId).eq("status", "sent")
      .order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db.from("auto_post_settings").select("cursor_at").eq("user_id", userId).maybeSingle(),
  ]);
  if (logError) throw new Error(logError.message);
  if (settingError) throw new Error(settingError.message);

  // Alternate sources when both have offers; if the preferred source is empty, use the other.
  const preferAchadinhos = !latestLog || !latestLog.external_id;
  const sources = preferAchadinhos
    ? [() => achRules.length ? postAchadinho(settings, achRules) : { skipped: "sem_grupos_achadinhos" },
      () => radarRules.length ? postRadarOffer(settings, radarRules) : { skipped: "sem_grupos_radar" }]
    : [() => radarRules.length ? postRadarOffer(settings, radarRules) : { skipped: "sem_grupos_radar" },
      () => achRules.length ? postAchadinho(settings, achRules) : { skipped: "sem_grupos_achadinhos" }];

  let cursor = current?.cursor_at || settings.cursor_at || new Date(Date.now() - FIRST_LOOKBACK_MS).toISOString();
  let result = { skipped: "sem_ofertas_novas" };
  for (const source of sources) {
    const attempted = await source();
    if (attempted.cursor) cursor = attempted.cursor;
    if (attempted.sent) { result = attempted; break; }
    if (attempted.error) result = attempted;
  }

  await db.from("auto_post_settings").update({
    cursor_at: cursor,
    last_run_at: new Date().toISOString(),
    last_error: result.error || "",
  }).eq("user_id", userId);
  return result;
}

let running = false;
// Quantos afiliados o robô processa ao mesmo tempo em cada rodada de 60s. Cada um já é isolado
// por usuário (runWithUser/AsyncLocalStorage), então rodar em paralelo é seguro; o limite existe
// só pra não disparar WuzAPI/Supabase com tudo de uma vez.
const TICK_CONCURRENCY = Math.max(1, Number(process.env.AUTO_POST_CONCURRENCY || 5));

async function tick(now = new Date()) {
  if (running) return;
  running = true;
  try {
    const { data: list, error } = await getSupabase().from("auto_post_settings").select("*").eq("enabled", true);
    if (error) {
      console.warn("[disparo automático] falha ao carregar configurações:", error.message || error);
      return;
    }
    const due = (list || []).filter((settings) => {
      if (!insideWindow(settings, now)) return false;
      const last = settings.last_run_at ? new Date(settings.last_run_at).getTime() : 0;
      return now.getTime() - last >= settings.interval_minutes * 60_000 - 5_000;
    });

    let cursor = 0;
    async function worker() {
      while (cursor < due.length) {
        const settings = due[cursor++];
        try {
          const out = await runUser(settings);
          if (out.sent) console.log("[disparo automático] postou:", String(out.title).slice(0, 60), "em", out.groups, "grupo(s)");
        } catch (err) {
          console.warn("[disparo automático]", err.message || err);
          void logWhatsAppError({ userId: settings.user_id, error: err, source: "whatsapp.auto_post.worker", context: { phase: "tick" } });
        }
      }
    }
    const workers = Array.from({ length: Math.min(TICK_CONCURRENCY, due.length) }, worker);
    await Promise.all(workers);
  } finally {
    running = false;
  }
}

let timer = null;
// O worker roda no processo persistente que tem acesso ao WuzAPI.
function startAutoPostWorker() {
  if (timer || process.env.AUTO_POST_WORKER === "0") return;
  if (!process.env.WUZAPI_BASE_URL) {
    console.warn("[disparo automático] robô não iniciado: configure WUZAPI_BASE_URL no serviço SaaS do Railway");
    return;
  }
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
