"use strict";

const crypto = require("crypto");
const { getSupabaseAdmin, requireUserId } = require("./auth");
const { listGroups, createCampaign } = require("./whatsapp");

const TOKEN_PREFIX = "shx_";

function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function tokenHint(token) {
  const value = String(token || "");
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : "";
}

async function getExtensionTokenStatus(userId = requireUserId()) {
  const { data, error } = await getSupabaseAdmin()
    .from("extension_tokens")
    .select("id,token_hint,created_at,last_used_at")
    .eq("user_id", userId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return {
    configured: Boolean(data),
    hint: data?.token_hint || "",
    createdAt: data?.created_at || null,
    lastUsedAt: data?.last_used_at || null,
  };
}

async function rotateExtensionToken() {
  const userId = requireUserId();
  const db = getSupabaseAdmin();
  const now = new Date().toISOString();
  const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  const id = crypto.randomUUID();
  const { error } = await db.from("extension_tokens").insert({
    id,
    user_id: userId,
    token_hash: tokenHash(token),
    token_hint: tokenHint(token),
    created_at: now,
  });
  if (error) throw new Error(error.message);
  await db.from("extension_tokens")
    .update({ revoked_at: now })
    .eq("user_id", userId)
    .is("revoked_at", null)
    .neq("id", id);
  return { token, ...(await getExtensionTokenStatus(userId)) };
}

async function revokeExtensionToken() {
  const userId = requireUserId();
  const { error } = await getSupabaseAdmin()
    .from("extension_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("revoked_at", null);
  if (error) throw new Error(error.message);
  return { configured: false, hint: "", createdAt: null, lastUsedAt: null };
}

async function verifyExtensionToken(token) {
  const raw = String(token || "").trim();
  if (!raw.startsWith(TOKEN_PREFIX) || raw.length < 40) return null;
  const db = getSupabaseAdmin();
  const { data, error } = await db
    .from("extension_tokens")
    .select("id,user_id")
    .eq("token_hash", tokenHash(raw))
    .is("revoked_at", null)
    .maybeSingle();
  if (error || !data?.user_id) return null;

  db.from("extension_tokens")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", data.id)
    .then(() => {}, () => {});

  let email = "";
  try {
    const result = await db.auth.admin.getUserById(data.user_id);
    email = result?.data?.user?.email || "";
  } catch (_) { /* o ID já foi validado pelo token persistido */ }
  return { id: data.user_id, email, extension: true };
}

async function getExtensionData() {
  const groups = (await listGroups()).filter((group) => group.active && !group.archived);
  let stores = [];
  try {
    const { listStores } = require("./affiliateStores");
    stores = (await listStores())
      .filter((s) => s.configured && s.active)
      .map((s) => ({ id: s.id, name: s.name, configured: true, active: true }));
  } catch (_) { /* Lojas indisponíveis não quebram a captura */ }
  return {
    groups: groups.map((group) => ({
      id: group.id,
      name: group.name,
      participants: Number(group.participants_count || 0),
    })),
    stores,
  };
}

function cleanText(value, max) {
  return String(value || "").trim().slice(0, max);
}

function cleanPrice(value) {
  const normalized = String(value ?? "").replace(/[^\d,.-]/g, "").replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".");
  const number = Number(normalized);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function cleanUrl(value, max = 1500) {
  const text = cleanText(value, max);
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch (_) {
    return "";
  }
}

function buildMessage(product) {
  const rows = [`*${product.name}*`];
  if (product.originalPrice > product.price) rows.push(`De: ~R$ ${product.originalPrice.toFixed(2).replace(".", ",")}~`);
  rows.push(`Por: *R$ ${product.price.toFixed(2).replace(".", ",")}*`);
  if (product.coupon) rows.push(`Cupom: *${product.coupon}*`);
  if (product.info) rows.push(product.info);
  if (product.cta) rows.push(product.cta);
  rows.push(product.affiliateUrl || product.url);
  return rows.filter(Boolean).join("\n");
}

function canonicalProductUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return `${url.origin}${url.pathname}`.replace(/\/$/, "");
  } catch (_) {
    return String(value || "").split(/[?#]/)[0];
  }
}

function normalizeExtensionProduct(input = {}) {
  const product = {
    name: cleanText(input.name, 300),
    price: cleanPrice(input.price),
    originalPrice: cleanPrice(input.originalPrice),
    coupon: cleanText(input.coupon, 100),
    info: cleanText(input.info, 1200),
    cta: cleanText(input.cta, 500),
    image: cleanUrl(input.image),
    url: cleanUrl(input.url),
    affiliateUrl: cleanUrl(input.affiliateUrl),
    store: cleanText(input.store, 120),
    isAchadinho: input.isAchadinho === true || input.isAchadinho === "true",
  };
  try {
    const { detectStore, normalizeStoreId } = require("./affiliateStores");
    product.store = detectStore(product.url) || normalizeStoreId(product.store) || product.store;
  } catch (_) { /* mantém o store da extensão */ }
  product.isAchadinho = product.store === "shopee" && product.isAchadinho;
  return product;
}

/** Catálogo global (Radar): título/preço/URL da loja, sem o link afiliado de quem capturou. */
async function upsertGlobalCatalogOffer(product) {
  if (!product?.name || !product?.url || !product?.store) return { saved: false, reason: "dados_incompletos" };
  const { canonicalProduct, offerQualityScore } = require("./catalogIngest");
  const canonical = canonicalProduct(product.store, product.url);
  const productUrl = canonical?.url || product.url;
  const dedupeKey = `${product.store}:${productUrl}`;
  const now = new Date().toISOString();
  const row = {
    dedupe_key: dedupeKey,
    store: product.store,
    title: product.name,
    price: Number(product.price || 0),
    old_price: Number(product.originalPrice || 0),
    coupon: product.coupon || "",
    image_url: product.image || "",
    product_url: productUrl,
    source_text: String(product.info || "").slice(0, 4000),
    is_achadinho: Boolean(product.isAchadinho),
    source_label: "Extensão Shopylitcs",
    status: "active",
    last_seen_at: now,
  };
  row.quality_score = offerQualityScore(row);
  const { upsertCatalogOfferKeepingBest } = require("./catalog");
  await upsertCatalogOfferKeepingBest(row);
  return { saved: true, dedupeKey, store: product.store };
}

/** Grava na conta (extension_products) o que a extensão puxou — atualiza se o mesmo produto já existir. */
async function upsertUserExtensionProduct(product, input = {}, { sendMode = "save", groupIds = [] } = {}) {
  const userId = requireUserId();
  const caption = buildMessage(product);
  const externalKey = crypto.createHash("sha256")
    .update(`${product.store}|${canonicalProductUrl(product.url)}`)
    .digest("hex");
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    user_id: userId,
    store: product.store,
    name: product.name,
    price: product.price,
    original_price: product.originalPrice,
    coupon: product.coupon,
    info: product.info,
    cta: product.cta,
    image_url: product.image,
    product_url: product.url,
    affiliate_url: product.affiliateUrl || "",
    caption,
    is_achadinho: product.isAchadinho,
    source: "extension",
    status: "active",
    external_key: externalKey,
    send_mode: sendMode,
    group_ids: groupIds,
    payload: input,
    created_at: now,
    updated_at: now,
  };
  const db = getSupabaseAdmin();
  const { data: existing } = await db.from("extension_products")
    .select("id,affiliate_url")
    .eq("user_id", userId)
    .eq("external_key", externalKey)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existing?.id) {
    record.id = existing.id;
    delete record.created_at;
    // Captura sem link novo: preserva o afiliado já salvo.
    if (!record.affiliate_url && existing.affiliate_url) record.affiliate_url = existing.affiliate_url;
    const { error } = await db.from("extension_products").update(record).eq("id", existing.id).eq("user_id", userId);
    if (error) throw new Error(error.message);
  } else {
    const { error } = await db.from("extension_products").insert(record);
    if (error) throw new Error(error.message);
  }
  return { productId: record.id, caption, externalKey };
}

