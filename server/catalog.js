"use strict";

const { getSupabaseAdmin, requireUserId } = require("./auth");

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

function publicOffer(row) {
  return {
    id: row.id,
    store: row.store || "",
    title: row.name || "",
    price: Number(row.price || 0),
    oldPrice: Number(row.original_price || 0),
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
  };
}

async function listCatalogOffers(params = {}) {
  const userId = requireUserId();
  const page = clamp(params.page, 1, 100000, 1);
  const limit = clamp(params.limit, 12, 120, 12);
  const from = (page - 1) * limit;
  const search = safeSearch(params.search);

  // Catálogo global (raspador) + o que o próprio usuário salvou pela extensão.
  let query = getSupabaseAdmin()
    .from("catalog_feed")
    .select("id,owner_user_id,store,name,price,original_price,coupon,info,cta,image_url,product_url,affiliate_url,caption,is_achadinho,source,status,created_at,updated_at", { count: "exact" })
    .or(`owner_user_id.is.null,owner_user_id.eq.${userId}`)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .range(from, from + limit - 1);

  if (search) query = query.or(`name.ilike.%${search}%,store.ilike.%${search}%`);

  const { data, error, count } = await query;
  if (error) throw new Error(error.message);
  const total = Number(count || 0);
  return {
    offers: (data || []).map(publicOffer),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    achadinhos: false,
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
    .or(`owner_user_id.is.null,owner_user_id.eq.${userId}`)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Oferta não encontrada");
  const { buildAffiliateLink, shopeeCouponLink } = require("./affiliateStores");
  const result = data.affiliate_url
    ? { url: data.affiliate_url, affiliated: true, store: "" }
    : await buildAffiliateLink(data.product_url, { userId });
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

module.exports = { listCatalogOffers, catalogAffiliateLink, listCatalogSources, saveCatalogSource, getScraperSettings, saveScraperSettings, previewScraper };
