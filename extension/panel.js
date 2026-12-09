"use strict";

const API_ROOT = "https://www.shoplytics.com.br/api";
const TOKEN_KEY = "shopylitcs_extension_token";
const AUTO_OFF_KEY = "shopylitcs_auto_connect_off";
const STORES_KEY = "shopylitcs_connected_stores";
const SITE_APP_URL = "https://www.shoplytics.com.br/app";
const $ = (selector) => document.querySelector(selector);

let sessionToken = "";
let currentProduct = null;
let groups = [];
let connectedStores = [];

function isAuthError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return code === "UNAUTHORIZED"
    || /token.*inválido|token.*revogad|não autorizad|unauthorized/i.test(message);
}

function show(selector) {
  ["#login-view", "#app-view"].forEach((id) => $(id).classList.add("hidden"));
  $(selector).classList.remove("hidden");
  $("#logout").classList.toggle("hidden", selector !== "#app-view");
}

function panelState(name) {
  ["#empty", "#loading", "#product-form"].forEach((id) => $(id).classList.add("hidden"));
  $(name).classList.remove("hidden");
}

function status(selector, message, kind = "") {
  const element = $(selector);
  element.className = `status ${kind}`.trim();
  element.textContent = message || "";
}

async function api(path, options = {}) {
  const response = await fetch(`${API_ROOT}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sessionToken}`,
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const error = new Error(data.error || `Falha no servidor (HTTP ${response.status})`);
    error.code = data.code;
    throw error;
  }
  return data;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function isSheinProductUrl(url) {
  const u = String(url || "");
  if (!/shein\.com/i.test(u)) return false;
  if (/(?:-p-\d{5,}|(?:goods_id|goodsId|top_goods_id)=\d{5,})/i.test(u)) return true;
  if (/\/affiliate\/product(?:\/|$|\?)/i.test(u)) return true;
  if (/\/goods[_-]?detail\/\d{5,}/i.test(u)) return true;
  return false;
}

function isSheinAffiliateHub(url) {
  const u = String(url || "");
  if (!/shein\.com/i.test(u) || !/\/affiliate(\/|$|\?)/i.test(u)) return false;
  // Produto / impulso dentro do afiliado = captura, não tela de "só conectar".
  if (isSheinProductUrl(u)) return false;
  if (/\/affiliate\/(?:product|goods|item|detail|convert-link|share)/i.test(u)) return false;
  return true;
}

// Side panel às vezes fica com a aba do afiliado/home ativa — prefere a aba do produto.
async function resolveCaptureTab() {
  const active = await activeTab();
  if (active?.id && isSheinProductUrl(active.url)) return active;
  if (active?.id && !/shein\.com/i.test(active.url || "")) return active;
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const product = tabs.find((tab) => isSheinProductUrl(tab.url));
  return product || active;
}

function messageTab(tabId, message, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        clearTimeout(timer);
        finish(chrome.runtime.lastError ? null : response);
      });
    } catch (_) {
      clearTimeout(timer);
      finish(null);
    }
  });
}

function showEmpty(reason = "") {
  $("#empty-reason").textContent = reason;
  $("#empty-reason").classList.toggle("hidden", !reason);
  panelState("#empty");
}

function isMercadoLivre(url) {
  try { return /(^|\.)mercadolivre\.com\.br$/.test(new URL(url).hostname); } catch (_) { return false; }
}

function mlStatus(message, kind = "") {
  const el = $("#ml-connect-text");
  el.className = kind;
  el.textContent = message;
}

let mlTagsTabId = null;

async function readMlTags(tab) {
  let result = await messageTab(tab.id, { type: "SHOPYLITCS_ML_TAG" });
  if (!result) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
    result = await messageTab(tab.id, { type: "SHOPYLITCS_ML_TAG" });
  }
  return { tags: result?.tags || [], inUse: result?.inUse || "" };
}

