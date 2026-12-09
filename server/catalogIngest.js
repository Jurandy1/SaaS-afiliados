"use strict";

// Raspador do catálogo global: lê as mensagens dos grupos de WhatsApp que o admin marcou como fonte,
// tira o link de afiliado de quem postou e guarda a oferta limpa. Cada cliente gera o próprio link depois.

const crypto = require("crypto");
const { getSupabase } = require("./supabase");
const { runWithUser } = require("./auth");
const { detectStore, expandShortLink, ENABLED_STORES } = require("./affiliateStores");

const SOURCE_CACHE_MS = 60_000;
const IMAGE_BUCKET = "catalog";
let sourceCache = { at: 0, byKey: new Map() };
let settingsCache = { at: 0, byUser: new Map() };
let bucketReady = false;

const DEFAULT_EXTRACTORS = Object.freeze({
  title: true, price: true, oldPrice: true, coupon: true,
  freeShipping: true, paymentOption: true, image: true,
});

// Nota de 0 a 100 usada para priorizar ofertas realmente úteis no Radar.
// Desconto é o sinal principal; cupom, frete e imagem aumentam a confiança.
function offerQualityScore(offer = {}) {
  const price = Number(offer.price || offer.price_value || 0);
  const oldPrice = Number(offer.oldPrice || offer.old_price || 0);
  const discount = price > 0 && oldPrice > price
    ? Math.min(80, Math.max(0, ((oldPrice - price) / oldPrice) * 100))
    : 0;
  let score = discount;
  if (String(offer.coupon || "").trim()) score += 10;
  if (offer.freeShipping === true || offer.free_shipping === true) score += 6;
  if (String(offer.imageUrl || offer.image_url || "").trim()) score += 4;
  if (price > 0) score += 2;
  return Math.round(Math.min(100, Math.max(0, score)) * 100) / 100;
}

function normalizeExtractors(value = {}) {
  return Object.fromEntries(Object.keys(DEFAULT_EXTRACTORS).map((key) => [key, value[key] !== false]));
}

async function loadScraperSettings(userId) {
  if (Date.now() - settingsCache.at < SOURCE_CACHE_MS && settingsCache.byUser.has(userId)) return settingsCache.byUser.get(userId);
  const { data } = await getSupabase().from("catalog_scraper_settings").select("active,extractors").eq("user_id", userId).maybeSingle();
  const settings = { active: data?.active !== false, extractors: normalizeExtractors(data?.extractors) };
  settingsCache.byUser.set(userId, settings);
  settingsCache.at = Date.now();
  return settings;
}

async function loadSources() {
  if (Date.now() - sourceCache.at < SOURCE_CACHE_MS) return sourceCache.byKey;
  const { data, error } = await getSupabase().from("catalog_sources").select("*").eq("active", true);
  if (error) throw new Error(error.message);
  const byKey = new Map();
  for (const row of data || []) byKey.set(`${row.instance_id}|${row.group_jid}`, row);
  sourceCache = { at: Date.now(), byKey };
  return byKey;
}

function clearSourceCache() {
  sourceCache = { at: 0, byKey: new Map() };
  settingsCache = { at: 0, byUser: new Map() };
}

function messageBody(message = {}) {
  return String(
    message.conversation || message.extendedTextMessage?.text || message.imageMessage?.caption
    || message.videoMessage?.caption || "",
  ).trim();
}

const URL_RE = /https?:\/\/[^\s<>"'*_~]+/gi;

function cleanUrl(url) {
  return String(url || "").replace(/[).,;!?]+$/, "");
}

