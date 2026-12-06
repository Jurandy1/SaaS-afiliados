"use strict";

// Preview local do módulo WhatsApp sem WuzAPI de verdade.
// Sobe um WuzAPI simulado (porta 8089) e, no mesmo processo, o SaaS (porta 3790)
// apontando para ele. Painel de simulação: http://localhost:8089/mock

const http = require("http");
const crypto = require("crypto");

const MOCK_PORT = Number(process.env.WUZAPI_MOCK_PORT || 8089);
const APP_PORT = Number(process.env.PORT || 3790);
const ADMIN = "mock-admin-token";
const HMAC = "mock-hmac-key-local-preview-0123456789";

process.env.WUZAPI_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
process.env.WUZAPI_ADMIN_TOKEN = ADMIN;
process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY = process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY || "chave-local-preview-whatsapp-0123456789";
process.env.WUZAPI_WEBHOOK_HMAC_KEY = HMAC;
process.env.WUZAPI_WEBHOOK_URL = `http://127.0.0.1:${APP_PORT}/api/webhooks/wuzapi`;
process.env.WHATSAPP_SEND_INTERVAL_MS = "5000";

const users = new Map(); // token -> estado
const sent = [];
const log = [];
let nextId = 1;

function note(text) {
  log.unshift(`${new Date().toLocaleTimeString("pt-BR")} · ${text}`);
  log.length = Math.min(log.length, 40);
  console.log("[wuzapi-mock]", text);
}

function userFor(token) {
  if (!users.has(token)) {
    // Instância criada antes do mock (token desconhecido): aceita mesmo assim.
    users.set(token, { id: String(nextId++), name: "instancia-existente", token, connected: false, loggedIn: false, jid: "" });
  }
  return users.get(token);
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
  });
}

async function fireWebhook(user, type, event = {}, extra = {}) {
  // Mesmo formato do WuzAPI real: identifica pela ID do usuário, sem o token no corpo.
  const body = JSON.stringify({ type, event, userID: String(user.id), instanceName: user.name, ...extra });
  const signature = crypto.createHmac("sha256", HMAC).update(body).digest("hex");
  try {
    const r = await fetch(process.env.WUZAPI_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-hmac-signature": signature },
      body,
    });
    note(`webhook ${type} → SaaS respondeu ${r.status}`);
  } catch (err) {
    note(`webhook ${type} falhou: ${err.message}`);
  }
}

