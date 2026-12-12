"use strict";

const { getSupabaseAdmin, requireUserId } = require("./auth");

const affiliateLinkCache = new Map();
const AFFILIATE_CACHE_OK_MS = 30 * 60 * 1000;
const AFFILIATE_CACHE_ERROR_MS = 2 * 60 * 1000;

function clearAffiliateLinkCache(userId = "") {
  const prefix = userId ? `${userId}:` : "";
  for (const key of affiliateLinkCache.keys()) {
    if (!prefix || key.startsWith(prefix)) affiliateLinkCache.delete(key);
  }
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback;
}

function safeSearch(value) {
  return String(value || "")
    .trim()
    .slice(0, 120)
    .replace(/[(),.%]/g, " ")
    .replace(/\s+/g, " ");
}

/** Chave estável: loja + nome normalizado (sem acento/emoji/ruído). */
function offerTitleKey(name, store = "") {
  const title = String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const storeId = String(store || "").toLowerCase().trim();
  return title ? `${storeId}::${title}` : "";
}

function offerRank(row = {}) {
  const quality = Number(row.quality_score ?? row.qualityScore ?? 0);
  const hasImage = String(row.image_url || row.imageUrl || "").trim() ? 20 : 0;
  const price = Number(row.price || 0);
  const oldPrice = Number(row.original_price ?? row.oldPrice ?? row.old_price ?? 0);
  const discount = price > 0 && oldPrice > price ? Math.min(30, ((oldPrice - price) / oldPrice) * 30) : 0;
  const hasCoupon = String(row.coupon || "").trim() ? 8 : 0;
  const hasPrice = price > 0 ? 5 : 0;
  // Ofertas recém-capturadas ganham peso para não “sumirem” atrás de rivais antigas.
  const when = new Date(row.last_seen_at || row.updated_at || row.updatedAt || 0).getTime();
  const ageHours = Number.isFinite(when) && when > 0 ? Math.max(0, (Date.now() - when) / 3600000) : 999;
  const freshness = ageHours <= 24 ? Math.max(0, 25 - ageHours) : 0;
  return quality * 10 + hasImage + discount + hasCoupon + hasPrice + freshness;
}

function isBetterOffer(candidate, current) {
  if (!current) return true;
  const a = offerRank(candidate);
  const b = offerRank(current);
  if (a !== b) return a > b;
  const priceA = Number(candidate.price || 0);
  const priceB = Number(current.price || 0);
  if (priceA > 0 && priceB > 0 && priceA !== priceB) return priceA < priceB;
  return String(candidate.updated_at || candidate.updatedAt || "") >= String(current.updated_at || current.updatedAt || "");
}

/** Mesmo nome na mesma loja → fica só a melhor (qualidade, imagem, desconto, preço). */
function pickBestOffersByTitle(rows = []) {
  const best = new Map();
  for (const row of rows) {
    const key = offerTitleKey(row.name || row.title, row.store);
    if (!key) continue;
    const prev = best.get(key);
    if (!prev || isBetterOffer(row, prev)) best.set(key, row);
  }
  return [...best.values()].sort((a, b) => offerRank(b) - offerRank(a));
}

function publicOffer(row) {
  const price = Number(row.price || 0);
  const oldPrice = Number(row.original_price || 0);
  return {
    id: row.id,
    store: row.store || "",
    title: row.name || "",
    price,
    oldPrice,
    discountPct: oldPrice > price && price > 0 ? Math.round((1 - price / oldPrice) * 100) : 0,
    coupon: row.coupon || "",
    info: row.info || "",
    cta: row.cta || "",
    imageUrl: row.image_url || "",
    productUrl: row.product_url || "",
    affiliateUrl: row.affiliate_url || "",
    caption: row.caption || "",
    isAchadinho: Boolean(row.is_achadinho),
    source: row.source || "extension",
    isGlobal: !row.owner_user_id,
    status: row.status || "active",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    qualityScore: Number(row.quality_score || 0),
    affiliateReady: Boolean(row.affiliate_url),
    affiliateReason: "",
  };
}

