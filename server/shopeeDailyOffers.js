"use strict";

// Daily discovery for the shared catalog. Product affiliate links are generated
// later for each signed-in user, so this job never stores a user's offerLink.
const { getSupabaseAdmin, runWithUser } = require("./auth");
const { shopeeGraphql } = require("./shopee");
const { CATEGORIES } = require("./shopeeAchadinhos");

const TARGET = Math.max(1, Number(process.env.SHOPEE_DAILY_OFFERS_TARGET || 500));
const PAGE_SIZE = 50;
// Profundidade de busca por categoria/dia: sem o teto de preço, dá pra cavar mais fundo
// pra alcançar a meta diária sem pesar na API (é só listagem, não tem o delay do relatório).
const MAX_PAGES_PER_KEYWORD = Math.max(1, Number(process.env.SHOPEE_DAILY_OFFERS_MAX_PAGES || 4));
const SCHEDULE_HOUR = Math.min(23, Math.max(0, Number(process.env.SHOPEE_DAILY_OFFERS_HOUR_BRT || 4)));
const SCHEDULE_MINUTE = Math.min(59, Math.max(0, Number(process.env.SHOPEE_DAILY_OFFERS_MINUTE_BRT || 15)));
const BOOT_DELAY_MS = Math.max(10_000, Number(process.env.SHOPEE_DAILY_OFFERS_BOOT_DELAY_MS || 60_000));
const MIN_SALES = Math.max(0, Number(process.env.SHOPEE_DAILY_OFFERS_MIN_SALES || 30));
const MIN_RATING = Math.max(0, Number(process.env.SHOPEE_DAILY_OFFERS_MIN_RATING || 4.5));

const FIELDS = `itemId shopId productName productLink offerLink price priceMin priceMax
  commissionRate sales imageUrl ratingStar shopName priceDiscountRate`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let activeRun = null;
let timer = null;

function brtDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
}

function brtDateKey(date = new Date()) {
  const p = brtDateParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

function msUntilNextRun(now = new Date()) {
  const p = brtDateParts(now);
  const todayAtBrt = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), SCHEDULE_HOUR + 3, SCHEDULE_MINUTE);
  let delay = todayAtBrt - now.getTime();
  if (delay <= 0) delay += 24 * 60 * 60 * 1000;
  return delay;
}

async function listCollectorUser() {
  const db = getSupabaseAdmin();
  const { data, error } = await db.from("user_profiles")
    .select("user_id,email,status,role")
    .eq("role", "admin")
    .limit(20);
  if (error) throw new Error(error.message);
  const admins = (data || []).filter((u) => u.status === "approved" || u.role === "admin");
  for (const user of admins) {
    const { data: cred, error: credError } = await db.from("app_credentials")
      .select("app_id").eq("user_id", user.user_id).maybeSingle();
    if (credError) throw new Error(credError.message);
    if (String(cred?.app_id || "").trim()) return { id: user.user_id, email: user.email || "" };
  }
  return null;
}

function eligible(node) {
  const price = Number(node.priceMin || node.price || 0);
  const rating = Number(node.ratingStar || 0);
  const sales = Number(node.sales || 0);
  // Sem nota (produto sem avaliação ainda) nunca passa: "sempre" acima de 4.5 é regra, sem exceção.
  return Boolean(node.itemId && node.shopId && String(node.productName || "").trim())
    && price > 0
    && sales >= MIN_SALES
    && rating >= MIN_RATING;
}

function catalogRow(node) {
  const itemId = String(node.itemId);
  const shopId = String(node.shopId);
  const price = Number(node.priceMin || node.price || 0);
  const discountPct = Math.max(0, Math.min(95, Number(node.priceDiscountRate || 0)));
  const oldPrice = discountPct > 0 ? Math.round((price / (1 - discountPct / 100)) * 100) / 100 : 0;
  const productUrl = `https://shopee.com.br/product/${shopId}/${itemId}`;
  const dedupeKey = `shopee:${shopId}:${itemId}`;
  const sourceText = JSON.stringify({
    source: "shopee_affiliate_api", itemId, shopId,
    sales: Number(node.sales || 0), rating: Number(node.ratingStar || 0),
    commissionRate: Number(node.commissionRate || 0), discountPct,
    shopName: String(node.shopName || ""),
  });
  const quality = Math.min(100, Math.max(0,
    (discountPct || 0) + (Number(node.sales || 0) >= 100 ? 20 : 10)
      + (Number(node.ratingStar || 0) >= 4.8 ? 10 : 0) + (String(node.imageUrl || "") ? 4 : 0),
  ));
  return {
    dedupe_key: dedupeKey,
    store: "shopee",
    title: String(node.productName || "").trim(),
    price,
    old_price: oldPrice,
    coupon: "",
    free_shipping: false,
    image_url: String(node.imageUrl || ""),
    product_url: productUrl,
    source_text: sourceText,
    is_achadinho: true,
    source_label: "Shopee Afiliados: mais vendidos",
    message_id: "",
    status: "active",
    quality_score: quality,
    last_seen_at: new Date().toISOString(),
  };
}