// Preenche a seleção de etiquetas uma vez por aba do ML.
async function loadMlTags(tab) {
  if (!tab?.id || mlTagsTabId === tab.id) return;
  mlTagsTabId = tab.id;
  const select = $("#ml-tag");
  const { tags, inUse } = await readMlTags(tab);
  select.innerHTML = "";
  if (!tags.length) {
    select.innerHTML = "<option value=''>Nenhuma etiqueta (faça login no ML)</option>";
    mlTagsTabId = null;
    return;
  }
  tags.forEach((tag) => {
    const option = document.createElement("option");
    option.value = tag;
    option.textContent = tag === inUse ? `${tag} (em uso)` : tag;
    option.selected = tag === inUse;
    select.appendChild(option);
  });
}

// Lê a sessão do ML deste navegador (cookies ssid e x-meli-session-id) e a etiqueta em uso,
// e salva em Lojas → Mercado Livre no Shopylitcs (o servidor guarda criptografado).
async function connectMercadoLivre() {
  const button = $("#ml-connect-btn");
  const tab = await activeTab();
  if (!tab?.id || !isMercadoLivre(tab.url)) return mlStatus("Abra o site do Mercado Livre logado na sua conta.", "error");
  button.disabled = true;
  mlStatus("Conectando…");
  try {
    const cookies = await chrome.cookies.getAll({ url: "https://www.mercadolivre.com.br/" });
    const pick = (name) => cookies.find((c) => c.name === name)?.value || "";
    const ssid = pick("ssid");
    if (!ssid) throw new Error("Faça login no Mercado Livre neste navegador e tente de novo.");
    const session = pick("x-meli-session-id");
    const token = [`ssid=${ssid}`, session ? `x-meli-session-id=${session}` : ""].filter(Boolean).join("; ");
    const { tags, inUse } = await readMlTags(tab);
    const tag = $("#ml-tag").value || inUse;
    await api("/extension/store-connect", { method: "POST", body: JSON.stringify({ store: "mercadolivre", token, tag, tags }) });
    mlStatus(tag ? `Conectado com a etiqueta "${tag}".` : "Conectado. Confira a etiqueta em Lojas → Mercado Livre.", "ok");
    button.textContent = "Reconectar";
    await loadAccountData().catch(() => {});
  } catch (error) {
    mlStatus(error.message || "Não foi possível conectar.", "error");
  } finally {
    button.disabled = false;
  }
}

function sheinStatus(message, kind = "") {
  const el = $("#shein-connect-text");
  if (!el) return;
  el.className = kind;
  el.textContent = message;
}

function cookiesGetAll(query) {
  return new Promise((resolve) => chrome.cookies.getAll(query, (list) => resolve(list || [])));
}

async function sheinSessionCookies() {
  // AT costuma ser HttpOnly — só chrome.cookies enxerga (igual ao Afiliado Inteligente).
  const bag = new Map();
  const urls = [
    "https://m.shein.com/",
    "https://m.shein.com/br/",
    "https://m.shein.com/br/affiliate/",
    "https://br.shein.com/",
  ];
  for (const url of urls) {
    for (const cookie of await cookiesGetAll({ url })) bag.set(cookie.name, cookie);
  }
  for (const domain of [".shein.com", "m.shein.com", "br.shein.com"]) {
    try {
      for (const cookie of await cookiesGetAll({ domain })) {
        if (!bag.has(cookie.name)) bag.set(cookie.name, cookie);
      }
    } catch (_) { /* ignore */ }
  }
  return { at: bag.get("AT") || null, member: bag.get("memberId") || null };
}

async function refreshSheinConnect(tabUrl = "") {
  const onShein = /shein\.com/i.test(tabUrl || "");
  $("#shein-connect")?.classList.toggle("hidden", !onShein);
  if (!onShein) return;
  const { at, member } = await sheinSessionCookies();
  if (at?.value && member?.value) {
    sheinStatus("Sessão de afiliado detectada. Clique em Conectar para salvar no Shopylitcs.", "ok");
    $("#shein-connect-btn").textContent = "Conectar";
  } else {
    sheinStatus("Abra m.shein.com/br/affiliate e faça login na conta de afiliado. Não precisa de produto.", "error");
  }
}