async function resolveAffiliateForRow(row, userId) {
  const key = `${userId}:${row.id}:${row.updated_at || ""}`;
  const cached = affiliateLinkCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const { buildAffiliateLink } = require("./affiliateStores");
  let generated;
  try {
    generated = await buildAffiliateLink(row.product_url, { userId });
  } catch (err) {
    generated = { url: row.product_url || "", store: row.store || null, affiliated: false, reason: err.message || "erro" };
  }
  // Um link salvo pela extensão pertence ao próprio usuário e serve de fallback
  // para lojas sem conversão automática. Para lojas suportadas, prevalece sempre
  // o link recém-gerado com a configuração atual da conta.
  const value = generated.affiliated
    ? generated
    : row.owner_user_id && row.affiliate_url
      ? { url: row.affiliate_url, store: generated.store, affiliated: true, reason: "link_salvo_pelo_usuario" }
      : generated;
  affiliateLinkCache.set(key, {
    value,
    expiresAt: Date.now() + (value.affiliated ? AFFILIATE_CACHE_OK_MS : AFFILIATE_CACHE_ERROR_MS),
  });
  if (affiliateLinkCache.size > 5000) {
    const now = Date.now();
    for (const [cacheKey, item] of affiliateLinkCache) if (item.expiresAt <= now) affiliateLinkCache.delete(cacheKey);
  }
  return value;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function listCatalogOffers(params = {}) {
  const userId = requireUserId();
  const page = clamp(params.page, 1, 100000, 1);
  const limit = clamp(params.limit, 12, 120, 12);
  const from = (page - 1) * limit;
  const search = safeSearch(params.search);
  const { listConnectedStoreIds, storeColumnValues, normalizeStoreId, ENABLED_STORES, STORES } = require("./affiliateStores");

  const connectedStores = await listConnectedStoreIds(userId);
  const storeFilter = normalizeStoreId(params.store);
  // Ofertas compartilhadas + produtos da lista ML importada para esta conta.
  // Links de afiliado são montados com as configurações desta conta.
  let allowed = [...ENABLED_STORES];
  if (storeFilter) allowed = allowed.filter((id) => id === storeFilter);

  const emptyMeta = {
    offers: [],
    total: 0,
    page,
    limit,
    totalPages: 1,
    achadinhos: false,
    connectedStores,
    needsStores: false,
    storeFilter: storeFilter || "",
    storeOptions: STORES.filter((s) => ENABLED_STORES.has(s.id))
      .map((s) => ({ id: s.id, name: s.name, connected: connectedStores.includes(s.id) })),
  };
  if (!allowed.length) return emptyMeta;

  const storeValues = [...new Set(allowed.flatMap((id) => storeColumnValues(id)))];

  // Busca um lote maior, deduplica por nome (melhor oferta) e só então pagina.
  const fetchCap = Math.min(500, Math.max(120, from + limit * 8));
  let query = getSupabaseAdmin()
    .from("catalog_feed")
    .select("id,owner_user_id,store,name,price,original_price,coupon,info,cta,image_url,product_url,affiliate_url,caption,is_achadinho,source,status,created_at,updated_at,quality_score")
    .or(`owner_user_id.is.null,and(owner_user_id.eq.${userId},source.eq.mercadolivre_list)`)
    .eq("status", "active")
    .in("store", storeValues)
    .order("quality_score", { ascending: false })
    .order("updated_at", { ascending: false })
    .range(0, fetchCap - 1);

  if (search) query = query.or(`name.ilike.%${search}%,store.ilike.%${search}%`);

  const { data, error } = await query;
  if (error) throw new Error(error.message);
  const uniqueRows = pickBestOffersByTitle(data || []);
  const total = uniqueRows.length;
  const rows = uniqueRows.slice(from, from + limit);
  const offers = await mapWithConcurrency(rows, 4, async (row) => {
    const offer = publicOffer(row);
    offer.store = normalizeStoreId(row.store) || row.store || "";
    const result = await resolveAffiliateForRow(row, userId);
    offer.affiliateUrl = result.affiliated ? result.url : "";
    offer.affiliateReady = Boolean(result.affiliated);
    offer.affiliateReason = result.reason || "";
    return offer;
  });
  return {
    offers,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    achadinhos: false,
    connectedStores,
    needsStores: false,
    storeFilter: storeFilter || "",
    storeOptions: emptyMeta.storeOptions,
  };
}

// Link de afiliado do usuário para uma oferta do catálogo (gerado na hora, com a loja configurada dele).
async function catalogAffiliateLink(offerId) {
  const userId = requireUserId();
  const id = String(offerId || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Oferta inválida");
  const { data, error } = await getSupabaseAdmin()
    .from("catalog_feed")
    .select("id,owner_user_id,product_url,affiliate_url")
    .eq("id", id)
    .or(`owner_user_id.is.null,and(owner_user_id.eq.${userId},source.eq.mercadolivre_list)`)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Oferta não encontrada");
  const { buildAffiliateLink, shopeeCouponLink } = require("./affiliateStores");
  const result = await resolveAffiliateForRow(data, userId);
  const couponUrl = /shopee\.com\.br|shope\.ee/.test(data.product_url || "") ? await shopeeCouponLink(userId) : "";
  return { url: result.url, affiliated: Boolean(result.affiliated), store: result.store, reason: result.reason || "", couponUrl };
}

// ---------- Admin: grupos do WhatsApp do admin que alimentam o catálogo ----------
async function adminInstance(userId) {
  const { data, error } = await getSupabaseAdmin().from("whatsapp_instances")
    .select("id,status").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Conecte o WhatsApp desta conta (menu WhatsApp) para escolher os grupos do raspador.");
  return data;
}

async function listCatalogSources() {
  const userId = requireUserId();
  const instance = await adminInstance(userId);
  const db = getSupabaseAdmin();
  const [{ data: groups, error }, { data: sources }] = await Promise.all([
    db.from("whatsapp_groups").select("jid,name,participants_count,last_message_at")
      .eq("instance_id", instance.id).order("name", { ascending: true }).limit(1000),
    db.from("catalog_sources").select("id,group_jid,is_achadinho,active").eq("instance_id", instance.id),
  ]);
  if (error) throw new Error(error.message);
  const byJid = new Map((sources || []).map((s) => [s.group_jid, s]));
  const counts = new Map();
  const ids = (sources || []).map((s) => s.id);
  if (ids.length) {
    const { data: rows } = await db.from("catalog_offers").select("source_id").in("source_id", ids).limit(10000);
    for (const r of rows || []) counts.set(r.source_id, (counts.get(r.source_id) || 0) + 1);
  }
  const { count: total } = await db.from("catalog_offers").select("id", { count: "exact", head: true }).eq("status", "active");
  return {
    instanceStatus: instance.status,
    totalOffers: Number(total || 0),
    groups: (groups || []).map((g) => {
      const s = byJid.get(g.jid);
      return {
        jid: g.jid,
        name: g.name || g.jid,
        participants: g.participants_count || 0,
        lastMessageAt: g.last_message_at,
        active: Boolean(s?.active),
        isAchadinho: Boolean(s?.is_achadinho),
        offers: s ? counts.get(s.id) || 0 : 0,
      };
    }),
  };
}

async function saveCatalogSource(input = {}) {
  const userId = requireUserId();
  const instance = await adminInstance(userId);
  const jid = String(input.jid || "").trim();
  if (!jid.endsWith("@g.us")) throw new Error("Grupo inválido");
  const db = getSupabaseAdmin();
  const { data: group } = await db.from("whatsapp_groups").select("name").eq("instance_id", instance.id).eq("jid", jid).maybeSingle();
  if (!group) throw new Error("Grupo não encontrado neste WhatsApp");
  const { error } = await db.from("catalog_sources").upsert({
    instance_id: instance.id,
    group_jid: jid,
    name: group.name || "",
    active: Boolean(input.active),
    is_achadinho: Boolean(input.isAchadinho),
  }, { onConflict: "instance_id,group_jid" });
  if (error) throw new Error(error.message);
  require("./catalogIngest").clearSourceCache();
  return { ok: true };
}

async function getScraperSettings() {
  const userId = requireUserId();
  const { data, error } = await getSupabaseAdmin().from("catalog_scraper_settings")
    .select("active,extractors,updated_at").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  const { normalizeExtractors } = require("./catalogIngest");
  return { settings: { active: data?.active !== false, extractors: normalizeExtractors(data?.extractors), updatedAt: data?.updated_at || null } };
}

async function saveScraperSettings(input = {}) {
  const userId = requireUserId();
  const { normalizeExtractors } = require("./catalogIngest");
  const row = { user_id: userId, active: input.active !== false, extractors: normalizeExtractors(input.extractors), updated_at: new Date().toISOString() };
  const { error } = await getSupabaseAdmin().from("catalog_scraper_settings").upsert(row, { onConflict: "user_id" });
  if (error) throw new Error(error.message);
  require("./catalogIngest").clearSourceCache();
  return getScraperSettings();
}

function previewScraper(input = {}) {
  const text = String(input.text || "").slice(0, 10000);
  if (!text.trim()) throw new Error("Cole uma mensagem de oferta para testar.");
  const { parseOfferText, normalizeExtractors } = require("./catalogIngest");
  return { preview: parseOfferText(text, normalizeExtractors(input.extractors)) };
}

/**
 * Grava no catálogo global. Se já existir oferta com o mesmo nome na mesma loja,
 * arquiva só as rivais piores — nunca arquiva a oferta que acabou de ser gravada.
 */
async function upsertCatalogOfferKeepingBest(row) {
  const db = getSupabaseAdmin();
  const payload = { ...row, status: "active" };
  const { error } = await db.from("catalog_offers").upsert(payload, { onConflict: "dedupe_key" });
  if (error) throw new Error(error.message);

  const title = payload.title || payload.name || "";
  const store = payload.store || "";
  const key = offerTitleKey(title, store);
  if (!key) return { saved: true, keptBest: true };

  const tip = String(title).trim().slice(0, 48).replace(/%/g, "");
  let rivals = [];
  if (tip.length >= 8) {
    const { data } = await db
      .from("catalog_offers")
      .select("id,dedupe_key,title,store,price,old_price,image_url,coupon,quality_score,updated_at,last_seen_at,status")
      .eq("store", store)
      .eq("status", "active")
      .ilike("title", `%${tip}%`)
      .limit(40);
    rivals = data || [];
  }
  const same = rivals.filter((r) => offerTitleKey(r.title, r.store) === key);
  const mine = same.find((r) => r.dedupe_key === payload.dedupe_key) || {
    ...payload,
    name: title,
    original_price: payload.old_price,
  };
  // Só arquiva rivais que NÃO são melhores que a captura atual (a recém-salva sempre fica ativa).
  const losers = same.filter((r) => r.dedupe_key !== payload.dedupe_key && !isBetterOffer(r, mine));
  if (losers.length) {
    const { error: archiveError } = await db
      .from("catalog_offers")
      .update({ status: "superseded", last_seen_at: new Date().toISOString() })
      .in("id", losers.map((r) => r.id));
    if (archiveError) throw new Error(archiveError.message);
  }
  return { saved: true, keptBest: true, superseded: losers.length };
}

module.exports = {
  listCatalogOffers,
  catalogAffiliateLink,
  listCatalogSources,
  saveCatalogSource,
  getScraperSettings,
  saveScraperSettings,
  previewScraper,
  clearAffiliateLinkCache,
  resolveAffiliateForRow,
  offerTitleKey,
  isBetterOffer,
  pickBestOffersByTitle,
  offerRank,
  upsertCatalogOfferKeepingBest,
};
