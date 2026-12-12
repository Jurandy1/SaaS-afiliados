"use strict";

// Lojas de afiliado: configuração por usuário e geração do link de afiliado de cada loja.
// A Shopee usa a API já cadastrada (app_credentials); as demais ficam em affiliate_stores.

const crypto = require("crypto");
const { getSupabase } = require("./supabase");
const { requireUserId } = require("./auth");

// linkMode: "auto" = o sistema monta o link sozinho; "manual" = só guarda os dados por enquanto.
const STORES = [
  {
    id: "mercadolivre", name: "Mercado Livre", domains: ["mercadolivre.com.br", "mercadolivre.com", "meli.la", "mercadolibre.com"],
    linkMode: "auto",
    fields: [
      { key: "token", label: "Token", placeholder: "Use \"Conectar Mercado Livre\" na extensão ou cole o token", secret: true, required: true },
      { key: "tag", label: "Etiqueta de uso", placeholder: "A etiqueta em uso em Afiliados → Administrar etiquetas", required: true },
      { key: "listLink", label: "Link da lista (encurtado)", placeholder: "https://mercadolivre.com/sec/1875RPh ou https://meli.la/1875RPh" },
    ],
  },
  {
    id: "amazon", name: "Amazon", domains: ["amazon.com.br", "amzn.to", "amazon.com"],
    linkMode: "auto",
    fields: [
      { key: "tag", label: "ID da loja (tag)", placeholder: "Ex.: seunome-20", required: true },
      { key: "primeLink", label: "Link do Prime (opcional)", placeholder: "Cole o link do Prime" },
    ],
  },
  {
    id: "shopee", name: "Shopee", domains: ["shopee.com.br", "shope.ee", "s.shopee.com.br"],
    linkMode: "auto",
    fields: [
      { key: "appId", label: "App ID", placeholder: "App ID da API de afiliados Shopee", required: true },
      { key: "secret", label: "Secret", placeholder: "Secret da API de afiliados Shopee", secret: true, required: true },
      { key: "couponLink", label: "Link da página de cupons", placeholder: "Deixe em branco: geramos com o seu afiliado" },
    ],
  },
  {
    id: "magalu", name: "Magalu", domains: ["magazineluiza.com.br", "magazinevoce.com.br", "magalu.com"],
    linkMode: "auto",
    fields: [{ key: "storeName", label: "Nome da sua loja Magalu", placeholder: "Ex.: lojadamaria (de magazinevoce.com.br/magazinelojadamaria)", required: true }],
  },
  {
    id: "aliexpress", name: "AliExpress", domains: ["aliexpress.com", "aliexpress.com.br", "s.click.aliexpress.com", "a.aliexpress.com"],
    linkMode: "auto",
    fields: [
      { key: "appKey", label: "App Key", placeholder: "Informe o App Key do AliExpress", required: true },
      { key: "appSecret", label: "App Secret", placeholder: "Informe o App Secret do AliExpress", secret: true, required: true },
      { key: "trackingId", label: "Tracking ID", placeholder: "Seu Tracking ID do AliExpress Portals", required: true },
    ],
  },
  {
    id: "terabyte", name: "Terabyte", domains: ["terabyteshop.com.br"],
    linkMode: "manual",
    fields: [{ key: "storeId", label: "ID da loja", placeholder: "Informe o ID da loja do Terabyte", required: true }],
  },
  {
    id: "awin", name: "Awin", domains: [],
    linkMode: "auto",
    fields: [
      { key: "publisherId", label: "ID de publisher", placeholder: "Informe o seu ID da Awin", required: true },
      { key: "oauth", label: "Token OAuth (opcional)", placeholder: "Informe o OAuth da Awin", secret: true },
    ],
  },
  {
    id: "rakuten", name: "Rakuten Advertising", domains: [],
    linkMode: "manual",
    fields: [
      { key: "clientId", label: "Client ID", placeholder: "Informe o ClientID da Rakuten", required: true },
      { key: "clientSecret", label: "Client Secret", placeholder: "Informe o ClientSecret da Rakuten", secret: true, required: true },
    ],
  },
  {
    id: "samsung", name: "Clube Samsung", subtitle: "Awin 58389", domains: ["samsung.com"],
    linkMode: "auto", awinAdvertiserId: "58389", usesAwin: true,
    fields: [],
  },
  {
    id: "casasbahia", name: "Casas Bahia", subtitle: "Awin 85979", domains: ["casasbahia.com.br"],
    linkMode: "auto", awinAdvertiserId: "85979", usesAwin: true,
    fields: [],
  },
  {
    id: "natura", name: "Natura", subtitle: "Consultor", domains: ["natura.com.br"],
    linkMode: "manual",
    fields: [
      { key: "consultant", label: "Consultor", placeholder: "Informe o Consultor da Natura", required: true },
      { key: "coupon", label: "Cupom", placeholder: "Informe o Cupom da Natura" },
    ],
  },
  {
    id: "boticario", name: "O Boticário", domains: ["boticario.com.br"],
    linkMode: "manual",
    fields: [{ key: "storeName", label: "Nome da sua loja", placeholder: "Ex.: leiladuraes", required: true }],
  },
  {
    id: "paguemenos", name: "Pague Menos", domains: ["paguemenos.com.br"],
    linkMode: "manual",
    fields: [{ key: "storeName", label: "Nome da loja", placeholder: "Informe o nome da loja do Pague Menos", required: true }],
  },
  {
    id: "epoca", name: "Época Cosméticos", domains: ["epocacosmeticos.com.br"],
    linkMode: "manual",
    fields: [{ key: "storeName", label: "Nome da loja", placeholder: "Informe o nome da loja da Época", required: true }],
  },
  {
    id: "shein", name: "Shein", domains: ["shein.com", "br.shein.com", "onelink.shein.com", "shein.top", "m.shein.com"],
    linkMode: "auto",
    fields: [
      { key: "uid", label: "UID", placeholder: "UID / memberId da conta afiliada Shein", required: true },
      { key: "token", label: "Token", placeholder: "Token AT da sessão de afiliado Shein", secret: true, required: true },
    ],
  },
  {
    id: "insider", name: "Insider", domains: ["insiderstore.com.br"],
    linkMode: "auto",
    fields: [
      { key: "coupon", label: "Cupom", placeholder: "Informe seu cupom Insider" },
      { key: "utmMedium", label: "utm_medium", placeholder: "Informe seu utm_medium", required: true },
    ],
  },
];

