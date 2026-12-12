"use strict";

// Achadinhos Shopee: vêm direto da API de afiliados da Shopee, com as credenciais do próprio usuário.
// Nada é raspado de grupo: são produtos baratos, bem avaliados, que vendem bastante e estão com desconto.

const { requireUserId, getSupabaseAdmin } = require("./auth");
const { shopeeGraphql } = require("./shopee");

const CATEGORIES = [
  { id: "", label: "Todos", keyword: "" },
  { id: "casa", label: "Casa", keyword: "casa" },
  { id: "cozinha", label: "Cozinha", keyword: "cozinha" },
  { id: "organizacao", label: "Organização", keyword: "organizador" },
  { id: "beleza", label: "Beleza", keyword: "skincare" },
  { id: "moda", label: "Moda", keyword: "moda feminina" },
  { id: "eletronicos", label: "Eletrônicos", keyword: "fone bluetooth" },
  { id: "celular", label: "Celular", keyword: "acessórios celular" },
  { id: "infantil", label: "Infantil", keyword: "infantil" },
  { id: "pet", label: "Pet", keyword: "pet" },
  { id: "fitness", label: "Fitness", keyword: "academia" },
  { id: "ferramentas", label: "Ferramentas", keyword: "ferramentas" },
];

const MIN_RATING = 4.5;
const MIN_SALES = 30;
const CACHE_MS = 30 * 60_000;
const SORT_MOST_SOLD = 2;
const cache = new Map();
let sharedProductsCache = { at: 0, rows: [] };

const NODES = `itemId shopId productName productLink offerLink price priceMin priceMax
  commissionRate sales imageUrl ratingStar shopName priceDiscountRate`;

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function toOffer(node) {
  const price = Number(node.priceMin || node.price || 0);
  const discount = Math.max(0, Math.min(95, Number(node.priceDiscountRate || 0)));
  const itemId = String(node.itemId || "");
  const shopId = String(node.shopId || "");
  const rate = Number(node.commissionRate || 0);
  return {
    id: `shopee:${shopId}:${itemId}`,
    store: "shopee",
    title: String(node.productName || "").trim(),
    price: round2(price),
    oldPrice: discount > 0 ? round2(price / (1 - discount / 100)) : 0,
    discountPct: discount,
    coupon: "",
    info: "",
    cta: "",
    imageUrl: String(node.imageUrl || ""),
    productUrl: shopId && itemId ? `https://shopee.com.br/product/${shopId}/${itemId}` : String(node.productLink || ""),
    affiliateUrl: String(node.offerLink || ""),
    caption: "",
    sales: Number(node.sales || 0),
    rating: round2(node.ratingStar),
    commissionPct: round2(rate > 1 ? rate : rate * 100),
    shopName: String(node.shopName || ""),
    isAchadinho: true,
    source: "shopee_api",
    isGlobal: true,
    status: "active",
    createdAt: null,
  };
}

async function fetchPage(keyword, page) {
  const kw = keyword ? `keyword: ${JSON.stringify(keyword)}, ` : "";
  const query = `{ productOfferV2(${kw}sortType: ${SORT_MOST_SOLD}, page: ${page}, limit: 50) {
    nodes { ${NODES} } pageInfo { hasNextPage } } }`;
  const data = await shopeeGraphql(query);
  return data?.productOfferV2 || { nodes: [], pageInfo: {} };
}

