"use strict";

// Reinjeção atualiza os handlers sem empilhar listeners.
(() => {
const SHOP_RULES = [
  { host: "mercadolivre.com.br", key: "mercado-livre", label: "Mercado Livre", title: ["h1.ui-pdp-title", ".ui-pdp-title", "h1"], price: [".ui-pdp-price__second-line .andes-money-amount", ".ui-pdp-price__main-container .andes-money-amount", "[itemprop='price']"], original: [".ui-pdp-price__original-value", "s.andes-money-amount--previous", ".andes-money-amount--previous"], image: [".ui-pdp-gallery__figure__image[data-index='0']", ".ui-pdp-gallery__figure img", "img[data-zoom]", ".ui-pdp-image", "[class*='gallery'] img[src*='mlstatic']", "figure img"] },
  { host: "amazon.com.br", key: "amazon", label: "Amazon", title: ["#productTitle"], price: [".priceToPay .a-offscreen", ".apex-pricetopay-value .a-offscreen", "#priceblock_ourprice"], original: [".basisPrice .a-offscreen", ".a-price.a-text-price .a-offscreen"], image: ["#landingImage", "#imgTagWrapperId img"] },
  { host: "shopee.com.br", key: "shopee", label: "Shopee", title: [".WBVL_7 h1", "h1"], price: ["section[aria-live='polite'] .pyzxvq", ".IZPeQz", ".B67UQ0"], original: ["section[aria-live='polite'] .CcxgW6", ".CcxgW6"], image: [] },
  {
    host: "shein.com",
    key: "shein",
    label: "Shein",
    // Seletores alinhados ao Afiliado Inteligente + fallbacks novos da Shein BR.
    title: [
      "h1.product-intro__head-name",
      ".product-intro__head-name h1",
      ".product-intro__head-name",
      ".goods-name",
      "h1.fsp-element",
      "[class*='goods-name']",
      "[class*='GoodsName']",
      "[class*='goods-title']",
      "h1",
    ],
    price: [
      ".product-intro__head-price",
      ".price-item",
      ".productPrice__main",
      ".sale-price",
      "#productMainPriceId",
      "[class*='productPrice__main']",
      "[class*='productPrice']",
      "[class*='salePrice']",
      "[class*='from-price']",
      "[class*='main-price']",
    ],
    original: [
      "[class*='productEstimatedTagNewRetail']",
      "[class*='productDiscountInfo__retail']",
      ".product-intro__head-price del",
      ".del-price",
      "[class*='retail-price']",
      "[class*='retailPrice']",
    ],
    image: [
      ".product-intro__main-img img",
      ".crop-image-container img",
      ".detail-goods-card-pc__card_info .base-img-pc__cover",
      ".goods-img__main img",
      "[class*='crop-image-container'] img",
      "[class*='goods-img'] img",
      "img.lazyload.fsp-element",
      "img[src*='ltwebstatic']",
      "img[data-src*='ltwebstatic']",
      "[class*='commodityCard'] img",
      "[class*='commodity-card'] img",
      "[class*='goods-card'] img",
    ],
  },
  { host: "magazinevoce.com.br", key: "magazine-voce", label: "Magazine Você", title: ["h1[data-testid='heading']", "[data-testid='heading-product-title']"], price: ["[data-testid='price-value']"], original: ["[data-testid='price-original']"], image: ["[data-testid='zoom-container'] img"] },
  { host: "magazineluiza.com.br", key: "magalu", label: "Magalu", title: ["h1[data-testid='heading']", "[data-testid='heading-product-title']"], price: ["[data-testid='price-value']"], original: ["[data-testid='price-original']"], image: ["[data-testid='zoom-container'] img"] },
  { host: "aliexpress.com", key: "aliexpress", label: "AliExpress", title: ["h1[data-pl='product-title']", "h1"], price: ["[data-pl='product-price']", ".product-price-value"], image: [".magnifier--image--RM17RL2", ".slider--img--K0YbWW2"] },
  { host: "terabyteshop.com.br", key: "terabyte", label: "Terabyte", title: ["h1", ".tit-prod"], price: ["#valVista", ".val-prod"], image: ["#imgProd", ".fotorama__img"] },
  { host: "samsung.com", key: "samsung", label: "Clube Samsung", title: ["h1", ".pd-header__product-name"], price: [".pd-buying-price__new-price", "[data-testid='price']"], image: [".pd-g-product-image img", "main img"] },
  { host: "casasbahia.com.br", key: "casas-bahia", label: "Casas Bahia", title: ["h1"], price: ["[data-testid='product-price-value']", "[data-testid='price-value']"], image: ["[data-testid='product-image'] img", "main img"] },
  { host: "natura.com.br", key: "natura", label: "Natura", title: ["h1"], price: ["[data-testid='price']", ".product-price"], image: [".product-image img", "main img"] },
  { host: "boticario.com.br", key: "boticario", label: "O Boticário", title: ["h1"], price: ["[data-testid='price-value']", ".product-price"], image: ["[data-testid='product-image'] img", "main img"] },
  { host: "paguemenos.com.br", key: "pague-menos", label: "Pague Menos", title: ["h1"], price: ["[data-testid='price']", ".vtex-product-price-1-x-sellingPriceValue"], image: [".vtex-store-components-3-x-productImageTag", "main img"] },
  { host: "epocacosmeticos.com.br", key: "epoca", label: "Época Cosméticos", title: ["h1"], price: [".vtex-product-price-1-x-sellingPriceValue", "[data-testid='price']"], image: [".vtex-store-components-3-x-productImageTag", "main img"] },
  { host: "insiderstore.com.br", key: "insider", label: "Insider", title: ["h1"], price: [".price-item--sale", ".price__regular .price-item"], image: [".product__media img", "main img"] }
];

function first(selectors, root = document) {
  for (const selector of selectors || []) {
    const node = root.querySelector(selector);
    if (node) return node;
  }
  return null;
}

function compact(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function money(value) {
  const text = compact(value);
  if (!text) return "";
  const br = text.match(/R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})\b/);
  if (br) return br[1];
  const us = text.match(/R\$\s*(\d+\.\d{2})\b/);
  if (us) return us[1].replace(".", ",");
  const bare = text.match(/(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2}|\d+\.\d{2})\b/);
  if (!bare) return "";
  return bare[1].includes(",") ? bare[1] : bare[1].replace(".", ",");
}