const STORE_BY_ID = new Map(STORES.map((s) => [s.id, s]));
// Lojas liberadas por enquanto. As outras continuam definidas acima para religar depois.
const ENABLED_STORES = new Set(["mercadolivre", "amazon", "shopee", "aliexpress", "shein"]);
const ENC_PREFIX = "enc:v1.";

// Campos secretos (tokens, senhas) ficam criptografados no banco com AES-256-GCM.
function encryptionKey() {
  const source = String(
    process.env.STORES_ENCRYPTION_KEY || process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY || process.env.WUZAPI_ADMIN_TOKEN || "",
  ).trim();
  if (source.length < 16) {
    const err = new Error("Configure STORES_ENCRYPTION_KEY (ou WHATSAPP_TOKEN_ENCRYPTION_KEY) no servidor");
    err.code = "ENCRYPTION_NOT_CONFIGURED";
    throw err;
  }
  return crypto.createHash("sha256").update(`affiliate-stores:${source}`).digest();
}

function encryptSecret(value) {
  const text = String(value || "");
  if (!text || text.startsWith(ENC_PREFIX)) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `${ENC_PREFIX}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

function decryptSecret(value) {
  const text = String(value || "");
  if (!text.startsWith(ENC_PREFIX)) return text;
  const [ivRaw, tagRaw, dataRaw] = text.slice(ENC_PREFIX.length).split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivRaw, "base64url"));
  decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataRaw, "base64url")), decipher.final()]).toString("utf8");
}

function decryptConfig(def, config = {}) {
  const out = { ...config };
  for (const f of def.fields) {
    if (!f.secret || !out[f.key]) continue;
    const raw = String(out[f.key]);
    try {
      out[f.key] = decryptSecret(raw);
    } catch (_) {
      // Não apaga o segredo: se a chave do servidor mudou, a loja continua "conectada"
      // no Radar (o usuário reconecta só para gerar link de novo).
      out[f.key] = raw.startsWith(ENC_PREFIX) ? raw : "";
    }
  }
  return out;
}

function isUsableSecret(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  // Valor ainda cifrado = loja foi salva, mas esta instância não consegue usar o token.
  return !text.startsWith(ENC_PREFIX);
}
const MASK_PREFIX = "••••";

function maskValue(value) {
  const s = String(value || "");
  if (!s) return "";
  return s.length <= 8 ? `${MASK_PREFIX}••••` : `${MASK_PREFIX}${s.slice(-4)}`;
}

function isMasked(value) {
  return String(value || "").startsWith(MASK_PREFIX);
}

function cleanValue(value, max = 600) {
  return String(value ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);
}

function getStoreDef(storeId) {
  const def = STORE_BY_ID.get(String(storeId || "").toLowerCase());
  if (!def || !ENABLED_STORES.has(def.id)) {
    const err = new Error("Loja desconhecida");
    err.code = "UNKNOWN_STORE";
    throw err;
  }
  return def;
}

function isConfigured(def, config, rowsById) {
  if (def.usesAwin) return isConfigured(STORE_BY_ID.get("awin"), rowsById.get("awin")?.config || {}, rowsById);
  return def.fields.filter((f) => f.required).every((f) => String(config?.[f.key] || "").trim());
}

function publicConfig(def, config = {}) {
  const out = {};
  for (const f of def.fields) out[f.key] = f.secret ? maskValue(config[f.key]) : String(config[f.key] || "");
  return out;
}

async function loadShopeeConfig(userId) {
  const { loadCredentials } = require("./store");
  const c = await loadCredentials(userId);
  return { appId: c.appId || "", secret: c.secret || "" };
}

async function loadRows(userId) {
  const { data, error } = await getSupabase()
    .from("affiliate_stores")
    .select("store,config,active,updated_at")
    .eq("user_id", userId);
  if (error) throw new Error(error.message);
  return new Map((data || []).map((r) => {
    const def = STORE_BY_ID.get(r.store);
    return [r.store, def ? { ...r, config: decryptConfig(def, r.config || {}) } : r];
  }));
}

async function listStores(userId = requireUserId()) {
  const rows = await loadRows(userId);
  const shopee = await loadShopeeConfig(userId);
  return STORES.filter((def) => ENABLED_STORES.has(def.id)).map((def) => {
    const row = rows.get(def.id);
    let config = def.id === "shopee" ? { ...(row?.config || {}), ...shopee } : { ...(row?.config || {}) };
    if (def.id === "shein" && !config.uid && config.koc) {
      config = { ...config, uid: String(config.koc || "").trim() };
    }
    const configured = isConfigured(def, config, rows);
    return {
      id: def.id,
      name: def.name,
      subtitle: def.subtitle || "",
      linkMode: def.linkMode,
      usesAwin: Boolean(def.usesAwin),
      fields: def.fields.map(({ key, label, placeholder, secret, required }) => {
        const field = { key, label, placeholder, secret: Boolean(secret), required: Boolean(required) };
        if (def.id === "mercadolivre" && key === "tag" && Array.isArray(config.tagOptions) && config.tagOptions.length) {
          field.options = config.tagOptions;
        }
        return field;
      }),
      config: publicConfig(def, config),
      configured,
      // Sem linha salva, a loja configurada fica ativa por padrão.
      active: row ? row.active !== false : configured,
      updatedAt: row?.updated_at || null,
    };
  });
}

async function saveStore(storeId, input = {}, userId = requireUserId()) {
  const def = getStoreDef(storeId);
  const rows = await loadRows(userId);
  const prev = rows.get(def.id)?.config || {};
  const incoming = input.config && typeof input.config === "object" ? input.config : {};
  const next = { ...prev };
  for (const f of def.fields) {
    if (!(f.key in incoming)) continue;
    const value = cleanValue(incoming[f.key]);
    // Campo secreto voltando mascarado = usuário não mexeu; mantém o valor guardado.
    if (f.secret && isMasked(value)) continue;
    next[f.key] = value;
  }
  if (def.id === "mercadolivre" && next.token) next.token = normalizeMlToken(next.token);
  // Lista de etiquetas do ML vinda da extensão: vira as opções do campo Etiqueta na tela Lojas.
  if (def.id === "mercadolivre" && Array.isArray(incoming.tagOptions)) {
    next.tagOptions = [...new Set(incoming.tagOptions.map((t) => cleanValue(t, 80)).filter(Boolean))].slice(0, 50);
  }
  if (def.id === "shein") {
    // Extensão manda memberId (UID) + AT (Token). Mantém compatível com KOC antigo.
    if (!next.uid && next.koc) next.uid = String(next.koc).trim();
    if (!next.uid && next.memberId) next.uid = String(next.memberId).trim();
    if (!next.token && next.at) next.token = String(next.at).trim();
    next.uid = cleanValue(next.uid, 120);
    delete next.koc;
    delete next.memberId;
    delete next.at;
  }
  if (def.id === "shopee" && next.couponLink && !isShopeeCouponLink(next.couponLink)) {
    throw new Error(
      "O link da página de cupons precisa ser um link da Shopee (shopee.com.br, shope.ee ou s.shopee.com.br). "
      + "Gere em affiliate.shopee.com.br/offer/custom_link e cole aqui o resultado, não o endereço da própria ferramenta.",
    );
  }
  const active = input.active === undefined ? true : Boolean(input.active);

  let shopeeResult = null;
  if (def.id === "shopee") {
    const current = await loadShopeeConfig(userId);
    const appId = next.appId || current.appId;
    const secret = next.secret || current.secret;
    if (appId && secret && (appId !== current.appId || secret !== current.secret)) {
      const { saveCredentials } = require("./store");
      shopeeResult = await saveCredentials({ appId, secret }, userId);
      try { require("./shopee").clearCredsCache(userId); } catch (_) { /* ignore */ }
    }
    // Os dados da API ficam só em app_credentials.
    delete next.appId;
    delete next.secret;
  }

  const missing = def.fields.filter((f) => f.required && !(def.id === "shopee" && ["appId", "secret"].includes(f.key)) && !String(next[f.key] || "").trim());
  if (missing.length) throw new Error(`Preencha: ${missing.map((f) => f.label).join(", ")}`);

  const stored = { ...next };
  for (const f of def.fields) if (f.secret && stored[f.key]) stored[f.key] = encryptSecret(stored[f.key]);
  const { error } = await getSupabase().from("affiliate_stores").upsert({
    user_id: userId,
    store: def.id,
    config: stored,
    active,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,store" });
  if (error) throw new Error(error.message);
  try { require("./catalog").clearAffiliateLinkCache(userId); } catch (_) { /* catálogo ainda não carregado */ }
  return { store: (await listStores(userId)).find((s) => s.id === def.id), shopeeReset: Boolean(shopeeResult?.reset) };
}

async function clearStore(storeId, userId = requireUserId()) {
  const def = getStoreDef(storeId);
  // A API da Shopee alimenta o dashboard: não é apagada por aqui.
  const { error } = await getSupabase().from("affiliate_stores").delete().eq("user_id", userId).eq("store", def.id);
  if (error) throw new Error(error.message);
  try { require("./catalog").clearAffiliateLinkCache(userId); } catch (_) { /* catálogo ainda não carregado */ }
  return { store: (await listStores(userId)).find((s) => s.id === def.id) };
}

// ---------- Link de afiliado ----------

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; }
}

function detectStore(url) {
  const host = hostOf(url);
  if (!host) return null;
  for (const def of STORES) {
    if (def.domains.some((d) => host === d || host.endsWith(`.${d}`))) return def.id;
  }
  return null;
}

// Extensão grava "mercado-livre"; catálogo/Lojas usam "mercadolivre".
const STORE_COLUMN_ALIASES = {
  mercadolivre: ["mercadolivre", "mercado-livre", "mercado_livre"],
  amazon: ["amazon"],
  shopee: ["shopee"],
  aliexpress: ["aliexpress"],
  shein: ["shein"],
  magalu: ["magalu", "magazine-voce", "magazinevoce"],
  terabyte: ["terabyte"],
  samsung: ["samsung"],
  casasbahia: ["casasbahia", "casas-bahia"],
  natura: ["natura"],
  boticario: ["boticario"],
  paguemenos: ["paguemenos", "pague-menos"],
  epoca: ["epoca"],
  insider: ["insider"],
};

function normalizeStoreId(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (STORE_BY_ID.has(raw)) return raw;
  const compact = raw.replace(/_/g, "-");
  for (const [id, aliases] of Object.entries(STORE_COLUMN_ALIASES)) {
    if (aliases.includes(compact) || aliases.includes(raw)) return id;
  }
  const noHyphen = compact.replace(/-/g, "");
  if (STORE_BY_ID.has(noHyphen)) return noHyphen;
  return compact;
}

function storeColumnValues(storeId) {
  const id = normalizeStoreId(storeId);
  return STORE_COLUMN_ALIASES[id] || (id ? [id] : []);
}

/** Lojas ativas e configuradas da conta — base do Radar com link afiliado próprio. */
async function listConnectedStoreIds(userId = requireUserId()) {
  const stores = await listStores(userId);
  return stores.filter((s) => s.configured && s.active).map((s) => s.id);
}

/** Segredo pronto para chamar a API da loja (não é blob enc:v1). */
function storeSecretsReady(def, config = {}) {
  return def.fields.filter((f) => f.secret && f.required).every((f) => isUsableSecret(config[f.key]));
}

const SHORT_HOSTS = new Set(["amzn.to", "a.co", "meli.la", "a.aliexpress.com", "s.click.aliexpress.com", "magalu.com"]);

// Abre links encurtados para chegar na página real do produto.
async function expandShortLink(url) {
  if (!SHORT_HOSTS.has(hostOf(url))) return url;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal, headers: { "user-agent": "Mozilla/5.0" } });
    clearTimeout(timer);
    res.body?.cancel?.().catch?.(() => {});
    return res.url || url;
  } catch (_) {
    return url;
  }
}

// Token do Mercado Livre: aceita o formato do Afiliado Inteligente (base64 de "ssid=…; x-meli-session-id=…"),
// o texto do cookie já decodificado ou só o valor do ssid. Guarda sempre como "ssid=…[; x-meli-session-id=…]".
function normalizeMlToken(raw) {
  let text = String(raw || "").trim();
  if (!/ssid=/.test(text) && /^[A-Za-z0-9+/=_-]+$/.test(text)) {
    try {
      const decoded = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      if (/(^|;\s*)ssid=/.test(decoded)) text = decoded;
    } catch (_) { /* não era base64 */ }
  }
  if (!/ssid=/.test(text)) text = `ssid=${text}`;
  const wanted = ["ssid", "x-meli-session-id"];
  const parts = text.split(";").map((p) => p.trim()).filter((p) => wanted.includes(p.split("=")[0]));
  if (!parts.some((p) => p.startsWith("ssid=") && p.length > 10)) {
    const err = new Error("Token do Mercado Livre inválido. Use \"Conectar Mercado Livre\" na extensão logado no ML.");
    err.code = "ML_TOKEN_INVALID";
    throw err;
  }
  return parts.join("; ");
}

const ML_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

function mlSessionExpired() {
  const err = new Error("A sessão do Mercado Livre expirou. Conecte de novo pela extensão.");
  err.code = "ML_SESSION_EXPIRED";
  return err;
}

// Gera o meli.la pela mesma chamada da barra de afiliados do ML: abre a página do produto
// (para pegar o csrf da sessão) e pede o link com a etiqueta do usuário.
async function mercadoLivreLink(url, cfg, fetchImpl = fetch) {
  const cookie = normalizeMlToken(cfg.token);
  const target = new URL(url);
  target.hash = "";
  const page = await fetchImpl(target.toString(), {
    redirect: "manual",
    headers: { "user-agent": ML_UA, "accept-language": "pt-BR,pt;q=0.9", accept: "text/html", cookie },
  });
  const location = page.headers.get("location") || "";
  if (page.status >= 300 && page.status < 400 && /login|account-verification|jms\/mlb\/lgz/i.test(location)) throw mlSessionExpired();
  const html = await page.text();
  const csrf = (html.match(/<meta name="csrf-token" content="([^"]+)"/) || [])[1];
  const setCookies = typeof page.headers.getSetCookie === "function" ? page.headers.getSetCookie() : [];
  const csrfCookie = setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("_csrf="));
  if (!csrf || !csrfCookie) {
    if (/account-verification|Para continuar, acesse/i.test(html)) throw mlSessionExpired();
    throw new Error("O Mercado Livre não abriu a página do produto para gerar o link.");
  }
  const res = await fetchImpl("https://www.mercadolivre.com.br/affiliate-program/api/v2/stripe/user/links", {
    method: "POST",
    headers: {
      "user-agent": ML_UA,
      accept: "application/json",
      "content-type": "application/json",
      origin: "https://www.mercadolivre.com.br",
      referer: target.toString(),
      "x-csrf-token": csrf,
      cookie: `${cookie}; ${csrfCookie}`,
    },
    body: JSON.stringify({ url: target.toString(), tag: cfg.tag }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) throw mlSessionExpired();
  if (!res.ok || !data.short_url) throw new Error(data.message || data.error || `Mercado Livre recusou o link (HTTP ${res.status})`);
  return data.short_url;
}

function amazonLink(url, cfg) {
  const u = new URL(url);
  const asin = (u.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i) || [])[1];
  const clean = asin ? new URL(`https://www.amazon.com.br/dp/${asin.toUpperCase()}`) : new URL(`${u.origin}${u.pathname}`);
  clean.searchParams.set("tag", cfg.tag);
  return clean.toString();
}

