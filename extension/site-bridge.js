"use strict";

// Roda só no www.shoplytics.com.br. Se o usuário estiver logado no painel, avisa a extensão,
// que troca essa sessão por um token próprio da extensão (sem copiar e colar).
(() => {
  if (globalThis.__shopylitcsBridge) return;
  globalThis.__shopylitcsBridge = true;

  const SESSION_KEY = "metricly_access_token";
  let lastSent = "";

  function sessionToken() {
    try { return localStorage.getItem(SESSION_KEY) || ""; } catch (_) { return ""; }
  }

  function announce() {
    const token = sessionToken();
    if (!token || token === lastSent) return;
    lastSent = token;
    try {
      chrome.runtime.sendMessage({ type: "SHOPYLITCS_SITE_SESSION", accessToken: token }, () => {
        // Se a extensão foi recarregada, esta página fica com o contexto antigo: só ignora.
        void chrome.runtime.lastError;
      });
    } catch (_) { /* contexto da extensão invalidado */ }
  }

  announce();
  // O login no painel acontece na mesma aba, sem recarregar a página.
  const timer = setInterval(() => {
    if (!chrome.runtime?.id) return clearInterval(timer);
    announce();
  }, 4000);
})();