// Lista filtrada (até ~100 produtos da Shopee por categoria), guardada 30 min por usuário.
async function loadAchadinhos(userId, categoryId, search) {
  const category = CATEGORIES.find((c) => c.id === categoryId) || CATEGORIES[0];
  const keyword = String(search || "").trim().slice(0, 80) || category.keyword;
  const key = `${userId}|${keyword.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.offers;

  // O coletor diário alimenta o catálogo global. Reaproveita os dados do produto
  // para todos; somente o link afiliado é resolvido por usuário mais abaixo.
  let sharedRows = sharedProductsCache.rows;
  if (!sharedRows.length || Date.now() - sharedProductsCache.at >= CACHE_MS) {
    const { data, error } = await getSupabaseAdmin().from("catalog_offers")
      .select("id,store,title,price,old_price,image_url,product_url,source_text,status,quality_score,last_seen_at")
      .eq("store", "shopee").eq("is_achadinho", true).eq("status", "active")
      .order("quality_score", { ascending: false }).order("last_seen_at", { ascending: false }).limit(1000);
    if (error) throw new Error(error.message);
    sharedRows = data || [];
    sharedProductsCache = { at: Date.now(), rows: sharedRows };
  }
  if (sharedRows.length) {
    const terms = keyword.toLocaleLowerCase("pt-BR").split(/\s+/).filter(Boolean);
    const offers = sharedRows.filter((row) => {
      const title = String(row.title || "").toLocaleLowerCase("pt-BR");
      return !terms.length || terms.every((term) => title.includes(term));
    })
      .map((row) => {
        let meta = {};
        try { meta = JSON.parse(row.source_text || "{}"); } catch (_) { /* metadados opcionais */ }
        const price = Number(row.price || 0);
        const oldPrice = Number(row.old_price || 0);
        return {
          id: row.id, store: "shopee", title: row.title || "", price, oldPrice,
          discountPct: oldPrice > price && oldPrice > 0 ? Math.round((1 - price / oldPrice) * 100) : 0,
          coupon: row.coupon || "", info: "", cta: "", imageUrl: row.image_url || "",
          productUrl: row.product_url || "", affiliateUrl: "", caption: "",
          sales: Number(meta.sales || 0), rating: round2(meta.rating),
          commissionPct: round2(Number(meta.commissionRate || 0) * (Number(meta.commissionRate || 0) <= 1 ? 100 : 1)),
          shopName: String(meta.shopName || ""), isAchadinho: true, source: "shopee_api",
          isGlobal: true, status: row.status || "active", createdAt: row.last_seen_at || null,
          _catalogRow: row,
        };
      })
      .filter((offer) => offer.title && offer.price > 0 && offer.rating >= MIN_RATING && offer.sales >= MIN_SALES)
      .sort((a, b) => (b.discountPct > 0) - (a.discountPct > 0) || b.sales - a.sales);
    cache.set(key, { at: Date.now(), offers });
    return offers;
  }

  // Bootstrap: antes da primeira coleta diária, ainda busca diretamente na Shopee.
  // As duas páginas em paralelo; a Shopee às vezes devolve "System Error" em uma delas.
  const pages = await Promise.allSettled([fetchPage(keyword, 1), fetchPage(keyword, 2)]);
  const nodes = pages.flatMap((p) => (p.status === "fulfilled" ? p.value.nodes || [] : []));
  if (!nodes.length) {
    const failed = pages.find((p) => p.status === "rejected");
    if (failed?.reason?.code === "SHOPEE_CREDS_MISSING") throw failed.reason;
    if (hit) return hit.offers;
    if (failed) throw failed.reason;
  }
  const seen = new Set();
  const all = nodes.map(toOffer).filter((o) => {
    if (!o.title || !o.price || seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
  // Sem nota (produto sem avaliação ainda) nunca passa: "sempre" acima de 4.5 é regra, sem exceção.
  const good = all.filter((o) => o.rating >= MIN_RATING && o.sales >= MIN_SALES);
  const withDiscount = good.filter((o) => o.discountPct > 0);
  // Com desconto primeiro; se a busca trouxer poucos, mostra também os baratos que vendem bem.
  const offers = withDiscount.length >= 12 ? withDiscount : [...withDiscount, ...good.filter((o) => !o.discountPct)];
  offers.sort((a, b) => (b.discountPct > 0) - (a.discountPct > 0) || b.sales - a.sales);
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), offers });
  return offers;
}

async function listShopeeAchadinhos(params = {}) {
  const userId = requireUserId();
  const limit = Math.min(60, Math.max(12, Number(params.limit) || 12));
  const categories = CATEGORIES.map(({ id, label }) => ({ id, label }));
  let offers;
  try {
    offers = await loadAchadinhos(userId, String(params.category || ""), params.search);
  } catch (err) {
    if (err.code === "SHOPEE_CREDS_MISSING") {
      return { offers: [], total: 0, page: 1, limit, totalPages: 1, achadinhos: true, needsShopee: true, categories };
    }
    throw err;
  }
  const total = offers.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(totalPages, Math.max(1, Number(params.page) || 1));
  const { shopeeCouponLink } = require("./affiliateStores");
  const couponUrl = total ? await shopeeCouponLink(userId).catch(() => "") : "";
  const pageOffers = offers.slice((page - 1) * limit, page * limit);
  const { resolveAffiliateForRow } = require("./catalog");
  await Promise.all(pageOffers.map(async (offer) => {
    if (!offer._catalogRow) return;
    const link = await resolveAffiliateForRow({ ...offer._catalogRow, updated_at: offer._catalogRow.last_seen_at }, userId);
    offer.affiliateUrl = link.affiliated ? link.url : "";
    delete offer._catalogRow;
  }));
  return {
    offers: pageOffers,
    total,
    page,
    limit,
    totalPages,
    achadinhos: true,
    couponUrl,
    categories,
  };
}

// Para o disparo automático: o próximo achadinho (já com link de afiliado) que não foi postado.
async function pickAchadinhoForAutoPost(userId, alreadySent) {
  const offers = await loadAchadinhos(userId, "", "");
  return offers.find((o) => o.affiliateUrl && !alreadySent.has(o.id)) || null;
}

module.exports = { listShopeeAchadinhos, pickAchadinhoForAutoPost, CATEGORIES, _test: { toOffer } };