function magaluLink(url, cfg) {
  const u = new URL(url);
  const store = String(cfg.storeName || "").replace(/^magazine/i, "").replace(/[^a-z0-9_-]/gi, "").toLowerCase();
  if (!store) return null;
  // magazinevoce.com.br/magazine<loja>/<caminho do produto>
  let path = u.pathname;
  if (/magazinevoce\.com\.br$/i.test(u.hostname)) path = path.replace(/^\/magazine[^/]+/i, "");
  return `https://www.magazinevoce.com.br/magazine${store}${path}`;
}

function awinLink(url, publisherId, advertiserId) {
  if (!publisherId || !advertiserId) return null;
  const out = new URL("https://www.awin1.com/cread.php");
  out.searchParams.set("awinmid", advertiserId);
  out.searchParams.set("awinaffid", publisherId);
  out.searchParams.set("ued", url);
  return out.toString();
}

function insiderLink(url, cfg) {
  const u = new URL(url);
  u.searchParams.set("utm_source", "afiliado");
  u.searchParams.set("utm_medium", cfg.utmMedium);
  if (cfg.coupon) u.searchParams.set("coupon", cfg.coupon);
  return u.toString();
}

async function aliexpressLink(url, cfg) {
  const params = {
    app_key: cfg.appKey,
    method: "aliexpress.affiliate.link.generate",
    sign_method: "sha256",
    timestamp: String(Date.now()),
    format: "json",
    v: "2.0",
    promotion_link_type: "0",
    source_values: url,
    tracking_id: cfg.trackingId,
  };
  const base = Object.keys(params).sort().map((k) => `${k}${params[k]}`).join("");
  params.sign = crypto.createHmac("sha256", cfg.appSecret).update(base).digest("hex").toUpperCase();
  const res = await fetch("https://api-sg.aliexpress.com/sync", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  const links = data?.aliexpress_affiliate_link_generate_response?.resp_result?.result?.promotion_links?.promotion_link;
  const link = Array.isArray(links) ? links[0]?.promotion_link : null;
  if (!link) throw new Error(data?.error_response?.msg || "AliExpress não gerou o link");
  return link;
}

/**
 * Troca o link do produto pelo link de afiliado do usuário, conforme a loja.
 * Retorna { url, store, affiliated, reason }. Nunca devolve o link de afiliado de outra pessoa:
 * se não der para afiliar, volta o link limpo recebido.
 */
// Link de afiliado da página de cupons da Shopee: vai junto nas ofertas para o cliente pegar os cupons
// pelo link do afiliado. Usa o que ele colou em Lojas ou gera uma vez pela API e guarda.
const SHOPEE_COUPON_PAGE = "https://shopee.com.br/m/cupom-de-desconto";

// Só aceita domínio real da Shopee: evita enviar ao cliente um link "nada a ver"
// (ex.: alguém colou por engano o endereço da própria ferramenta de geração de link
// da Shopee — affiliate.shopee.com.br/offer/custom_link — em vez do link que ela gera).
function isShopeeCouponLink(url) {
  const host = hostOf(url);
  if (!host) return false;
  return host === "shopee.com.br" || host === "shope.ee" || host === "s.shopee.com.br" || host.endsWith(".shopee.com.br");
}

async function shopeeCouponLink(userId = requireUserId()) {
  const db = getSupabase();
  const { data: row } = await db.from("affiliate_stores").select("config,active").eq("user_id", userId).eq("store", "shopee").maybeSingle();
  if (row && row.active === false) return "";
  const saved = String(row?.config?.couponLink || "").trim();
  if (saved && isShopeeCouponLink(saved)) return saved;
  try {
    const { generateAffiliateShortLink } = require("./backup");
    const out = await generateAffiliateShortLink(SHOPEE_COUPON_PAGE);
    const link = out?.shortLink || out?.longLink || "";
    if (!link || !isShopeeCouponLink(link)) return "";
    await db.from("affiliate_stores").upsert({
      user_id: userId,
      store: "shopee",
      config: { ...(row?.config || {}), couponLink: link },
      active: row ? row.active : true,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,store" });
    return link;
  } catch (err) {
    console.warn("[shopee cupons]", err.message || err);
    return "";
  }
}

/** Aceita número, koc_N, affiliate_koc_N ou URL com url_from. Retorna só o número. */
function normalizeSheinKoc(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let value = text;
  const fromUrl = text.match(/url_from=([^&\s#]+)/i)?.[1];
  if (fromUrl) {
    try { value = decodeURIComponent(fromUrl); } catch (_) { value = fromUrl; }
  }
  return value.match(/affiliate_koc_(\d+)/i)?.[1]
    || value.match(/^koc_(\d+)$/i)?.[1]
    || value.match(/^(\d{4,})$/)?.[1]
    || "";
}

async function sheinLink(url, cfg, fetchImpl = fetch) {
  const uid = String(cfg?.uid || cfg?.memberId || "").trim();
  const token = String(cfg?.token || cfg?.at || "").trim();
  // Preferência: API oficial do painel (UID + Token AT), igual à extensão / Afiliado Inteligente.
  if (uid && token) {
    try {
      const response = await fetchImpl("https://m.shein.com/br/affiliate/api/share/link/from/url", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json; charset=utf-8",
          language: "pt-br",
          siteuid: "mbr",
          token,
          mi: uid,
          origin: "https://m.shein.com",
          referer: "https://m.shein.com/br/affiliate/convert-link",
        },
        body: JSON.stringify({ url, language: "pt-br", uid }),
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        const oneLink = data?.info?.oneLink || data?.info?.shareLink || "";
        if (oneLink) return oneLink;
      }
    } catch (_) { /* cai no fallback url_from */ }
  }
  const koc = normalizeSheinKoc(cfg?.koc || uid);
  if (!koc) return "";
  const target = new URL(url);
  target.searchParams.set("url_from", `affiliate_koc_${koc}`);
  return target.toString();
}

async function buildAffiliateLink(productUrl, { userId = requireUserId(), subIds = [] } = {}) {
  let url = String(productUrl || "").trim();
  const store = detectStore(url);
  if (store && store !== "shopee") url = await expandShortLink(url);
  if (!store) return { url, store: null, affiliated: false, reason: "loja_nao_suportada" };
  if (!ENABLED_STORES.has(store)) return { url, store, affiliated: false, reason: "loja_desativada" };
  const def = STORE_BY_ID.get(store);
  const rows = await loadRows(userId);
  const row = rows.get(store);
  if (row && row.active === false) return { url, store, affiliated: false, reason: "integracao_desativada" };
  const cfg = row?.config || {};
  try {
    if (store === "shopee") {
      const { generateAffiliateShortLink } = require("./backup");
      const link = await generateAffiliateShortLink(url, subIds);
      const out = link?.shortLink || link?.longLink;
      return out ? { url: out, store, affiliated: true } : { url, store, affiliated: false, reason: "shopee_sem_link" };
    }
    if (!isConfigured(def, cfg, rows)) return { url, store, affiliated: false, reason: "loja_nao_configurada" };
    if (!storeSecretsReady(def, cfg)) {
      return { url, store, affiliated: false, reason: "loja_reconectar" };
    }
    let out = null;
    if (store === "mercadolivre") out = await mercadoLivreLink(url, cfg);
    else if (store === "amazon") out = amazonLink(url, cfg);
    else if (store === "magalu") out = magaluLink(url, cfg);
    else if (store === "insider") out = insiderLink(url, cfg);
    else if (store === "aliexpress") out = await aliexpressLink(url, cfg);
    else if (store === "shein") out = await sheinLink(url, cfg);
    else if (def.usesAwin) out = awinLink(url, rows.get("awin")?.config?.publisherId, def.awinAdvertiserId);
    if (!out) return { url, store, affiliated: false, reason: "link_manual" };
    return { url: out, store, affiliated: true };
  } catch (err) {
    return { url, store, affiliated: false, reason: err.message || "erro" };
  }
}

module.exports = {
  STORES,
  listStores,
  saveStore,
  clearStore,
  detectStore,
  normalizeStoreId,
  storeColumnValues,
  listConnectedStoreIds,
  buildAffiliateLink,
  shopeeCouponLink,
  expandShortLink,
  normalizeMlToken,
  ENABLED_STORES,
  _test: { mercadoLivreLink, encryptSecret, decryptSecret, amazonLink, magaluLink, awinLink, insiderLink, maskValue, isMasked, isShopeeCouponLink },
};
