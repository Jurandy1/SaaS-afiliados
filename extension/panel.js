"use strict";

const API_ROOT = "https://www.shoplytics.com.br/api";
const TOKEN_KEY = "shopylitcs_extension_token";
const AUTO_OFF_KEY = "shopylitcs_auto_connect_off";
const SITE_APP_URL = "https://www.shoplytics.com.br/app";
const $ = (selector) => document.querySelector(selector);

let sessionToken = "";
let currentProduct = null;
let groups = [];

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

function messageTab(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => resolve(chrome.runtime.lastError ? null : response));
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
  } catch (error) {
    mlStatus(error.message || "Não foi possível conectar.", "error");
  } finally {
    button.disabled = false;
  }
}

async function capture() {
  panelState("#loading");
  const tab = await activeTab();
  const onMl = isMercadoLivre(tab?.url || "");
  $("#ml-connect").classList.toggle("hidden", !onMl);
  if (onMl) loadMlTags(tab);
  if (!tab?.id) return showEmpty();
  if (!/^https?:/i.test(tab.url || "")) {
    return showEmpty(tab.url ? "Esta aba não é uma página de loja." : "Sem acesso a esta aba. Abra a página do produto em uma loja compatível.");
  }
  let product = await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_PRODUCT" });
  let injectError = "";
  if (!product) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      product = await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_PRODUCT" });
    } catch (error) {
      injectError = error?.message || String(error);
    }
  }
  if (!product) {
    return showEmpty(injectError
      ? `A extensão não tem permissão nesta página (${new URL(tab.url).hostname}). Recarregue a página e tente de novo.`
      : "A página ainda não respondeu. Recarregue a página (F5) e clique em Tentar novamente.");
  }
  if (product.status !== "success") return showEmpty(product.reason || "");
  currentProduct = product;
  renderProduct(product);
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
  $("#link-help").textContent = automated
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

async function loadAccountData() {
  const data = await api("/extension/data");
  groups = data.groups || [];
  renderGroups();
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

async function sheinLink(url) {
  const at = await getCookie("https://br.shein.com/", "AT") || await getCookie("https://m.shein.com/", "AT");
  const member = await getCookie("https://br.shein.com/", "memberId") || await getCookie("https://m.shein.com/", "memberId");
  if (!at?.value || !member?.value) return "";
  const response = await fetch("https://m.shein.com/br/affiliate/api/share/link/from/url", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", language: "pt-br", siteuid: "mbr", token: at.value, mi: member.value },
    body: JSON.stringify({ url, language: "pt-br", uid: member.value })
  });
  return response.ok ? ((await response.json())?.info?.oneLink || "") : "";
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
    else if (currentProduct.store === "shein") affiliateUrl = await sheinLink(currentProduct.url);
    else {
      const tab = await activeTab();
      const response = tab?.id ? await messageTab(tab.id, { type: "SHOPYLITCS_CAPTURE_AFFILIATE" }) : null;
      affiliateUrl = response?.affiliateUrl || "";
    }
    if (!affiliateUrl) throw new Error("Não foi possível gerar. Confirme se a conta de afiliado está conectada e cole o link manualmente.");
    $("#affiliate-url").value = affiliateUrl;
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

async function logout({ manual = false } = {}) {
  sessionToken = "";
  currentProduct = null;
  await chrome.storage.local.remove(TOKEN_KEY);
  // "Sair" de propósito: não reconecta sozinho pelo site até clicar em "Entrar com o Shopylitcs".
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
  show("#app-view");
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

  const stored = await chrome.storage.local.get(TOKEN_KEY);
  sessionToken = stored[TOKEN_KEY] || "";
  if (sessionToken) {
    try {
      await startSession(sessionToken);
      return;
    } catch (_) {
      await logout();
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
