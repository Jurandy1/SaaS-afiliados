"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const {
  credentialsPublic,
  saveCredentials,
  loadCredentials,
  loadDashboardFromDb,
  loadOrders,
  loadProducts,
  loadSettings,
  saveSettings,
  attachMenuPreviews,
  loadMenuOrders,
  slimDashForClient,
  loadSubidDaily,
  attachMtdKpis,
} = require("./store");
const { testCredentials, clearCredsCache } = require("./shopee");
const { buildDashboard } = require("./metrics");
const { enrichDashboardWithAds } = require("./finance");
const {
  metaCredentialsPublic,
  saveMetaCredentials,
  testMetaCredentials,
  syncMetaDaily,
  loadCampaigns,
} = require("./meta");
const { importPinterestCsv } = require("./pinterest");
const { importShopeeClicksCsv } = require("./shopeeClicks");
const {
  claudeCredentialsPublic,
  saveClaudeCredentials,
  testClaudeCredentials,
  chatClaude,
} = require("./claude");
const {
  lookupProduto,
  salvarBackup,
  listarBackups,
  removerBackup,
  editarBackupMeta,
  atualizarBackup,
  marcarAlertaVisto,
  atualizarBackupsEmLote,
  registrarRoboExcluido,
  atualizarGrupoBackup,
  buscarSimilaresDaLoja,
  criarGrupo,
  listarGruposCompletos,
  listarGruposCompletosPaginados,
  adicionarBackupAoGrupo,
  removerBackupDoGrupo,
  trocarPrincipal,
  removerGrupo,
  getBackupDashboardStats,
  getGarimpoLocal,
  getRadarRecompra,
  searchProdutosApi,
  generateAffiliateShortLink,
  radarSupercomissoes,
  garimpoContextual,
  salvarCampanhas,
} = require("./backup");
const { runAutoSync, cronAuthorized, startLocalAutoSync } = require("./autoSync");
const { saveSubscription, getPublicKey } = require("./pushNotify");
const { latestJob, runUserDashboardSync } = require("./syncJobs");
const {
  runWithUser,
  verifyAccessToken,
  registerUser,
  loginUser,
  refreshUserSession,
  getUser,
} = require("./auth");
const {
  requireApprovedUser,
  requireAdmin,
  listProfiles,
  getUserDetail,
  setProfileStatus,
  deleteUserAccount,
  createUserByAdmin,
  adminStats,
  profilePublic,
  ADMIN_EMAIL,
} = require("./profiles");
const { clampDashRange, shopeeEndDate } = require("./brtDates");
const { handleFiscalRoute, handlePublicInvoice } = require("./fiscal");
const {
  getExtensionTokenStatus,
  rotateExtensionToken,
  revokeExtensionToken,
  verifyExtensionToken,
  getExtensionData,
  saveExtensionProduct,
  persistCapturedProduct,
} = require("./extension");
const { listCatalogOffers, catalogAffiliateLink, listCatalogSources, saveCatalogSource, getScraperSettings, saveScraperSettings, previewScraper } = require("./catalog");
const { listShopeeAchadinhos } = require("./shopeeAchadinhos");
const { startDailyShopeeOfferCollection } = require("./shopeeDailyOffers");
const { getAutoPost, saveAutoPost, previewAutoPost, startAutoPostWorker } = require("./autoPost");
const { listStores, saveStore, clearStore } = require("./affiliateStores");
const { logWhatsAppError, listWhatsAppErrorLogs } = require("./whatsappErrorLog");
const {
  connectInstance: connectWhatsApp,
  getInstanceStatus: getWhatsAppStatus,
  getQrCode: getWhatsAppQr,
  disconnectInstance: disconnectWhatsApp,
  resetInstance: resetWhatsApp,
  syncGroups: syncWhatsAppGroups,
  listGroups: listWhatsAppGroups,
  createCampaign: createWhatsAppCampaign,
  listCampaigns: listWhatsAppCampaigns,
  getCampaign: getWhatsAppCampaign,
  cancelCampaign: cancelWhatsAppCampaign,
  deleteCampaign: deleteWhatsAppCampaign,
  renameGroup: renameWhatsAppGroup,
  setGroupDescription: setWhatsAppGroupDescription,
  groupInviteLink: whatsAppGroupInviteLink,
  leaveGroup: leaveWhatsAppGroup,
  archiveGroup: archiveWhatsAppGroup,
  createGroup: createWhatsAppGroup,
  listTemplates: listWhatsAppTemplates,
  saveTemplate: saveWhatsAppTemplate,
  deleteTemplate: deleteWhatsAppTemplate,
  listEvents: listWhatsAppEvents,
  listConversations: listWhatsAppConversations,
  getConversation: getWhatsAppConversation,
  sendConversationMessage: sendWhatsAppConversationMessage,
  listAutomations: listWhatsAppAutomations,
  saveAutomation: saveWhatsAppAutomation,
  deleteAutomation: deleteWhatsAppAutomation,
  startWhatsAppWorker,
  handleWebhook: handleWhatsAppWebhook,
} = require("./whatsapp");

const PORT = Number(process.env.PORT || 3790);
const PUBLIC_DIR = path.join(__dirname, "..", "public");

function loadEnvFile() {
  const envPath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}
loadEnvFile();