async function collectForAdmin(user, runDate = brtDateKey()) {
  const db = getSupabaseAdmin();
  const { data: prior, error: priorError } = await db.from("shopee_offer_collection_runs")
    .select("status, saved_count, raw_count")
    .eq("user_id", user.id).eq("run_date", runDate).maybeSingle();
  if (priorError) throw new Error(priorError.message);
  const priorSaved = Number(prior?.saved_count || 0);
  if (prior?.status === "done" || priorSaved >= TARGET) {
    return { skipped: true, saved: priorSaved, raw: Number(prior.raw_count || 0) };
  }

  const startedAt = new Date().toISOString();
  const { error: startError } = await db.from("shopee_offer_collection_runs").upsert({
    user_id: user.id, run_date: runDate, status: "running", target_count: TARGET,
    raw_count: Number(prior?.raw_count || 0), eligible_count: Number(prior?.eligible_count || 0), saved_count: priorSaved, error: "", started_at: startedAt,
    finished_at: null,
  }, { onConflict: "user_id,run_date" });
  if (startError) throw new Error(startError.message);

  try {
    const state = { raw: 0, candidates: new Map(), failures: [], noNext: new Set() };
    const keywords = CATEGORIES.map((c) => c.keyword).filter(Boolean);
    const dayIndex = Math.floor((Date.parse(`${runDate}T00:00:00Z`) - Date.UTC(Number(runDate.slice(0, 4)), 0, 1)) / 86_400_000);
    const pageOffset = (dayIndex % 20) * MAX_PAGES_PER_KEYWORD;
    const categoryOffset = dayIndex % keywords.length;
    const rotatedKeywords = keywords.slice(categoryOffset).concat(keywords.slice(0, categoryOffset));
    // Search each curated category, paging further only if the first sweep is short.
    for (let pass = 0; pass < MAX_PAGES_PER_KEYWORD && state.candidates.size < TARGET * 2; pass += 1) {
      for (const keyword of rotatedKeywords) {
        if (state.candidates.size >= TARGET * 2) break;
        if (state.noNext?.has(keyword)) continue;
        // Keep query volume bounded: pass 0 discovers across categories; later
        // passes deepen each category when the catalog lacks enough new products.
        const kw = keyword ? `keyword: ${JSON.stringify(keyword)}, ` : "";
        const page = pageOffset + pass + 1;
        const query = `{ productOfferV2(${kw}listType: 0, sortType: 2, page: ${page}, limit: ${PAGE_SIZE}) {
          nodes { ${FIELDS} } pageInfo { hasNextPage } } }`;
        let data;
        try {
          data = await shopeeGraphql(query);
        } catch (err) {
          state.failures.push(`${keyword}/p${page}: ${String(err.message || err).slice(0, 160)}`);
          state.noNext.add(keyword);
          continue;
        }
        const result = data?.productOfferV2 || { nodes: [], pageInfo: {} };
        state.raw += (result.nodes || []).length;
        for (const node of result.nodes || []) {
          if (!eligible(node)) continue;
          const id = `${String(node.shopId)}:${String(node.itemId)}`;
          if (!state.candidates.has(id)) state.candidates.set(id, node);
        }
        if (!result.pageInfo?.hasNextPage || !(result.nodes || []).length) {
          state.noNext = state.noNext || new Set();
          state.noNext.add(keyword);
        }
        if (state.candidates.size >= TARGET * 2) break;
        await sleep(350);
      }
      if (state.noNext?.size === keywords.length) break;
    }

    const ordered = [...state.candidates.values()].sort((a, b) =>
      Number(b.sales || 0) - Number(a.sales || 0)
      || Number(b.priceDiscountRate || 0) - Number(a.priceDiscountRate || 0));
    const rows = ordered.map(catalogRow);
    const keys = rows.map((r) => r.dedupe_key);
    const existing = new Set();
    for (let i = 0; i < keys.length; i += 500) {
      const { data, error } = await db.from("catalog_offers").select("dedupe_key")
        .in("dedupe_key", keys.slice(i, i + 500));
      if (error) throw new Error(error.message);
      for (const row of data || []) existing.add(row.dedupe_key);
    }
    const freshRows = rows.filter((r) => !existing.has(r.dedupe_key)).slice(0, Math.max(0, TARGET - priorSaved));
    // New discoveries count toward the daily target (keeps the budget on fetching novas).
    for (let i = 0; i < freshRows.length; i += 100) {
      const { error } = await db.from("catalog_offers").upsert(freshRows.slice(i, i + 100), { onConflict: "dedupe_key", ignoreDuplicates: true });
      if (error) throw new Error(error.message);
    }
    // Produtos já conhecidos também passaram por esta varredura: atualiza preço, desconto,
    // vendas e imagem sem custo extra de API, para a oferta não ficar desatualizada no Radar.
    const refreshRows = rows.filter((r) => existing.has(r.dedupe_key));
    for (let i = 0; i < refreshRows.length; i += 100) {
      const { error } = await db.from("catalog_offers").upsert(refreshRows.slice(i, i + 100), { onConflict: "dedupe_key" });
      if (error) throw new Error(error.message);
    }
    const finishedAt = new Date().toISOString();
    const run = {
      user_id: user.id, run_date: runDate,
      status: priorSaved + freshRows.length >= TARGET || !state.failures.length ? "done" : "partial",
      target_count: TARGET,
      raw_count: Number(prior?.raw_count || 0) + state.raw,
      eligible_count: Number(prior?.eligible_count || 0) + ordered.length,
      saved_count: priorSaved + freshRows.length,
      refreshed_count: refreshRows.length,
      error: state.failures.join(" | ").slice(0, 1000), started_at: startedAt, finished_at: finishedAt,
    };
    const { error } = await db.from("shopee_offer_collection_runs").upsert(run, { onConflict: "user_id,run_date" });
    if (error) throw new Error(error.message);
    return { ...run, email: user.email };
  } catch (err) {
    await db.from("shopee_offer_collection_runs").upsert({
      user_id: user.id, run_date: runDate, status: "error", target_count: TARGET,
      error: String(err.message || err).slice(0, 1000), started_at: startedAt,
      finished_at: new Date().toISOString(),
    }, { onConflict: "user_id,run_date" }).catch(() => {});
    throw err;
  }
}