// Igual ao Afiliado Inteligente: usa cookies AT + memberId da conta logada no painel.
async function connectShein() {
  const button = $("#shein-connect-btn");
  button.disabled = true;
  sheinStatus("Conectando com a sessão de afiliado…");
  try {
    const { at, member } = await sheinSessionCookies();
    if (!at?.value || !member?.value) {
      throw new Error("Faça login em m.shein.com/br/affiliate neste Chrome e tente de novo.");
    }
    // Salva UID (memberId) + Token (AT) em Lojas → Shein, padrão do sistema.
    const probe = await sheinLinkFromAffiliateSession("https://br.shein.com/Product-p-429081540.html");
    await api("/extension/store-connect", {
      method: "POST",
      body: JSON.stringify({ store: "shein", uid: member.value, token: at.value }),
    });
    sheinStatus(probe
      ? "Shein conectada (UID + Token em Lojas)."
      : "UID e Token salvos em Lojas → Shein.", "ok");
    button.textContent = "Reconectar";
    await loadAccountData().catch(() => {});
    // Se já estiver numa página de produto (ex.: /affiliate/product/…), captura na hora.
    await capture();
  } catch (error) {
    sheinStatus(error.message || "Não foi possível conectar a Shein.", "error");
  } finally {
    button.disabled = false;
  }
}

async function capture(attempt = 0) {
  panelState("#loading");
  try {
    const tab = await resolveCaptureTab();
    const onMl = isMercadoLivre(tab?.url || "");
    const onShein = /shein\.com/i.test(tab?.url || "");
    $("#ml-connect").classList.toggle("hidden", !onMl);
    if (onMl) loadMlTags(tab);
    await refreshSheinConnect(tab?.url || "");
    if (!tab?.id) return showEmpty();
    if (!/^https?:/i.test(tab.url || "")) {
      return showEmpty(tab.url ? "Esta aba não é uma página de loja." : "Sem acesso a esta aba. Abra a página do produto em uma loja compatível.");
    }
    // Painel de afiliados (ex.: m.shein.com/br/affiliate): aqui só importa a sessão/token.
    if (onShein && isSheinAffiliateHub(tab.url || "") && !isSheinProductUrl(tab.url || "")) {
      const { at, member } = await sheinSessionCookies();
      $("#empty-title").textContent = "Shein afiliados";
      $("#empty-copy").textContent = "Logado no painel, o token da conta já está neste Chrome. Clique em Conectar. Depois entre num produto (na loja ou no impulso) para capturar a oferta.";
      if (at?.value && member?.value) {
        sheinStatus(`Sessão ok (memberId ${String(member.value).slice(0, 6)}…). Clique em Conectar.`, "ok");
        return showEmpty("Token/sessão de afiliado detectados. Conecte acima — produto só na hora de montar a oferta.");
      }
      return showEmpty("Faça login em m.shein.com/br/affiliate neste Chrome e clique em Conectar.");
    }
    $("#empty-title").textContent = "Abra um produto";
    $("#empty-copy").textContent = "Navegue até a página de uma oferta compatível. A captura acontece automaticamente.";
    let product = await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_PRODUCT" }, 8000);
    let injectError = "";
    if (!product) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
        product = await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_PRODUCT" }, 8000);
      } catch (error) {
        injectError = error?.message || String(error);
      }
    }
    if (!product) {
      return showEmpty(injectError
        ? `A extensão não tem permissão nesta página (${new URL(tab.url).hostname}). Recarregue a página e tente de novo.`
        : "A página ainda não respondeu. Recarregue a página (F5) e clique em Tentar novamente.");
    }
    // Shein/SPA: uma nova tentativa curta se o preço ainda não veio.
    if (product.status !== "success" && /shein\.com/i.test(tab.url || "") && attempt < 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return capture(attempt + 1);
    }
    if (product.status !== "success") return showEmpty(product.reason || "");
    currentProduct = product;
    renderProduct(product);
    if (product.store === "shein") {
      status("#form-status", "Gerando link pela conta afiliada Shein…");
      try {
        const result = await Promise.race([
          sheinAffiliateLink(product.url),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Tempo esgotado ao gerar o link Shein. Clique em Gerar de novo.")), 10000)),
        ]);
        $("#affiliate-url").value = result.url;
        currentProduct.affiliateUrl = result.url;
        status("#form-status", result.mode === "session"
          ? "Produto e link de afiliado Shein prontos."
          : "Produto capturado. Link montado com o KOC de Lojas.", "ok");
      } catch (error) {
        status("#form-status", error.message || "Produto capturado. Faça login em m.shein.com/br/affiliate ou cadastre o KOC em Lojas.", "error");
      }
    }
    // Grava no banco na hora (catálogo global + conta), sem depender do botão Salvar.
    await persistCaptureToServer(currentProduct);
  } catch (error) {
    showEmpty(error?.message || "Falha ao ler a oferta. Recarregue a página e tente de novo.");
  }
}

