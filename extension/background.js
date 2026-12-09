"use strict";

const API_ROOT = "https://www.shoplytics.com.br/api";
const TOKEN_KEY = "shopylitcs_extension_token";
// Depois de "Sair" no painel, não reconecta sozinho até o usuário pedir.
const AUTO_OFF_KEY = "shopylitcs_auto_connect_off";

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

let connecting = null;

async function extensionTokenIsValid(token) {
  if (!token) return false;
  try {
    const response = await fetch(`${API_ROOT}/extension/session`, { headers: { Authorization: `Bearer ${token}` } });
    // 5xx / rede: considera o token ainda útil para não forçar novo login.
    if (response.status >= 500) return true;
    return response.ok;
  } catch (_) {
    // Sem rede: não troca o token à toa.
    return true;
  }
}

async function connectFromSite(accessToken, { force = false } = {}) {
  const stored = await chrome.storage.local.get([TOKEN_KEY, AUTO_OFF_KEY]);
  if (stored[AUTO_OFF_KEY] && !force) return { status: "auto_off" };
  if (await extensionTokenIsValid(stored[TOKEN_KEY])) return { status: "already_connected" };
  const response = await fetch(`${API_ROOT}/extension/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token) return { status: "failed", error: data.error || `HTTP ${response.status}` };
  await chrome.storage.local.set({ [TOKEN_KEY]: data.token });
  return { status: "connected" };
}

// Lê a sessão do painel numa aba do Shopylitcs já aberta (o usuário clicou em "Gerar token e conectar").
async function siteSessionFromTabs() {
  const tabs = await chrome.tabs.query({ url: "https://www.shoplytics.com.br/*" });
  for (const tab of tabs) {
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => { try { return localStorage.getItem("metricly_access_token") || ""; } catch (_) { return ""; } },
      });
      if (result?.result) return { token: result.result, hasTab: true };
    } catch (_) { /* aba ainda carregando ou sem acesso */ }
  }
  return { token: "", hasTab: tabs.length > 0 };
}

async function connectNow({ userAction = false } = {}) {
  if (userAction) await chrome.storage.local.remove(AUTO_OFF_KEY);
  const site = await siteSessionFromTabs();
  if (!site.token) return { status: site.hasTab ? "not_logged" : "no_site" };
  return connectFromSite(site.token, { force: userAction });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "SHOPYLITCS_CONNECT_NOW") {
    // Só o painel da própria extensão pode pedir isso.
    if (sender?.id !== chrome.runtime.id || sender?.tab) { sendResponse({ status: "ignored" }); return false; }
    if (!connecting) {
      connecting = connectNow({ userAction: Boolean(message.userAction) })
        .catch((error) => ({ status: "failed", error: error?.message || String(error) }))
        .finally(() => { connecting = null; });
    }
    connecting.then(sendResponse);
    return true;
  }
  if (message?.type !== "SHOPYLITCS_SITE_SESSION") return false;
  // Só aceita a sessão vinda do próprio site do Shopylitcs.
  let origin = "";
  try { origin = new URL(sender?.url || sender?.tab?.url || "").origin; } catch (_) { /* ignora */ }
  if (origin !== "https://www.shoplytics.com.br" || !message.accessToken) {
    sendResponse({ status: "ignored" });
    return false;
  }
  if (!connecting) {
    connecting = connectFromSite(String(message.accessToken))
      .catch((error) => ({ status: "failed", error: error?.message || String(error) }))
      .finally(() => { connecting = null; });
  }
  connecting.then(sendResponse);
  return true;
});