// Preço numérico (JSON-LD, meta content): 349.9 → "349,90".
function numericPrice(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return money(text);
  return Number(text).toFixed(2).replace(".", ",");
}

// Preço do Mercado Livre e outros: "R$" + fração + centavos em spans separados, ou meta/attr content.
function priceFromNode(node) {
  if (!node) return "";
  const content = node.getAttribute?.("content");
  if (content && /\d/.test(content)) return numericPrice(content);
  const fraction = node.querySelector?.(".andes-money-amount__fraction");
  if (fraction) {
    const cents = node.querySelector(".andes-money-amount__cents")?.textContent || "";
    return money(`${compact(fraction.textContent)}${cents ? `,${compact(cents)}` : ""}`);
  }
  return money(node.textContent);
}

function absolutizeUrl(url) {
  const raw = compact(url);
  if (!raw || /^data:/i.test(raw)) return "";
  if (raw.startsWith("//")) return `https:${raw}`;
  try { return new URL(raw, location.href).href; } catch (_) { return raw; }
}

function pickFromSrcset(srcset) {
  let best = "";
  let bestScore = -1;
  for (const part of String(srcset || "").split(",")) {
    const m = part.trim().match(/^(\S+)(?:\s+(\d+)(w|x))?$/i);
    if (!m) continue;
    const score = m[2] ? Number(m[2]) * (m[3]?.toLowerCase() === "x" ? 1000 : 1) : 1;
    if (score >= bestScore) {
      bestScore = score;
      best = m[1];
    }
  }
  return best;
}