async function persistCaptureToServer(product) {
  if (!product?.url || !product?.name) return;
  try {
    const result = await api("/extension/product-capture", {
      method: "POST",
      body: JSON.stringify({
        name: product.name,
        price: product.price || $("#price")?.value || "",
        originalPrice: product.originalPrice || $("#original-price")?.value || "",
        coupon: $("#coupon")?.value || "",
        cta: $("#cta")?.value || "",
        info: $("#info")?.value || "",
        image: product.image || "",
        url: product.url,
        store: product.store || "",
        affiliateUrl: product.affiliateUrl || $("#affiliate-url")?.value || "",
        isAchadinho: product.store === "shopee" && $("#is-achadinho")?.checked,
      }),
    });
    if (result?.productId) currentProduct = { ...product, savedId: result.productId };
    const base = $("#form-status")?.textContent || "Produto capturado.";
    if (!$("#form-status")?.classList?.contains("is-error")) {
      status("#form-status", `${base} Gravado no banco.`, "ok");
    }
  } catch (error) {
    console.warn("[shopylitcs] falha ao gravar captura:", error?.message || error);
  }
}

function renderProduct(product) {
  $("#product-image").src = product.image || "icons/icon128.png";
  $("#store").textContent = product.storeLabel || product.store;
  $("#name").value = product.name || "";
  $("#price").value = product.price || "";
  $("#original-price").value = product.originalPrice || "";
  $("#affiliate-url").value = product.affiliateUrl || "";
  $("#coupon").value = "";
  $("#cta").value = "Garanta o seu antes que acabe";
  $("#info").value = "";
  $("#is-achadinho").checked = false;
  $("#achadinho-wrap").classList.toggle("hidden", product.store !== "shopee");
  const automated = ["mercado-livre", "amazon", "magazine-voce", "shopee", "shein"].includes(product.store);
  $("#generate-link").disabled = !automated;
  $("#link-help").textContent = product.store === "shein"
    ? "Shein: gera pelo painel de afiliados (cookies AT/memberId). Se não estiver logado, usa o KOC de Lojas → Shein."
    : automated
      ? "Usa a sessão de afiliado já conectada neste navegador."
      : "Para esta loja, cole o link gerado pela Awin, Rakuten ou programa de afiliados correspondente.";
  status("#form-status", "");
  panelState("#product-form");
}

function renderGroups() {
  const root = $("#groups");
  root.innerHTML = "";
  if (!groups.length) {
    root.innerHTML = "<div class='hint'>Nenhum grupo ativo. Conecte e sincronize o WhatsApp no SaaS.</div>";
    return;
  }
  groups.forEach((group) => {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = group.id;
    const name = document.createElement("span");
    name.textContent = group.name;
    const count = document.createElement("small");
    count.textContent = `${group.participants} membros`;
    label.append(checkbox, name, count);
    root.appendChild(label);
  });
}

function renderConnectedStores(stores = connectedStores) {
  const root = $("#stores-cache-list");
  if (!root) return;
  connectedStores = Array.isArray(stores) ? stores : [];
  if (!connectedStores.length) {
    root.innerHTML = `<span class="stores-cache-empty">Nenhuma loja em Lojas ainda — conecte ML/Shein aqui ou no painel</span>`;
    return;
  }
  root.innerHTML = connectedStores
    .map((s) => `<span title="${String(s.id || "").replace(/"/g, "")}">${String(s.name || s.id || "Loja")}</span>`)
    .join("");
}

async function cacheConnectedStores(stores) {
  connectedStores = Array.isArray(stores) ? stores : [];
  await chrome.storage.local.set({ [STORES_KEY]: connectedStores });
  renderConnectedStores(connectedStores);
}