function parseMoney(raw) {
  let text = String(raw || "").replace(/\s/g, "");
  if (!text) return 0;
  if (/,\d{1,2}$/.test(text)) text = text.replace(/\./g, "").replace(",", ".");
  else if (/\.\d{3}$/.test(text)) text = text.replace(/\./g, "");
  const value = Number(text.replace(/[^\d.]/g, ""));
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

// "R$ 1.299,90", "R$10", "por 49,90"
const MONEY_RE = /R\$\s*([\d.]+(?:,\d{1,2})?)/gi;

function stripDecor(line) {
  return String(line || "")
    .replace(/[*_~`]/g, "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

const NOT_TITLE = /^(de|por|apenas|cupom|cupons?|link|compre|comprar|acesse|frete|pre[cç]o|valor|r\$|🔗|👉|resgate|use o cupom|parcel|em at[eé]|à vista|a vista|pix|oferta|promo[cç][aã]o|corre|ofert[aã]o)/i;

function manualValue(raw, aliases) {
  const tag = aliases.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return String(raw || "").match(new RegExp(`^\\s*\\[(?:${tag})\\]\\s*(.+)$`, "im"))?.[1]?.trim() || "";
}

function parseOfferText(text, extractors = DEFAULT_EXTRACTORS) {
  const raw = String(text || "");
  const enabled = normalizeExtractors(extractors);
  const urls = [...raw.matchAll(URL_RE)].map((m) => cleanUrl(m[0]));
  const lines = raw.split(/\r?\n/).map((line) => ({ raw: line, clean: stripDecor(line.replace(URL_RE, "")) }));

  let price = 0;
  let oldPrice = 0;
  for (const { raw: line } of lines) {
    const amounts = [...line.matchAll(MONEY_RE)].map((m) => parseMoney(m[1])).filter((v) => v > 0);
    if (!amounts.length) continue;
    if (amounts.length >= 2 && /(\bde\b|~|antes)[\s\S]*\bpor\b/i.test(line)) {
      oldPrice = oldPrice || Math.max(...amounts);
      price = price || Math.min(...amounts);
      continue;
    }
    if (/\bde\b|antes|era|~/i.test(line) && !/\bpor\b/i.test(line)) oldPrice = oldPrice || Math.max(...amounts);
    else if (/\bpor\b|apenas|agora|sai|pague|à vista|a vista|pix/i.test(line)) price = price || Math.min(...amounts);
    else if (!price) price = Math.min(...amounts);
    else if (!oldPrice && Math.max(...amounts) > price) oldPrice = Math.max(...amounts);
  }
  if (oldPrice && price && oldPrice < price) [price, oldPrice] = [oldPrice, price];
  if (oldPrice === price) oldPrice = 0;

  const manualPrice = parseMoney(manualValue(raw, ["p", "preco", "preço"]));
  const manualOldPrice = parseMoney(manualValue(raw, ["d", "de", "preco_antigo", "preço_antigo"]));
  if (manualPrice) price = manualPrice;
  if (manualOldPrice) oldPrice = manualOldPrice;
  let coupon = manualValue(raw, ["c", "cupom"])
    || (raw.match(/cupo(?:m|ns?)\s*(?:de\s+desconto)?\s*[:\-–]?\s*\*?_?([A-Z0-9][A-Z0-9_-]{3,24})\b/i) || [])[1] || "";
  const manualShipping = manualValue(raw, ["f", "frete"]);
  const freeShipping = manualShipping ? /gr[aá]tis|free|sim|yes|1/i.test(manualShipping) : /frete\s+gr[aá]tis/i.test(raw);
  const manualPayment = manualValue(raw, ["pg", "pagamento", "payment"]);
  const installments = (raw.match(/(?:em\s+at[eé]\s+|\b)(\d{1,2})\s*x(?:\s+de\s+R\$\s*[\d.,]+)?(?:\s+sem\s+juros)?/i) || [])[1];
  const paymentOption = manualPayment || (/\bpix\b/i.test(raw) ? "no PIX" : (installments ? `em ${installments}x${/sem\s+juros/i.test(raw) ? " sem juros" : ""}` : ""));

  // Título: a linha com mais letras entre as primeiras, que não seja preço, cupom ou chamada.
  // Frases de chamada em CAIXA ALTA ("TÁ RESOLVIDO!") perdem para o nome do produto.
  let title = "";
  let best = 0;
  for (const { clean } of lines.slice(0, 8)) {
    if (!clean || NOT_TITLE.test(clean) || /R\$/.test(clean)) continue;
    const letters = (clean.match(/\p{L}/gu) || []).length;
    const upper = (clean.match(/\p{Lu}/gu) || []).length;
    const isHook = letters >= 6 && upper / letters > 0.8 || /!{1,}\s*$/.test(clean);
    const score = isHook ? letters * 0.3 : letters;
    if (letters >= 6 && score > best) { best = score; title = clean; }
  }
  title = manualValue(raw, ["t", "titulo", "título"]) || title;
  return {
    urls,
    title: enabled.title ? title.slice(0, 200) : "",
    price: enabled.price ? price : 0,
    oldPrice: enabled.oldPrice ? oldPrice : 0,
    coupon: enabled.coupon ? coupon.toUpperCase().slice(0, 40) : "",
    freeShipping: enabled.freeShipping ? freeShipping : false,
    paymentOption: enabled.paymentOption ? paymentOption.slice(0, 80) : "",
  };
}

const SHOPEE_SHORT = new Set(["shope.ee", "s.shopee.com.br"]);

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; }
}

async function followRedirects(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { redirect: "follow", signal: controller.signal, headers: { "user-agent": "Mozilla/5.0" } });
    clearTimeout(timer);
    res.body?.cancel?.().catch?.(() => {});
    return res.url || url;
  } catch (_) {
    return url;
  }
}

// Endereço "limpo" do produto: sem parâmetros de afiliado de quem postou.
function canonicalProduct(store, url) {
  let parsed;
  try { parsed = new URL(url); } catch (_) { return null; }
  const path = decodeURIComponent(parsed.pathname);
  if (store === "shopee") {
    const m = path.match(/-i\.(\d+)\.(\d+)/) || path.match(/\/product\/(\d+)\/(\d+)/) || path.match(/\/[^/]+\/(\d+)\/(\d+)/);
    if (!m) return null;
    return { url: `https://shopee.com.br/product/${m[1]}/${m[2]}`, shopId: m[1], itemId: m[2] };
  }
  if (store === "amazon") {
    const m = path.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i);
    if (!m) return null;
    return { url: `https://www.amazon.com.br/dp/${m[1].toUpperCase()}` };
  }
  if (store === "aliexpress") {
    const m = path.match(/\/item\/(\d+)/);
    if (!m) return null;
    return { url: `https://pt.aliexpress.com/item/${m[1]}.html` };
  }
  if (store === "mercadolivre") {
    // Páginas de lista ou social não são um produto.
    if (!/MLB-?\d+/i.test(path + parsed.search)) return null;
    return { url: `${parsed.origin}${parsed.pathname}` };
  }
  return { url: `${parsed.origin}${parsed.pathname}` };
}

async function resolveProduct(url) {
  let target = url;
  if (SHOPEE_SHORT.has(hostOf(target))) target = await followRedirects(target);
  else target = await expandShortLink(target);
  // Links de afiliado da Shopee às vezes chegam como redirecionamento com o destino no parâmetro.
  const store = detectStore(target);
  if (!store || !ENABLED_STORES.has(store)) return null;
  const canonical = canonicalProduct(store, target);
  return canonical ? { store, ...canonical } : null;
}

async function ensureBucket() {
  if (bucketReady) return;
  const storage = getSupabase().storage;
  const { data } = await storage.getBucket(IMAGE_BUCKET);
  if (!data) {
    const { error } = await storage.createBucket(IMAGE_BUCKET, { public: true });
    if (error && !/exist/i.test(error.message)) throw new Error(error.message);
  }
  bucketReady = true;
}

async function storeImage(dataUrl, key) {
  const m = String(dataUrl || "").match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return "";
  await ensureBucket();
  const ext = m[1].includes("png") ? "png" : m[1].includes("webp") ? "webp" : "jpg";
  const path = `offers/${key}.${ext}`;
  const { error } = await getSupabase().storage.from(IMAGE_BUCKET)
    .upload(path, Buffer.from(m[2], "base64"), { contentType: m[1], upsert: true });
  if (error) throw new Error(error.message);
  return getSupabase().storage.from(IMAGE_BUCKET).getPublicUrl(path).data.publicUrl || "";
}

async function shopeeDetails(ownerUserId, shopId, itemId) {
  try {
    const { queryProductOffer, normalizeShopeeProduct } = require("./backup");
    const node = await runWithUser({ id: ownerUserId }, () => queryProductOffer(itemId, shopId));
    return node ? normalizeShopeeProduct(node) : null;
  } catch (err) {
    console.warn("[catálogo shopee]", err.message || err);
    return null;
  }
}

async function ingestCatalogMessage(instance, payload, { downloadImage } = {}) {
  const info = payload?.event?.Info || {};
  const chat = String(info.Chat || "");
  if (!chat.endsWith("@g.us")) return { skipped: "not_group" };
  const sources = await loadSources();
  const source = sources.get(`${instance.id}|${chat}`);
  if (!source) return { skipped: "not_source" };

  const scraper = await loadScraperSettings(instance.user_id);
  if (!scraper.active) return { skipped: "scraper_disabled" };

  const message = payload.event.Message || {};
  const text = messageBody(message);
  const parsed = parseOfferText(text, scraper.extractors);
  if (!parsed.urls.length) return { skipped: "no_link" };

  let product = null;
  for (const url of parsed.urls.slice(0, 3)) {
    product = await resolveProduct(url).catch(() => null);
    if (product) break;
  }
  if (!product) return { skipped: "no_product" };

  const offer = {
    title: parsed.title,
    price: parsed.price,
    oldPrice: parsed.oldPrice,
    imageUrl: "",
  };
  if (product.store === "shopee") {
    const details = await shopeeDetails(instance.user_id, product.shopId, product.itemId);
    if (details) {
      offer.title = offer.title || details.nome;
      offer.price = offer.price || details.preco;
      if (!offer.oldPrice && details.precoMax > offer.price) offer.oldPrice = details.precoMax;
      offer.imageUrl = details.imagem || "";
    }
  }
  const dedupeKey = `${product.store}:${product.url}`;
  const key = crypto.createHash("sha1").update(dedupeKey).digest("hex");
  if (scraper.extractors.image && !offer.imageUrl && message.imageMessage && downloadImage) {
    try {
      offer.imageUrl = await storeImage(await downloadImage(message.imageMessage), key);
    } catch (err) {
      console.warn("[catálogo imagem]", err.message || err);
    }
  }
  if (!offer.title) return { skipped: "no_title" };

  const now = new Date().toISOString();
  const row = {
    dedupe_key: dedupeKey,
    store: product.store,
    title: offer.title,
    price: offer.price || 0,
    old_price: offer.oldPrice || 0,
    coupon: parsed.coupon,
    free_shipping: parsed.freeShipping,
    payment_option: parsed.paymentOption || "",
    product_url: product.url,
    source_text: text.slice(0, 4000),
    is_achadinho: false,
    source_id: source.id,
    source_label: `WhatsApp: ${source.name || "grupo"}`,
    message_id: String(info.ID || ""),
    status: "active",
    last_seen_at: now,
  };
  if (offer.imageUrl) row.image_url = offer.imageUrl;
  row.quality_score = offerQualityScore({ ...row, image_url: row.image_url || "" });
  // Mesmo nome na mesma loja: fica a melhor oferta (desconto/imagem/cupom).
  const { upsertCatalogOfferKeepingBest } = require("./catalog");
  await upsertCatalogOfferKeepingBest(row);
  return { saved: true, store: product.store, title: row.title };
}

module.exports = { ingestCatalogMessage, parseOfferText, canonicalProduct, clearSourceCache, normalizeExtractors, offerQualityScore, DEFAULT_EXTRACTORS };