async function runDailyShopeeOfferCollection() {
  if (activeRun) return activeRun;
  activeRun = (async () => {
    const outcomes = { shopee: null, mercadoLivre: null };
    try {
      const user = await listCollectorUser();
      if (!user) {
        console.warn("[shopeeOffers] nenhum administrador com API Shopee configurada; coleta ignorada");
        outcomes.shopee = { skipped: true, reason: "admin_credentials_missing" };
      } else {
        const runDate = brtDateKey();
        const result = await runWithUser({ id: user.id, email: user.email }, () => collectForAdmin(user, runDate));
        if (result.skipped) console.log(`[shopeeOffers] ${runDate}: já executado (${result.saved}/${TARGET} novos)`);
        else console.log(`[shopeeOffers] ${runDate}: ${result.saved_count}/${TARGET} novos; ${result.refreshed_count || 0} atualizados; ${result.eligible_count} elegíveis; ${result.raw_count} lidos${result.error ? `; parcial: ${result.error}` : ""}`);
        outcomes.shopee = result;
      }
    } catch (err) {
      outcomes.shopee = { ok: false, error: String(err.message || err) };
      console.warn("[shopeeOffers] coleta falhou:", err.message || err);
    }

    try {
      const { syncConfiguredMercadoLivreLists } = require("./mercadoLivreList");
      outcomes.mercadoLivre = await syncConfiguredMercadoLivreLists();
    } catch (err) {
      outcomes.mercadoLivre = { ok: false, error: String(err.message || err) };
      console.warn("[mercadoLivreList] sincronização diária falhou:", err.message || err);
    }
    return outcomes;
  })().finally(() => { activeRun = null; });
  return activeRun;
}

function startDailyShopeeOfferCollection() {
  if (process.env.VERCEL || process.env.SHOPEE_DAILY_OFFERS_DISABLE === "1" || timer) return;
  let stopped = false;
  const schedule = (delay) => {
    timer = setTimeout(async () => {
      timer = null;
      try { await runDailyShopeeOfferCollection(); }
      catch (err) { console.warn("[shopeeOffers] coleta diária falhou:", err.message || err); }
      if (!stopped) schedule(msUntilNextRun());
    }, delay);
    timer.unref?.();
  };
  schedule(BOOT_DELAY_MS);
  console.log(`[shopeeOffers] coleta diária ativa: primeira tentativa em ${Math.round(BOOT_DELAY_MS / 1000)}s; depois às ${String(SCHEDULE_HOUR).padStart(2, "0")}:${String(SCHEDULE_MINUTE).padStart(2, "0")} BRT; meta ${TARGET}`);
}

module.exports = { runDailyShopeeOfferCollection, startDailyShopeeOfferCollection, brtDateKey, msUntilNextRun, _test: { eligible, catalogRow } };