async function loadCachedStores() {
  const stored = await chrome.storage.local.get(STORES_KEY);
  if (Array.isArray(stored[STORES_KEY])) renderConnectedStores(stored[STORES_KEY]);
}

async function loadAccountData() {
  const data = await api("/extension/data");
  groups = data.groups || [];
  renderGroups();
  if (Array.isArray(data.stores)) await cacheConnectedStores(data.stores);
}

function getCookie(url, name) {
  return new Promise((resolve) => chrome.cookies.get({ url, name }, resolve));
}

async function shopeeLink(url) {
  const csrf = await getCookie("https://affiliate.shopee.com.br/", "csrftoken");
  const query = "query batchGetCustomLink($linkParams: [CustomLinkParam!], $sourceCaller: SourceCaller){batchCustomLink(linkParams: $linkParams, sourceCaller: $sourceCaller){shortLink longLink failCode}}";
  const response = await fetch("https://affiliate.shopee.com.br/api/v3/gql?q=batchCustomLink", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", ...(csrf?.value ? { "x-csrftoken": csrf.value } : {}) },
    body: JSON.stringify({ operationName: "batchGetCustomLink", query, variables: { linkParams: [{ originalLink: url, advancedLinkParams: {} }], sourceCaller: "CUSTOM_LINK_CALLER" } })
  });
  if (!response.ok) return "";
  const result = (await response.json())?.data?.batchCustomLink?.[0];
  return result && !result.failCode ? (result.shortLink || result.longLink || "") : "";
}

const AFFILIATE_LINK_REASONS = {
  loja_nao_configurada: "Cadastre o ID de afiliado em Lojas → Shein no Shopylitcs (ou faça login no painel de afiliados Shein neste Chrome).",
  integracao_desativada: "A Shein está desativada em Lojas. Ative e salve de novo.",
  loja_desativada: "A Shein ainda não está liberada nesta conta.",
  link_manual: "Não foi possível montar o link. Confira o KOC em Lojas → Shein.",
};

// Mesmo fluxo do Afiliado Inteligente: cookies AT + memberId → API share/link/from/url.
async function sheinLinkFromAffiliateSession(productUrl) {
  const get = (url, name) => getCookie(url, name);
  const at = (await get("https://br.shein.com/", "AT")) || (await get("https://m.shein.com/", "AT"));
  const member = (await get("https://br.shein.com/", "memberId")) || (await get("https://m.shein.com/", "memberId"));
  if (!at?.value || !member?.value) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("https://m.shein.com/br/affiliate/api/share/link/from/url", {
      method: "POST",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "accept-language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "cache-control": "no-cache",
        "content-type": "application/json; charset=utf-8",
        language: "pt-br",
        localcountry: "undefined",
        mi: member.value,
        origin: "https://m.shein.com",
        referer: "https://m.shein.com/br/affiliate/convert-link",
        siteuid: "mbr",
        token: at.value,
      },
      body: JSON.stringify({ url: productUrl, language: "pt-br", uid: member.value }),
    });
    if (!response.ok) return "";
    const data = await response.json().catch(() => ({}));
    return data?.info?.oneLink || "";
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function sheinLinkFromStore(productUrl) {
  const result = await api("/extension/affiliate-link", {
    method: "POST",
    body: JSON.stringify({ url: productUrl }),
  });
  if (result.affiliated && result.url) return result.url;
  throw new Error(AFFILIATE_LINK_REASONS[result.reason] || result.reason || "Configure a Shein em Lojas no Shopylitcs.");
}

async function sheinAffiliateLink(productUrl) {
  const fromSession = await sheinLinkFromAffiliateSession(productUrl);
  if (fromSession) return { url: fromSession, mode: "session" };
  const fromStore = await sheinLinkFromStore(productUrl);
  return { url: fromStore, mode: "koc" };
}

