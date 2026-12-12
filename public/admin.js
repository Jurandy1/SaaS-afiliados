(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const TOKEN_KEY = "metricly_access_token";
  const USER_KEY = "metricly_user";

  const PRICE_MAP = {
    [window.STRIPE_PRICE_MONTHLY || "price_1U87aaLcve75re8rKD3UjDZa"]: { id: "basic", label: "Básico" },
    [window.STRIPE_PRICE_6M || "price_1U87aaLcve75re8rXjAdHqri"]: { id: "pro", label: "Pro" },
    [window.STRIPE_PRICE_12M || "price_1U87aZLcve75re8rgdyW6j06"]: { id: "premium", label: "Premium" },
  };

  const PANEL_META = {
    overview: ["Resumo", "Visão geral das contas, assinaturas e receita."],
    users: ["Usuários", "Todas as contas do SaaS com filtro e ações."],
    approvals: ["Aprovações", "Analise e aprove os novos cadastros para liberação de acesso ao sistema."],
    subscriptions: ["Assinaturas", "Assinaturas Stripe vinculadas às contas."],
    payments: ["Pagamentos", "Cobranças e faturas do Stripe."],
    plans: ["Planos", "Planos comerciais ativos no Stripe."],
    coupons: ["Cupons", "Códigos promocionais e descontos."],
    reports: ["Relatórios", "Indicadores de crescimento e churn."],
    "whatsapp-errors": ["Erros WhatsApp", "Incidentes recentes da Central de WhatsApp por afiliado, origem e código de diagnóstico."],
    settings: ["Configurações", "Preferências do painel administrativo."],
  };

  const AVATAR_COLORS = ["#7c3aed", "#2563eb", "#059669", "#d97706", "#db2777", "#0d9488", "#4f46e5"];

  const state = {
    panel: "approvals",
    users: [],
    stats: {},
    page: 1,
    pageSize: 50,
    selected: new Set(),
    whatsappErrors: [],
    whatsappErrorsMessage: "",
  };

  function getToken() { return localStorage.getItem(TOKEN_KEY) || ""; }
  function setSession(token, user) {
    localStorage.setItem(TOKEN_KEY, token || "");
    localStorage.setItem(USER_KEY, JSON.stringify(user || {}));
  }
  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }
  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  function fmtDate(v) {
    if (!v) return "—";
    try {
      return new Date(v).toLocaleString("pt-BR", {
        day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit",
      });
    } catch { return String(v); }
  }
  function fmtMoney(cents) {
    return (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  }
  function initials(nameOrEmail) {
    const raw = String(nameOrEmail || "AD").trim();
    const parts = raw.includes("@")
      ? raw.split("@")[0].split(/[._-]+/)
      : raw.split(/\s+/);
    const a = (parts[0] || "A")[0] || "A";
    const b = (parts[1] || parts[0] || "D")[0] || "D";
    return (a + b).toUpperCase();
  }
  function avatarColor(seed) {
    let h = 0;
    const s = String(seed || "");
    for (let i = 0; i < s.length; i++) h = (h + s.charCodeAt(i) * (i + 1)) % AVATAR_COLORS.length;
    return AVATAR_COLORS[h];
  }
  function displayName(u) {
    return u.displayName || u.company || (u.email || "").split("@")[0] || "Usuário";
  }
  function planOf(u) {
    return PRICE_MAP[u.stripePriceId] || { id: "none", label: u.stripePriceId ? "Plano Stripe" : "—" };
  }
  function statusLabel(status) {
    return ({
      pending: "Aguardando aprovação",
      approved: "Aprovado",
      rejected: "Recusado",
      suspended: "Suspenso",
    })[status] || status || "—";
  }
  function subscriptionStatusLabel(status) {
    return ({
      active: "Ativa",
      trialing: "Em teste",
      past_due: "Em atraso",
      unpaid: "Não paga",
      canceled: "Cancelada",
      incomplete: "Incompleta",
      incomplete_expired: "Expirada",
      paused: "Pausada",
      none: "Sem assinatura",
    })[String(status || "none").toLowerCase()] || status || "—";
  }
  function paymentKindLabel(kind) {
    return ({ checkout: "Checkout", invoice: "Fatura", charge: "Cobrança" })[kind] || kind || "—";
  }
  function paymentStatusLabel(status, paid) {
    if (paid) return "Pago";
    return ({
      complete: "Concluído",
      expired: "Expirado",
      open: "Em aberto",
      paid: "Pago",
      draft: "Rascunho",
      void: "Anulado",
      uncollectible: "Incobrável",
      unknown: "Desconhecido",
    })[String(status || "").toLowerCase()] || status || "—";
  }
  function statusIcon(status) {
    return ({
      pending: "fa-clock",
      approved: "fa-circle-check",
      rejected: "fa-circle-xmark",
      suspended: "fa-ban",
    })[status] || "fa-circle";
  }

  async function readJsonResponse(res) {
    const text = await res.text();
    const trimmed = (text || "").trim();
    if (!trimmed) throw new Error(`Resposta vazia (HTTP ${res.status}).`);
    if (trimmed[0] === "<") throw new Error(`Servidor devolveu HTML (HTTP ${res.status}). Use http://localhost:3790.`);
    try { return JSON.parse(trimmed); }
    catch { throw new Error(`Resposta inválida (HTTP ${res.status}).`); }
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (!(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(path, { ...opts, headers });
    const data = await readJsonResponse(res);
    if (!res.ok) {
      const err = new Error(data.error || res.statusText || `HTTP ${res.status}`);
      err.code = data.code;
      throw err;
    }
    return data;
  }

  function showAuth() {
    $("#admin-auth").classList.remove("hidden");
    $("#admin-app").classList.add("hidden");
  }
  function showApp(user) {
    $("#admin-auth").classList.add("hidden");
    $("#admin-app").classList.remove("hidden");
    const email = user?.email || "Admin";
    $("#admin-user-email").textContent = email;
    $("#admin-user-role").textContent = "Administrador";
    const av = $("#admin-avatar");
    av.textContent = initials(email);
    av.style.background = avatarColor(email);
  }

  function setSidebarOpen(open) {
    document.body.classList.toggle("sidebar-open", !!open);
    $("#sidebar-backdrop")?.classList.toggle("hidden", !open);
  }

  function setPanel(name) {
    if (!PANEL_META[name]) name = "approvals";
    state.panel = name;
    $$(".nav-item").forEach((b) => b.classList.toggle("is-active", b.dataset.panel === name));
    $$(".mgmt-tab").forEach((b) => b.classList.toggle("is-active", b.dataset.panel === name));
    $$(".panel-block").forEach((p) => p.classList.add("hidden"));
    // users and approvals share the same table panel
    if (name === "users" || name === "approvals") {
      $("#panel-approvals")?.classList.remove("hidden");
      if (name === "users") $("#users-status").value = "all";
      if (name === "approvals" && $("#users-status").value === "all") {
        // keep current filter; default pending-first sort handled in filteredUsers
      }
    } else {
      $(`#panel-${name}`)?.classList.remove("hidden");
    }
    const [title, sub] = PANEL_META[name];
    $("#crumb-current").textContent = title;
    $("#page-title").textContent = name === "approvals" ? "Aprovações de Contas" : title;
    $("#page-subtitle").textContent = sub;
    $("#mgmt-tabs").classList.toggle("hidden", !["approvals", "subscriptions", "payments", "plans", "coupons", "reports", "users"].includes(name));
    $("#kpi-row").classList.toggle("hidden", !["approvals", "users", "overview", "subscriptions"].includes(name));
    $(".toolbar")?.classList.toggle("hidden", !["approvals", "users"].includes(name));
    renderAll();
    if (name === "whatsapp-errors") refreshWhatsAppErrors().catch((err) => {
      state.whatsappErrorsMessage = err.message || "Não foi possível carregar os erros.";
      renderWhatsAppErrors();
    });
    setSidebarOpen(false);
  }

  function filteredUsers() {
    const q = ($("#users-q")?.value || "").trim().toLowerCase();
    const status = $("#users-status")?.value || "all";
    const plan = $("#users-plan")?.value || "all";
    const period = Number($("#users-period")?.value || 0);
    const now = Date.now();
    let rows = state.users.filter((u) => {
      if (status !== "all" && u.status !== status) return false;
      const p = planOf(u);
      if (plan !== "all" && p.id !== plan) return false;
      if (period > 0) {
        const created = Date.parse(u.createdAt || 0);
        if (!created || now - created > period * 86400000) return false;
      }
      if (!q) return true;
      const blob = [
        u.email, u.displayName, u.company, u.status, u.role,
        u.stripeCustomerId, u.stripeSubscriptionId, u.stripePriceId, p.label,
      ].join(" ").toLowerCase();
      return blob.includes(q);
    });
    if (state.panel === "approvals") {
      rows = [...rows].sort((a, b) => {
        const rank = (s) => (s === "pending" ? 0 : s === "approved" ? 1 : 2);
        const d = rank(a.status) - rank(b.status);
        if (d) return d;
        return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
      });
    }
    return rows;
  }

  function renderKpis() {
    const s = state.stats || {};
    const items = [
      { cls: "is-green", label: "Usuários ativos", val: s.activeUsers ?? s.approved ?? 0, trend: "+8.2%", up: true },
      { cls: "is-blue", label: "Em período de teste", val: s.trialUsers ?? 0, trend: "+12.1%", up: true },
      { cls: "is-orange", label: "Inadimplentes", val: s.delinquentUsers ?? 0, trend: "+5.9%", up: true },
      { cls: "is-red", label: "Taxa de cancelamento", val: `${s.cancelRate ?? 0}%`, trend: "-1.7 p.p.", up: false },
      { cls: "is-purple", label: "Receita recorrente mensal", val: fmtMoney(s.mrrCents || 0), trend: "+6.8%", up: true },
    ];
    $("#kpi-row").innerHTML = items.map((it) => `
      <article class="kpi ${it.cls}">
        <div class="lbl">${escapeHtml(it.label)}${it.note ? ` · ${escapeHtml(it.note)}` : ""}</div>
        <div class="val">${escapeHtml(String(it.val))}</div>
        <div class="trend ${it.up ? "up" : "down"}">
          <i class="fa-solid fa-arrow-trend-${it.up ? "up" : "down"}"></i>${escapeHtml(it.trend)}
        </div>
      </article>`).join("");
    $("#badge-users").textContent = String(s.total || state.users.length || 0);
    $("#badge-pending").textContent = String(s.pending || 0);
  }

  function actionButtons(u) {
    if (u.role === "admin") {
      return `<button type="button" class="btn-suspend" data-open="${escapeHtml(u.userId)}">Abrir</button>`;
    }
    if (u.status === "pending") {
      return `
        <button type="button" class="btn-approve" data-act="approved" data-id="${escapeHtml(u.userId)}">Aprovar</button>
        <button type="button" class="btn-reject" data-act="rejected" data-id="${escapeHtml(u.userId)}">Recusar</button>`;
    }
    if (u.status === "suspended" || u.status === "rejected") {
      return `
        <button type="button" class="btn-activate" data-act="approved" data-id="${escapeHtml(u.userId)}">Ativar</button>
        <button type="button" class="btn-danger-outline" data-del="${escapeHtml(u.userId)}">Excluir</button>`;
    }
    return `
      <button type="button" class="btn-suspend" data-act="suspended" data-id="${escapeHtml(u.userId)}">Suspender</button>
      <button type="button" class="btn-danger-outline" data-del="${escapeHtml(u.userId)}">Excluir</button>`;
  }

  function renderPager(total) {
    const pages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.page > pages) state.page = pages;
    const from = total ? (state.page - 1) * state.pageSize + 1 : 0;
    const to = Math.min(total, state.page * state.pageSize);
    $("#table-meta").textContent = `Exibindo ${from}–${to} de ${total} usuários`;

    const buttons = [];
    buttons.push(`<button type="button" data-p="${state.page - 1}" ${state.page <= 1 ? "disabled" : ""}>‹</button>`);
    const windowSize = 5;
    let start = Math.max(1, state.page - 2);
    let end = Math.min(pages, start + windowSize - 1);
    start = Math.max(1, end - windowSize + 1);
    if (start > 1) {
      buttons.push(`<button type="button" data-p="1">1</button>`);
      if (start > 2) buttons.push(`<button type="button" disabled>…</button>`);
    }
    for (let i = start; i <= end; i++) {
      buttons.push(`<button type="button" class="${i === state.page ? "active" : ""}" data-p="${i}">${i}</button>`);
    }
    if (end < pages) {
      if (end < pages - 1) buttons.push(`<button type="button" disabled>…</button>`);
      buttons.push(`<button type="button" data-p="${pages}">${pages}</button>`);
    }
    buttons.push(`<button type="button" data-p="${state.page + 1}" ${state.page >= pages ? "disabled" : ""}>›</button>`);
    const pager = $("#users-pager");
    pager.innerHTML = buttons.join("");
    pager.querySelectorAll("button[data-p]").forEach((b) => {
      b.addEventListener("click", () => {
        const p = Number(b.dataset.p);
        if (p >= 1 && p <= pages) {
          state.page = p;
          renderUsersTable();
        }
      });
    });
  }

  function renderUsersTable() {
    const all = filteredUsers();
    renderPager(all.length);
    const slice = all.slice((state.page - 1) * state.pageSize, state.page * state.pageSize);
    $("#users-tbody").innerHTML = slice.map((u) => {
      const plan = planOf(u);
      const name = displayName(u);
      const checked = state.selected.has(u.userId) ? "checked" : "";
      return `
        <tr data-id="${escapeHtml(u.userId)}">
          <td class="col-check"><input type="checkbox" data-check="${escapeHtml(u.userId)}" ${checked} /></td>
          <td>
            <div class="user-cell">
              <div class="avatar" style="background:${avatarColor(u.email)}">${escapeHtml(initials(name))}</div>
              <div>
                <strong>${escapeHtml(name)}</strong>
                <small>${u.role === "admin" ? "Administrador" : escapeHtml(u.company || "Conta SaaS")}</small>
              </div>
            </div>
          </td>
          <td>${escapeHtml(u.email || "—")}</td>
          <td><span class="badge badge-plan-${escapeHtml(plan.id)}">${escapeHtml(plan.label)}</span></td>
          <td><span class="badge badge-${escapeHtml(u.status)}"><i class="fa-solid ${statusIcon(u.status)}"></i> ${escapeHtml(statusLabel(u.status))}</span></td>
          <td>${escapeHtml(fmtDate(u.createdAt))}</td>
          <td><div class="actions">${actionButtons(u)}</div></td>
          <td><button type="button" class="icon-btn" data-open="${escapeHtml(u.userId)}" title="Detalhes"><i class="fa-solid fa-ellipsis"></i></button></td>
        </tr>`;
    }).join("") || `<tr><td colspan="8" style="text-align:center;color:#6b7280;padding:28px">Nenhuma conta com esses filtros.</td></tr>`;
  }

  function renderSubscriptions() {
    const rows = state.users.filter((u) => u.stripeSubscriptionId || u.subscriptionStatus && u.subscriptionStatus !== "none");
    $("#subs-tbody").innerHTML = rows.map((u) => {
      const plan = planOf(u);
      return `<tr>
        <td>${escapeHtml(u.email)}</td>
        <td><span class="badge badge-plan-${escapeHtml(plan.id)}">${escapeHtml(plan.label)}</span></td>
        <td><span class="badge badge-${escapeHtml(u.subscriptionStatus || "none")}">${escapeHtml(subscriptionStatusLabel(u.subscriptionStatus))}</span></td>
        <td><code>${escapeHtml((u.stripeCustomerId || "—").slice(0, 18))}</code></td>
        <td>${escapeHtml(fmtDate(u.subscriptionCurrentPeriodEnd))}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="5" style="text-align:center;color:#6b7280;padding:28px">Nenhuma assinatura vinculada ainda.</td></tr>`;
  }

  function renderPlans() {
    $("#plans-grid").innerHTML = `
      <article class="plan-card"><h3>Básico</h3><div class="price">R$ 69,90</div><p>Cobrança mensal</p></article>
      <article class="plan-card is-hot"><h3>Pro</h3><div class="price">R$ 349,90</div><p>A cada 6 meses · destaque comercial</p></article>
      <article class="plan-card"><h3>Premium</h3><div class="price">R$ 599,90</div><p>Cobrança anual · melhor custo por mês</p></article>`;
  }

  function paymentStatusBadge(p) {
    const st = p.paid ? "approved" : (p.status === "expired" || p.status === "open" ? "pending" : "none");
    return `<span class="badge badge-${escapeHtml(st)}">${escapeHtml(paymentStatusLabel(p.status, p.paid))}</span>`;
  }

  async function loadPayments({ sync = true } = {}) {
    const hint = $("#payments-hint");
    const tbody = $("#payments-tbody");
    if (!tbody) return;
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#6b7280;padding:24px">Carregando pagamentos…</td></tr>`;
    if (hint) hint.textContent = sync ? "Sincronizando com o Stripe e salvando no banco…" : "Lendo pagamentos salvos…";
    try {
      const result = await api(`/api/admin/payments?limit=80&sync=${sync ? "1" : "0"}`);
      const rows = result.payments || [];
      if (hint) {
        hint.textContent = rows.length
          ? `${rows.length} pagamentos salvos${result.synced ? ` · ${result.synced} atualizados do Stripe` : ""}`
          : "Nenhum pagamento no banco ainda. Clique em Sincronizar Stripe.";
      }
      tbody.innerHTML = rows.map((p) => `
        <tr>
          <td>${escapeHtml(fmtDate(p.occurredAt))}</td>
          <td>${escapeHtml(paymentKindLabel(p.kind))}</td>
          <td>${escapeHtml(p.email || "—")}</td>
          <td>${escapeHtml(fmtMoney(p.amountCents))}</td>
          <td>${paymentStatusBadge(p)}</td>
          <td>${p.paid ? "Sim" : "Não"}</td>
          <td><code title="${escapeHtml(p.stripeId)}">${escapeHtml(String(p.stripeId || "").slice(0, 18))}…</code></td>
        </tr>`).join("") || `<tr><td colspan="7" style="text-align:center;color:#6b7280;padding:28px">Sem pagamentos. Use Sincronizar Stripe.</td></tr>`;
    } catch (err) {
      if (hint) hint.textContent = err.message;
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#b91c1c;padding:24px">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function openNewUserModal() {
    const modal = $("#new-user-modal");
    $("#nu-email").value = "";
    $("#nu-name").value = "";
    $("#nu-company").value = "";
    $("#nu-password").value = "";
    $("#nu-status").value = "approved";
    $("#nu-notes").value = "";
    $("#nu-status-msg").className = "form-status";
    $("#nu-status-msg").textContent = "";
    modal.showModal();
  }

  async function createNewUser(e) {
    e.preventDefault();
    const status = $("#nu-status-msg");
    const btn = $("#nu-submit");
    status.className = "form-status";
    status.textContent = "Criando login e perfil no banco…";
    btn.disabled = true;
    try {
      const result = await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          email: $("#nu-email").value,
          displayName: $("#nu-name").value,
          company: $("#nu-company").value,
          password: $("#nu-password").value || undefined,
          status: $("#nu-status").value,
          notes: $("#nu-notes").value,
        }),
      });
      const temp = result.temporaryPassword
        ? `<div class="nu-temp" style="margin-top:10px">Senha temporária: <code>${escapeHtml(result.temporaryPassword)}</code><br><small>Guarde agora — não será mostrada de novo.</small></div>`
        : "";
      status.innerHTML = `Conta criada (${escapeHtml((result.createdIn || []).join(" + "))}).${temp}`;
      await refresh();
      if (!result.temporaryPassword) {
        setTimeout(() => $("#new-user-modal").close(), 900);
      }
    } catch (err) {
      status.className = "form-status is-err";
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  function renderOverview() {
    const s = state.stats || {};
    $("#overview-cards").innerHTML = `
      <div class="empty-panel" style="text-align:left">
        <h3 style="margin-bottom:12px">Resumo operacional</h3>
        <div class="meta-grid">
          <div class="meta-box"><div class="k">Total de contas</div><div class="v">${s.total || 0}</div></div>
          <div class="meta-box"><div class="k">Pendentes</div><div class="v">${s.pending || 0}</div></div>
          <div class="meta-box"><div class="k">Aprovados</div><div class="v">${s.approved || 0}</div></div>
          <div class="meta-box"><div class="k">Suspensos</div><div class="v">${s.suspended || 0}</div></div>
          <div class="meta-box"><div class="k">Receita mensal</div><div class="v">${fmtMoney(s.mrrCents || 0)}</div></div>
          <div class="meta-box"><div class="k">Cancelamento</div><div class="v">${s.cancelRate || 0}%</div></div>
        </div>
      </div>`;
  }

  function renderAll() {
    renderKpis();
    if (state.panel === "approvals" || state.panel === "users") renderUsersTable();
    if (state.panel === "subscriptions") renderSubscriptions();
    if (state.panel === "plans") renderPlans();
    if (state.panel === "overview") renderOverview();
    if (state.panel === "payments") loadPayments({ sync: false });
    if (state.panel === "whatsapp-errors") renderWhatsAppErrors();
  }

  function renderWhatsAppErrors() {
    const tbody = $("#wa-errors-tbody");
    const status = $("#wa-errors-status");
    if (!tbody || !status) return;
    $("#badge-whatsapp-errors").textContent = String(state.whatsappErrors.length || 0);
    if (state.whatsappErrorsMessage) {
      status.textContent = state.whatsappErrorsMessage;
      tbody.innerHTML = "";
      return;
    }
    status.textContent = state.whatsappErrors.length
      ? `Mostrando ${state.whatsappErrors.length} ocorrência(s) mais recentes.`
      : "Nenhum erro da Central de WhatsApp registrado ainda.";
    tbody.innerHTML = state.whatsappErrors.length ? state.whatsappErrors.map((row) => {
      const context = Object.entries(row.context || {}).map(([key, value]) => `${key}: ${value}`).join(" · ");
      const person = row.userName ? `${row.userName} · ${row.userEmail}` : row.userEmail;
      const severity = ["critical", "error", "warning"].includes(row.severity) ? row.severity : "error";
      const severityLabel = severity === "warning" ? "Atenção" : severity === "critical" ? "Crítico" : "Erro";
      return `<tr>
        <td data-label="Quando">${escapeHtml(fmtDate(row.created_at))}</td>
        <td data-label="Nível"><span class="wa-error-severity is-${severity}">${severityLabel}</span></td>
        <td data-label="Afiliado">${escapeHtml(person || "Conta do sistema")}</td>
        <td data-label="ID da ocorrência"><code class="wa-error-occurrence">${escapeHtml(row.error_id)}</code></td>
        <td data-label="Categoria"><strong>${escapeHtml(row.error_code)}</strong><small class="wa-error-label">${escapeHtml(row.label)}</small></td>
        <td data-label="Origem"><code>${escapeHtml(row.source)}</code></td>
        <td data-label="Erro e contexto"><span>${escapeHtml(row.message)}</span>${context ? `<small class="wa-error-context">${escapeHtml(context)}</small>` : ""}</td>
        <td data-label="Como investigar"><span class="wa-error-action">${escapeHtml(row.action)}</span></td>
      </tr>`;
    }).join("") : `<tr><td colspan="8" class="wa-errors-empty">Ainda não há incidentes registrados. Os erros novos da Central de WhatsApp aparecem aqui com origem e identificador.</td></tr>`;
  }

  async function refreshWhatsAppErrors() {
    state.whatsappErrorsMessage = "Carregando incidentes…";
    renderWhatsAppErrors();
    const result = await api("/api/admin/whatsapp-errors?limit=10");
    state.whatsappErrors = result.errors || [];
    state.whatsappErrorsMessage = "";
    renderWhatsAppErrors();
  }

  async function openDetail(userId) {
    const modal = $("#user-modal");
    const body = $("#modal-body");
    const actions = $("#modal-actions");
    body.innerHTML = "Carregando…";
    actions.innerHTML = "";
    modal.showModal();
    try {
      const d = await api(`/api/admin/users/${userId}`);
      const p = d.profile;
      const plan = planOf(p);
      $("#modal-title").textContent = displayName(p);
      body.innerHTML = `
        <div>${escapeHtml(p.email)} · <span class="badge badge-${escapeHtml(p.status)}">${escapeHtml(statusLabel(p.status))}</span></div>
        <div class="meta-grid">
          <div class="meta-box"><div class="k">Plano</div><div class="v">${escapeHtml(plan.label)}</div></div>
          <div class="meta-box"><div class="k">Status da assinatura</div><div class="v">${escapeHtml(subscriptionStatusLabel(p.subscriptionStatus))}</div></div>
          <div class="meta-box"><div class="k">Cliente Stripe</div><div class="v">${escapeHtml(p.stripeCustomerId || "—")}</div></div>
          <div class="meta-box"><div class="k">Assinatura</div><div class="v">${escapeHtml(p.stripeSubscriptionId || "—")}</div></div>
          <div class="meta-box"><div class="k">Shopee</div><div class="v">${d.shopee?.configured ? escapeHtml(d.shopee.appId) : "não configurada"}</div></div>
          <div class="meta-box"><div class="k">Meta Ads</div><div class="v">${d.meta?.configured ? `${d.meta.accounts.length} contas` : "não configurada"}</div></div>
          <div class="meta-box"><div class="k">Criado</div><div class="v">${escapeHtml(fmtDate(p.createdAt))}</div></div>
          <div class="meta-box"><div class="k">Último acesso</div><div class="v">${escapeHtml(fmtDate(p.lastLoginAt))}</div></div>
        </div>`;
      if (p.role !== "admin") {
        actions.innerHTML = `
          <button type="button" class="btn-approve" data-act="approved" data-id="${escapeHtml(p.userId)}">Aprovar</button>
          <button type="button" class="btn-suspend" data-act="suspended" data-id="${escapeHtml(p.userId)}">Suspender</button>
          <button type="button" class="btn-reject" data-act="rejected" data-id="${escapeHtml(p.userId)}">Recusar</button>
          <button type="button" class="btn-danger-outline" data-del="${escapeHtml(p.userId)}">Excluir</button>`;
      }
    } catch (err) {
      body.textContent = err.message;
    }
  }

  async function setStatus(userId, status) {
    await api(`/api/admin/users/${userId}/status`, { method: "POST", body: JSON.stringify({ status }) });
    await refresh();
  }

  async function deleteUser(userId) {
    const u = state.users.find((x) => x.userId === userId);
    if (!window.confirm(`Excluir permanentemente ${u?.email || "esta conta"}?`)) return;
    await api(`/api/admin/users/${userId}/delete`, { method: "POST", body: "{}" });
    $("#user-modal")?.close();
    await refresh();
  }

  async function refresh() {
    const [overview, usersRes] = await Promise.all([
      api("/api/admin/overview"),
      api("/api/admin/users?status=all"),
    ]);
    state.stats = overview.stats || {};
    state.users = usersRes.users || [];
    renderAll();
  }

  async function bootSession() {
    const token = getToken();
    if (!token) return showAuth();
    try {
      const me = await api("/api/auth/me");
      if (me.user?.role !== "admin" && me.user?.profile?.role !== "admin") {
        clearSession();
        showAuth();
        $("#admin-login-status").className = "form-status is-err";
        $("#admin-login-status").textContent = "Esta conta não é administradora.";
        return;
      }
      showApp(me.user);
      setPanel("approvals");
      await refresh();
    } catch {
      clearSession();
      showAuth();
    }
  }

  function wire() {
    $("#admin-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      const status = $("#admin-login-status");
      status.className = "form-status";
      status.textContent = "Entrando…";
      try {
        const r = await api("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email: $("#admin-email").value,
            password: $("#admin-password").value,
          }),
        });
        if (r.user?.role !== "admin" && r.user?.profile?.role !== "admin") {
          throw new Error("Somente administradores acessam esta área.");
        }
        setSession(r.access_token, r.user);
        showApp(r.user);
        status.textContent = "";
        setPanel("approvals");
        await refresh();
      } catch (err) {
        status.classList.add("is-err");
        status.textContent = err.message;
      }
    });

    $("#admin-logout").addEventListener("click", () => { clearSession(); showAuth(); });
    $("#btn-refresh").addEventListener("click", () => (state.panel === "whatsapp-errors" ? refreshWhatsAppErrors() : refresh()).catch((e) => alert(e.message)));
    $("#btn-refresh-wa-errors")?.addEventListener("click", () => refreshWhatsAppErrors().catch((e) => {
      state.whatsappErrorsMessage = e.message || "Não foi possível carregar os erros.";
      renderWhatsAppErrors();
    }));
    $("#btn-sidebar-open")?.addEventListener("click", () => setSidebarOpen(true));
    $("#btn-sidebar-close")?.addEventListener("click", () => setSidebarOpen(false));
    $("#sidebar-backdrop")?.addEventListener("click", () => setSidebarOpen(false));

    $$("[data-panel]").forEach((el) => {
      el.addEventListener("click", () => setPanel(el.dataset.panel));
    });

    ["#users-q", "#users-status", "#users-plan", "#users-period"].forEach((sel) => {
      $(sel)?.addEventListener("input", () => { state.page = 1; renderUsersTable(); });
      $(sel)?.addEventListener("change", () => { state.page = 1; renderUsersTable(); });
    });
    $("#page-size")?.addEventListener("change", () => {
      state.pageSize = Number($("#page-size").value) || 50;
      state.page = 1;
      renderUsersTable();
    });
    $("#check-all")?.addEventListener("change", (e) => {
      const on = e.target.checked;
      filteredUsers().slice((state.page - 1) * state.pageSize, state.page * state.pageSize).forEach((u) => {
        if (on) state.selected.add(u.userId); else state.selected.delete(u.userId);
      });
      renderUsersTable();
    });
    $("#btn-new-user")?.addEventListener("click", openNewUserModal);
    $("#new-user-form")?.addEventListener("submit", createNewUser);
    $$("[data-close-new-user]").forEach((b) => b.addEventListener("click", () => $("#new-user-modal").close()));
    $("#btn-sync-payments")?.addEventListener("click", () => loadPayments({ sync: true }));
    $$("[data-close-modal]").forEach((b) => b.addEventListener("click", () => $("#user-modal").close()));

    document.addEventListener("click", (e) => {
      const open = e.target.closest("[data-open]");
      if (open) {
        e.preventDefault();
        openDetail(open.dataset.open);
        return;
      }
      const del = e.target.closest("[data-del]");
      if (del) {
        e.preventDefault();
        deleteUser(del.dataset.del).catch((err) => alert(err.message));
        return;
      }
      const act = e.target.closest("[data-act]");
      if (act) {
        e.preventDefault();
        setStatus(act.dataset.id, act.dataset.act).catch((err) => alert(err.message));
        return;
      }
      const check = e.target.closest("[data-check]");
      if (check) {
        const id = check.dataset.check;
        if (check.checked) state.selected.add(id); else state.selected.delete(id);
      }
    });
  }

  wire();
  bootSession();
})();