/** Persistência automática ao capturar (não exige clicar em Salvar). */
async function persistCapturedProduct(input = {}) {
  const product = normalizeExtensionProduct(input);
  if (!product.name) throw new Error("Informe o título do produto");
  if (!product.url) throw new Error("A página do produto não foi identificada");
  if (!product.store) throw new Error("Loja não identificada");
  // Preço 0 só na captura automática (página ainda carregando); no Salvar exigimos preço.
  const global = await upsertGlobalCatalogOffer(product);
  const user = await upsertUserExtensionProduct(product, input, { sendMode: "capture", groupIds: [] });
  return {
    productId: user.productId,
    catalogSaved: Boolean(global.saved),
    message: "Oferta gravada no banco (Radar + sua conta).",
  };
}

async function saveExtensionProduct(input = {}) {
  const product = normalizeExtensionProduct(input);
  if (!product.name) throw new Error("Informe o título do produto");
  if (!product.price) throw new Error("Informe um preço válido");
  if (!product.url) throw new Error("A página do produto não foi identificada");
  if (!product.affiliateUrl) throw new Error("Informe ou gere o link de afiliado");

  const sendMode = input.sendMode === "whatsapp" ? "whatsapp" : "save";
  const groupIds = [...new Set((Array.isArray(input.groupIds) ? input.groupIds : []).map(String).filter(Boolean))];
  if (sendMode === "whatsapp" && !groupIds.length) throw new Error("Selecione ao menos um grupo do WhatsApp");

  // Sempre alimenta o catálogo global para os outros usuários gerarem o link deles.
  await upsertGlobalCatalogOffer(product);
  const { productId, caption } = await upsertUserExtensionProduct(product, input, { sendMode, groupIds });
  const record = { id: productId };

  let campaign = null;
  if (sendMode === "whatsapp") {
    campaign = await createCampaign({
      title: product.name,
      message: caption,
      link: product.affiliateUrl,
      mediaType: product.image ? "image" : "text",
      mediaUrl: product.image || undefined,
      groupIds,
      product: {
        itemId: record.id,
        nome: product.name,
        preco: product.price,
        precoOriginal: product.originalPrice,
        desconto_pct: product.originalPrice > product.price
          ? Math.round((1 - product.price / product.originalPrice) * 100)
          : 0,
        imagem: product.image,
        loja: product.store,
      },
    });
  } else {
    // Quando há WhatsApp conectado, o produto também aparece como rascunho no editor do SaaS.
    try {
      campaign = await createCampaign({
        draft: true,
        title: product.name,
        message: caption,
        link: product.affiliateUrl,
        mediaType: product.image ? "image" : "text",
        mediaUrl: product.image || undefined,
        groupIds: [],
        product: {
          itemId: record.id,
          nome: product.name,
          preco: product.price,
          precoOriginal: product.originalPrice,
          imagem: product.image,
          loja: product.store,
        },
      });
    } catch (_) { /* salvar o produto não depende de uma conexão ativa do WhatsApp */ }
  }
  if (campaign?.campaignId) {
    await getSupabaseAdmin().from("extension_products")
      .update({ campaign_id: campaign.campaignId, updated_at: new Date().toISOString() })
      .eq("id", record.id);
  }

  return {
    productId: record.id,
    campaignId: campaign?.campaignId || null,
    sent: sendMode === "whatsapp" && Boolean(campaign),
    catalogSaved: true,
    message: sendMode === "whatsapp"
      ? "Divulgação adicionada à fila do WhatsApp"
      : (campaign ? "Oferta salva no banco e como rascunho no WhatsApp" : "Oferta gravada no banco (Radar + sua conta)"),
  };
}

module.exports = {
  getExtensionTokenStatus,
  rotateExtensionToken,
  revokeExtensionToken,
  persistCapturedProduct,
  verifyExtensionToken,
  getExtensionData,
  saveExtensionProduct,
};