function isJunkImageUrl(url) {
  const value = String(url || "");
  if (!value) return true;
  if (/\.svg(\?|#|$)/i.test(value)) return true;
  if (/sprite|icon|logo|avatar|placeholder|pixel|1x1|trophy|border-heart|cup\.|checked\.|arrow|favicon/i.test(value)) return true;
  if (/affiliate_dist\/aws\/_next\/static\/media/i.test(value)) return true;
  return false;
}

function upgradeProductImageUrl(url) {
  let out = absolutizeUrl(url);
  if (!out) return "";
  // Shein: sobe thumbnail pequena para resolução melhor (mantém o sufixo válido).
  out = out.replace(/_thumbnail_(\d+)x(\d+)/i, (_, w, h) => {
    const width = Math.max(Number(w) || 0, 800);
    const height = Math.max(Number(h) || 0, Math.round(width * 1.36));
    return `_thumbnail_${width}x${height}`;
  });
  return out;
}

function imageUrl(node) {
  if (!node) return "";
  const attrs = [
    node.currentSrc,
    node.getAttribute?.("data-zoom"),
    node.getAttribute?.("data-old-hires"),
    node.getAttribute?.("data-zoom-image"),
    node.src,
    node.getAttribute?.("data-src"),
    node.getAttribute?.("data-lazy-src"),
    node.getAttribute?.("data-original"),
    pickFromSrcset(node.getAttribute?.("srcset") || ""),
    pickFromSrcset(node.getAttribute?.("data-srcset") || ""),
  ];
  for (const attr of attrs) {
    const url = upgradeProductImageUrl(attr);
    if (url && !isJunkImageUrl(url)) return url;
  }
  try {
    const bg = String(node.style?.backgroundImage || getComputedStyle(node).backgroundImage || "");
    const match = bg.match(/url\((['"]?)([^"')]+)\1\)/i);
    if (match) {
      const url = upgradeProductImageUrl(match[2]);
      if (url && !isJunkImageUrl(url)) return url;
    }
  } catch (_) { /* getComputedStyle pode falhar em nós destacados */ }
  return "";
}

function productJsonLd() {
  for (const script of document.querySelectorAll("script[type='application/ld+json']")) {
    try {
      const parsed = JSON.parse(script.textContent || "null");
      const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length) {
        const item = queue.shift();
        if (!item || typeof item !== "object") continue;
        if (Array.isArray(item["@graph"])) queue.push(...item["@graph"]);
        const type = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
        if (type.some((value) => String(value).toLowerCase() === "product")) return item;
      }
    } catch (_) { /* JSON-LD de terceiros pode estar incompleto */ }
  }
  return null;
}

function metaContent(...queries) {
  for (const query of queries) {
    const content = document.querySelector(query)?.content;
    if (content) return compact(content);
  }
  return "";
}

function normalizeJsonImage(value) {
  const image = Array.isArray(value) ? value[0] : value;
  if (typeof image === "string") return image;
  return image?.url || image?.contentUrl || "";
}

function findBestProductImage(extraSelectors = []) {
  const selectors = [
    ...extraSelectors,
    "img.lazyload.fsp-element",
    "img[src*='ltwebstatic']",
    "img[data-src*='ltwebstatic']",
    "img[src*='mlstatic']",
    "img[data-zoom]",
    ".ui-pdp-gallery img",
    ".ui-pdp-image",
    "[class*='commodityCard'] img",
    "[class*='goods-card'] img",
    "main img",
    "[role='main'] img",
    "article img",
    "img",
  ];
  const seen = new Set();
  const candidates = [];
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      const url = imageUrl(node);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const area = Math.max(
        0,
        (node.naturalWidth || node.width || 0) * (node.naturalHeight || node.height || 0),
      );
      const hostBonus = /ltwebstatic|mlstatic|http2\.mlstatic|images-na\.ssl-images-amazon|images-amazon|cf\.shopee|alicdn|shein\.com\/.*\.(jpe?g|webp|png)/i.test(url)
        ? 500000
        : 0;
      // Imagens ainda lazy (0×0) em hosts de produto continuam válidas.
      if (area < 80 * 80 && !hostBonus) continue;
      candidates.push({ url, score: area + hostBonus });
    }
  }
  for (const node of document.querySelectorAll("[class*='commodity'] [style*='background'], [class*='goods'] [style*='background'], .crop-image-container, [class*='bannerContainer']")) {
    const url = imageUrl(node);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    candidates.push({ url, score: 350000 });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url
    || upgradeProductImageUrl(metaContent("meta[property='og:image']", "meta[name='twitter:image']"))
    || "";
}

function findLargeImage() {
  // Compatível com o fluxo antigo: devolve um nó quando possível.
  const url = findBestProductImage();
  if (!url) return null;
  return [...document.querySelectorAll("img")].find((img) => imageUrl(img) === url)
    || [...document.querySelectorAll("img")].find((img) => (img.currentSrc || img.src || "").includes(url.split("/").pop()?.slice(0, 24) || "___"))
    || null;
}

