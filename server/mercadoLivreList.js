"use strict";

// Imports the public products from each user's Mercado Livre affiliate list.
// The list URL is read from Lojas; no browser/HAR session is used here.
const crypto = require("crypto");
const { getSupabaseAdmin } = require("./auth");

const ALLOWED_HOSTS = ["mercadolivre.com.br", "mercadolivre.com", "meli.la"];
const MAX_REDIRECTS = 6;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 25_000;

function isMercadoLivreHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^www\./, "");
  return ALLOWED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function decodeHtml(value = "") {
  return String(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&eacute;/gi, "é")
    .replace(/&aacute;/gi, "á")
    .replace(/&iacute;/gi, "í")
    .replace(/&oacute;/gi, "ó")
    .replace(/&uacute;/gi, "ú")
    .replace(/&atilde;/gi, "ã")
    .replace(/&otilde;/gi, "õ")
    .replace(/&ccedil;/gi, "ç")
    .replace(/\s+/g, " ")
    .trim();
}

function attribute(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = tag.match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])(.*?)\\1`, "i"));
  return match?.[2] || "";
}

function moneyFromHtml(fragment = "") {
  const fraction = fragment.match(/class=["'][^"']*andes-money-amount__fraction[^"']*["'][^>]*>([\d.,]+)</i)?.[1];
  if (!fraction) return 0;
  const cents = fragment.match(/class=["'][^"']*andes-money-amount__cents[^"']*["'][^>]*>(\d{1,2})</i)?.[1] || "00";
  const integer = fraction.replace(/\./g, "").replace(/,/g, "");
  const value = Number(`${integer}.${cents.padEnd(2, "0").slice(0, 2)}`);
  return Number.isFinite(value) ? value : 0;
}

function canonicalProductUrl(raw) {
  try {
    const url = new URL(String(raw || "").replace(/&amp;/g, "&"));
    if (url.protocol !== "https:" || !isMercadoLivreHost(url.hostname)) return "";
    const path = decodeURIComponent(url.pathname);
    if (!/MLB(?:U\d+|-?\d+)/i.test(path)) return "";
    return `${url.origin}${url.pathname}`.replace(/\/$/, "");
  } catch (_) {
    return "";
  }
}

function imageFromCard(card = "") {
  for (const match of card.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const raw = attribute(tag, "data-src") || attribute(tag, "src") || attribute(tag, "data-srcset").split(/\s+/)[0] || "";
    const url = raw.replace(/&amp;/g, "&");
    if (/^https:\/\//i.test(url) && !/transparent|placeholder/i.test(url)) return url;
  }
  return "";
}

function parseProductCards(html) {
  const titleAnchors = [...html.matchAll(/<a\b(?=[^>]*\bclass=(["'])[^"']*\bpoly-component__title\b[^"']*\1)[^>]*>([\s\S]*?)<\/a>/gi)];
  const found = new Map();
  for (let i = 0; i < titleAnchors.length; i += 1) {
    const match = titleAnchors[i];
    const fullAnchor = match[0];
    const productUrl = canonicalProductUrl(attribute(fullAnchor.match(/^<a\b[^>]*>/i)?.[0] || "", "href"));
    const title = decodeHtml(match[2]);
    if (!productUrl || !title) continue;

    const card = html.slice(match.index, titleAnchors[i + 1]?.index || html.length);
    const currentAt = card.search(/class=["'][^"']*poly-price__current/i);
    const currentBlock = currentAt >= 0 ? card.slice(currentAt) : card;
    const price = moneyFromHtml(currentBlock);
    const oldBlock = card.match(/<s\b[^>]*poly-price__previous[^>]*>[\s\S]*?<\/s>/i)?.[0] || "";
    const oldPrice = moneyFromHtml(oldBlock);
    if (!price) continue;
    const discountText = decodeHtml(card.match(/class=["'][^"']*(?:poly-price__disc-label|poly-component__highlight)[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1] || "");
    const imageStart = html.lastIndexOf("<img", match.index);
    const imageEnd = imageStart >= 0 ? html.indexOf(">", imageStart) + 1 : 0;
    const imageUrl = imageStart >= 0 && imageEnd > imageStart
      ? imageFromCard(html.slice(imageStart, imageEnd))
      : "";
    const product = {
      store: "mercadolivre",
      name: title.slice(0, 300),
      price: Math.round(price * 100) / 100,
      originalPrice: oldPrice > price ? Math.round(oldPrice * 100) / 100 : 0,
      coupon: "",
      info: discountText ? `Mercado Livre: ${discountText}` : "",
      cta: "",
      imageUrl,
      url: productUrl,
    };
    const key = productUrl.toLowerCase();
    const existing = found.get(key);
    if (!existing || product.price < existing.price) found.set(key, product);
  }
  return [...found.values()];
}

async function fetchPublicList(rawUrl, fetchImpl = fetch) {
  let current;
  try { current = new URL(String(rawUrl || "")); } catch (_) { throw new Error("O Link da lista do Mercado Livre está inválido."); }
  if (current.protocol !== "https:" || !isMercadoLivreHost(current.hostname)) {
    throw new Error("O Link da lista precisa ser um endereço seguro do Mercado Livre.");
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isMercadoLivreHost(current.hostname)) throw new Error("A lista redirecionou para outro domínio.");
    const response = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; Shopylitcs/1.0)", accept: "text/html,application/xhtml+xml" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) throw new Error("Não foi possível abrir o Link da lista do Mercado Livre.");
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) throw new Error(`Mercado Livre respondeu HTTP ${response.status} ao abrir a lista.`);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_HTML_BYTES) throw new Error("A página da lista excedeu o tamanho esperado.");
    const html = await response.text();
    if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error("A página da lista excedeu o tamanho esperado.");
    return { html, url: current.toString() };
  }
  throw new Error("A lista excedeu o limite de redirecionamentos.");
}

function sameProduct(existing, product) {
  return existing.name === product.name
    && Number(existing.price || 0) === product.price
    && Number(existing.original_price || 0) === product.originalPrice
    && String(existing.image_url || "") === product.imageUrl
    && String(existing.info || "") === product.info
    && existing.status === "active";
}

function buildRow(userId, product, createdAt = new Date().toISOString()) {
  const canonical = canonicalProductUrl(product.url);
  const externalKey = crypto.createHash("sha256").update(`mercadolivre_list|${canonical}`).digest("hex");
  return {
    user_id: userId,
    store: "mercadolivre",
    name: product.name,
    price: product.price,
    original_price: product.originalPrice,
    coupon: "",
    info: product.info,
    cta: "",
    image_url: product.imageUrl,
    product_url: canonical,
    affiliate_url: "",
    caption: "",
    is_achadinho: false,
    source: "mercadolivre_list",
    status: "active",
    external_key: externalKey,
    send_mode: "save",
    group_ids: [],
    payload: { source: "mercadolivre_list" },
    created_at: createdAt,
    updated_at: createdAt,
  };
}

async function syncMercadoLivreList(userId, listLink) {
  const { html } = await fetchPublicList(listLink);
  const products = parseProductCards(html);
  if (!products.length) throw new Error("A lista abriu, mas não encontrei produtos com título e preço. Nenhum item existente foi alterado.");

  const db = getSupabaseAdmin();
  const { data: rows, error } = await db.from("extension_products")
    .select("id,external_key,name,price,original_price,image_url,info,status,created_at")
    .eq("user_id", userId).eq("source", "mercadolivre_list").limit(1000);
  if (error) throw new Error(error.message);
  const existingByKey = new Map((rows || []).map((row) => [row.external_key, row]));
  const seen = new Set();
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  const now = new Date().toISOString();

  for (const product of products) {
    const row = buildRow(userId, product, now);
    seen.add(row.external_key);
    const existing = existingByKey.get(row.external_key);
    if (!existing) {
      const { error: insertError } = await db.from("extension_products").insert(row);
      if (insertError) throw new Error(insertError.message);
      added += 1;
      continue;
    }
    if (sameProduct(existing, product)) {
      unchanged += 1;
      continue;
    }
    delete row.created_at;
    const { error: updateError } = await db.from("extension_products").update(row).eq("id", existing.id).eq("user_id", userId);
    if (updateError) throw new Error(updateError.message);
    updated += 1;
  }

  return { userId, found: products.length, added, updated, unchanged };
}

async function syncConfiguredMercadoLivreLists() {
  const db = getSupabaseAdmin();
  const { data, error } = await db.from("affiliate_stores")
    .select("user_id,config,active").eq("store", "mercadolivre").limit(1000);
  if (error) throw new Error(error.message);
  const results = [];
  for (const row of data || []) {
    const config = row.config || {};
    if (row.active === false || !String(config.listLink || "").trim()) continue;
    try {
      const result = await syncMercadoLivreList(row.user_id, config.listLink);
      results.push({ ...result, ok: true });
      console.log(`[mercadoLivreList] ${result.found} itens; ${result.added} novos; ${result.updated} atualizados; ${result.unchanged} sem alteração`);
    } catch (err) {
      results.push({ userId: row.user_id, ok: false, error: String(err.message || err).slice(0, 300) });
      console.warn("[mercadoLivreList] importação falhou:", err.message || err);
    }
  }
  return { configured: results.length, imported: results.filter((r) => r.ok).length, results };
}

module.exports = { syncMercadoLivreList, syncConfiguredMercadoLivreLists, parseProductCards, canonicalProductUrl, _test: { decodeHtml, moneyFromHtml, buildRow, sameProduct, fetchPublicList } };
