"use strict";

// Injetado de novo pelo painel? Não redeclara nada (evita SyntaxError no mesmo contexto).
if (!globalThis.__shopylitcsCapture) {
globalThis.__shopylitcsCapture = true;


const SHOP_RULES = [
  { host: "mercadolivre.com.br", key: "mercado-livre", label: "Mercado Livre", title: ["h1.ui-pdp-title", ".ui-pdp-title", "h1"], price: [".ui-pdp-price__second-line .andes-money-amount", ".ui-pdp-price__main-container .andes-money-amount", "[itemprop='price']"], original: [".ui-pdp-price__original-value", "s.andes-money-amount--previous", ".andes-money-amount--previous"], image: [".ui-pdp-gallery__figure__image[data-index='0']", ".ui-pdp-gallery__figure img", ".ui-pdp-image"] },
  { host: "amazon.com.br", key: "amazon", label: "Amazon", title: ["#productTitle"], price: [".priceToPay .a-offscreen", ".apex-pricetopay-value .a-offscreen", "#priceblock_ourprice"], original: [".basisPrice .a-offscreen", ".a-price.a-text-price .a-offscreen"], image: ["#landingImage", "#imgTagWrapperId img"] },
  { host: "shopee.com.br", key: "shopee", label: "Shopee", title: [".WBVL_7 h1", "h1"], price: ["section[aria-live='polite'] .pyzxvq", ".IZPeQz", ".B67UQ0"], original: ["section[aria-live='polite'] .CcxgW6", ".CcxgW6"], image: [] },
  { host: "shein.com", key: "shein", label: "Shein", title: ["h1.product-intro__head-name", ".goods-name", "h1"], price: [".product-intro__head-price", ".sale-price", ".price-item"], image: [".product-intro__main-img img", ".crop-image-container img"] },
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
  const match = text.match(/(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*(?:,\d{2})|\d+(?:[.,]\d{2})?)/);
  return match ? match[1] : "";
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

function imageUrl(node) {
  if (!node) return "";
  return node.currentSrc || node.src || node.getAttribute?.("data-src") || node.getAttribute?.("srcset")?.split(" ")[0] || "";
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

function findLargeImage() {
  const images = [...document.querySelectorAll("main img, [role='main'] img")];
  return images.map((img) => ({ img, size: (img.naturalWidth || 0) * (img.naturalHeight || 0) }))
    .filter((entry) => entry.size > 40000 && imageUrl(entry.img) && !imageUrl(entry.img).startsWith("data:"))
    .sort((a, b) => b.size - a.size)[0]?.img || null;
}

function captureProduct() {
  const rule = SHOP_RULES.find((item) => location.hostname.includes(item.host));
  const json = productJsonLd();
  const offer = Array.isArray(json?.offers) ? json.offers[0] : json?.offers;
  const title = compact(first(rule?.title || [])?.textContent || json?.name || metaContent("meta[property='og:title']"));
  const price = priceFromNode(first(rule?.price || []))
    || numericPrice(offer?.price || offer?.lowPrice || "")
    || numericPrice(metaContent("meta[property='product:price:amount']", "meta[itemprop='price']"));
  const originalPrice = priceFromNode(first(rule?.original || [])) || numericPrice(offer?.highPrice || "");
  const pickedImage = imageUrl(first(rule?.image || [])) || normalizeJsonImage(json?.image) || metaContent("meta[property='og:image']", "meta[name='twitter:image']") || imageUrl(findLargeImage());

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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "SHOPYLITCS_CAPTURE_PRODUCT") {
    try {
      sendResponse(captureProduct());
    } catch (error) {
      sendResponse({ status: "error", reason: `Erro ao ler a página: ${error?.message || error}`, url: location.href });
    }
    return false;
  }
  if (message?.type === "SHOPYLITCS_ML_TAG") {
    mercadoLivreTags()
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ tags: [], inUse: "" }));
    return true;
  }
  if (message?.type === "SHOPYLITCS_CAPTURE_AFFILIATE") {
    captureAffiliateLink()
      .then((affiliateUrl) => sendResponse({ status: affiliateUrl ? "success" : "unsupported", affiliateUrl }))
      .catch(() => sendResponse({ status: "error", affiliateUrl: "" }));
    return true;
  }
  return false;
});
}