function qrSvg() {
  const cells = [];
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
    const finder = (x < 7 && y < 7) || (x > 13 && y < 7) || (x < 7 && y > 13);
    if (finder ? (x % 6 === 0 || y % 6 === 0 || (x % 7 > 1 && x % 7 < 5 && y % 7 > 1 && y % 7 < 5) || x === 20 || y === 20 || x === 14 || y === 14) : Math.random() > 0.5) {
      cells.push(`<rect x="${x * 10 + 20}" y="${y * 10 + 20}" width="10" height="10"/>`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="250" height="280" viewBox="0 0 250 280"><rect width="250" height="280" fill="#fff"/><g fill="#111">${cells.join("")}</g><text x="125" y="262" font-family="sans-serif" font-size="12" text-anchor="middle" fill="#b00">QR SIMULADO · use o painel :${MOCK_PORT}/mock</text></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

const ACTIONS = {
  scan: async (u) => {
    u.jid = `5511999${String(1000 + Number(u.id)).slice(-4)}000:7@s.whatsapp.net`;
    u.connected = true; u.loggedIn = true;
    await fireWebhook(u, "PairSuccess", { ID: u.jid });
    await fireWebhook(u, "Connected", {});
  },
  drop: async (u) => { u.connected = false; u.loggedIn = false; await fireWebhook(u, "Disconnected", {}); },
  restore: async (u) => {
    if (!u.jid) return note("sem sessão salva: precisa ler QR");
    u.connected = true; u.loggedIn = true; await fireWebhook(u, "Connected", {});
  },
  logout: async (u) => { u.connected = false; u.loggedIn = false; u.jid = ""; await fireWebhook(u, "LoggedOut", { Reason: 401 }); },
  ban: async (u) => { u.connected = false; u.loggedIn = false; await fireWebhook(u, "TemporaryBan", { Code: 402, Expire: 3600 }); },
  silentdrop: async (u) => { u.connected = false; u.loggedIn = false; note(`${u.name}: caiu SEM webhook (testa o worker)`); },
};

function panel() {
  const rows = [...users.values()].map((u) => `<tr>
    <td><b>${u.name}</b><br><small>id ${u.id}</small></td>
    <td>${u.connected && u.loggedIn ? "🟢 conectado" : u.connected ? "🟡 aguardando QR" : "🔴 desconectado"}<br><small>${u.jid || "sem sessão"}</small></td>
    <td>${Object.keys(ACTIONS).map((a) => `<button onclick="act('${encodeURIComponent(u.token)}','${a}')">${({
      scan: "Simular leitura do QR", drop: "Cair conexão", restore: "Voltar conexão", logout: "Deslogar no celular",
      ban: "Bloqueio temporário", silentdrop: "Cair sem avisar",
    })[a]}</button>`).join(" ")}</td></tr>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>WuzAPI simulado</title>
  <style>body{font:14px system-ui;margin:24px;max-width:1100px}table{border-collapse:collapse;width:100%}td{border:1px solid #ddd;padding:8px;vertical-align:top}button{margin:2px;padding:6px 10px;cursor:pointer}pre{background:#f5f5f5;padding:10px;max-height:300px;overflow:auto}</style>
  <h2>WuzAPI simulado</h2><p>No SaaS (<a href="http://localhost:${APP_PORT}" target="_blank">localhost:${APP_PORT}</a>), abra <b>Disparos WhatsApp</b> e clique em Conectar. A instância aparece aqui.</p>
  <table>${rows || "<tr><td>Nenhuma instância ainda.</td></tr>"}</table>
  <h3>Mensagens "enviadas" (${sent.length})</h3><pre>${sent.slice(-15).map((m) => `${m.at} → ${m.to}: ${m.body.slice(0, 80)}`).join("\n") || "—"}</pre>
  <h3>Log</h3><pre>${log.join("\n") || "—"}</pre>
  <script>async function act(t,a){await fetch('/mock/'+t+'/'+a,{method:'POST'});location.reload()}setTimeout(()=>location.reload(),5000)</script>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  if (p === "/mock" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(panel());
  }
  const m = p.match(/^\/mock\/([^/]+)\/(\w+)$/);
  if (m && req.method === "POST") {
    const u = users.get(decodeURIComponent(m[1]));
    if (!u || !ACTIONS[m[2]]) return json(res, 404, { success: false });
    await ACTIONS[m[2]](u);
    return json(res, 200, { success: true });
  }

  const auth = req.headers.authorization || req.headers.token || "";
  if (p.startsWith("/admin/")) {
    if (auth !== ADMIN) return json(res, 401, { success: false, error: "unauthorized" });
    if (p === "/admin/users" && req.method === "POST") {
      const body = await readBody(req);
      const u = { id: String(nextId++), name: body.name, token: body.token, events: body.events, connected: false, loggedIn: false, jid: "" };
      users.set(u.token, u);
      note(`instância criada: ${u.name} (eventos: ${u.events})`);
      return json(res, 200, { code: 200, success: true, data: { id: u.id } });
    }
    const del = p.match(/^\/admin\/users\/([^/]+)/);
    if (req.method === "DELETE" && del) {
      const found = [...users.values()].find((x) => x.id === decodeURIComponent(del[1]));
      if (!found) return json(res, 404, { success: false, error: "user not found" });
      users.delete(found.token);
      note(`instância apagada por completo: ${found.name}`);
      return json(res, 200, { success: true });
    }
  }
  if (!auth) return json(res, 401, { success: false, error: "no token" });
  const u = userFor(auth);

  if (p === "/session/hmac/config" && req.method === "POST") {
    await readBody(req);
    return json(res, 200, { success: true, data: { details: "HMAC configured" } });
  }
  if (p === "/session/connect" && req.method === "POST") {
    const body = await readBody(req);
    // Como o WuzAPI real: com o cliente já ativo, responde "already connected".
    if (u.connected) return json(res, 500, { success: false, error: "already connected" });
    u.events = (body.Subscribe || []).join(",");
    u.connected = true;
    u.qrReadyAt = Date.now() + 2500; // o QR leva alguns segundos para ficar pronto
    note(`${u.name}: /session/connect (eventos: ${u.events})`);
    if (u.jid) {
      // Sessão salva: reconecta sem QR, como o WuzAPI real.
      setTimeout(() => { u.loggedIn = true; fireWebhook(u, "Connected", {}); }, 400);
    }
    return json(res, 200, { success: true, data: { details: "Connected!" } });
  }
  if (p === "/session/status") {
    return json(res, 200, { success: true, data: { Connected: u.connected, LoggedIn: u.loggedIn, Jid: u.jid } });
  }
  if (p === "/session/qr") {
    if (!u.connected) return json(res, 500, { success: false, error: "not connected" });
    if (u.loggedIn) return json(res, 500, { success: false, error: "already logged in" });
    if (Date.now() < (u.qrReadyAt || 0)) return json(res, 200, { success: true, data: { QRCode: "" } });
    return json(res, 200, { success: true, data: { QRCode: qrSvg() } });
  }
  if (p === "/session/logout" && req.method === "POST") {
    if (u.connected && u.loggedIn) { u.connected = false; u.loggedIn = false; u.jid = ""; note(`${u.name}: logout`); return json(res, 200, { success: true }); }
    if (u.connected) { u.connected = false; note(`${u.name}: logout sem login (só desconectou)`); return json(res, 200, { success: true }); }
    return json(res, 500, { success: false, error: "could not perform logout" });
  }
  if (p === "/session/disconnect" && req.method === "POST") {
    if (!u.connected) return json(res, 500, { success: false, error: "cannot disconnect" });
    u.connected = false; u.loggedIn = false;
    return json(res, 200, { success: true });
  }
  if (p === "/group/list") {
    if (!u.loggedIn) return json(res, 500, { success: false, error: "not logged in" });
    const me = u.jid;
    const groups = ["Promoções Shopee 🔥", "Achadinhos da Casa", "Ofertas Relâmpago VIP"].map((name, i) => ({
      JID: `1203630000000000${i}@g.us`, Name: name, Topic: `Grupo oficial de ofertas: ${name}`, GroupCreated: "2024-03-12T10:00:00Z",
      Participants: [{ JID: me.replace(/:\d+/, ""), IsAdmin: i !== 1 }, ...Array.from({ length: 40 + i * 37 }, (_, k) => ({ JID: `55119${k}@s.whatsapp.net` }))],
    }));
    return json(res, 200, { success: true, data: { Groups: groups } });
  }
  const sendMatch = p.match(/^\/chat\/send\/(text|image|video|audio|document)$/);
  if (sendMatch && req.method === "POST") {
    const body = await readBody(req);
    if (!u.loggedIn) return json(res, 500, { success: false, error: "not logged in" });
    const id = crypto.randomBytes(8).toString("hex").toUpperCase();
    const kind = sendMatch[1];
    const text = kind === "text" ? String(body.Body || "") : `[${kind}] ${String(body.Caption || body.FileName || "")}`;
    sent.push({ at: new Date().toLocaleTimeString("pt-BR"), to: body.Phone, body: text });
    note(`${u.name}: ${kind} enviado para ${body.Phone}`);
    // Simula confirmações: entrega em 2s e algumas leituras depois.
    setTimeout(() => fireWebhook(u, "ReadReceipt", { Chat: body.Phone, Sender: body.Phone, MessageIDs: [id], Type: "" }, { state: "Delivered" }), 2000);
    for (let k = 0; k < 3; k++) {
      setTimeout(() => fireWebhook(u, "ReadReceipt", { Chat: body.Phone, Sender: `55119${k}@s.whatsapp.net`, MessageIDs: [id], Type: "read" }, { state: "Read" }), 4000 + k * 1500);
    }
    return json(res, 200, { success: true, data: { Id: id } });
  }
  if (p === "/group/name" || p === "/group/topic" || p === "/group/leave") {
    const body = await readBody(req);
    note(`${u.name}: ${p} ${JSON.stringify(body)}`);
    return json(res, 200, { success: true, data: { Details: "ok" } });
  }
  if (p === "/group/invitelink") {
    return json(res, 200, { success: true, data: { InviteLink: `https://chat.whatsapp.com/MOCK${crypto.randomBytes(6).toString("hex")}` } });
  }
  if (p === "/group/create" && req.method === "POST") {
    const body = await readBody(req);
    note(`${u.name}: grupo criado ${body.Name} (${(body.Participants || []).length} participantes)`);
    return json(res, 200, { success: true, data: { JID: "120363999999999999@g.us", Name: body.Name } });
  }
  return json(res, 404, { success: false, error: `mock sem rota ${req.method} ${p}` });
});

server.listen(MOCK_PORT, "127.0.0.1", () => {
  console.log(`[wuzapi-mock] painel: http://localhost:${MOCK_PORT}/mock`);
  require("../server/index.js");
});