function unescapeJsonString(value) {
  try { return JSON.parse(`"${value}"`); } catch (_) {
    return String(value || "").replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

function sheinGoodsId(url = location.href) {
  const href = String(url || location.href || "");
  const fromUrl = href.match(/-p-(\d{5,})/i)?.[1]
    || href.match(/[?&#](?:goods_id|goodsId|top_goods_id)=(\d{5,})/i)?.[1]
    || href.match(/\/goods[_-]?detail\/(\d{5,})/i)?.[1]
    || href.match(/\/affiliate\/product\/(?:[^/?#]*-)?(\d{5,})(?:\/|$|\?|#)/i)?.[1]
    || href.match(/\/affiliate\/product\/(\d{5,})(?:\/|$|\?|#)/i)?.[1]
    || "";
  if (fromUrl) return fromUrl;
  const attr = document.querySelector("[data-goods-id], [goods-id], [data-goodsid], [data-product-id], [data-top-goods-id]");
  const fromDom = attr?.getAttribute("data-goods-id")
    || attr?.getAttribute("goods-id")
    || attr?.getAttribute("data-goodsid")
    || attr?.getAttribute("data-product-id")
    || attr?.getAttribute("data-top-goods-id")
    || "";
  if (/^\d{5,}$/.test(fromDom)) return fromDom;
  try {
    const raw = globalThis.gbRawData;
    const goods = raw?.goods_id || raw?.goodsId || raw?.detail?.goods_id || raw?.product?.goods_id || raw?.top_goods_id;
    if (/^\d{5,}$/.test(String(goods || ""))) return String(goods);
  } catch (_) { /* ignore */ }
  return "";
}

function isSheinAffiliateHub() {
  const path = String(location.pathname || "");
  if (!/\/affiliate(\/|$)/i.test(path)) return false;
  if (/\/affiliate\/product(?:\/|$)/i.test(path)) return false;
  if (sheinGoodsId()) return false;
  return true;
}

function isSheinProductPage() {
  if (sheinGoodsId()) return true;
  if (/\/affiliate\/product(?:\/|$)/i.test(location.pathname || "")) return true;
  if (document.querySelector("h1.product-intro__head-name, .product-intro__head-name, .product-intro__head-price, #productMainPriceId, .productPrice__main")) return true;
  const path = String(location.pathname || "");
  if (/\/affiliate\/?$/i.test(path)) return false;
  if (/\/(cart|user|login|register|wishlist|pdsearch|store\/home)/i.test(path)) return false;
  return false;
}

function sheinStorefrontUrl(goodsId) {
  return `https://br.shein.com/Product-p-${goodsId}.html`;
}

function cleanSheinTitle(value) {
  let title = compact(value);
  if (!title) return "";
  title = title
    .replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\s]+/u, "")
    .replace(/\s*[\|–-]\s*SHEIN.*$/i, "")
    .replace(/^SHEIN\s*[\|–-]\s*/i, "")
    .trim();
  if (/^(shein(\s+affiliate)?|shein br|home|affiliate)$/i.test(title)) return "";
  return title;
}

/** Página "Compartilhe para ganhar": título/preço/link estão no bloco da mensagem. */
function sheinFromSharePage() {
  const out = { title: "", price: "", original: "", image: "", affiliateUrl: "" };
  const nodes = [
    ...document.querySelectorAll("textarea, [contenteditable='true'], pre"),
    ...document.querySelectorAll("[class*='share' i], [class*='Share'], [class*='message' i], [class*='Message'], [class*='copy' i]"),
  ];
  let best = "";
  for (const node of nodes) {
    const text = compact(node.value || node.innerText || node.textContent || "");
    if (text.length < 24 || text.length > 2500) continue;
    if (!/R\$\s*\d/.test(text)) continue;
    if (text.length > best.length) best = text;
  }
  if (!best) {
    for (const node of document.querySelectorAll("div, section, p, span, label")) {
      const text = compact(node.innerText || "");
      if (text.length < 40 || text.length > 1800) continue;
      if (!/R\$\s*\d/.test(text)) continue;
      if (!/(Mensagem de compartilhamento|Compartilhe para ganhar|Agora\s*R\$|🔥|😍)/i.test(text)) continue;
      if (text.length > best.length) best = text;
    }
  }
  if (best) {
    const agora = best.match(/Agora\s*R\$\s*([\d.]+,\d{2}|\d+,\d{2}|\d+\.\d{2})/i);
    const antes = best.match(/(?:antes|de)\s*R\$\s*([\d.]+,\d{2}|\d+,\d{2}|\d+\.\d{2})/i);
    const all = [...best.matchAll(/R\$\s*([\d.]+,\d{2}|\d+,\d{2}|\d+\.\d{2})/g)].map((m) => money(`R$ ${m[1]}`)).filter(Boolean);
    out.price = agora ? money(`R$ ${agora[1]}`) : (all[0] || "");
    out.original = antes ? money(`R$ ${antes[1]}`) : (all[1] || "");
    for (const line of best.split(/\n+/)) {
      const title = cleanSheinTitle(line);
      if (!title || title.length < 8) continue;
      if (/^(agora|antes|frete|link|http|copiar|mensagem)/i.test(title)) continue;
      if (/^R\$/.test(title)) continue;
      out.title = title;
      break;
    }
  }

  // Preços visíveis no card (R$9,09 e R$12,99 riscados).
  if (!out.price || !out.original) {
    const struck = [];
    const normal = [];
    for (const node of document.querySelectorAll("del, s, [class*='retail' i], [class*='origin' i], [style*='line-through']")) {
      const value = money(node.textContent || "");
      if (value) struck.push(value);
    }
    for (const node of document.querySelectorAll("[class*='price' i], [class*='Price'], [class*='sale' i]")) {
      const value = money(node.textContent || "");
      if (!value) continue;
      if (/line-through/i.test(getComputedStyle(node).textDecorationLine || "")) struck.push(value);
      else normal.push(value);
    }
    if (!out.price && normal[0]) out.price = normal[0];
    if (!out.original && (struck[0] || normal[1])) out.original = struck[0] || normal[1] || "";
  }

  // Título no card do produto (acima do preço), se a mensagem não deu.
  if (!out.title) {
    for (const sel of ["h1", "h2", "h3", "[class*='goods-name' i], [class*='GoodsName'], [class*='product-name' i], [class*='title' i]"]) {
      const node = document.querySelector(sel);
      const title = cleanSheinTitle(node?.textContent || "");
      if (title && title.length >= 8) { out.title = title; break; }
    }
  }

  const linkInput = [...document.querySelectorAll("input, textarea")].find((el) => /onelink\.shein\.com|shein\.top|url_from=/i.test(el.value || ""));
  if (linkInput?.value) out.affiliateUrl = compact(linkInput.value);
  if (!out.affiliateUrl) {
    const href = [...document.querySelectorAll("a[href*='onelink.shein'], a[href*='shein.top']")].map((a) => a.href).find(Boolean);
    if (href) out.affiliateUrl = href;
  }
  if (!out.image) out.image = findBestProductImage(SHOP_RULES.find((item) => item.key === "shein")?.image || []);
  return out;
}

function walkSheinData(node, depth = 0, out = { title: "", price: "", original: "", image: "" }, budget = { n: 120 }) {
  if (!node || depth > 5 || budget.n <= 0 || (out.title && out.price)) return out;
  budget.n -= 1;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 20)) walkSheinData(item, depth + 1, out, budget);
    return out;
  }
  if (typeof node !== "object") return out;
  const titleKeys = ["goods_name", "goodsName", "productName", "product_name", "goods_title"];
  const priceKeys = ["salePrice", "sale_price", "salePriceAmount", "unit_discount_price"];
  const originalKeys = ["retailPrice", "retail_price", "originalPrice", "marketPrice"];
  const imageKeys = ["goods_img", "goodsImg", "goods_thumb", "goods_img_webp", "detail_image", "image", "img", "thumb"];
  for (const [key, value] of Object.entries(node)) {
    if (!out.title && titleKeys.includes(key) && typeof value === "string" && value.length > 3) {
      out.title = cleanSheinTitle(value);
    }
    if (!out.price && priceKeys.includes(key)) {
      if (typeof value === "string" || typeof value === "number") out.price = numericPrice(value);
      else if (value && typeof value === "object") out.price = numericPrice(value.amount || value.value || value.price || "");
    }
    if (!out.original && originalKeys.includes(key)) {
      if (typeof value === "string" || typeof value === "number") out.original = numericPrice(value);
      else if (value && typeof value === "object") out.original = numericPrice(value.amount || value.value || value.price || "");
    }
    if (!out.image && imageKeys.includes(key)) {
      const img = normalizeJsonImage(value);
      if (img) out.image = img.startsWith("//") ? `https:${img}` : img;
    }
  }
  for (const value of Object.values(node)) {
    if (out.title && out.price) break;
    if (value && typeof value === "object") walkSheinData(value, depth + 1, out, budget);
  }
  return out;
}

function sheinFromEmbedded() {
  const out = { title: "", price: "", original: "", image: "" };
  const globals = [globalThis.gbRawData, globalThis.__PRELOADED_STATE__];
  for (const raw of globals) {
    try { walkSheinData(raw, 0, out); } catch (_) { /* objeto enorme / cíclico */ }
    if (out.title && out.price) return out;
  }

  // Só scripts pequenos — innerHTML inteiro da Shein trava a extensão.
  const scripts = document.querySelectorAll("script:not([src])");
  for (const script of scripts) {
    const text = script.textContent || "";
    if (text.length < 40 || text.length > 400000) continue;
    if (!/goods_name|goodsName|salePrice|productName/.test(text)) continue;
    if (!out.title) {
      const titleMatch = text.match(/"(?:goods_name|goodsName|productName|product_name)"\s*:\s*"((?:\\.|[^"\\]){4,})"/);
      if (titleMatch) out.title = cleanSheinTitle(unescapeJsonString(titleMatch[1]));
    }
    if (!out.price) {
      const priceMatch = text.match(/"(?:salePrice|sale_price|salePriceAmount)"\s*:\s*(?:\{\s*"amount"\s*:\s*"([^"]+)"|"(\d+(?:\.\d+)?)"|(\d+(?:\.\d+)?))/);
      if (priceMatch) out.price = numericPrice(priceMatch[1] || priceMatch[2] || priceMatch[3] || "");
    }
    if (!out.original) {
      const originalMatch = text.match(/"(?:retailPrice|retail_price|originalPrice)"\s*:\s*(?:\{\s*"amount"\s*:\s*"([^"]+)"|"(\d+(?:\.\d+)?)"|(\d+(?:\.\d+)?))/);
      if (originalMatch) out.original = numericPrice(originalMatch[1] || originalMatch[2] || originalMatch[3] || "");
    }
    if (out.title && out.price) break;
  }
  if (!out.image) out.image = metaContent("meta[property='og:image']", "meta[name='twitter:image']");
  return out;
}

function captureSheinOnce() {
  const rule = SHOP_RULES.find((item) => item.key === "shein");
  const json = productJsonLd();
  const offer = Array.isArray(json?.offers) ? json.offers[0] : json?.offers;
  const embedded = sheinFromEmbedded();
  const shared = sheinFromSharePage();
  const title = cleanSheinTitle(
    first(rule?.title || [])?.textContent
    || json?.name
    || embedded.title
    || shared.title
    || metaContent("meta[property='og:title']", "meta[name='twitter:title']")
    || document.title,
  );
  const price = priceFromNode(first(rule?.price || []))
    || numericPrice(offer?.price || offer?.lowPrice || "")
    || numericPrice(metaContent("meta[property='product:price:amount']", "meta[itemprop='price']"))
    || embedded.price
    || shared.price
    || money(document.querySelector("[class*='productPrice'], #productMainPriceId")?.textContent || "");
  const originalPrice = priceFromNode(first(rule?.original || []))
    || numericPrice(offer?.highPrice || "")
    || embedded.original
    || shared.original;
  const goodsId = sheinGoodsId();
  // No impulso/CPS, prioriza a imagem do card do goods_id da URL.
  let pickedImage = "";
  if (goodsId) {
    const card = [...document.querySelectorAll(`[data-goods-id="${CSS.escape(goodsId)}"], [class*="commodityCard"], [class*="commodity-card"], [class*="goods-card"]`)]
      .find((el) => el.getAttribute?.("data-goods-id") === goodsId
        || String(el.getAttribute?.("href") || "").includes(goodsId)
        || String(el.outerHTML || "").slice(0, 2500).includes(goodsId));
    if (card) pickedImage = imageUrl(card.querySelector?.("img.lazyload, img[src*='ltwebstatic'], img"));
  }
  pickedImage = upgradeProductImageUrl(pickedImage)
    || imageUrl(first(rule?.image || []))
    || upgradeProductImageUrl(normalizeJsonImage(json?.image))
    || embedded.image
    || shared.image
    || findBestProductImage(rule?.image || []);

  const onAffiliateApp = /\/affiliate(\/|$)/i.test(location.pathname || "");
  const realPrice = price && price !== "0,00" ? price : "";
  const realTitle = title || "";

  // Sem título/preço reais não inventa "0,00" / "SHEIN Affiliate".
  if (!realTitle || !realPrice) {
    const missing = [!realTitle && "título", !realPrice && "preço"].filter(Boolean).join(" e ");
    const onProduct = isSheinProductPage() || Boolean(shared.title || shared.price) || /compartilh/i.test(document.body?.innerText || "");
    const shortUrl = String(location.href || "").replace(/^https?:\/\//, "").slice(0, 80);
    return {
      status: "empty",
      reason: onProduct
        ? `Shein: não achei ${missing} ainda. Espere carregar e clique em Tentar novamente.\n(${shortUrl})`
        : isSheinAffiliateHub()
          ? "Shein afiliados: sessão/token fica no login do painel. Entre num produto do impulso (com top_goods_id) ou abra o produto em br.shein.com."
          : `Shein: abra a página de um produto (link com -p-123…).\nAba: ${shortUrl}`,
      url: location.href,
      image: pickedImage || "",
    };
  }
  return {
    status: "success",
    store: "shein",
    storeLabel: "Shein",
    name: realTitle,
    price: realPrice,
    originalPrice: originalPrice || "",
    image: pickedImage || "",
    url: goodsId && onAffiliateApp ? sheinStorefrontUrl(goodsId) : location.href,
    affiliateUrl: shared.affiliateUrl || "",
    fromAffiliateHub: onAffiliateApp,
  };
}

async function captureShein() {
  const firstTry = captureSheinOnce();
  if (firstTry.status === "success") return firstTry;
  const waited = await waitFor(() => {
    const shared = sheinFromSharePage();
    const rule = SHOP_RULES.find((item) => item.key === "shein");
    const title = cleanSheinTitle(first(rule?.title || [])?.textContent || shared.title || "");
    const price = priceFromNode(first(rule?.price || []))
      || shared.price
      || money(document.querySelector("#productMainPriceId, .productPrice__main, .product-intro__head-price")?.textContent || "");
    return title && price && price !== "0,00" ? captureSheinOnce() : null;
  }, 5000);
  return waited || captureSheinOnce();
}

function captureProduct() {
  const rule = SHOP_RULES.find((item) => location.hostname.includes(item.host));
  if (rule?.key === "shein") return captureSheinOnce();
  const json = productJsonLd();
  const offer = Array.isArray(json?.offers) ? json.offers[0] : json?.offers;
  const title = compact(first(rule?.title || [])?.textContent || json?.name || metaContent("meta[property='og:title']"));
  const price = priceFromNode(first(rule?.price || []))
    || numericPrice(offer?.price || offer?.lowPrice || "")
    || numericPrice(metaContent("meta[property='product:price:amount']", "meta[itemprop='price']"));
  const originalPrice = priceFromNode(first(rule?.original || [])) || numericPrice(offer?.highPrice || "");
  const pickedImage = imageUrl(first(rule?.image || []))
    || upgradeProductImageUrl(normalizeJsonImage(json?.image))
    || findBestProductImage(rule?.image || []);

  if (!title || !price) {
    const missing = [!title && "título", !price && "preço"].filter(Boolean).join(" e ");
    return {
      status: "empty",
      reason: rule
        ? `${rule.label}: não achei ${missing} nesta página. Abra a página de um produto (não a busca ou a home).`
        : `${location.hostname.replace(/^www\./, "")} não é uma loja compatível.`,
      url: location.href,
    };
  }
  return {
    status: "success",
    store: rule?.key || location.hostname,
    storeLabel: rule?.label || location.hostname.replace(/^www\./, ""),
    name: title,
    price,
    originalPrice,
    image: pickedImage,
    url: location.href,
    affiliateUrl: ""
  };
}

function waitFor(read, timeout = 6500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const value = read();
      if (value) return resolve(value);
      if (Date.now() - started >= timeout) return resolve("");
      setTimeout(tick, 180);
    };
    tick();
  });
}

async function mercadoLivreLink() {
  const button = document.querySelector("[data-testid='generate_link_button']");
  if (!button) return "";
  button.click();
  const link = await waitFor(() => document.querySelector("textarea[data-testid='text-field__label_link']")?.value || "");
  if (link) button.click();
  return link;
}

function amazonTrackingId() {
  const html = document.documentElement.innerHTML;
  const known = html.match(/"(?:storeId|trackingId|defaultTrackingId)"\s*:\s*"([^"]+)"/);
  if (known?.[1]) return known[1];
  for (const link of document.querySelectorAll("a[href*='tag=']")) {
    try {
      const tag = new URL(link.href).searchParams.get("tag");
      if (tag) return tag;
    } catch (_) { /* ignora URL inválida */ }
  }
  return html.match(/\b([a-z0-9]{3,}-20)\b/i)?.[1] || "";
}

async function amazonLink() {
  const trackingId = amazonTrackingId();
  if (!trackingId) return "";
  const target = new URL(location.href);
  target.searchParams.set("linkCode", "sl1");
  target.searchParams.set("tag", trackingId);
  target.searchParams.set("ref_", "as_li_ss_tl");
  const endpoint = new URL("https://www.amazon.com.br/associates/sitestripe/getShortUrl");
  endpoint.searchParams.set("longUrl", target.toString());
  endpoint.searchParams.set("marketplaceId", "526970");
  endpoint.searchParams.set("storeId", trackingId);
  const response = await fetch(endpoint, { credentials: "include", headers: { accept: "application/json" } });
  if (!response.ok) return "";
  const data = await response.json();
  return data?.shortUrl || "";
}

async function magazineVoceLink() {
  const button = document.querySelector("button[data-testid='phm-button-desktop']");
  if (!button) return "";
  button.click();
  const link = await waitFor(() => document.querySelector("input[data-testid='copy-to-clipboard-input']")?.value || "");
  document.querySelector("button[data-testid='btn-close-modal']")?.click();
  return link;
}

// Etiquetas do programa de afiliados do ML (mesma chamada da página "Administrar etiquetas").
async function mercadoLivreTags() {
  const csrf = document.querySelector("meta[name='csrf-token']")?.content || "";
  const response = await fetch("/affiliate-program/api/v2/stripe/user/tags", {
    credentials: "include",
    headers: { accept: "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) },
  });
  if (!response.ok) return { tags: [], inUse: "" };
  const data = await response.json().catch(() => ({}));
  const list = (Array.isArray(data?.tags) ? data.tags : []).filter((t) => t?.tag);
  return { tags: list.map((t) => String(t.tag)), inUse: String((list.find((t) => t.in_use) || list[0])?.tag || "") };
}

async function captureAffiliateLink() {
  if (location.hostname.includes("mercadolivre.com.br")) return mercadoLivreLink();
  if (location.hostname.includes("amazon.com.br")) return amazonLink();
  if (location.hostname.includes("magazinevoce.com.br")) return magazineVoceLink();
  return "";
}

  globalThis.__shopylitcsHandlers = {
    captureProduct: () => (location.hostname.includes("shein.com") ? captureShein() : Promise.resolve().then(captureProduct)),
    mercadoLivreTags,
    captureAffiliateLink,
  };
})();

if (!globalThis.__shopylitcsListenerBound) {
  globalThis.__shopylitcsListenerBound = true;
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const api = globalThis.__shopylitcsHandlers;
    if (!api) return false;
    if (message?.type === "SHOPYLITCS_CAPTURE_PRODUCT") {
      Promise.resolve(api.captureProduct())
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({
          status: "error",
          reason: "Erro ao ler a página: " + (error?.message || error),
          url: location.href,
        }));
      return true;
    }
    if (message?.type === "SHOPYLITCS_ML_TAG") {
      Promise.resolve(api.mercadoLivreTags()).then(sendResponse).catch(() => sendResponse({ tags: [], inUse: "" }));
      return true;
    }
    if (message?.type === "SHOPYLITCS_CAPTURE_AFFILIATE") {
      Promise.resolve(api.captureAffiliateLink())
        .then((affiliateUrl) => sendResponse({ status: affiliateUrl ? "success" : "unsupported", affiliateUrl }))
        .catch(() => sendResponse({ status: "error", affiliateUrl: "" }));
      return true;
    }
    return false;
  });
}