async function generateAffiliate() {
  if (!currentProduct) return;
  const button = $("#generate-link");
  button.disabled = true;
  button.textContent = "…";
  status("#form-status", "Gerando link pela conta afiliada conectada…");
  try {
    let affiliateUrl = "";
    if (currentProduct.store === "shopee") affiliateUrl = await shopeeLink(currentProduct.url);
    else if (currentProduct.store === "shein") {
      const result = await sheinAffiliateLink(currentProduct.url);
      affiliateUrl = result.url;
      $("#affiliate-url").value = affiliateUrl;
      status("#form-status", result.mode === "session"
        ? "Link gerado pela sessão de afiliado Shein."
        : "Link gerado com o KOC de Lojas → Shein.", "ok");
      return;
    } else {
      const tab = await activeTab();
      const response = tab?.id ? await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_AFFILIATE" }) : null;
      affiliateUrl = response?.affiliateUrl || "";
    }
    if (!affiliateUrl) throw new Error("Não foi possível gerar. Confirme se a conta de afiliado está conectada e cole o link manualmente.");
    $("#affiliate-url").value = affiliateUrl;
    if (currentProduct) {
      currentProduct.affiliateUrl = affiliateUrl;
      await persistCaptureToServer(currentProduct);
    }
    status("#form-status", "Link de afiliado gerado com sucesso.", "ok");
  } catch (error) {
    status("#form-status", error.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "Gerar";
  }
}

async function login() {
  const token = $("#token").value.trim();
  if (!token) return status("#login-status", "Cole o token gerado no Shopylitcs.", "error");
  const button = $("#login");
  button.disabled = true;
  status("#login-status", "Validando token…");
  sessionToken = token;
  try {
    await api("/extension/session");
    await chrome.storage.local.set({ [TOKEN_KEY]: token });
    await chrome.storage.local.remove(AUTO_OFF_KEY);
    show("#app-view");
    await Promise.all([loadAccountData(), capture()]);
  } catch (error) {
    sessionToken = "";
    status("#login-status", error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function logout({ manual = false, clearToken = false } = {}) {
  sessionToken = "";
  currentProduct = null;
  // Só apaga o token se o usuário saiu de propósito ou se o servidor disse que foi revogado.
  if (manual || clearToken) await chrome.storage.local.remove(TOKEN_KEY);
  if (manual) await chrome.storage.local.set({ [AUTO_OFF_KEY]: true });
  $("#token").value = "";
  show("#login-view");
}

async function submitProduct(event) {
  event.preventDefault();
  const button = $("#submit");
  const sendMode = document.querySelector("input[name='send-mode']:checked")?.value || "save";
  const groupIds = [...$("#groups").querySelectorAll("input:checked")].map((input) => input.value);
  const payload = {
    name: $("#name").value.trim(),
    price: $("#price").value.trim(),
    originalPrice: $("#original-price").value.trim(),
    coupon: $("#coupon").value.trim(),
    cta: $("#cta").value.trim(),
    info: $("#info").value.trim(),
    affiliateUrl: $("#affiliate-url").value.trim(),
    image: currentProduct?.image || "",
    url: currentProduct?.url || "",
    store: currentProduct?.store || "",
    isAchadinho: currentProduct?.store === "shopee" && $("#is-achadinho").checked,
    sendMode,
    groupIds
  };
  button.disabled = true;
  status("#form-status", sendMode === "whatsapp" ? "Criando disparo…" : "Salvando oferta…");
  try {
    const data = await api("/extension/product", { method: "POST", body: JSON.stringify(payload) });
    status("#form-status", data.message || "Oferta salva com sucesso.", "ok");
  } catch (error) {
    status("#form-status", error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function startSession(token) {
  sessionToken = token;
  await api("/extension/session");
  // Garante persistência local do token válido (não precisa logar de novo ao reabrir).
  await chrome.storage.local.set({ [TOKEN_KEY]: token });
  await chrome.storage.local.remove(AUTO_OFF_KEY);
  show("#app-view");
  await loadCachedStores();
  await Promise.all([loadAccountData(), capture()]);
}

function requestConnect(userAction) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "SHOPYLITCS_CONNECT_NOW", userAction }, (reply) => {
      void chrome.runtime.lastError;
      resolve(reply || { status: "failed" });
    });
  });
}

async function openSite() {
  const tabs = await chrome.tabs.query({ url: "https://www.shoplytics.com.br/*" });
  if (tabs[0]?.id) await chrome.tabs.update(tabs[0].id, { active: true });
  else await chrome.tabs.create({ url: SITE_APP_URL });
}

async function connectWithStoredToken() {
  const stored = await chrome.storage.local.get(TOKEN_KEY);
  if (!stored[TOKEN_KEY] || stored[TOKEN_KEY] === sessionToken) return false;
  await startSession(stored[TOKEN_KEY]);
  return true;
}

async function loginWithSite() {
  const button = $("#login-site");
  button.disabled = true;
  status("#login-status", "Gerando o token da extensão…");
  try {
    const reply = await requestConnect(true);
    if (reply.status === "connected" || reply.status === "already_connected") {
      await connectWithStoredToken();
      status("#login-status", "");
      return;
    }
    if (reply.status === "failed") {
      status("#login-status", `Não consegui gerar o token: ${reply.error || "tente de novo"}.`, "error");
      return;
    }
    // Sem aba do site ou sem login: abre o Shopylitcs; ao entrar, a extensão conecta sozinha.
    await openSite();
    status("#login-status", reply.status === "not_logged"
      ? "Faça login no Shopylitcs na aba que abriu. A extensão conecta sozinha em seguida."
      : "Abri o Shopylitcs. Se pedir login, entre com sua conta: a extensão conecta sozinha.");
  } catch (error) {
    status("#login-status", error.message, "error");
  } finally {
    button.disabled = false;
  }
}

// O token chega pelo background quando o usuário está logado no site.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !changes[TOKEN_KEY]) return;
  const token = changes[TOKEN_KEY].newValue;
  if (!token || token === sessionToken) return;
  try {
    await startSession(token);
    status("#login-status", "");
  } catch (error) {
    sessionToken = "";
    status("#login-status", error.message, "error");
  }
});

