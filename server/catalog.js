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
  const achadinhos = [true, "true", "1", 1].includes(params.achadinhos);

  let query = getSupabaseAdmin()
    .from("extension_products")
    .select("id,store,name,price,original_price,coupon,info,cta,image_url,product_url,affiliate_url,caption,is_achadinho,source,status,created_at,updated_at", { count: "exact" })
    .eq("user_id", userId)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .range(from, from + limit - 1);

  if (achadinhos) query = query.eq("store", "shopee").eq("is_achadinho", true);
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
    achadinhos,
  };
}

module.exports = { listCatalogOffers };