if (!process.env.VERCEL) {
  try {
    const { ensureConfigSchema } = require("./ensureDb");
    ensureConfigSchema().catch((err) => console.warn("[boot schema]", err.message));
  } catch (err) {
    console.warn("[boot schema]", err.message);
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text, type = "text/plain; charset=utf-8", extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": type, ...extraHeaders });
  res.end(text);
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}

function cacheHeadersFor(filePath) {
  if (filePath.endsWith(".html")) return { "Cache-Control": "no-cache" };
  if (/\.(js|css)$/.test(filePath)) {
    if (!process.env.VERCEL) {
      return { "Cache-Control": "no-store" };
    }
    return { "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400" };
  }
  if (/\.(png|svg|jpg|jpeg|webp|woff2|ico)$/.test(filePath)) {
    return { "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800" };
  }
  return { "Cache-Control": "public, max-age=300" };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  if (rel === "/app" || rel === "/app/") rel = "/app.html";
  if (rel === "/admin" || rel === "/admin/") rel = "/admin.html";
  rel = decodeURIComponent(rel).replace(/\.\./g, "");
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendText(res, 404, "Not found");
    return;
  }
  const stat = fs.statSync(filePath);
  const etag = `W/"${stat.size}-${stat.mtimeMs}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag, ...cacheHeadersFor(filePath) });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType(filePath),
    ETag: etag,
    ...cacheHeadersFor(filePath),
  });
  fs.createReadStream(filePath).pipe(res);
}

const MAX_BODY_BYTES = 40 * 1024 * 1024;

async function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === "string") return Buffer.from(req.rawBody, "utf8");
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error("Payload grande demais (máx. 40 MB)");
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const buf = await readRawBody(req);
  const raw = buf.toString("utf8");
  if (!raw) return {};
  const ct = String(req.headers["content-type"] || "");
  if (ct.includes("multipart/form-data")) return { _raw: raw, _ct: ct };
  try {
    return JSON.parse(raw);
  } catch {
    return { _text: raw };
  }
}

function extractMultipartFile(raw, contentType) {
  const m = String(contentType || "").match(/boundary=(.+)$/i);
  if (!m) return null;
  const boundary = m[1].trim();
  const parts = raw.split(`--${boundary}`);
  for (const part of parts) {
    if (!part.includes("Content-Disposition") || part.includes('filename=""')) continue;
    if (!/filename="/i.test(part)) continue;
    const idx = part.indexOf("\r\n\r\n");
    if (idx < 0) continue;
    let body = part.slice(idx + 4);
    if (body.endsWith("\r\n")) body = body.slice(0, -2);
    if (body.endsWith("--")) body = body.slice(0, -2);
    return body;
  }
  return null;
}

function bearer(req) {
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

const PUBLIC_API = new Set([
  "/api/health",
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/refresh",
  "/api/cron/sync",
  "/api/push/banner.png",
  "/api/billing/plans",
  "/api/billing/checkout",
  "/api/billing/webhook",
  "/api/webhooks/wuzapi",
]);

async function requestHandler(req, res) {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const { pathname } = url;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    // Link público da nota fiscal (enviado por e-mail ao tomador).
    if (pathname.startsWith("/nota/") && req.method === "GET") {
      if (await handlePublicInvoice(pathname, res, sendText)) return;
    }

    if (pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        multiUser: true,
        supabase: Boolean(process.env.SUPABASE_URL),
      });
      return;
    }

    if (pathname === "/api/billing/webhook" && req.method === "POST") {
      try {
        const { constructEvent, handleWebhookEvent } = require("./stripeBilling");
        const raw = await readRawBody(req);
        const sig = req.headers["stripe-signature"];
        const event = constructEvent(raw, sig);
        const result = await handleWebhookEvent(event);
        sendJson(res, 200, { received: true, result: result || null });
      } catch (err) {
        console.warn("[stripe webhook]", err.message || err);
        sendJson(res, err.code === "STRIPE_NOT_CONFIGURED" ? 503 : 400, {
          success: false,
          error: err.message || String(err),
          code: err.code || "WEBHOOK_ERROR",
        });
      }
      return;
    }

    if (pathname === "/api/billing/plans" && req.method === "GET") {
      try {
        const { listPlans } = require("./stripeBilling");
        sendJson(res, 200, { success: true, plans: listPlans() });
      } catch (err) {
        sendJson(res, 500, { success: false, error: err.message });
      }
      return;
    }

    if (pathname === "/api/billing/checkout" && req.method === "POST") {
      try {
        const { createCheckoutSession } = require("./stripeBilling");
        const body = await readBody(req);
        let userId = null;
        let email = body.email || null;
        const token = bearer(req);
        if (token) {
          const user = await verifyAccessToken(token);
          if (user) {
            userId = user.id;
            email = email || user.email;
          }
        }
        const result = await createCheckoutSession({
          priceId: body.priceId || body.plan || body.planId,
          userId,
          email,
          req,
        });
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const status = err.code === "STRIPE_NOT_CONFIGURED" ? 503
          : err.code === "INVALID_PRICE" ? 400
            : 400;
        sendJson(res, status, {
          success: false,
          error: err.message || String(err),
          code: err.code || "CHECKOUT_ERROR",
        });
      }
      return;
    }

    if (pathname === "/api/cron/sync" && (req.method === "GET" || req.method === "POST")) {
      if (!cronAuthorized(req)) {
        sendJson(res, 401, { success: false, error: "unauthorized", code: "CRON_UNAUTHORIZED" });
        return;
      }
      const mode = String(url.searchParams.get("mode") || "daily").toLowerCase();
      try {
        const result = await runAutoSync({ mode });
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        sendJson(res, 500, { success: false, error: err.message || String(err) });
      }
      return;
    }

    if (pathname === "/api/push/public-key" && req.method === "GET") {
      sendJson(res, 200, { key: getPublicKey() });
      return;
    }

    if (pathname === "/api/push/banner.png" && req.method === "GET") {
      try {
        const { renderCommissionBannerPng } = require("./pushBanner");
        const com = Number(url.searchParams.get("com") || 0);
        const lucro = Number(url.searchParams.get("lucro") || 0);
        const venda = Number(url.searchParams.get("venda") || 0);
        const pedidos = Number(url.searchParams.get("pedidos") || 0);
        const date = String(url.searchParams.get("d") || "");
        const buf = await renderCommissionBannerPng({ com, lucro, venda, pedidos, date });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=600, s-maxage=600, stale-while-revalidate=86400",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(buf);
      } catch (err) {
        sendJson(res, 500, { error: err.message || String(err) });
      }
      return;
    }

    if (pathname === "/api/auth/register" && req.method === "POST") {
      const body = await readBody(req);
      try {
        if (!body.email || !body.password || String(body.password).length < 6) {
          sendJson(res, 400, { success: false, error: "Email e senha (mín. 6) obrigatórios" });
          return;
        }
        const result = await registerUser(body.email, body.password, {
          displayName: body.displayName || body.name,
          company: body.company,
          shopee: {
            appId: body.appId || body.shopeeAppId,
            secret: body.secret || body.shopeeSecret,
          },
          meta: {
            accessToken: body.metaToken || body.accessToken,
            adAccountIds: body.metaAccounts || body.adAccountIds,
            apiVersion: body.metaVersion || body.apiVersion || "v19.0",
          },
        });
        if (result.pendingApproval) {
          sendJson(res, 200, {
            success: true,
            pendingApproval: true,
            user: result.user,
            shopeeOk: Boolean(result.shopeeTest?.ok),
            metaOk: Boolean(result.metaTest?.ok),
            metaWarning: result.metaTest?.warning || null,
            message: result.metaTest?.ok
              ? "Conta criada. Escolha um plano em / para liberar o acesso, ou aguarde aprovação."
              : "Conta criada. Escolha um plano em / para liberar o acesso, ou aguarde aprovação.",
          });
          return;
        }
        sendJson(res, 200, {
          success: true,
          pendingApproval: false,
          user: result.user,
          access_token: result.session.access_token,
          refresh_token: result.session.refresh_token,
          expires_at: result.session.expires_at,
        });
      } catch (err) {
        sendJson(res, 400, { success: false, error: err.message });
      }
      return;
    }

    if (pathname === "/api/auth/refresh" && req.method === "POST") {
      const body = await readBody(req);
      try {
        const session = await refreshUserSession(body.refresh_token);
        sendJson(res, 200, {
          success: true,
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_at: session.expires_at,
        });
      } catch (err) {
        sendJson(res, 401, { success: false, error: "Faça login para continuar", code: "UNAUTHORIZED" });
      }
      return;
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
      const body = await readBody(req);
      try {
        const result = await loginUser(body.email, body.password);
        sendJson(res, 200, {
          success: true,
          user: result.user,
          access_token: result.session.access_token,
          refresh_token: result.session.refresh_token,
          expires_at: result.session.expires_at,
        });
      } catch (err) {
        const code = err.code || "UNAUTHORIZED";
        const status = code === "PENDING_APPROVAL" || code === "ACCOUNT_BLOCKED" ? 403 : 401;
        sendJson(res, status, {
          success: false,
          error: err.message,
          code,
          profile: err.profile || null,
        });
      }
      return;
    }

    if (pathname === "/api/webhooks/wuzapi" && req.method === "POST") {
      try {
        const raw = await readRawBody(req);
        const result = await handleWhatsAppWebhook(raw, req.headers);
        sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const status = err.code === "INVALID_SIGNATURE" ? 401 : 400;
        sendJson(res, status, { success: false, error: err.message, code: err.code || "WEBHOOK_ERROR" });
      }
      return;
    }

    // A extensão usa um token persistente e revogável, separado da sessão curta do painel.
    if (["/api/extension/session", "/api/extension/data", "/api/extension/product", "/api/extension/product-capture", "/api/extension/store-connect", "/api/extension/affiliate-link"].includes(pathname)) {
      const extensionUser = await verifyExtensionToken(bearer(req));
      if (!extensionUser) {
        sendJson(res, 401, { success: false, error: "Token da extensão inválido ou revogado", code: "UNAUTHORIZED" });
        return;
      }
      await runWithUser(extensionUser, async () => {
        try {
          await requireApprovedUser();
          if (pathname === "/api/extension/session" && req.method === "GET") {
            sendJson(res, 200, { success: true, valid: true, user: extensionUser });
            return;
          }
          if (pathname === "/api/extension/data" && req.method === "GET") {
            sendJson(res, 200, { success: true, ...(await getExtensionData()) });
            return;
          }
          if (pathname === "/api/extension/store-connect" && req.method === "POST") {
            // A extensão conecta a conta de afiliado da loja (ML token/etiqueta ou Shein KOC).
            const body = await readBody(req);
            const storeId = String(body.store || "");
            if (!["mercadolivre", "shein"].includes(storeId)) throw new Error("Loja não suportada pela conexão da extensão");
            let config = {};
            let message = "Loja conectada ao Shopylitcs.";
            if (storeId === "mercadolivre") {
              config = { token: body.token };
              if (body.tag) config.tag = body.tag;
              if (Array.isArray(body.tags)) config.tagOptions = body.tags;
              message = "Mercado Livre conectado ao Shopylitcs.";
            } else if (storeId === "shein") {
              config = {
                uid: body.uid || body.memberId || body.koc || "",
                token: body.token || body.at || "",
              };
              message = "Shein conectada ao Shopylitcs.";
            }
            const saved = await saveStore(storeId, { config, active: true });
            sendJson(res, 200, { success: true, store: saved.store, message });
            return;
          }
          if (pathname === "/api/extension/affiliate-link" && req.method === "POST") {
            const body = await readBody(req);
            const { buildAffiliateLink } = require("./affiliateStores");
            const result = await buildAffiliateLink(body.url || "");
            sendJson(res, 200, { success: true, ...result });
            return;
          }
          if (pathname === "/api/extension/product-capture" && req.method === "POST") {
            // Grava no banco assim que a extensão puxa o produto (Radar global + conta).
            const body = await readBody(req);
            sendJson(res, 200, { success: true, ...(await persistCapturedProduct(body)) });
            return;
          }
          if (pathname === "/api/extension/product" && req.method === "POST") {
            const body = await readBody(req);
            sendJson(res, 200, { success: true, ...(await saveExtensionProduct(body)) });
            return;
          }
          sendJson(res, 405, { success: false, error: "Método não permitido" });
        } catch (err) {
          sendJson(res, err.code === "ACCOUNT_BLOCKED" ? 403 : 400, {
            success: false,
            error: err.message || String(err),
            code: err.code || "EXTENSION_ERROR",
          });
        }
      });
      return;
    }

    if (pathname.startsWith("/api/") && !PUBLIC_API.has(pathname)) {
      const token = bearer(req);
      const user = await verifyAccessToken(token);
      if (!user) {
        sendJson(res, 401, { success: false, error: "Faça login para continuar", code: "UNAUTHORIZED" });
        return;
      }

      await runWithUser(user, async () => {
        if (pathname === "/api/auth/me" && req.method === "GET") {
          sendJson(res, 200, { success: true, user: getUser() });
          return;
        }

        if (pathname === "/api/extension/token") {
          try {
            await requireApprovedUser();
            if (req.method === "GET") {
              sendJson(res, 200, { success: true, ...(await getExtensionTokenStatus()) });
              return;
            }
            if (req.method === "POST") {
              sendJson(res, 200, { success: true, ...(await rotateExtensionToken()) });
              return;
            }
            if (req.method === "DELETE") {
              sendJson(res, 200, { success: true, ...(await revokeExtensionToken()) });
              return;
            }
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "EXTENSION_TOKEN_ERROR" });
            return;
          }
        }

        if (pathname === "/api/stores" || pathname.startsWith("/api/stores/")) {
          try {
            await requireApprovedUser();
            const storeId = decodeURIComponent(pathname.slice("/api/stores/".length) || "");
            if (pathname === "/api/stores" && req.method === "GET") {
              sendJson(res, 200, { success: true, stores: await listStores() });
              return;
            }
            if (storeId && req.method === "POST") {
              const body = await readBody(req);
              const saved = await saveStore(storeId, body);
              sendJson(res, 200, {
                success: true,
                ...saved,
                message: saved.shopeeReset
                  ? "Sua API Shopee trocou — só os seus dados foram resetados. Sincronize de novo."
                  : "Loja salva.",
              });
              return;
            }
            if (storeId && req.method === "DELETE") {
              sendJson(res, 200, { success: true, ...(await clearStore(storeId)), message: "Dados da loja apagados." });
              return;
            }
            sendJson(res, 404, { success: false, error: "Rota não encontrada" });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "STORES_ERROR" });
          }
          return;
        }

        if (pathname === "/api/catalog/offers" && req.method === "GET") {
          try {
            await requireApprovedUser();
            const catalogParams = {
              search: url.searchParams.get("search"),
              page: url.searchParams.get("page"),
              limit: url.searchParams.get("limit"),
              category: url.searchParams.get("category"),
              store: url.searchParams.get("store"),
            };
            // Achadinhos vêm da API da Shopee do usuário; o Radar é o catálogo raspado de todas as lojas.
            const achadinhos = url.searchParams.get("achadinhos") === "1";
            sendJson(res, 200, {
              success: true,
              ...(achadinhos ? await listShopeeAchadinhos(catalogParams) : await listCatalogOffers(catalogParams)),
            });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "CATALOG_ERROR" });
          }
          return;
        }

        const catalogLinkMatch = pathname.match(/^\/api\/catalog\/offers\/([0-9a-f-]{36})\/link$/i);
        if (catalogLinkMatch && req.method === "POST") {
          try {
            await requireApprovedUser();
            sendJson(res, 200, { success: true, ...(await catalogAffiliateLink(catalogLinkMatch[1])) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "CATALOG_LINK_ERROR" });
          }
          return;
        }

        if (pathname === "/api/auto-post" && (req.method === "GET" || req.method === "POST")) {
          try {
            await requireApprovedUser();
            sendJson(res, 200, { success: true, ...(req.method === "GET" ? await getAutoPost() : await saveAutoPost(await readBody(req))) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "AUTO_POST_ERROR" });
          }
          return;
        }

        if (pathname === "/api/auto-post/preview" && req.method === "POST") {
          try {
            await requireApprovedUser();
            sendJson(res, 200, { success: true, ...previewAutoPost(await readBody(req)) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "AUTO_POST_ERROR" });
          }
          return;
        }

        if (pathname === "/api/admin/catalog-sources" && (req.method === "GET" || req.method === "POST")) {
          try {
            await requireAdmin();
            if (req.method === "GET") {
              sendJson(res, 200, { success: true, ...(await listCatalogSources()) });
            } else {
              sendJson(res, 200, { success: true, ...(await saveCatalogSource(await readBody(req))) });
            }
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "CATALOG_SOURCES_ERROR" });
          }
          return;
        }

        if (pathname === "/api/admin/catalog-scraper" && ["GET", "POST"].includes(req.method)) {
          try {
            await requireAdmin();
            sendJson(res, 200, { success: true, ...(req.method === "GET" ? await getScraperSettings() : await saveScraperSettings(await readBody(req))) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "CATALOG_SCRAPER_ERROR" });
          }
          return;
        }

        if (pathname === "/api/admin/catalog-scraper/preview" && req.method === "POST") {
          try {
            await requireAdmin();
            sendJson(res, 200, { success: true, ...previewScraper(await readBody(req)) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err), code: err.code || "CATALOG_SCRAPER_ERROR" });
          }
          return;
        }

        if (pathname.startsWith("/api/fiscal")) {
          await requireApprovedUser();
          await handleFiscalRoute({ pathname, req, res, readBody, sendJson, sendText });
          return;
        }

        if (pathname === "/api/billing/portal" && req.method === "POST") {
          try {
            await requireApprovedUser();
            const { createPortalSession } = require("./stripeBilling");
            const { getProfile } = require("./profiles");
            const profile = await getProfile(require("./auth").requireUserId());
            const result = await createPortalSession({
              customerId: profile?.stripe_customer_id,
              req,
            });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            const status = err.code === "UNAUTHORIZED" ? 401
              : err.code === "NO_STRIPE_CUSTOMER" || err.code === "STRIPE_NOT_CONFIGURED" ? 400
                : err.code === "PENDING_APPROVAL" || err.code === "ACCOUNT_BLOCKED" ? 403
                  : 400;
            sendJson(res, status, {
              success: false,
              error: err.message || String(err),
              code: err.code || "PORTAL_ERROR",
            });
          }
          return;
        }

        // Admin APIs
        if (pathname.startsWith("/api/admin/")) {
          try {
            await requireAdmin();
          } catch (err) {
            sendJson(res, err.code === "FORBIDDEN" ? 403 : 403, {
              success: false,
              error: err.message,
              code: err.code || "FORBIDDEN",
            });
            return;
          }

          if (pathname === "/api/admin/overview" && req.method === "GET") {
            const overview = await adminStats();
            sendJson(res, 200, { success: true, adminEmail: ADMIN_EMAIL, ...overview });
            return;
          }

          if (pathname === "/api/admin/whatsapp-errors" && req.method === "GET") {
            try {
              const errors = await listWhatsAppErrorLogs(url.searchParams.get("limit") || 10);
              sendJson(res, 200, { success: true, errors, limit: 10 });
            } catch (err) {
              sendJson(res, 500, { success: false, error: err.message, code: "WHATSAPP_ERROR_LOGS_READ" });
            }
            return;
          }

          if (pathname === "/api/admin/users" && req.method === "GET") {
            const status = url.searchParams.get("status") || "all";
            const q = url.searchParams.get("q") || "";
            const users = await listProfiles({ status, q });
            sendJson(res, 200, { success: true, users });
            return;
          }

          if (pathname === "/api/admin/users" && req.method === "POST") {
            try {
              const body = await readBody(req);
              const created = await createUserByAdmin({
                email: body.email,
                password: body.password,
                displayName: body.displayName || body.name,
                company: body.company,
                status: body.status || "approved",
                notes: body.notes,
                adminId: user.id,
              });
              sendJson(res, 201, { success: true, ...created });
            } catch (err) {
              sendJson(res, 400, { success: false, error: err.message, code: err.code || "CREATE_USER_ERROR" });
            }
            return;
          }

          if (pathname === "/api/admin/payments" && req.method === "GET") {
            try {
              const { listAdminPayments } = require("./stripeBilling");
              const sync = url.searchParams.get("sync") !== "0";
              const limit = Number(url.searchParams.get("limit") || 50);
              const result = await listAdminPayments({ limit, sync });
              sendJson(res, 200, { success: true, ...result });
            } catch (err) {
              sendJson(res, err.code === "STRIPE_NOT_CONFIGURED" ? 503 : 400, {
                success: false,
                error: err.message,
                code: err.code || "PAYMENTS_ERROR",
              });
            }
            return;
          }

          if (pathname.startsWith("/api/admin/users/") && req.method === "GET") {
            const userId = pathname.replace("/api/admin/users/", "").split("/")[0];
            const detail = await getUserDetail(userId);
            if (!detail) {
              sendJson(res, 404, { success: false, error: "Usuário não encontrado" });
              return;
            }
            sendJson(res, 200, { success: true, ...detail });
            return;
          }

          if (pathname.startsWith("/api/admin/users/") && pathname.endsWith("/status") && req.method === "POST") {
            const userId = pathname.replace("/api/admin/users/", "").replace("/status", "");
            const body = await readBody(req);
            try {
              const updated = await setProfileStatus(userId, body.status, {
                notes: body.notes,
                adminId: user.id,
              });
              sendJson(res, 200, { success: true, user: profilePublic(updated) });
            } catch (err) {
              sendJson(res, 400, { success: false, error: err.message });
            }
            return;
          }

          if (pathname.startsWith("/api/admin/users/") && pathname.endsWith("/delete") && req.method === "POST") {
            const userId = pathname.replace("/api/admin/users/", "").replace("/delete", "");
            try {
              const result = await deleteUserAccount(userId, user.id);
              sendJson(res, 200, { success: true, ...result });
            } catch (err) {
              sendJson(res, 400, { success: false, error: err.message });
            }
            return;
          }

          sendJson(res, 404, { error: "not_found" });
          return;
        }

        // Demais APIs exigem conta aprovada
        try {
          await requireApprovedUser();
        } catch (err) {
          sendJson(res, 403, {
            success: false,
            error: err.message,
            code: err.code || "ACCOUNT_BLOCKED",
            profile: err.profile || null,
          });
          return;
        }

        if (pathname.startsWith("/api/whatsapp")) {
          try {
            if (pathname === "/api/whatsapp/status" && req.method === "GET") {
              sendJson(res, 200, { success: true, ...(await getWhatsAppStatus()) });
              return;
            }
            if (pathname === "/api/whatsapp/connect" && req.method === "POST") {
              sendJson(res, 200, { success: true, ...(await connectWhatsApp()) });
              return;
            }
            if (pathname === "/api/whatsapp/qr" && req.method === "GET") {
              sendJson(res, 200, { success: true, ...(await getWhatsAppQr()) });
              return;
            }
            if (pathname === "/api/whatsapp/disconnect" && req.method === "POST") {
              sendJson(res, 200, { success: true, ...(await disconnectWhatsApp()) });
              return;
            }
            if (pathname === "/api/whatsapp/reset" && req.method === "POST") {
              sendJson(res, 200, { success: true, ...(await resetWhatsApp()) });
              return;
            }
            if (pathname === "/api/whatsapp/groups" && req.method === "GET") {
              sendJson(res, 200, { success: true, groups: await listWhatsAppGroups() });
              return;
            }
            if (pathname === "/api/whatsapp/groups/sync" && req.method === "POST") {
              sendJson(res, 200, { success: true, ...(await syncWhatsAppGroups()) });
              return;
            }
            if (pathname === "/api/whatsapp/campaigns" && req.method === "GET") {
              sendJson(res, 200, { success: true, campaigns: await listWhatsAppCampaigns() });
              return;
            }
            if (pathname === "/api/whatsapp/campaigns" && req.method === "POST") {
              const body = await readBody(req);
              sendJson(res, 200, { success: true, ...(await createWhatsAppCampaign(body)) });
              return;
            }
            const campaignMatch = pathname.match(/^\/api\/whatsapp\/campaigns\/([0-9a-f-]{36})(?:\/(cancel))?$/i);
            if (campaignMatch) {
              const [, id, action] = campaignMatch;
              if (!action && req.method === "GET") return sendJson(res, 200, { success: true, ...(await getWhatsAppCampaign(id)) });
              if (!action && req.method === "DELETE") return sendJson(res, 200, { success: true, ...(await deleteWhatsAppCampaign(id)) });
              if (action === "cancel" && req.method === "POST") return sendJson(res, 200, { success: true, ...(await cancelWhatsAppCampaign(id)) });
            }
            if (pathname === "/api/whatsapp/groups" && req.method === "POST") {
              const body = await readBody(req);
              sendJson(res, 200, { success: true, ...(await createWhatsAppGroup(body)) });
              return;
            }
            const groupMatch = pathname.match(/^\/api\/whatsapp\/groups\/([0-9a-f-]{36})\/(name|description|invite|leave|archive)$/i);
            if (groupMatch) {
              const [, id, action] = groupMatch;
              if (action === "invite" && req.method === "GET") return sendJson(res, 200, { success: true, ...(await whatsAppGroupInviteLink(id)) });
              if (req.method === "POST") {
                const body = await readBody(req);
                const result = action === "name" ? await renameWhatsAppGroup(id, body.name)
                  : action === "description" ? await setWhatsAppGroupDescription(id, body.description)
                    : action === "leave" ? await leaveWhatsAppGroup(id)
                      : action === "archive" ? await archiveWhatsAppGroup(id, body.archived !== false)
                        : null;
                if (result) return sendJson(res, 200, { success: true, ...result });
              }
            }
            if (pathname === "/api/whatsapp/templates" && req.method === "GET") {
              sendJson(res, 200, { success: true, templates: await listWhatsAppTemplates() });
              return;
            }
            if (pathname === "/api/whatsapp/templates" && req.method === "POST") {
              const body = await readBody(req);
              sendJson(res, 200, { success: true, ...(await saveWhatsAppTemplate(body)) });
              return;
            }
            const templateMatch = pathname.match(/^\/api\/whatsapp\/templates\/([0-9a-f-]{36})$/i);
            if (templateMatch && req.method === "DELETE") {
              sendJson(res, 200, { success: true, ...(await deleteWhatsAppTemplate(templateMatch[1])) });
              return;
            }
            if (pathname === "/api/whatsapp/conversations" && req.method === "GET") {
              const chat = url.searchParams.get("chat");
              if (chat) sendJson(res, 200, { success: true, conversation: await getWhatsAppConversation(chat) });
              else sendJson(res, 200, { success: true, conversations: await listWhatsAppConversations() });
              return;
            }
            if (pathname === "/api/whatsapp/conversations/send" && req.method === "POST") {
              const body = await readBody(req);
              sendJson(res, 200, { success: true, conversation: await sendWhatsAppConversationMessage(body) });
              return;
            }
            if (pathname === "/api/whatsapp/automations" && req.method === "GET") {
              sendJson(res, 200, { success: true, automations: await listWhatsAppAutomations() });
              return;
            }
            if (pathname === "/api/whatsapp/automations" && req.method === "POST") {
              const body = await readBody(req);
              sendJson(res, 200, { success: true, ...(await saveWhatsAppAutomation(body)) });
              return;
            }
            const automationMatch = pathname.match(/^\/api\/whatsapp\/automations\/([0-9a-f-]{36})$/i);
            if (automationMatch && req.method === "DELETE") {
              sendJson(res, 200, { success: true, ...(await deleteWhatsAppAutomation(automationMatch[1])) });
              return;
            }
            if (pathname === "/api/whatsapp/events" && req.method === "GET") {
              sendJson(res, 200, { success: true, events: await listWhatsAppEvents(url.searchParams.get("limit")) });
              return;
            }
            sendJson(res, 404, { success: false, error: "Rota WhatsApp não encontrada" });
          } catch (err) {
            const incident = await logWhatsAppError({
              userId: user?.id || null,
              error: err,
              source: pathname,
              context: { method: req.method, route: pathname, phase: "api" },
              severity: err.status >= 500 ? "error" : "warning",
            });
            const status = err.code === "WUZAPI_NOT_CONFIGURED" ? 503
              : err.code === "WUZAPI_AUTH_ERROR" ? 502
                : 400;
            sendJson(res, status, {
              success: false,
              error: err.message,
              code: err.code || "WHATSAPP_ERROR",
              incidentId: incident.error_id,
              errorCategory: incident.error_code,
            });
          }
          return;
        }

        if (pathname === "/api/credentials" && req.method === "GET") {
          sendJson(res, 200, await credentialsPublic());
          return;
        }

        if (pathname === "/api/credentials" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const saved = await saveCredentials({ appId: body.appId, secret: body.secret });
            clearCredsCache(user.id);
            sendJson(res, 200, {
              success: true,
              ...saved,
              message: saved.reset
                ? "Sua API Shopee trocou — só os seus dados foram resetados. Sincronize de novo."
                : "Credenciais Shopee salvas na sua conta.",
            });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/credentials/test" && req.method === "POST") {
          try {
            const { appId, secret } = await loadCredentials();
            if (!appId || !secret) {
              sendJson(res, 400, { success: false, error: "Credenciais não configuradas" });
              return;
            }
            const result = await testCredentials();
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/meta/credentials" && req.method === "GET") {
          sendJson(res, 200, { success: true, ...(await metaCredentialsPublic()) });
          return;
        }

        if (pathname === "/api/meta/credentials" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const saved = await saveMetaCredentials({
              accessToken: body.accessToken,
              adAccountIds: body.adAccountIds,
              apiVersion: body.apiVersion,
            });
            sendJson(res, 200, { success: true, ...saved, message: "Credenciais Meta salvas na sua conta." });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/meta/test" && req.method === "POST") {
          try {
            const result = await testMetaCredentials();
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/meta/sync" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const daysBack = Number(body.daysBack || url.searchParams.get("days") || 7);
            const since = body.since || url.searchParams.get("since") || null;
            const until = body.until || url.searchParams.get("until") || shopeeEndDate();
            const result = await syncMetaDaily({ daysBack, since, until });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/pinterest/import" && req.method === "POST") {
          const body = await readBody(req);
          try {
            let text = body.csv || body._text || "";
            if (body._raw && body._ct) text = extractMultipartFile(body._raw, body._ct) || text;
            if (!text.trim()) {
              sendJson(res, 400, { success: false, error: "Envie o CSV" });
              return;
            }
            const result = await importPinterestCsv(text);
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/shopee/clicks-import" && req.method === "POST") {
          const body = await readBody(req);
          try {
            let text = body.csv || body._text || "";
            if (body._raw && body._ct) text = extractMultipartFile(body._raw, body._ct) || text;
            if (!text.trim()) {
              sendJson(res, 400, { success: false, error: "Envie o CSV de cliques Shopee" });
              return;
            }
            const result = await importShopeeClicksCsv(text);
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/settings" && req.method === "GET") {
          sendJson(res, 200, { success: true, ...(await loadSettings()) });
          return;
        }

        if (pathname === "/api/settings" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const s = await saveSettings(body);
            sendJson(res, 200, { success: true, ...s });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/ai/credentials" && req.method === "GET") {
          sendJson(res, 200, { success: true, ...(await claudeCredentialsPublic()) });
          return;
        }

        if (pathname === "/api/ai/credentials" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const saved = await saveClaudeCredentials({
              apiKey: body.apiKey ?? body.claudeApiKey,
              model: body.model ?? body.claudeModel,
            });
            sendJson(res, 200, { success: true, ...saved });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/ai/test" && req.method === "POST") {
          try {
            const r = await testClaudeCredentials();
            sendJson(res, 200, { success: true, ...r });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/ai/chat" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const startDate = body.start || body.startDate || url.searchParams.get("start");
            const endDate = body.end || body.endDate || url.searchParams.get("end");
            const r = await chatClaude({
              message: body.message || body.prompt,
              history: body.history || body.messages,
              startDate,
              endDate,
            });
            sendJson(res, 200, { success: true, ...r });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/subid-daily" && req.method === "GET") {
          const subid = url.searchParams.get("subid") || "";
          const { startDate, endDate } = clampDashRange(url.searchParams.get("start"), url.searchParams.get("end"));
          try {
            const daily = await loadSubidDaily(subid, startDate, endDate);
            sendJson(res, 200, { success: true, subid, daily });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/sync" && req.method === "POST") {
          const body = await readBody(req);
          const { startDate, endDate } = clampDashRange(body.start || body.startDate, body.end || body.endDate);
          try {
            const current = await latestJob();
            if (current.status === "running") {
              sendJson(res, 202, { success: true, status: "running", already: true });
              return;
            }
            const { markJob } = require("./syncJobs");
            await markJob(require("./auth").requireUserId(), startDate, endDate, "running");
            sendJson(res, 202, { success: true, status: "running" });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/sync/status" && req.method === "GET") {
          try {
            sendJson(res, 200, { success: true, ...(await latestJob()) });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/push/test" && req.method === "POST") {
          try {
            const userId = require("./auth").requireUserId();
            const { notifyYesterdayCommission } = require("./pushCommission");
            const { getPushBaseUrl } = require("./pushPayload");
            const result = await notifyYesterdayCommission(userId, {
              force: true,
              baseUrl: getPushBaseUrl(req),
              req,
            });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/push/subscribe" && req.method === "POST") {
          try {
            const body = await readBody(req);
            const userId = require("./auth").requireUserId();
            console.log("[push] subscribe userId:", userId, "endpoint:", body?.endpoint?.slice(0, 60));
            await saveSubscription(userId, body);
            console.log("[push] gravado com sucesso");
            sendJson(res, 200, { success: true });
          } catch (err) {
            console.warn("[push] subscribe erro:", err.message);
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/sync/worker" && req.method === "POST") {
          const body = await readBody(req);
          const { startDate, endDate } = clampDashRange(body.start || body.startDate, body.end || body.endDate);
          try {
            const result = await runUserDashboardSync({ startDate, endDate });
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message || String(err) });
          }
          return;
        }

        if (pathname === "/api/subid-ops" && req.method === "GET") {
          const { loadSubidOps } = require("./subidOps");
          sendJson(res, 200, { success: true, ops: await loadSubidOps() });
          return;
        }

        if (pathname === "/api/subid-ops" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const { upsertSubidOps } = require("./subidOps");
            const row = await upsertSubidOps(body.subid, {
              canal: body.canal,
              status: body.status,
              produto: body.produto,
              status_source: body.status_source,
              validado: body.validado,
            });
            sendJson(res, 200, { success: true, ...row });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/lookup" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await lookupProduto(body.url || "");
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, err.code === "product_not_found" ? 404 : 400, {
              success: false,
              error: err.message,
              code: err.code,
            });
          }
          return;
        }

        if (pathname === "/api/backup" && req.method === "GET") {
          try {
            const items = await listarBackups();
            sendJson(res, 200, { success: true, items });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message, code: err.code });
          }
          return;
        }

        if (pathname === "/api/backup" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const row = await salvarBackup(body.produto, {
              apelido: body.apelido,
              marcadoPrincipal: body.marcadoPrincipal,
            });
            sendJson(res, 200, { success: true, item: row });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/refresh" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await atualizarBackup(body.itemId);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message, code: err.code });
          }
          return;
        }

        if (pathname === "/api/backup/refresh-all" && req.method === "POST") {
          const body = await readBody(req);
          try {
            let ids = Array.isArray(body.itemIds) ? body.itemIds : null;
            if (!ids || !ids.length) {
              const items = await listarBackups();
              ids = items.map((b) => b.itemId);
            }
            const results = await atualizarBackupsEmLote(ids);
            const sucesso = results.filter((r) => r.ok).length;
            sendJson(res, 200, { success: true, results, sucesso, total: results.length });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/stats" && req.method === "GET") {
          try {
            const stats = await getBackupDashboardStats();
            sendJson(res, 200, { success: true, stats });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/garimpo" && req.method === "GET") {
          try {
            const data = await getGarimpoLocal(80);
            sendJson(res, 200, { success: true, ...data });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/recompra" && req.method === "GET") {
          try {
            const data = await getRadarRecompra(40);
            sendJson(res, 200, { success: true, ...data });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos/refresh" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await atualizarGrupoBackup(body.grupoId);
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/meta" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await editarBackupMeta(body.itemId, {
              apelido: body.apelido,
              marcadoPrincipal: body.marcadoPrincipal,
            });
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/delete" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await removerBackup(body.itemId);
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/alertas/visto" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await marcarAlertaVisto(body.itemId, body.tipo);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/similares" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const items = await buscarSimilaresDaLoja(
              body.loja,
              body.excluirItemId || null,
              undefined,
              body.shopId || null,
            );
            sendJson(res, 200, { success: true, items });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/search" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await searchProdutosApi(body.keyword || "", {
              shopId: body.shopId || null,
              limit: Number(body.limit) || 20,
            });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/garimpo-contextual" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const result = await garimpoContextual(body || {});
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/radar-supercomissoes" && req.method === "GET") {
          const cred = await credentialsPublic();
          if (!cred.configured) {
            sendJson(res, 400, {
              success: false,
              error: "Configure a sua API Shopee em Configurações.",
              code: "CREDS_MISSING",
            });
            return;
          }
          try {
            const result = await radarSupercomissoes({
              keyword: url.searchParams.get("keyword") || "",
              min: Number(url.searchParams.get("min") || 15),
              page: Number(url.searchParams.get("page") || 1),
              limit: Number(url.searchParams.get("limit") || 50),
            });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/shortlink" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const link = await generateAffiliateShortLink(body.originUrl || "", body.subIds || []);
            sendJson(res, 200, { success: true, ...link });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos" && req.method === "GET") {
          try {
            const result = await listarGruposCompletosPaginados({
              page: url.searchParams.get("page"),
              limit: url.searchParams.get("limit"),
              search: url.searchParams.get("search"),
              groupId: url.searchParams.get("groupId"),
            });
            sendJson(res, 200, { success: true, ...result });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const g = await criarGrupo(body.nome, body.principalItemId);
            sendJson(res, 200, { success: true, grupo: g });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos/add" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await adicionarBackupAoGrupo(body.grupoId, body.itemId);
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/robo/excluir" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const r = await registrarRoboExcluido(body.grupoId, body.itemId, body.comissaoPct);
            sendJson(res, 200, r);
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos/remove-item" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await removerBackupDoGrupo(body.grupoId, body.itemId);
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/campanhas" && req.method === "POST") {
          const body = await readBody(req);
          try {
            const r = await salvarCampanhas(body.itemId, body.campanhas);
            sendJson(res, 200, { success: true, ...r });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }
        if (pathname === "/api/backup/grupos/swap" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await trocarPrincipal(body.grupoId, body.novoPrincipalItemId, body.motivo || "");
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/backup/grupos/delete" && req.method === "POST") {
          const body = await readBody(req);
          try {
            await removerGrupo(body.grupoId);
            sendJson(res, 200, { success: true });
          } catch (err) {
            sendJson(res, 400, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/orders" && req.method === "GET") {
          try {
            const { startDate, endDate } = clampDashRange(url.searchParams.get("start"), url.searchParams.get("end"));
            const orders = await loadOrders({ startDate, endDate, limit: 500 });
            sendJson(res, 200, { success: true, orders });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/products" && req.method === "GET") {
          try {
            const products = await loadProducts({ limit: 500 });
            sendJson(res, 200, { success: true, products });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/campaigns" && req.method === "GET") {
          try {
            const { startDate, endDate } = clampDashRange(url.searchParams.get("start"), url.searchParams.get("end"));
            const campaigns = await loadCampaigns(startDate, endDate);
            sendJson(res, 200, { success: true, campaigns });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message });
          }
          return;
        }

        if (pathname === "/api/dashboard" && req.method === "GET") {
          const { startDate, endDate } = clampDashRange(url.searchParams.get("start"), url.searchParams.get("end"));
          const force = url.searchParams.get("force") === "1";
          const cred = await credentialsPublic();
          if (!cred.configured) {
            sendJson(res, 400, {
              success: false,
              error: "Configure a sua API Shopee em Configuração.",
              code: "CREDS_MISSING",
            });
            return;
          }
          try {
            if (force) {
              sendJson(res, 202, {
                success: true,
                status: "running",
                error: "Use POST /api/sync + worker; GET force não puxa Shopee neste caminho.",
                code: "USE_ASYNC_SYNC",
              });
              return;
            }

            const [fromDbRes, ordersRes] = await Promise.all([
              loadDashboardFromDb(startDate, endDate),
              loadMenuOrders(startDate, endDate).catch((e) => {
                console.warn("[dashboard] orders:", e.message);
                return [];
              }),
            ]);
            let fromDb = fromDbRes;
            if (fromDb) {
              fromDb = await attachMenuPreviews(fromDb, startDate, endDate, undefined, {
                preloadedOrders: ordersRes,
              });
              fromDb = await enrichDashboardWithAds(fromDb, undefined, {
                persistSubIds: false,
                persistDaily: false,
              });
              fromDb = slimDashForClient(fromDb);
              sendJson(res, 200, { success: true, cached: true, ...fromDb });
              return;
            }

            sendJson(res, 200, {
              success: true,
              cached: true,
              empty: true,
              range: { startDate, endDate },
              kpis: {},
              daily: [],
              subIds: [],
              dailyByChannel: { meta: [], pinterest: [], organico: [] },
            });
          } catch (err) {
            sendJson(res, 500, { success: false, error: err.message || String(err), partial: true });
          }
          return;
        }

        sendJson(res, 404, { error: "not_found" });
      });
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    if (err?.code === "PAYLOAD_TOO_LARGE") {
      sendJson(res, 413, { success: false, error: err.message, code: "PAYLOAD_TOO_LARGE" });
      return;
    }
    sendJson(res, 500, { error: err.message || String(err) });
  }
}

module.exports = requestHandler;

// Local / Railway / Render: sobe HTTP server
// Vercel: usa o export serverless (api/index.js)
if (!process.env.VERCEL) {
  process.on("unhandledRejection", (err) => {
    console.error("[unhandledRejection]", err);
  });
  process.on("uncaughtException", (err) => {
    console.error("[uncaughtException]", err);
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(requestHandler(req, res)).catch((err) => {
      try {
        sendJson(res, 500, { error: err.message || String(err) });
      } catch (_) { /* ignore */ }
    });
  });
  server.listen(PORT, () => {
    console.log(`\n  Teste de Shopylitcs - http://localhost:${PORT}`);
    console.log(`  Auth: login/registro por conta`);
    console.log(`  Cada usuário: Shopee + Meta + dados isolados\n`);
    startLocalAutoSync();
    startDailyShopeeOfferCollection();
    startWhatsAppWorker();
    startAutoPostWorker();
    // ── FIM TESTE TEMPORÁRIO ──

  });
}