document.addEventListener("DOMContentLoaded", async () => {
  $("#login").addEventListener("click", login);
  $("#login-site").addEventListener("click", loginWithSite);
  $("#ml-connect-btn").addEventListener("click", connectMercadoLivre);
  $("#shein-connect-btn")?.addEventListener("click", connectShein);
  $("#token").addEventListener("keydown", (event) => { if (event.key === "Enter") login(); });
  $("#logout").addEventListener("click", () => logout({ manual: true }));
  $("#retry").addEventListener("click", capture);
  $("#generate-link").addEventListener("click", generateAffiliate);
  $("#product-form").addEventListener("submit", submitProduct);
  document.querySelectorAll("input[name='send-mode']").forEach((radio) => radio.addEventListener("change", () => {
    const whatsapp = document.querySelector("input[name='send-mode']:checked")?.value === "whatsapp";
    $("#groups-wrap").classList.toggle("hidden", !whatsapp);
    $("#submit").textContent = whatsapp ? "Criar disparo" : "Salvar oferta";
  }));

  await loadCachedStores();
  const stored = await chrome.storage.local.get(TOKEN_KEY);
  sessionToken = stored[TOKEN_KEY] || "";
  if (sessionToken) {
    try {
      await startSession(sessionToken);
      return;
    } catch (error) {
      // Rede fora / SaaS reiniciando: mantém o token e tenta de novo depois.
      if (!isAuthError(error)) {
        show("#login-view");
        status("#login-status", "Sem conexão com o Shopylitcs agora. Seu token continua salvo — tente de novo em instantes.", "error");
        return;
      }
      await logout({ clearToken: true });
    }
  }
  show("#login-view");
  // Sem token (ou token revogado): tenta conectar sozinho pelo site aberto, sem abrir abas.
  const reply = await requestConnect(false);
  if (reply.status === "connected" || reply.status === "already_connected") {
    try { await connectWithStoredToken(); } catch (error) { status("#login-status", error.message, "error"); }
  } else if (stored[TOKEN_KEY]) {
    status("#login-status", "O token anterior foi revogado. Clique em \"Gerar token e conectar\".", "error");
  }
});

chrome.tabs.onActivated.addListener(() => { if (sessionToken) capture(); });
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => { if (sessionToken && changeInfo.status === "complete") capture(); });
