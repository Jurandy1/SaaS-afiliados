(() => {
  "use strict";

  const TOKEN_KEY = "metricly_access_token";
  const REFRESH_KEY = "metricly_refresh_token";
  const EXPIRES_KEY = "metricly_expires_at";
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  const state = {
    tab: "overview", loaded: false, loading: false,
    competence: "", summary: null, summaryCache: new Map(), base: null,
    file: null, encoded: null, preview: null, mapping: null,
    cert: null, savedCert: null, env: "restricted",
    emit: { page: 1, size: 50, competence: "", country: "", status: "", search: "", sort: "shop", data: null, selected: new Set(), all: false },
    notes: { page: 1, size: 50, competence: "", country: "", status: "", search: "", from: "", to: "", group: "", sort: "number", data: null, selected: new Set(), summary: null },
  };

  const money = (cents) => (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const plain = (cents) => (Number(cents || 0) / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const int = (value) => Number(value || 0).toLocaleString("pt-BR");
  const pct = (part, total) => (total ? `${((part / total) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%` : "0%");
  const MONTHS = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
  const monthLabel = (competence) => { const [y, m] = String(competence || "").split("-"); return m ? `${MONTHS[Number(m) - 1]}/${y}` : "—"; };
  const monthShort = (competence) => { const [y, m] = String(competence || "").split("-"); return m ? `${MONTHS[Number(m) - 1].slice(0, 3).toLowerCase()}/${y.slice(2)}` : ""; };
  const dateTime = (value) => (value ? new Date(value).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
  const dateOnly = (value) => (value ? new Date(value).toLocaleDateString("pt-BR") : "—");

  const statusLabels = { pending: "Com pendência", ready: "Pronta", approved: "Aguardando emissão", submitting: "Enviando", homologating: "Enviando (teste)", authorized: "Autorizada", homologated: "Homologada (teste)", rejected: "Rejeitada", uncertain: "Em conciliação", cancelled: "Cancelada" };
  const statusTone = { pending: "amber", ready: "green", approved: "blue", submitting: "blue", homologating: "blue", authorized: "green", homologated: "violet", rejected: "red", uncertain: "red", cancelled: "slate" };
  const mappingLabels = { name: "Nome / razão social", document: "CPF/CNPJ", value: "Valor da comissão", competence: "Competência", email: "E-mail", country: "País", originalAddress: "Endereço completo", zip: "CEP", street: "Logradouro", number: "Número", district: "Bairro", city: "Cidade", state: "UF", municipalityCode: "Código IBGE do município", shopId: "ID da loja" };
  const countryNames = { BR: "Brasil", CN: "China", KR: "Coreia do Sul", HK: "Hong Kong", TW: "Taiwan", SG: "Singapura", MY: "Malásia", US: "Estados Unidos", JP: "Japão", VN: "Vietnã", TH: "Tailândia", ID: "Indonésia", PH: "Filipinas" };
  const eventLabels = {
    import_created: ["fa-file-import", "blue", "Relatório importado"],
    profile_saved: ["fa-gear", "slate", "Configuração fiscal salva"],
    batch_approved: ["fa-circle-check", "green", "Notas aprovadas para emissão"],
    draft_approved: ["fa-circle-check", "green", "Nota aprovada para emissão"],
    draft_updated: ["fa-pen", "slate", "Dados de uma loja corrigidos"],
    emission_started: ["fa-paper-plane", "blue", "Transmissão iniciada"],
    emission_authorized: ["fa-square-check", "green", "NFS-e autorizada"],
    emission_uncertain: ["fa-triangle-exclamation", "amber", "Transmissão sem confirmação"],
    emission_precheck_inconclusive: ["fa-triangle-exclamation", "amber", "Conferência prévia inconclusiva"],
    emission_precheck_exists: ["fa-triangle-exclamation", "amber", "Número de DPS já existente"],
    emission_precheck_failed: ["fa-circle-xmark", "red", "Receita recusou a consulta prévia"],
    im_removed_from_dps: ["fa-id-card", "slate", "Inscrição municipal retirada da nota (exigência do cadastro nacional) e nota reenviada"],
    reconciled_not_sent: ["fa-rotate", "slate", "Nota conciliada: não chegou a ser enviada"],
    reconciled_authorized: ["fa-rotate", "green", "Nota conciliada como autorizada"],
    reconciled_not_found: ["fa-rotate", "slate", "Nota conciliada: DPS não gerada"],
    reconcile_inconclusive: ["fa-rotate", "amber", "Conciliação inconclusiva"],
    cancel_requested: ["fa-ban", "amber", "Cancelamento solicitado"],
    cancelled: ["fa-ban", "red", "NFS-e cancelada"],
    cancel_rejected: ["fa-ban", "red", "Cancelamento recusado"],
    email_sent: ["fa-envelope", "green", "Nota enviada por e-mail"],
    email_failed: ["fa-envelope", "red", "Falha no envio de e-mail"],
    reopened: ["fa-arrow-rotate-left", "slate", "Nota reaberta"],
    draft_deleted: ["fa-trash-can", "red", "Nota excluída"],
    batch_deleted: ["fa-trash-can", "red", "Notas excluídas em massa"],
    municipality_checked: ["fa-building-columns", "blue", "Município consultado"],
    package_exported: ["fa-layer-group", "violet", "Pacote para contabilidade gerado"],
  };

  const DELETABLE_STATUSES = ["pending", "ready", "approved", "rejected", "uncertain", "cancelled", "homologated"];
  const canDeleteDraft = (draft) => DELETABLE_STATUSES.includes(draft?.status);

  // ---------- rede ----------
  async function renewSession() {
    const refresh = localStorage.getItem(REFRESH_KEY);
    if (!refresh) return false;
    try {
      const res = await fetch("/api/auth/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: refresh }) });
      const json = await res.json();
      if (!res.ok || !json.access_token) return false;
      localStorage.setItem(TOKEN_KEY, json.access_token);
      if (json.refresh_token) localStorage.setItem(REFRESH_KEY, json.refresh_token);
      if (json.expires_at) localStorage.setItem(EXPIRES_KEY, String(json.expires_at));
      return true;
    } catch (_) { return false; }
  }

  async function rawFetch(path, options = {}, retry = true) {
    const token = localStorage.getItem(TOKEN_KEY);
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(path, { ...options, headers });
    if (res.status === 401 && retry && await renewSession()) return rawFetch(path, options, false);
    return res;
  }

  async function api(path, options = {}) {
    const res = await rawFetch(path, options);
    let json = {};
    try { json = await res.json(); } catch (_) { /* vazio */ }
    if (!res.ok || json.success === false) {
      const err = new Error(json.error || `Erro HTTP ${res.status}`);
      err.code = json.code || "REQUEST_ERROR";
      throw err;
    }
    return json;
  }

  // Downloads autenticados (XML, PDF, CSV, ZIP) sem expor o token na URL.
  async function download(path, filename, options = {}) {
    const res = await rawFetch(path, options);
    if (!res.ok) {
      let message = "Não foi possível baixar o arquivo.";
      try { message = (await res.json()).error || message; } catch (_) { /* binário */ }
      throw new Error(message);
    }
    const url = URL.createObjectURL(await res.blob());
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function setStatus(element, message, type = "") {
    if (!element) return;
    element.textContent = message || "";
    element.classList.toggle("is-error", type === "error");
    element.classList.toggle("is-ok", type === "ok");
  }

  function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = String(value ?? "");
    return div.innerHTML;
  }

  const setText = (key, value) => $$(`[data-fx="${key}"]`).forEach((node) => { node.textContent = value; });

  // ---------- visuais ----------
  function flag(code) {
    const c = String(code || "BR").toUpperCase();
    if (c === "BR") return '<svg class="fx-flag" viewBox="0 0 28 20" aria-hidden="true"><rect width="28" height="20" rx="2" fill="#229e45"/><path d="M14 3 25 10 14 17 3 10z" fill="#f8d12f"/><circle cx="14" cy="10" r="4.2" fill="#2b49a3"/><path d="M10 9.4c2.6-.6 5.6-.2 8 1" stroke="#fff" stroke-width=".8" fill="none"/></svg>';
    if (c === "CN") return '<svg class="fx-flag" viewBox="0 0 28 20" aria-hidden="true"><rect width="28" height="20" rx="2" fill="#de2910"/><path d="m6 3.2 1.1 3.3h3.4L7.8 8.6l1 3.3L6 9.9 3.2 11.9l1-3.3-2.7-2.1h3.4z" fill="#ffde00"/><circle cx="12" cy="3.5" r=".9" fill="#ffde00"/><circle cx="13.6" cy="6" r=".9" fill="#ffde00"/><circle cx="13.6" cy="9" r=".9" fill="#ffde00"/><circle cx="12" cy="11.4" r=".9" fill="#ffde00"/></svg>';
    if (c === "KR") return '<svg class="fx-flag" viewBox="0 0 28 20" aria-hidden="true"><rect width="28" height="20" rx="2" fill="#fff" stroke="#e2e8f0" stroke-width=".6"/><path d="M9.5 10a4.5 4.5 0 0 1 9 0z" fill="#cd2e3a"/><path d="M9.5 10a4.5 4.5 0 0 0 9 0z" fill="#0047a0"/><g stroke="#111" stroke-width="1"><path d="M4 4.5l2.5-2M5 5.6l2.5-2M21.5 16.5l2.5-2M20.5 15.4l2.5-2M4 15.5l2.5 2M21.5 3.5l2.5 2"/></g></svg>';
    return `<span class="fx-flag fx-flag-code">${escapeHtml(c)}</span>`;
  }
  const countryName = (code) => countryNames[String(code || "BR").toUpperCase()] || String(code || "—").toUpperCase();
  const isForeign = (recipient) => String(recipient?.country || "BR").toUpperCase() !== "BR";

  function formatDoc(doc, foreign) {
    const digits = String(doc || "").replace(/\D/g, "");
    if (foreign) return doc ? `NIF ${doc}` : "NIF pendente";
    if (digits.length === 14) return digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
    if (digits.length === 11) return digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
    return doc || "Documento pendente";
  }
  function maskDoc(doc, foreign) {
    const digits = String(doc || "").replace(/\D/g, "");
    if (foreign) return doc ? `NIF ${String(doc).slice(0, 4)}•••${String(doc).slice(-2)}` : "NIF pendente";
    if (digits.length === 14) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.***/****-${digits.slice(12)}`;
    if (digits.length === 11) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
    return doc || "—";
  }

  function badge(tone, text, title = "") {
    return `<span class="fx-badge ${tone}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(text)}</span>`;
  }

  function pagesHtml(page, pages) {
    if (pages <= 1) return "";
    const list = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
    const sorted = [...list].sort((a, b) => a - b);
    let html = `<button type="button" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="Anterior"><i class="fa-solid fa-chevron-left"></i></button>`;
    let last = 0;
    for (const n of sorted) {
      if (n - last > 1) html += '<span class="fx-gap">…</span>';
      html += `<button type="button" data-page="${n}" class="${n === page ? "is-active" : ""}">${n}</button>`;
      last = n;
    }
    return `${html}<button type="button" data-page="${page + 1}" ${page >= pages ? "disabled" : ""} aria-label="Próxima"><i class="fa-solid fa-chevron-right"></i></button>`;
  }

  // ---------- abas ----------
  function setTab(tab) {
    state.tab = tab;
    $$("[data-fiscal-tab]").forEach((button) => button.classList.toggle("is-active", button.dataset.fiscalTab === tab));
    $$("[data-fiscal-panel]").forEach((panel) => panel.classList.toggle("hidden", panel.dataset.fiscalPanel !== tab));
    $$("[data-fx-show]").forEach((node) => node.classList.toggle("hidden", !node.dataset.fxShow.split(" ").includes(tab)));
    closeMenu();
    if (tab === "notes" && !state.notes.data) loadNotes();
    if (tab === "settings") fillUfOptions().catch(() => {});
    document.dispatchEvent(new CustomEvent("fiscal:tab", { detail: tab }));
  }

  function go(target) {
    if (target === "pending" || target === "ready") {
      state.emit.status = target; $("#fx-emit-status").value = target; state.emit.page = 1;
      setTab("emit"); loadEmit();
    } else if (target === "issued") {
      state.notes.group = "issued"; state.notes.status = ""; $("#fiscal-filter-status").value = ""; state.notes.page = 1;
      setTab("notes"); loadNotes();
    } else if (target === "import") {
      setTab("emit"); $("#fx-import-card")?.scrollIntoView({ behavior: "smooth", block: "center" }); $("#fiscal-file")?.click();
    } else setTab(target);
  }

  // ---------- carregamento ----------
  async function loadSummary(competence = state.competence) {
    const data = await api(`/api/fiscal/summary${competence ? `?competence=${encodeURIComponent(competence)}` : ""}`);
    state.summaryCache.set(data.competence, data);
    return data;
  }

  function competenceOptions(select, list, selected, allLabel) {
    if (!select) return;
    select.innerHTML = `${allLabel ? `<option value="">${allLabel}</option>` : ""}${list.map((c) => `<option value="${c}" ${c === selected ? "selected" : ""}>${monthLabel(c)}</option>`).join("")}` || '<option value="">Sem relatório</option>';
    if (!list.length && !allLabel) select.innerHTML = '<option value="">Sem relatório</option>';
  }

  async function load(force = false) {
    if (state.loading || (state.loaded && !force)) return;
    state.loading = true;
    try {
      state.summaryCache.clear();
      const summary = await loadSummary(state.competence);
      state.summary = summary;
      const first = !state.loaded;
      if (first) loadSavedCertificate();
      state.competence = summary.competence;
      if (first) { state.emit.competence = summary.competence; state.notes.competence = summary.competence; }
      competenceOptions($("#fx-competence"), summary.competences, state.competence);
      competenceOptions($("#fx-emit-competence"), summary.competences, state.emit.competence, "Todas");
      competenceOptions($("#fx-notes-competence"), summary.competences, state.notes.competence, "Todas");
      await Promise.all([loadEmit(true), state.notes.data || state.tab === "notes" ? loadNotes(true) : null]);
      state.loaded = true;
      renderOverview();
      renderReports();
    } catch (err) {
      setStatus($("#fiscal-notes-status"), err.message, "error");
    } finally { state.loading = false; }
  }

  async function changeCompetence(value) {
    state.competence = value;
    try {
      state.summary = state.summaryCache.get(value) || await loadSummary(value);
      renderOverview(); renderReports();
    } catch (err) { setStatus($("#fx-reports-status"), err.message, "error"); }
  }

  function stateParams(filters, extra = {}) {
    const params = new URLSearchParams({ page: String(filters.page), pageSize: String(filters.size) });
    for (const key of ["status", "competence", "search", "country", "sort", "from", "to", "group"]) if (filters[key]) params.set(key, filters[key]);
    for (const [key, value] of Object.entries(extra)) params.set(key, value);
    return params;
  }

  function emitParams() {
    const f = state.emit;
    return stateParams({ ...f, group: f.status ? "" : "open" });
  }

  async function loadEmit(silent = false) {
    try {
      const data = await api(`/api/fiscal/state?${emitParams()}`);
      state.emit.data = data;
      state.base = data;
      renderProfile();
      renderEmit();
    } catch (err) { if (!silent) setStatus($("#fiscal-notes-status"), err.message, "error"); else throw err; }
  }

  async function loadNotes() {
    try {
      const f = state.notes;
      const [data, summary] = await Promise.all([
        api(`/api/fiscal/state?${stateParams(f)}`),
        f.competence ? (state.summaryCache.get(f.competence) || loadSummary(f.competence)) : Promise.resolve(null),
      ]);
      state.notes.data = data;
      state.notes.summary = summary;
      if (!state.base) { state.base = data; renderProfile(); }
      renderNotes();
    } catch (err) { setStatus($("#fx-notes-status"), err.message, "error"); }
  }

  // ---------- visão geral ----------
  function renderOverview() {
    const s = state.summary;
    if (!s) return;
    const t = s.totals;
    setText("ov-total", money(t.cents));
    setText("ov-stores", int(t.records));
    setText("ov-national", money(t.nationalCents));
    setText("ov-national-sub", `${int(t.nationalStores)} loja${t.nationalStores === 1 ? "" : "s"} (Brasil)`);
    setText("ov-foreign", money(t.foreignCents));
    setText("ov-foreign-sub", `${int(t.foreignStores)} loja${t.foreignStores === 1 ? "" : "s"} (exterior)`);
    const rows = s.countries.map((c) => `<tr><td><span class="fx-country">${flag(c.country)}${escapeHtml(countryName(c.country))}</span></td><td class="num">${int(c.stores)}</td><td class="num">${plain(c.cents)}</td></tr>`).join("");
    $("#fx-ov-countries").innerHTML = rows
      ? `${rows}<tr class="fx-total"><td>Total</td><td class="num">${int(t.records)}</td><td class="num">${plain(t.cents)}</td></tr>`
      : '<tr><td colspan="3" class="fx-muted">Nenhum relatório importado.</td></tr>';
    setText("fl-imported", int(t.records));
    setText("fl-pending", int(t.pending));
    setText("fl-ready", int(t.ready));
    setText("fl-issued", int(t.issued));
    $("#fx-ov-note").textContent = !t.records
      ? "Importe o relatório da Shopee para começar."
      : (t.pending
        ? `Há ${int(t.pending)} registro${t.pending === 1 ? "" : "s"} com pendência. Corrija antes de emitir as notas fiscais.`
        : (t.ready ? `${int(t.ready)} nota${t.ready === 1 ? " pronta" : "s prontas"} para emitir em ${monthLabel(s.competence)}.` : `Competência ${monthLabel(s.competence)} sem pendências.`));
    const events = s.events || [];
    $("#fx-activity").innerHTML = events.length ? events.map((event) => {
      const [icon, tone, label] = eventLabels[event.action] || ["fa-circle-info", "slate", event.action];
      const d = event.details || {};
      const extra = d.filename ? ` · ${d.filename}` : (d.approved != null ? ` · ${d.approved} nota(s)` : (d.competence ? ` · ${monthLabel(d.competence)}` : ""));
      return `<li><span class="fx-ico sm ${tone}"><i class="fa-solid ${icon}"></i></span><div><strong>${escapeHtml(label)}${escapeHtml(extra)}</strong><small>${dateTime(event.createdAt)}</small></div></li>`;
    }).join("") : '<li class="fx-muted">Nenhuma atividade ainda.</li>';
  }

  // ---------- emitir ----------
  function validationBadge(draft) {
    const issues = [...(draft.issues || []), ...(draft.emissionIssues || []), ...(draft.errorMessage ? [draft.errorMessage] : [])];
    // Mostra quantas pendências faltam: corrigir só a primeira não libera a nota.
    if (draft.status === "pending" || issues.length && ["ready", "approved"].includes(draft.status)) return badge("amber", `Pendência: ${issues[0] || "dados incompletos"}${issues.length > 1 ? ` (+${issues.length - 1})` : ""}`, issues.join(" · "));
    if (draft.status === "rejected") return badge("red", `Rejeitada${draft.errorMessage ? `: ${draft.errorMessage}` : ""}`, draft.errorMessage || "");
    if (["uncertain", "submitting", "homologating"].includes(draft.status)) return badge("red", "Em conciliação");
    if (draft.status === "approved") return badge("blue", "Aguardando emissão");
    if (isForeign(draft.recipient)) return badge("blue", "Estrangeiro", "Pronto para emitir · tomador do exterior");
    return badge("green", "Pronto para emitir");
  }

  function shopCell(draft) {
    const r = draft.recipient || {};
    const title = r.shopName || r.name || "Loja sem nome";
    const shopId = draft.recipientShopId || r.shopId || "";
    return `<div class="fx-shop"><strong>${escapeHtml(title)}</strong><span>${shopId ? `ID ${escapeHtml(shopId)}` : escapeHtml(r.shopName && r.name !== r.shopName ? r.name : "")}</span></div>`;
  }

  function actionButtons(draft) {
    const edit = ["pending", "ready", "approved", "rejected"].includes(draft.status);
    return `<div class="fx-row-act"><button type="button" data-fx-act="view" data-id="${draft.id}" title="Visualizar"><i class="fa-regular fa-eye"></i></button>${edit ? `<button type="button" data-fiscal-action="edit" data-id="${draft.id}" title="Corrigir"><i class="fa-solid fa-pen"></i></button>` : ""}<button type="button" data-fx-act="menu" data-id="${draft.id}" title="Mais ações"><i class="fa-solid fa-ellipsis"></i></button></div>`;
  }

  function renderEmitKpis() {
    const s = state.emit.competence ? (state.summaryCache.get(state.emit.competence) || state.summary) : state.summary;
    if (!s) return;
    const t = s.totals;
    const cards = [
      `<article class="fx-kpi"><span class="fx-ico orange"><i class="fa-solid fa-store"></i></span><div><small>Lojas no relatório</small><strong>${int(t.records)}</strong><em>${escapeHtml(monthLabel(s.competence))}</em></div></article>`,
      `<article class="fx-kpi"><span class="fx-ico orange"><i class="fa-solid fa-coins"></i></span><div><small>Comissões totais</small><strong>${money(t.cents)}</strong><em>Total do período</em></div></article>`,
      ...s.countries.slice(0, 3).map((c) => `<article class="fx-kpi"><span class="fx-flag-tile">${flag(c.country)}</span><div><small>${escapeHtml(countryName(c.country))}</small><strong>${int(c.stores)} loja${c.stores === 1 ? "" : "s"}</strong><em>${money(c.cents)}</em></div></article>`),
    ];
    $("#fx-emit-kpis").innerHTML = cards.join("");
  }

  function renderSteps() {
    const s = state.summary?.totals;
    let active = 1;
    if (s?.records) active = s.pending ? 2 : (s.ready ? (state.emit.selected.size || state.emit.all ? 4 : 3) : 4);
    $$("#fx-steps li").forEach((li) => {
      const n = Number(li.dataset.step);
      li.classList.toggle("is-done", n < active || (n === 4 && s?.records && !s.ready && !s.pending));
      li.classList.toggle("is-active", n === active);
    });
  }

  function renderLastImport() {
    const last = state.summary?.lastImport;
    const host = $("#fx-last-import");
    if (!host) return;
    host.innerHTML = last ? `
      <div class="fx-last-row"><span class="fx-file-ico"><i class="fa-solid fa-file-csv"></i></span><div><strong>${escapeHtml(last.filename || "relatório.csv")}</strong><small>Importado em ${dateTime(last.createdAt)}</small></div><span class="fx-badge green"><i class="fa-solid fa-check"></i> Importado</span></div>
      <dl class="fx-last-grid"><div><dt>Competência</dt><dd>${escapeHtml(monthLabel(last.competence))}</dd></div><div><dt>Linhas lidas</dt><dd>${int(last.rows)}</dd></div><div><dt>Notas criadas</dt><dd>${int(last.drafts)}</dd></div><div><dt>Comissões</dt><dd>${money(last.totalCents)}</dd></div></dl>
      <button type="button" class="fx-btn sm" id="fx-swap-file"><i class="fa-solid fa-arrow-right-arrow-left"></i> Trocar arquivo</button>`
      : '<div class="fx-last-empty"><i class="fa-regular fa-file-lines"></i><strong>Nenhum relatório importado</strong><span>Baixe o relatório mensal de comissões no painel de afiliados da Shopee e envie aqui.</span></div>';
  }

  function emitSelectionCount() {
    return state.emit.all ? Number(state.emit.data?.pagination?.total || 0) : state.emit.selected.size;
  }

  function renderEmitSelection() {
    const count = emitSelectionCount();
    $("#fx-emit-selected").textContent = `${int(count)} selecionada${count === 1 ? "" : "s"}`;
    const total = Number(state.emit.data?.pagination?.total || 0);
    $("#fx-emit-mark-all").innerHTML = `<i class="fa-regular fa-square-check"></i> Marcar todas (${int(total)})`;
    const drafts = state.emit.data?.drafts || [];
    const pageAll = drafts.length > 0 && drafts.every((d) => state.emit.all || state.emit.selected.has(d.id));
    $("#fx-emit-all").checked = pageAll;
    $("#fx-emit-all-foot").checked = state.emit.all || (count > 0 && count === total);
    const button = $("#fx-emit-selected-btn");
    button.innerHTML = `<i class="fa-regular fa-paper-plane"></i> Emitir selecionadas (${int(count)})`;
    button.disabled = !count || !$("#fx-confirm-check").checked;
    const deletable = state.emit.all
      ? drafts.some(canDeleteDraft)
      : drafts.some((d) => state.emit.selected.has(d.id) && canDeleteDraft(d));
    const delBtn = $("#fx-emit-delete");
    if (delBtn) delBtn.disabled = !count || !deletable;
    renderSteps();
  }

  function renderEmit() {
    const data = state.emit.data;
    if (!data) return;
    const drafts = data.drafts || [];
    const p = data.pagination;
    $("#fx-emit-body").innerHTML = drafts.map((draft) => {
      const r = draft.recipient || {};
      const checked = state.emit.all || state.emit.selected.has(draft.id);
      return `<tr class="${checked ? "is-selected" : ""}">
        <td class="chk"><input type="checkbox" data-fx-pick="emit" value="${draft.id}" ${checked ? "checked" : ""} aria-label="Selecionar" /></td>
        <td>${shopCell(draft)}</td>
        <td><span class="fx-country">${flag(r.country)}${escapeHtml(countryName(r.country))}</span></td>
        <td class="num"><strong>${plain(draft.amountCents)}</strong></td>
        <td class="fx-doc">${escapeHtml(formatDoc(r.document, isForeign(r)))}</td>
        <td>${validationBadge(draft)}</td>
        <td class="act">${actionButtons(draft)}</td>
      </tr>`;
    }).join("");
    $("#fx-emit-empty").classList.toggle("hidden", drafts.length > 0);
    const from = p.total ? (p.page - 1) * p.pageSize + 1 : 0;
    $("#fx-emit-range").textContent = `Exibindo ${int(from)}–${int(Math.min(p.page * p.pageSize, p.total))} de ${int(p.total)} loja${p.total === 1 ? "" : "s"}`;
    $("#fx-emit-pages").innerHTML = pagesHtml(p.page, p.pages);
    renderEmitKpis();
    renderLastImport();
    renderEnv();
    renderEmitSelection();
    renderBulkFixPanel();
  }

  function isDemoOpsAccount() {
    try {
      const user = JSON.parse(localStorage.getItem("metricly_user") || "{}");
      const email = String(user.email || "").trim().toLowerCase();
      const role = String(user.role || user.profile?.role || "").toLowerCase();
      if (role === "admin" || role === "demo") return true;
      if (email === "teste@gmail.com") return true;
      return false;
    } catch {
      return false;
    }
  }

  function renderEnv() {
    const base = state.base || {};
    const ops = isDemoOpsAccount();
    const toggle = $("#fx-env-toggle");
    if (!toggle) return;
    toggle.disabled = !base.productionEnabled;
    if (!base.productionEnabled && state.env === "production") state.env = "restricted";
    toggle.checked = state.env === "production";
    const prod = state.env === "production";
    $("#fx-env").classList.toggle("is-prod", prod);
    $("#fx-env-title").textContent = prod ? "Produção" : "Ambiente de testes";
    let sub = "Produção restrita da Receita";
    if (prod) sub = "Emissão real na Receita";
    else if (ops && !base.restrictedEnabled) sub = "Teste desligado no servidor (FISCAL_RESTRICTED_ENABLED)";
    else if (ops && !base.productionEnabled) sub = "Teste ativo · produção real bloqueada no servidor";
    else if (!base.productionEnabled) sub = "Ambiente de testes";
    $("#fx-env-sub").textContent = sub;
    $("#fx-env").title = ops
      ? [
        base.restrictedEnabled ? "" : "Ligue FISCAL_RESTRICTED_ENABLED=1 no Railway para homologar.",
        base.productionEnabled ? "" : "FISCAL_PRODUCTION_ENABLED=0: emissão real bloqueada até você liberar.",
      ].filter(Boolean).join(" ")
      : "";
    $("#fx-confirm").classList.toggle("is-prod", prod);
    $("#fx-confirm-title").textContent = prod ? "A transmissão em produção exige confirmação explícita" : "Transmissão de teste na produção restrita";
    $("#fx-confirm-text").textContent = prod
      ? "Antes de emitir, confira os dados. As notas têm validade jurídica. Depois baixe XML/PDF/ZIP no painel."
      : "Notas de teste sem validade jurídica. Use para conferir o processo. Você baixa os arquivos no painel.";
    $$('input[name="fxApiEnv"]').forEach((radio) => { radio.checked = radio.value === state.env; radio.disabled = radio.value === "production" && !base.productionEnabled; });
    renderReadiness();
    renderBulkFixPanel();
  }

  function renderReadiness() {
    const box = $("#fx-readiness");
    if (!box) return;
    const base = state.base || {};
    const profile = base.profile || {};
    const ops = isDemoOpsAccount();
    const items = [];
    const ok = (label) => items.push({ ok: true, label });
    const bad = (label) => items.push({ ok: false, label });
    if (ops) {
      if (base.restrictedEnabled) ok("Homologação liberada no servidor");
      else bad("Homologação desligada (FISCAL_RESTRICTED_ENABLED)");
    }
    if ((base.profileIssues || []).length === 0 && profile.cnpj) ok("Cadastro do afiliado completo");
    else bad(`Cadastro incompleto${(base.profileIssues || [])[0] ? `: ${base.profileIssues[0]}` : ""}`);
    if (base.certificate?.hasCertificate) ok("Certificado A1 salvo");
    else bad("Envie o certificado A1 em Configurações");
    if (state.env === "production") {
      (base.productionIssues || []).forEach((issue) => bad(issue));
      if (!(base.productionIssues || []).length) ok("Pronto para emissão real");
      if (ops && !base.productionEnabled) bad("Produção real bloqueada no servidor (FISCAL_PRODUCTION_ENABLED)");
      else if (!ops && !base.productionEnabled) bad("Emissão real ainda não liberada");
    }
    box.hidden = false;
    box.innerHTML = `<strong>Checklist antes de emitir</strong><ul>${items.map((item) =>
      `<li class="${item.ok ? "ok" : "bad"}"><i class="fa-solid ${item.ok ? "fa-circle-check" : "fa-circle-exclamation"}"></i>${escapeHtml(item.label)}</li>`
    ).join("")}</ul>`;
  }

  function renderBulkFixPanel() {
    const panel = $("#fx-bulk-fix");
    if (!panel) return;
    const status = state.emit?.filters?.status || $("#fx-emit-status")?.value || "";
    const show = status === "pending" || [...(state.emit?.selected || [])].length > 0;
    panel.classList.toggle("hidden", !show && status !== "pending");
  }

  async function fixSelected({ lookupCnpj = false } = {}) {
    const status = $("#fx-fix-status");
    try {
      const ids = state.emit.all ? await allEmitIds() : [...state.emit.selected];
      if (!ids.length) throw new Error("Selecione as notas com pendência.");
      const recipient = {};
      const country = $("#fx-fix-country")?.value || "";
      const stateUf = String($("#fx-fix-state")?.value || "").trim().toUpperCase();
      const zip = String($("#fx-fix-zip")?.value || "").replace(/\D/g, "");
      const city = String($("#fx-fix-city")?.value || "").trim();
      const district = String($("#fx-fix-district")?.value || "").trim();
      const street = String($("#fx-fix-street")?.value || "").trim();
      const number = String($("#fx-fix-number")?.value || "").trim();
      const ibge = String($("#fx-fix-ibge")?.value || "").replace(/\D/g, "");
      if (country) recipient.country = country;
      if (stateUf) recipient.state = stateUf;
      if (zip) recipient.zip = zip;
      if (city) recipient.city = city;
      if (district) recipient.district = district;
      if (street) recipient.street = street;
      if (number) recipient.number = number;
      if (ibge) recipient.municipalityCode = ibge;
      if (!lookupCnpj && !Object.keys(recipient).length) throw new Error("Preencha ao menos um campo ou use a busca por CNPJ.");
      setStatus(status, lookupCnpj ? "Buscando CNPJ e corrigindo lote…" : "Aplicando correção em massa…");
      const result = await api("/api/fiscal/drafts/fix-batch", {
        method: "POST",
        body: JSON.stringify({ ids, recipient, lookupCnpj }),
      });
      state.emit.selected.clear();
      state.emit.all = false;
      setStatus(status, `${result.ready || 0} prontas, ${result.pending || 0} ainda com pendência, ${result.processed || 0} processadas.`, result.ready ? "ok" : "error");
      await load(true);
    } catch (err) {
      setStatus(status, err.message, "error");
    }
  }

  async function allEmitIds() {
    const ids = [];
    let page = 1;
    for (;;) {
      const params = emitParams(); params.set("page", String(page)); params.set("pageSize", "500");
      const data = await api(`/api/fiscal/state?${params}`);
      ids.push(...(data.drafts || []).map((d) => d.id));
      if (page >= data.pagination.pages) break;
      page += 1;
    }
    return ids;
  }

  async function emitSelected() {
    const status = $("#fiscal-notes-status");
    const button = $("#fx-emit-selected-btn");
    try {
      const env = state.env;
      const base = state.base || {};
      if (env === "production" && !base.productionEnabled) throw new Error("A emissão em produção está bloqueada no servidor.");
      if (env === "restricted" && !base.restrictedEnabled) throw new Error("A produção restrita (teste) está desligada no servidor (FISCAL_RESTRICTED_ENABLED).");
      if (!$("#fx-confirm-check").checked) throw new Error("Marque a confirmação antes de emitir.");
      const certificate = await certificatePayload();
      button.disabled = true;
      setStatus(status, "Separando as notas selecionadas…");
      const ids = state.emit.all ? await allEmitIds() : [...state.emit.selected];
      if (!ids.length) throw new Error("Nenhuma nota selecionada.");
      if (env === "production" && !window.confirm(`Transmitir ${ids.length} NFS-e reais para a Receita? Notas autorizadas só podem ser desfeitas por cancelamento.`)) { renderEmitSelection(); return setStatus(status, ""); }
      const skipped = [];
      for (let i = 0; i < ids.length; i += 1000) {
        const result = await api("/api/fiscal/drafts/approve-batch", { method: "POST", body: JSON.stringify({ ids: ids.slice(i, i + 1000) }) });
        skipped.push(...(result.skipped || []));
      }
      const skippedIds = new Set(skipped.map((s) => s.id));
      const toSend = ids.filter((id) => !skippedIds.has(id));
      const confirmation = env === "production" ? "EMITIR" : "HOMOLOGAR";
      let ok = 0; const failed = [];
      for (let i = 0; i < toSend.length; i += 20) {
        setStatus(status, `Transmitindo ${Math.min(i + 20, toSend.length)} de ${toSend.length}…`);
        const result = await api("/api/fiscal/drafts/emit-batch", { method: "POST", body: JSON.stringify({ environment: env, confirmation, limit: 20, ids: toSend.slice(i, i + 20), certificate }) });
        ok += result.results.filter((item) => ["authorized", "homologated"].includes(item.status)).length;
        const errors = result.results.filter((item) => item.status === "error");
        failed.push(...errors);
        if (errors.some((e) => ["FISCAL_UNCERTAIN", "DPS_PRECHECK_INCONCLUSIVE", "DPS_PRECHECK_FAILED", "DPS_NUMBER_CONFLICT"].includes(e.code))) break;
      }
      state.emit.selected.clear(); state.emit.all = false; $("#fx-confirm-check").checked = false;
      const packHint = ok ? " Baixe XML/PDF/ZIP em Notas fiscais ou Relatórios." : "";
      setStatus(status, `${ok} nota${ok === 1 ? "" : "s"} transmitida${ok === 1 ? "" : "s"}${failed.length ? `, ${failed.length} com erro (${failed[0].error})` : ""}${skipped.length ? `. ${skipped.length} ficaram de fora: ${skipped[0].reason}` : "."}${packHint}`, failed.length || (skipped.length && !ok) ? "error" : "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
    await load(true);
  }

  // ---------- notas fiscais ----------
  function renderNotes() {
    const data = state.notes.data;
    if (!data) return;
    const drafts = data.drafts || [];
    const p = data.pagination;
    const s = state.notes.summary?.totals;
    const counts = data.counts || {};
    const allCount = s ? s.records : Object.values(counts).reduce((a, b) => a + b, 0);
    setText("nt-all", int(allCount));
    setText("nt-issued", int(s ? s.issued : Number(counts.authorized || 0) + Number(counts.homologated || 0)));
    setText("nt-issued-sub", s ? money(s.issuedCents) : "Autorizadas");
    setText("nt-open", int(s ? s.open : Number(counts.pending || 0) + Number(counts.ready || 0) + Number(counts.approved || 0)));
    setText("nt-open-sub", s ? money(s.openCents) : "A emitir");
    setText("nt-error", int(s ? s.errors : Number(counts.rejected || 0) + Number(counts.uncertain || 0)));
    setText("nt-error-sub", s ? money(s.errorCents) : "Rejeitadas ou em conciliação");
    $$("[data-fx-group]").forEach((card) => card.classList.toggle("is-active", card.dataset.fxGroup === state.notes.group));
    $("#fiscal-notes-body").innerHTML = drafts.map((draft) => {
      const r = draft.recipient || {};
      const foreign = isForeign(r);
      const issued = ["authorized", "homologated", "cancelled"].includes(draft.status);
      const checked = state.notes.selected.has(draft.id);
      const number = draft.dpsNumber ? `NFS-e ${String(draft.dpsNumber).padStart(6, "0")}` : "—";
      return `<tr class="${checked ? "is-selected" : ""}">
        <td class="chk"><input type="checkbox" data-fx-pick="notes" value="${draft.id}" ${checked ? "checked" : ""} aria-label="Selecionar" /></td>
        <td><strong class="fx-number">${escapeHtml(number)}</strong>${draft.environment === "restricted" && issued ? '<small class="fx-sub-label">teste</small>' : ""}</td>
        <td>${escapeHtml(monthShort(draft.competence) || "—")}</td>
        <td><div class="fx-shop"><strong>${escapeHtml(r.name || r.shopName || "Loja sem nome")}</strong><span>${flag(r.country)} ${escapeHtml(maskDoc(r.document, foreign))}</span></div></td>
        <td class="num"><strong>${plain(draft.amountCents)}</strong></td>
        <td>${badge(statusTone[draft.status] || "slate", statusLabels[draft.status] || draft.status, [...(draft.issues || []), draft.errorMessage].filter(Boolean).join(" · "))}</td>
        <td>${draft.authorizedAt ? `${dateOnly(draft.authorizedAt)}<small class="fx-sub-label">${new Date(draft.authorizedAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</small>` : "—"}</td>
        <td><div class="fx-docs"><button type="button" class="pdf" data-fiscal-action="danfse" data-id="${draft.id}" ${issued && draft.status !== "cancelled" ? "" : "disabled"} title="DANFSe (PDF)"><i class="fa-regular fa-file-pdf"></i></button><button type="button" class="xml" data-fiscal-action="xml" data-id="${draft.id}" ${issued ? "" : "disabled"} title="XML"><i class="fa-regular fa-file-code"></i></button></div></td>
        <td class="act"><div class="fx-row-act"><button type="button" class="fx-btn sm" data-fx-act="view" data-id="${draft.id}">Visualizar</button><button type="button" data-fx-act="menu" data-id="${draft.id}" title="Mais ações"><i class="fa-solid fa-ellipsis"></i></button></div></td>
      </tr>`;
    }).join("");
    $("#fiscal-notes-empty").classList.toggle("hidden", drafts.length > 0);
    const from = p.total ? (p.page - 1) * p.pageSize + 1 : 0;
    $("#fx-notes-range").textContent = `Exibindo ${int(from)}–${int(Math.min(p.page * p.pageSize, p.total))} de ${int(p.total)} nota${p.total === 1 ? "" : "s"}`;
    $("#fx-notes-pages").innerHTML = pagesHtml(p.page, p.pages);
    renderNotesSelection();
  }

  function renderNotesSelection() {
    const count = state.notes.selected.size;
    $("#fx-notes-selected").textContent = `${int(count)} selecionada${count === 1 ? "" : "s"}`;
    const drafts = state.notes.data?.drafts || [];
    const pageAll = drafts.length > 0 && drafts.every((d) => state.notes.selected.has(d.id));
    $("#fx-notes-all").checked = pageAll;
    $("#fx-notes-all-foot").checked = pageAll;
    const selected = selectedNotes();
    $("#fx-notes-cancel").disabled = !selected.some((d) => d.status === "authorized" || d.status === "homologated");
    $("#fx-notes-download").disabled = !selected.some((d) => ["authorized", "homologated", "cancelled"].includes(d.status));
    const delBtn = $("#fx-notes-delete");
    if (delBtn) delBtn.disabled = !selected.some(canDeleteDraft);
  }

  const selectedNotes = () => (state.notes.data?.drafts || []).filter((d) => state.notes.selected.has(d.id));

  async function downloadSelected() {
    const status = $("#fx-notes-status");
    const list = selectedNotes().filter((d) => ["authorized", "homologated", "cancelled"].includes(d.status));
    try {
      for (const [i, draft] of list.entries()) {
        setStatus(status, `Baixando XML ${i + 1} de ${list.length}…`);
        await download(`/api/fiscal/drafts/${draft.id}/xml`, `NFSe-${draft.accessKey || draft.id}.xml`);
      }
      setStatus(status, `${list.length} XML baixado(s).`, "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
  }

  async function cancelSelected() {
    const status = $("#fx-notes-status");
    const list = selectedNotes().filter((d) => ["authorized", "homologated"].includes(d.status));
    if (!list.length) return;
    try {
      const reasonCode = window.prompt(`Cancelar ${list.length} nota(s). Motivo: 1 = erro na emissão, 2 = serviço não prestado, 9 = outros`);
      if (!reasonCode) return;
      const reason = window.prompt("Descreva o motivo (15 a 255 caracteres):");
      if (!reason) return;
      const confirmation = window.prompt(`O cancelamento é registrado na NFS-e e não pode ser desfeito. Digite CANCELAR para cancelar ${list.length} nota(s):`);
      if (confirmation !== "CANCELAR") return;
      const certificate = await certificatePayload();
      let done = 0;
      for (const draft of list) {
        setStatus(status, `Cancelando ${done + 1} de ${list.length}…`);
        await api(`/api/fiscal/drafts/${draft.id}/cancel`, { method: "POST", body: JSON.stringify({ reasonCode, reason, confirmation, certificate }) });
        done += 1;
      }
      state.notes.selected.clear();
      setStatus(status, `${done} cancelamento(s) registrado(s).`, "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
    await load(true);
  }

  // ---------- relatórios ----------
  function renderReports() {
    const s = state.summary;
    if (!s) return;
    const t = s.totals;
    setText("rp-total", money(t.cents));
    setText("rp-total-sub", `${int(t.records)} registro${t.records === 1 ? "" : "s"}`);
    setText("rp-issued", int(t.issued));
    setText("rp-issued-sub", `${pct(t.issued, t.records)} do total`);
    setText("rp-open", int(t.open + t.errors));
    setText("rp-open-sub", `${pct(t.open + t.errors, t.records)} do total`);
    setText("rp-value", money(t.issuedCents));
    setText("rp-value-sub", `${pct(t.issuedCents, t.cents)} das comissões`);

    // Sempre os 6 meses até a competência mais recente, com zero nos meses sem relatório.
    const byMonth = new Map((s.months || []).map((m) => [m.competence, m]));
    const latest = (s.months || []).at(-1)?.competence;
    const months = [];
    if (latest) {
      const [ly, lm] = latest.split("-").map(Number);
      for (let i = 5; i >= 0; i -= 1) {
        const d = new Date(ly, lm - 1 - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        months.push(byMonth.get(key) || { competence: key, cents: 0, issuedCents: 0 });
      }
    }
    const max = Math.max(1, ...months.map((m) => m.cents));
    $("#fx-chart").innerHTML = months.length ? `<div class="fx-chart-axis">${[1, 0.75, 0.5, 0.25, 0].map((f) => `<span>${(max * f / 100).toLocaleString("pt-BR", { notation: "compact", maximumFractionDigits: 1 })}</span>`).join("")}</div><div class="fx-chart-bars">${months.map((m) => `
      <div class="fx-chart-col${m.competence === s.competence ? " is-current" : ""}" title="${escapeHtml(monthLabel(m.competence))}: ${money(m.cents)} em comissões, ${money(m.issuedCents)} emitidos">
        <div class="fx-chart-pair"><span class="c1" style="height:${(m.cents / max) * 100}%">${m.cents ? `<b>${(m.cents / 100).toLocaleString("pt-BR", { notation: "compact", maximumFractionDigits: 1 })}</b>` : ""}</span><span class="c2" style="height:${(m.issuedCents / max) * 100}%"></span></div>
        <small>${escapeHtml(monthShort(m.competence))}</small>
      </div>`).join("")}</div>` : '<p class="fx-muted">Sem dados ainda.</p>';

    const rows = s.countries.map((c) => `<tr><td><span class="fx-country">${flag(c.country)}${escapeHtml(countryName(c.country))}</span></td><td class="num">${int(c.stores)}</td><td class="num">${plain(c.cents)}</td><td class="num">${pct(c.cents, t.cents)}</td></tr>`).join("");
    $("#fx-rp-countries").innerHTML = rows ? `${rows}<tr class="fx-total"><td>Total</td><td class="num">${int(t.records)}</td><td class="num">${plain(t.cents)}</td><td class="num">100%</td></tr>` : '<tr><td colspan="4" class="fx-muted">Sem dados.</td></tr>';

    const profileOk = !(state.base?.profileIssues || []).length;
    const checks = [
      [Boolean(s.lastImport && s.lastImport.competence === s.competence), "Relatório da Shopee importado", s.lastImport ? s.lastImport.filename : "Importe o CSV do mês"],
      [t.records > 0 && !t.pending, "Registros validados", t.pending ? `${int(t.pending)} com pendência` : "Sem pendências"],
      [t.records > 0 && !t.open, "Notas emitidas", t.open ? `${int(t.open)} a emitir` : `${int(t.issued)} emitida(s)`],
      [!t.errors, "Sem notas com erro", t.errors ? `${int(t.errors)} rejeitada(s) ou em conciliação` : "Nenhum erro"],
      [profileOk, "Configuração fiscal validada", profileOk ? "Revisada com o contador" : (state.base?.profileIssues?.[0] || "Revise as Configurações")],
    ];
    $("#fx-closing").innerHTML = checks.map(([ok, title, sub]) => `<div class="fx-check-item ${ok ? "ok" : "warn"}"><i class="fa-solid ${ok ? "fa-circle-check" : "fa-circle-exclamation"}"></i><div><strong>${escapeHtml(title)}</strong><small>${escapeHtml(sub)}</small></div></div>`).join("");

    const situations = { done: ["green", "Concluído"], partial: ["blue", "Emissão parcial"], imported: ["amber", "Aguardando emissão"], removed: ["slate", "Removido"] };
    $("#fx-rp-imports").innerHTML = (s.imports || []).length ? s.imports.map((item) => {
      const [tone, label] = situations[item.situation] || ["slate", item.situation];
      return `<tr><td>${escapeHtml(monthLabel(item.competence))}</td><td><span class="fx-file"><i class="fa-solid fa-file-csv"></i>${escapeHtml(item.filename || "—")}</span></td><td class="num">${int(item.drafts)}</td><td class="num">${plain(item.totalCents)}</td><td class="num">${int(item.issued)}</td><td>${badge(tone, label)}</td><td>${dateTime(item.createdAt)}</td><td class="act"><div class="fx-row-act">${item.competence ? `<button type="button" data-fx-import-notes="${item.competence}" title="Ver notas"><i class="fa-regular fa-eye"></i></button><button type="button" data-fx-import-csv="${item.competence}" title="Baixar CSV"><i class="fa-solid fa-download"></i></button>` : ""}</div></td></tr>`;
    }).join("") : '<tr><td colspan="8" class="fx-muted">Nenhum relatório importado.</td></tr>';
  }

  async function exportMonth(competence = state.competence) {
    if (!competence) return setStatus($("#fx-reports-status"), "Importe um relatório primeiro.", "error");
    try { await download(`/api/fiscal/export?competence=${encodeURIComponent(competence)}`, `NFSe-${competence}.csv`); }
    catch (err) { setStatus($("#fx-reports-status"), err.message, "error"); }
  }

  async function exportPackage() {
    const competence = state.competence;
    if (!competence) return setStatus($("#fx-reports-status"), "Importe um relatório primeiro.", "error");
    setStatus($("#fx-reports-status"), "Montando o pacote com planilha e XMLs…");
    try {
      await download(`/api/fiscal/package?competence=${encodeURIComponent(competence)}`, `NFSe-${competence}-contabilidade.zip`);
      setStatus($("#fx-reports-status"), "Pacote baixado: planilha da competência e XMLs das notas autorizadas e canceladas.", "ok");
    } catch (err) { setStatus($("#fx-reports-status"), err.message, "error"); }
  }

  function exportPdf() {
    document.body.classList.add("fx-printing");
    const done = () => { document.body.classList.remove("fx-printing"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    window.print();
    setTimeout(done, 1500);
  }

  // ---------- configurações ----------
  function syncProfileVisibility() {
    const form = $("#fiscal-profile-form");
    if (!form) return;
    const regime = form.elements.taxRegime.value;
    const isSimples = regime === "Simples Nacional";
    const isNonOptant = ["Lucro Presumido", "Lucro Real", "Outro não optante"].includes(regime);
    form.querySelectorAll('[data-fiscal-only="simples"]').forEach((node) => {
      node.classList.toggle("hidden", !isSimples);
      if (node.tagName === "OPTION") node.disabled = !isSimples;
    });
    form.querySelectorAll('[data-fiscal-only="nao-optante"]').forEach((node) => node.classList.toggle("hidden", !isNonOptant));
    if (!isSimples && form.elements.totalsMode.value === "simple_rate") form.elements.totalsMode.value = "not_informed";
    const totals = form.elements.totalsMode.value;
    form.querySelectorAll("[data-fiscal-totals]").forEach((node) => node.classList.toggle("hidden", node.dataset.fiscalTotals !== totals));
    renderSettingsSummary();
  }

  function renderSettingsSummary() {
    const form = $("#fiscal-profile-form");
    if (!form) return;
    const regime = form.elements.taxRegime;
    setText("sum-regime", regime.value ? regime.options[regime.selectedIndex].text : "Não definido");
    const preset = $("#fiscal-service-preset");
    const code = form.elements.serviceCode.value;
    setText("sum-service", code ? code.replace(/^(\d{2})(\d{2})(\d{2})$/, "$1.$2.$3") : "—");
    const presetText = preset && preset.value && preset.value !== "other" ? preset.options[preset.selectedIndex].text.split("—")[1]?.trim() : "";
    setText("sum-service-sub", presetText || (code ? "Código nacional" : "Escolha em Tributação"));
    setText("sum-nbs", form.elements.nbsCode.value || "—");
    setText("sum-iss", form.elements.issRate.value ? `${form.elements.issRate.value}%` : "—");
  }

  function fillProfile(profile = {}) {
    const form = $("#fiscal-profile-form");
    if (!form) return;
    for (const [key, value] of Object.entries(profile)) {
      const input = form.elements.namedItem(key);
      if (!input || typeof value === "object" || input instanceof RadioNodeList) continue;
      if (input.type === "checkbox") input.checked = Boolean(value);
      else input.value = value ?? "";
    }
    syncProfileVisibility();
    setServiceCode(profile.serviceCode || "");
    setMunicipality(profile.municipalityCode || "");
  }

  let municipalitiesPromise = null;
  function municipalities() {
    municipalitiesPromise ||= fetch("/fiscal-municipios.json").then((res) => {
      if (!res.ok) throw new Error("Não foi possível carregar a lista de municípios.");
      return res.json();
    }).catch((err) => { municipalitiesPromise = null; throw err; });
    return municipalitiesPromise;
  }

  let ufOptionsPromise = null;
  function fillUfOptions() {
    ufOptionsPromise ||= municipalities().then((data) => {
      const select = $("#fiscal-uf");
      if (select && select.options.length <= 1) select.insertAdjacentHTML("beforeend", Object.keys(data).sort().map((uf) => `<option value="${uf}">${uf}</option>`).join(""));
    }).catch((err) => { ufOptionsPromise = null; throw err; });
    return ufOptionsPromise;
  }

  async function fillCityOptions(uf, selectedCode = "") {
    const select = $("#fiscal-city");
    if (!select) return;
    const data = await municipalities();
    const cities = data[uf] || [];
    select.disabled = !cities.length;
    select.innerHTML = cities.length
      ? `<option value="">Escolha o município</option>${cities.map(([code, name]) => `<option value="${code}" ${code === selectedCode ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}`
      : '<option value="">Escolha a UF primeiro</option>';
    updateCityCode();
  }

  function updateCityCode() {
    const form = $("#fiscal-profile-form");
    const code = $("#fiscal-city")?.value || "";
    if (form) form.elements.municipalityCode.value = code;
    const hint = $("#fiscal-city-code");
    if (hint) hint.textContent = code ? `Código IBGE: ${code}` : "";
  }

  async function setMunicipality(code) {
    try {
      await fillUfOptions();
      const data = await municipalities();
      const uf = Object.keys(data).find((key) => data[key].some(([item]) => item === code)) || "";
      $("#fiscal-uf").value = uf;
      await fillCityOptions(uf, code);
    } catch (err) { setStatus($("#fiscal-profile-status"), err.message, "error"); }
  }

  function setServiceCode(code) {
    const preset = $("#fiscal-service-preset");
    const form = $("#fiscal-profile-form");
    if (!preset || !form) return;
    const known = [...preset.options].some((option) => option.value === code && code);
    preset.value = known ? code : (code ? "other" : "");
    $("#fiscal-service-other").value = known ? "" : code;
    syncServiceCode();
  }

  function syncServiceCode() {
    const preset = $("#fiscal-service-preset");
    const form = $("#fiscal-profile-form");
    const other = preset.value === "other";
    $("#fiscal-service-other-wrap")?.classList.toggle("hidden", !other);
    form.elements.serviceCode.value = other ? ($("#fiscal-service-other").value || "").replace(/\D/g, "") : preset.value;
    renderSettingsSummary();
  }

  async function lookupCnpj() {
    const form = $("#fiscal-profile-form");
    const status = $("#fiscal-cnpj-status");
    const cnpj = String(form.elements.cnpj.value || "").replace(/\D/g, "");
    if (cnpj.length !== 14) return setStatus(status, "Digite os 14 números do CNPJ.", "error");
    setStatus(status, "Buscando dados do CNPJ…");
    try {
      const { company } = await api(`/api/fiscal/cnpj/${cnpj}`);
      if (company.legalName) form.elements.legalName.value = company.legalName;
      if (company.tradeName && !form.elements.tradeName.value) form.elements.tradeName.value = company.tradeName;
      const address = { companyZip: company.zip, companyStreet: company.street, companyNumber: company.number, companyComplement: company.complement, companyDistrict: company.district };
      for (const [name, value] of Object.entries(address)) if (value) form.elements[name].value = value;
      if (company.municipalityCode) await setMunicipality(company.municipalityCode);
      if (company.taxRegime) { form.elements.taxRegime.value = company.taxRegime; syncProfileVisibility(); }
      form.elements.accountantConfirmed.checked = false;
      setStatus(status, `${company.city ? `${company.city}/${company.state} · ` : ""}${company.taxRegime || "regime não informado na Receita"}. Confira e salve.`, "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
  }

  function renderProfile() {
    const data = state.base || {};
    if (!state.profileFilled && data.profile !== undefined) { fillProfile(data.profile || {}); state.profileFilled = true; }
    const issues = data.profileIssues || [];
    $("#fx-im-hint")?.classList.toggle("hidden", !(data.profile?.municipalRegistration && data.profile?.imInDps === false));
    const chip = $("#fiscal-profile-chip");
    if (chip) {
      chip.textContent = issues.length ? `${issues.length} pendência${issues.length > 1 ? "s" : ""}` : "Cadastro válido";
      chip.title = issues.join("\n");
      chip.classList.toggle("is-ok", !issues.length);
    }
    $("#fx-settings-dot")?.classList.toggle("hidden", !issues.length);
    // Mesmo aviso no submenu do menu lateral (no computador as abas ficam só lá).
    $("#nav-fiscal-settings-dot")?.classList.toggle("hidden", !issues.length);
    const check = data.profile?.municipalCheck;
    const conn = $("#fx-conn");
    if (conn && check) {
      conn.className = `fx-conn ${check.ok ? "ok" : "warn"}`;
      conn.innerHTML = `<i class="fa-solid ${check.ok ? "fa-circle-check" : "fa-circle-exclamation"}"></i><div><strong>${check.ok ? "Conexão estabelecida" : "Consulta sem confirmação"}</strong><small>Última verificação: ${dateTime(check.checkedAt)} · ${check.environment === "production" ? "produção" : "homologação"}</small></div>`;
    }
    renderEnv();
  }

  async function readFileBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.readAsDataURL(file);
    });
  }

  // O certificado validado fica salvo (criptografado) no servidor. Sem arquivo
  // novo escolhido, as chamadas mandam {} e o servidor usa o salvo.
  async function certificatePayload() {
    if (state.cert) return state.cert;
    const file = $("#fiscal-cert-file")?.files?.[0];
    if (file) return { filename: file.name, content: await readFileBase64(file), password: $("#fiscal-cert-password")?.value || "" };
    if (state.savedCert) return {};
    throw new Error("Carregue o certificado A1 em Configurações › Certificado A1.");
  }

  function renderSavedCertificate(info) {
    state.savedCert = info || null;
    const badgeEl = $("#fx-cert-badge");
    const status = $("#fiscal-cert-status");
    const remove = $("#fiscal-cert-remove");
    if (!badgeEl) return;
    remove?.classList.toggle("hidden", !info);
    if (!info) {
      badgeEl.textContent = "Não carregado"; badgeEl.className = "fx-badge";
      $("#fx-cert-validity").value = "—";
      return;
    }
    const until = new Date(info.validUntil);
    const expiry = until.toLocaleDateString("pt-BR");
    const expired = until.getTime() < Date.now();
    const soon = !expired && until.getTime() - Date.now() < 30 * 86400000;
    $("#fx-cert-validity").value = expiry;
    badgeEl.textContent = expired ? "Vencido" : soon ? "Vence em breve" : "Salvo";
    badgeEl.className = `fx-badge ${expired ? "red" : soon ? "amber" : "green"}`;
    const name = info.filename ? `${info.filename} · ` : "";
    setStatus(status, expired
      ? `O certificado salvo (${name}CNPJ ${info.cnpj || "—"}) venceu em ${expiry}. Envie o novo arquivo.`
      : `Certificado salvo: ${name}CNPJ ${info.cnpj || "—"}, válido até ${expiry}. Não precisa enviar de novo.`, expired ? "error" : "ok");
  }

  async function loadSavedCertificate() {
    try {
      const result = await api("/api/fiscal/certificate");
      renderSavedCertificate(result.certificate);
    } catch (_) { /* sem certificado salvo ou tabela ainda criando */ }
  }

  async function testCertificate() {
    const status = $("#fiscal-cert-status");
    const file = $("#fiscal-cert-file")?.files?.[0];
    if (!file) { setStatus(status, state.savedCert ? "Escolha o novo arquivo para trocar o certificado salvo." : "Escolha o arquivo .pfx do certificado.", "error"); return; }
    setStatus(status, "Validando e salvando certificado…");
    try {
      state.cert = null;
      const payload = await certificatePayload();
      const result = await api("/api/fiscal/certificate", { method: "POST", body: JSON.stringify(payload) });
      $("#fiscal-cert-file").value = "";
      $("#fiscal-cert-password").value = "";
      renderSavedCertificate(result.certificate);
      const chain = result.certificate.chainVerified ? "Cadeia ICP-Brasil conferida." : "Cadeia não conferida no servidor.";
      setStatus(status, `${status.textContent} ${chain}`, "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
  }

  async function removeCertificate() {
    if (!confirm("Remover o certificado A1 salvo? Para emitir notas será preciso enviá-lo de novo.")) return;
    const status = $("#fiscal-cert-status");
    try {
      await api("/api/fiscal/certificate", { method: "DELETE" });
      state.cert = null;
      renderSavedCertificate(null);
      setStatus(status, "Certificado removido do servidor.", "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
  }

  async function checkMunicipality() {
    const status = $("#fiscal-municipality-status");
    setStatus(status, "Consultando convênio, serviço e retenções do município…");
    try {
      const env = $('input[name="fxApiEnv"]:checked')?.value === "production" ? "production" : "restricted";
      const { result } = await api("/api/fiscal/municipality/check", { method: "POST", body: JSON.stringify({ environment: env, certificate: await certificatePayload() }) });
      const parts = Object.entries(result.summary).map(([key, value]) => `${key}: HTTP ${value.status}`).join(" · ");
      setStatus(status, `${result.ok ? "Município respondeu" : "Consulta sem confirmação"} (${parts}). Revise o retorno com o contador.`, result.ok ? "ok" : "error");
      state.profileFilled = true;
      await loadEmit();
    } catch (err) { setStatus(status, err.message, "error"); }
  }

  async function saveProfile(event) {
    event.preventDefault();
    const form = event.currentTarget;
    syncServiceCode();
    const raw = Object.fromEntries(new FormData(form));
    delete raw.fxApiEnv;
    raw.accountantConfirmed = form.elements.accountantConfirmed.checked;
    raw.emailToRecipient = Boolean(form.elements.emailToRecipient?.checked);
    setStatus($("#fiscal-profile-status"), "Salvando…");
    try {
      const result = await api("/api/fiscal/profile", { method: "POST", body: JSON.stringify(raw) });
      state.profileFilled = false;
      setStatus($("#fiscal-profile-status"), result.issues.length ? `Salvo. Ainda falta: ${result.issues[0]}` : "Configuração salva e validada.", result.issues.length ? "" : "ok");
      await load(true);
    } catch (err) { setStatus($("#fiscal-profile-status"), err.message, "error"); }
  }

  // ---------- importação ----------
  function mappingPayload() {
    const mapping = { ...(state.mapping || {}) };
    $$("#fiscal-mapping select[data-field]").forEach((select) => { mapping[select.dataset.field] = select.value; });
    return mapping;
  }

  function renderMapping(preview) {
    const host = $("#fiscal-mapping");
    if (!host) return;
    if (!preview.needsMapping) { host.classList.add("hidden"); host.innerHTML = ""; return; }
    const fields = ["name", "document", "value", "competence", "email", "country", "originalAddress", "zip", "street", "number", "district", "city", "state", "municipalityCode", "shopId"];
    host.innerHTML = `<h3>Confirme as colunas do relatório</h3><div class="fiscal-mapping-grid">${fields.map((field) => {
      const options = ['<option value="">Não informado</option>', ...(field === "document" ? ['<option value="__shopee_documents__">Documentos Shopee (automático)</option>'] : []), ...preview.headers.map((header) => `<option value="${escapeHtml(header)}" ${preview.mapping?.[field] === header ? "selected" : ""}>${escapeHtml(header)}</option>`)].join("");
      return `<label>${escapeHtml(mappingLabels[field])}${["name", "document", "value", "competence"].includes(field) ? " *" : ""}<select data-field="${field}">${options}</select></label>`;
    }).join("")}</div>`;
    host.classList.remove("hidden");
  }

  function renderPreview(preview) {
    const host = $("#fiscal-preview");
    if (!host) return;
    if (preview.needsMapping) { host.classList.add("hidden"); return; }
    host.innerHTML = `<div class="fiscal-preview-grid"><div><span>Linhas lidas</span><strong>${int(preview.rows)}</strong></div><div><span>Notas (uma por loja)</span><strong>${int(preview.ready + preview.pending)}</strong></div><div><span>Prontas</span><strong>${int(preview.ready)}</strong></div><div><span>Com pendências</span><strong>${int(preview.pending)}</strong></div><div><span>Lojas do exterior</span><strong>${int(preview.foreign || 0)}</strong></div><div><span>Total de comissão</span><strong>${money(preview.totalCents)}</strong></div><div><span>Duplicadas ignoradas</span><strong>${int(preview.duplicates)}</strong></div><div><span>Data da prestação</span><strong>${escapeHtml(preview.serviceDate || "Automática (fim do mês)")}</strong></div></div>`;
    host.classList.remove("hidden");
  }

  const importPayload = () => ({ filename: state.file.name, content: state.encoded, mapping: mappingPayload(), serviceDate: $("#fiscal-service-date")?.value || "" });

  async function previewFile() {
    if (!state.file) return;
    const button = $("#fiscal-preview-btn");
    button.disabled = true;
    setStatus($("#fiscal-import-status"), "Lendo e conferindo o relatório…");
    try {
      state.encoded ||= await readFileBase64(state.file);
      const result = await api("/api/fiscal/import/preview", { method: "POST", body: JSON.stringify(importPayload()) });
      state.preview = result.preview;
      state.mapping = result.preview.mapping || state.mapping;
      renderMapping(result.preview);
      renderPreview(result.preview);
      $("#fiscal-import-btn").disabled = Boolean(result.preview.needsMapping);
      setStatus($("#fiscal-import-status"), result.preview.needsMapping ? "Selecione as colunas obrigatórias e confira novamente." : "Arquivo conferido. Revise o resumo antes de importar.", result.preview.needsMapping ? "" : "ok");
    } catch (err) {
      setStatus($("#fiscal-import-status"), err.message, "error");
    } finally { button.disabled = false; }
  }

  async function commitFile() {
    if (!state.file || !state.encoded || !state.preview || state.preview.needsMapping) return;
    const button = $("#fiscal-import-btn");
    button.disabled = true;
    setStatus($("#fiscal-import-status"), "Criando as notas…");
    try {
      const result = await api("/api/fiscal/import", { method: "POST", body: JSON.stringify(importPayload()) });
      const parts = [];
      if (result.draftsCreated) parts.push(`${int(result.draftsCreated)} criadas`);
      if (result.draftsUpdated) parts.push(`${int(result.draftsUpdated)} atualizadas/substituídas com o novo valor`);
      if (result.draftsLocked) parts.push(`${int(result.draftsLocked)} autorizadas/em conciliação (não alteradas)`);
      setStatus($("#fiscal-import-status"), `Relatório importado: ${parts.join(", ") || "nada a alterar"}.`, "ok");
      state.file = null; state.encoded = null; state.preview = null;
      $("#fx-import-flow").classList.add("hidden");
      $("#fiscal-file-name").textContent = "Formatos aceitos: CSV ou XLSX (máx. 25 MB)";
      state.competence = ""; state.loaded = false;
      state.emit.page = 1; state.emit.competence = ""; state.notes.data = null;
      await load(true);
      state.emit.competence = state.competence; state.notes.competence = state.competence;
      $("#fx-emit-competence").value = state.competence; $("#fx-notes-competence").value = state.competence;
      await loadEmit();
    } catch (err) {
      setStatus($("#fiscal-import-status"), err.message, "error");
      button.disabled = false;
    }
  }

  // ---------- ações por nota ----------
  const findDraft = (id) => [...(state.emit.data?.drafts || []), ...(state.notes.data?.drafts || [])].find((item) => item.id === id);

  function syncEditVisibility() {
    const form = $("#fiscal-edit-form");
    const foreign = String(form.elements.country.value || "BR").toUpperCase() !== "BR";
    form.querySelectorAll('[data-fiscal-edit="br"]').forEach((node) => node.classList.toggle("hidden", foreign));
    form.querySelectorAll('[data-fiscal-edit="foreign"]').forEach((node) => node.classList.toggle("hidden", !foreign));
  }

  // Qual campo do formulário de correção cada pendência do servidor aponta.
  const ISSUE_FIELDS = [
    [/nome ou razão social/i, "name"], [/CPF\/CNPJ/i, "document"], [/CEP/i, "zip"], [/UF válida/i, "state"],
    [/IBGE/i, "municipalityCode"], [/logradouro/i, "street"], [/número do endereço/i, "number"], [/bairro/i, "district"],
    [/cidade/i, "city"], [/Competência/i, "competence"], [/data da prestação/i, "serviceDate"],
    [/identificação fiscal estrangeira/i, "document"], [/país estrangeiro/i, "country"], [/endereço estrangeiro/i, "postalCode"],
  ];

  function renderEditIssues(issues, saved = false) {
    const form = $("#fiscal-edit-form");
    const box = $("#fiscal-edit-issues");
    if (!form || !box) return;
    form.querySelectorAll("label.is-missing").forEach((label) => label.classList.remove("is-missing"));
    const list = [...new Set(issues || [])];
    for (const issue of list) {
      const field = ISSUE_FIELDS.find(([re]) => re.test(issue))?.[1];
      form.elements[field]?.closest("label")?.classList.add("is-missing");
    }
    box.classList.toggle("hidden", !list.length);
    box.innerHTML = list.length
      ? `<strong>${saved ? "Correção salva, mas ainda falta" : "Corrija tudo abaixo para liberar a emissão"} (${list.length}):</strong><ul>${list.map((issue) => `<li>${escapeHtml(issue)}</li>`).join("")}</ul>`
      : "";
  }

  function openEdit(id) {
    const draft = findDraft(id);
    const dialog = $("#fiscal-edit-dialog");
    const form = $("#fiscal-edit-form");
    if (!draft || !dialog || !form) return;
    const recipient = draft.recipient || {};
    const values = { ...recipient, draftId: id, country: recipient.country || "BR", competence: draft.competence, amount: (draft.amountCents / 100).toFixed(2).replace(".", ",") };
    for (const element of form.elements) if (element.name && element.name in values) element.value = values[element.name] ?? "";
    for (const element of form.elements) if (element.name && !(element.name in values) && element.type !== "hidden") element.value = "";
    syncEditVisibility();
    setStatus($("#fiscal-edit-status"), "");
    setStatus($("#fiscal-edit-cnpj-status"), "Busca o endereço da loja na Receita Federal e preenche os campos vazios.");
    renderEditIssues([...(draft.issues || []), ...(draft.emissionIssues || [])]);
    $("#fx-view-dialog")?.open && $("#fx-view-dialog").close();
    dialog.showModal();
  }

  // Preenche o endereço da loja com os dados públicos do CNPJ, sem apagar o que já foi digitado.
  async function fillEditFromCnpj() {
    const form = $("#fiscal-edit-form");
    const status = $("#fiscal-edit-cnpj-status");
    const cnpj = String(form.elements.document.value || "").replace(/\D/g, "");
    if (cnpj.length !== 14) return setStatus(status, "A busca precisa de um CNPJ com 14 números no campo CPF/CNPJ.", "error");
    const button = $("#fiscal-edit-cnpj");
    button.disabled = true;
    setStatus(status, "Buscando o endereço na Receita Federal…");
    try {
      const { company } = await api(`/api/fiscal/cnpj/${cnpj}`);
      const found = { street: company.street, number: company.number, district: company.district, city: company.city, zip: company.zip, state: company.state, municipalityCode: company.municipalityCode };
      let filled = 0;
      for (const [name, value] of Object.entries(found)) {
        const input = form.elements[name];
        if (input && value && !String(input.value || "").trim()) { input.value = value; input.closest("label")?.classList.remove("is-missing"); filled += 1; }
      }
      if (!String(form.elements.name.value || "").trim() && company.legalName) { form.elements.name.value = company.legalName; filled += 1; }
      setStatus(status, filled ? `${filled} campo${filled === 1 ? "" : "s"} preenchido${filled === 1 ? "" : "s"}${company.city ? ` · ${company.city}/${company.state}` : ""}. Confira e clique em Salvar correção.` : "Os campos de endereço já estavam preenchidos.", "ok");
    } catch (err) { setStatus(status, err.message, "error"); }
    finally { button.disabled = false; }
  }

  async function saveEdit(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const amountCents = Math.round(Number(String(data.amount).replace(/\./g, "").replace(",", ".")) * 100);
    const recipient = {};
    for (const key of ["name", "document", "email", "country", "serviceDate", "street", "number", "district", "city", "zip", "state", "municipalityCode", "postalCode", "stateProvince", "foreignAmount", "resultCountry"]) recipient[key] = data[key] ?? "";
    recipient.country = String(recipient.country || "BR").toUpperCase();
    recipient.foreignAmount = String(recipient.foreignAmount || "").replace(/\./g, "").replace(",", ".");
    try {
      const { draft } = await api(`/api/fiscal/drafts/${data.draftId}`, { method: "POST", body: JSON.stringify({ recipient, competence: data.competence, amountCents }) });
      await load(true);
      const remaining = draft?.issues || [];
      if (remaining.length) {
        // Continua aberto mostrando o que falta: antes fechava e a nota seguia pendente sem explicar o motivo.
        renderEditIssues(remaining, true);
        setStatus($("#fiscal-edit-status"), "Salvo. Complete os campos destacados para a nota ficar pronta para emitir.", "error");
        return;
      }
      $("#fiscal-edit-dialog").close();
      setStatus($("#fiscal-notes-status"), "Nota corrigida e pronta para emitir. Marque a nota na lista e clique em Emitir selecionadas.", "ok");
    } catch (err) { setStatus($("#fiscal-edit-status"), err.message, "error"); }
  }

  function menuItems(draft) {
    const items = [];
    const add = (action, icon, label, danger = false) => items.push(`<button type="button" role="menuitem" data-fiscal-action="${action}" data-id="${draft.id}" class="${danger ? "danger" : ""}"><i class="fa-solid ${icon}"></i>${label}</button>`);
    if (["pending", "ready", "approved", "rejected"].includes(draft.status)) add("edit", "fa-pen", "Corrigir dados");
    if (draft.status === "ready") add("approve", "fa-check", "Aprovar para emissão");
    if (["ready", "approved"].includes(draft.status)) add("preview", "fa-code", "Ver XML da DPS");
    if (draft.status === "approved") add("emit", "fa-paper-plane", "Transmitir esta nota");
    if (["uncertain", "submitting", "homologating"].includes(draft.status)) add("reconcile", "fa-rotate", "Conciliar com a Receita");
    if (["authorized", "homologated"].includes(draft.status)) { add("danfse", "fa-file-pdf", "Baixar DANFSe (PDF)"); add("xml", "fa-file-code", "Baixar XML"); }
    if (["authorized", "homologated"].includes(draft.status)) add("send-email", "fa-envelope", draft.emailStatus === "sent" ? "Reenviar por e-mail" : "Enviar por e-mail");
    if (draft.status === "cancelled") { add("xml", "fa-file-code", "Baixar XML"); add("cancel-xml", "fa-file-code", "XML do cancelamento"); }
    if (["homologated", "rejected"].includes(draft.status)) add("reopen", "fa-arrow-rotate-left", "Voltar para aprovada");
    add("events", "fa-clock-rotate-left", "Histórico");
    if (["authorized", "homologated"].includes(draft.status)) add("cancel", "fa-ban", "Cancelar nota", true);
    if (canDeleteDraft(draft)) add("delete", "fa-trash-can", "Excluir do painel", true);
    return items.join("");
  }

  function openMenu(button, id) {
    const draft = findDraft(id);
    const menu = $("#fx-menu");
    if (!draft || !menu) return;
    if (!menu.classList.contains("hidden") && menu.dataset.id === id) return closeMenu();
    menu.innerHTML = menuItems(draft);
    menu.dataset.id = id;
    menu.classList.remove("hidden");
    const rect = button.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const top = rect.bottom + height + 8 > window.innerHeight ? rect.top - height - 4 : rect.bottom + 4;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.style.left = `${Math.max(8, rect.right - width)}px`;
  }
  function closeMenu() { const menu = $("#fx-menu"); if (menu) { menu.classList.add("hidden"); menu.dataset.id = ""; } }

  function openView(id) {
    const draft = findDraft(id);
    const dialog = $("#fx-view-dialog");
    if (!draft || !dialog) return;
    const r = draft.recipient || {};
    const foreign = isForeign(r);
    const issues = [...(draft.issues || []), ...(draft.emissionIssues || []), ...(draft.errorMessage ? [draft.errorMessage] : [])];
    $("#fx-view-title").textContent = r.shopName || r.name || "Loja";
    $("#fx-view-sub").textContent = `${draft.dpsNumber ? `NFS-e ${String(draft.dpsNumber).padStart(6, "0")} · ` : ""}${monthLabel(draft.competence)}`;
    const address = [r.street, r.number, r.district, r.city, r.state || r.stateProvince, r.zip || r.postalCode].filter(Boolean).join(", ");
    const rows = [
      ["Status", badge(statusTone[draft.status] || "slate", statusLabels[draft.status] || draft.status)],
      ["Tomador", escapeHtml(r.name || "—")],
      ["Loja", escapeHtml([r.shopName, draft.recipientShopId || r.shopId ? `ID ${draft.recipientShopId || r.shopId}` : ""].filter(Boolean).join(" · ") || "—")],
      ["País", `<span class="fx-country">${flag(r.country)}${escapeHtml(countryName(r.country))}</span>`],
      [foreign ? "NIF" : "CPF/CNPJ", escapeHtml(formatDoc(r.document, foreign))],
      ["E-mail", escapeHtml(r.email || "—")],
      ["Endereço", escapeHtml(address || (foreign ? "Não informado (opcional no exterior)" : "—"))],
      ["Valor", `<strong>${money(draft.amountCents)}</strong>`],
      ...(draft.accessKey ? [["Chave de acesso", `<code>${escapeHtml(draft.accessKey)}</code>`]] : []),
      ...(draft.authorizedAt ? [["Autorizada em", dateTime(draft.authorizedAt)]] : []),
      ...(draft.emailStatus ? [["E-mail da nota", escapeHtml({ sent: `Enviado para ${draft.emailTo}`, failed: `Falhou: ${draft.emailError}`, pending: "Pendente", skipped: "Sem e-mail" }[draft.emailStatus] || draft.emailStatus)]] : []),
    ];
    $("#fx-view-body").innerHTML = `<dl class="fx-view-grid">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>${issues.length ? `<div class="fx-view-issues"><strong>Pendências</strong><ul>${issues.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul></div>` : ""}`;
    $("#fx-view-actions").innerHTML = menuItems(draft).replace(/role="menuitem" /g, "").replace(/class="(danger)?"/g, (m, d) => `class="fx-btn sm${d ? " danger" : ""}"`);
    dialog.showModal();
  }

  async function runAction(action, id) {
    closeMenu();
    const status = state.tab === "notes" ? $("#fx-notes-status") : $("#fiscal-notes-status");
    try {
      if (action === "edit") return openEdit(id);
      $("#fx-view-dialog")?.open && $("#fx-view-dialog").close();
      if (action === "approve") { await api(`/api/fiscal/drafts/${id}/approve`, { method: "POST", body: "{}" }); return load(true); }
      if (action === "preview") {
        const { preview } = await api(`/api/fiscal/drafts/${id}/preview-xml`, { method: "POST", body: "{}" });
        const win = window.open("", "_blank");
        if (win) {
          win.opener = null;
          const verdict = preview.xsd?.valid === true ? "Estrutura válida no XSD oficial 1.01 (sem assinatura)." : (preview.xsd?.valid === false ? `XSD oficial: ${preview.xsd.error}` : `XSD não conferido: ${preview.xsd?.error || "indisponível"}`);
          win.document.write(`<title>Prévia DPS</title><p style="font:13px sans-serif;padding:0 20px">${escapeHtml(verdict)}</p><pre style="white-space:pre-wrap;word-break:break-word;font:12px/1.5 monospace;padding:20px">${escapeHtml(preview.xml)}</pre>`);
          win.document.close();
        }
        return;
      }
      if (action === "emit") {
        const env = state.env;
        if (env === "production" && !state.base?.productionEnabled) throw new Error("A emissão em produção está bloqueada no servidor.");
        if (env === "restricted" && !state.base?.restrictedEnabled) throw new Error("A produção restrita (teste) está desligada no servidor.");
        const word = env === "production" ? "EMITIR" : "HOMOLOGAR";
        const typed = window.prompt(`Esta ação transmite ${env === "production" ? "uma NFS-e real" : "uma nota de teste na produção restrita"}. Digite ${word} para continuar:`);
        if (typed !== word) return;
        setStatus(status, "Transmitindo…");
        const result = await api(`/api/fiscal/drafts/${id}/emit`, { method: "POST", body: JSON.stringify({ environment: env, confirmation: typed, certificate: await certificatePayload() }) });
        setStatus(status, result.draft.status === "authorized" ? "NFS-e autorizada. O XML oficial já está disponível." : "Nota de teste homologada na produção restrita.", "ok");
        return load(true);
      }
      if (action === "reconcile") {
        setStatus(status, "Consultando a DPS na Sefin…");
        const result = await api(`/api/fiscal/drafts/${id}/reconcile`, { method: "POST", body: JSON.stringify({ certificate: await certificatePayload() }) });
        setStatus(status, result.outcome === "authorized" ? "A nota existe e foi conciliada como autorizada." : "A DPS não foi gerada; a nota voltou para aguardando emissão.", "ok");
        return load(true);
      }
      if (action === "cancel") {
        const reasonCode = window.prompt("Motivo do cancelamento: 1 = erro na emissão, 2 = serviço não prestado, 9 = outros");
        if (!reasonCode) return;
        const reason = window.prompt("Descreva o motivo (15 a 255 caracteres):");
        if (!reason) return;
        const confirmation = window.prompt("O cancelamento é registrado como evento na NFS-e e não pode ser desfeito. Digite CANCELAR:");
        if (confirmation !== "CANCELAR") return;
        await api(`/api/fiscal/drafts/${id}/cancel`, { method: "POST", body: JSON.stringify({ reasonCode, reason, confirmation, certificate: await certificatePayload() }) });
        setStatus(status, "Cancelamento registrado.", "ok");
        return load(true);
      }
      if (action === "reopen") { await api(`/api/fiscal/drafts/${id}/reopen`, { method: "POST", body: "{}" }); return load(true); }
      if (action === "delete") {
        const draft = findDraft(id);
        const label = draft?.recipient?.name || draft?.recipient?.shopName || "esta nota";
        if (!window.confirm(`Excluir ${label} do painel? Isso não cancela nada na Receita.`)) return;
        await api(`/api/fiscal/drafts/${id}`, { method: "DELETE" });
        setStatus(status, "Nota excluída do painel.", "ok");
        return load(true);
      }
      if (action === "xml") return download(`/api/fiscal/drafts/${id}/xml`, `NFSe-${id}.xml`);
      if (action === "cancel-xml") return download(`/api/fiscal/drafts/${id}/cancel-xml`, `Cancelamento-${id}.xml`);
      if (action === "send-email") {
        const result = await api(`/api/fiscal/drafts/${id}/send-email`, { method: "POST", body: "{}" });
        setStatus(status, `Nota enviada por e-mail para ${result.to}.`, "ok");
        return load(true);
      }
      if (action === "danfse") return download(`/api/fiscal/drafts/${id}/danfse`, `DANFSe-${id}.pdf`, { method: "POST", body: "{}" });
      if (action === "events") {
        const { events } = await api(`/api/fiscal/drafts/${id}/events`);
        window.alert(events.length ? events.map((item) => `${new Date(item.createdAt).toLocaleString("pt-BR")} · ${(eventLabels[item.action] || [0, 0, item.action])[2]}${item.details?.code ? ` (${item.details.code})` : ""}${item.details?.message ? ` – ${item.details.message}` : ""}`).join("\n") : "Sem eventos registrados para esta nota.");
      }
    } catch (err) {
      setStatus(status, err.message, "error");
      if (["emit", "reconcile", "cancel", "delete"].includes(action)) await load(true);
    }
  }

  async function deleteSelected(from) {
    const status = from === "notes" ? $("#fx-notes-status") : $("#fiscal-notes-status");
    try {
      let ids = [];
      if (from === "notes") {
        ids = selectedNotes().filter(canDeleteDraft).map((d) => d.id);
      } else {
        const drafts = state.emit.data?.drafts || [];
        if (state.emit.all) {
          ids = await allEmitIds();
        } else {
          ids = [...state.emit.selected];
        }
        const byId = new Map(drafts.map((d) => [d.id, d]));
        ids = ids.filter((id) => {
          const draft = byId.get(id) || findDraft(id);
          return !draft || canDeleteDraft(draft);
        });
      }
      if (!ids.length) throw new Error("Selecione notas que possam ser excluídas (autorizadas em produção precisam ser canceladas antes).");
      if (!window.confirm(`Excluir ${ids.length} nota${ids.length === 1 ? "" : "s"} do painel? Isso não cancela nada na Receita.`)) return;
      setStatus(status, `Excluindo ${ids.length} nota${ids.length === 1 ? "" : "s"}…`);
      let deleted = 0;
      const failed = [];
      for (let i = 0; i < ids.length; i += 200) {
        const result = await api("/api/fiscal/drafts/delete-batch", { method: "POST", body: JSON.stringify({ ids: ids.slice(i, i + 200) }) });
        deleted += Number(result.deleted || 0);
        failed.push(...(result.results || []).filter((row) => row.status === "error"));
      }
      if (from === "notes") state.notes.selected.clear();
      else { state.emit.selected.clear(); state.emit.all = false; }
      setStatus(status, `${deleted} nota${deleted === 1 ? "" : "s"} excluída${deleted === 1 ? "" : "s"}${failed.length ? `, ${failed.length} com erro (${failed[0].error})` : "."}`, failed.length && !deleted ? "error" : "ok");
      await load(true);
    } catch (err) {
      setStatus(status, err.message, "error");
    }
  }

  // ---------- filtros ----------
  function applyEmitFilters() {
    Object.assign(state.emit, {
      page: 1, all: false,
      competence: $("#fx-emit-competence").value,
      country: $("#fx-emit-country").value,
      status: $("#fx-emit-status").value,
      search: $("#fx-emit-search").value.trim(),
    });
    state.emit.selected.clear();
    const competence = state.emit.competence;
    if (competence && !state.summaryCache.has(competence)) loadSummary(competence).then(renderEmitKpis).catch(() => {});
    loadEmit();
  }

  function clearEmitFilters() {
    $("#fx-emit-competence").value = state.competence; $("#fx-emit-country").value = ""; $("#fx-emit-status").value = ""; $("#fx-emit-search").value = "";
    applyEmitFilters();
  }

  function applyNotesFilters() {
    Object.assign(state.notes, {
      page: 1,
      competence: $("#fx-notes-competence").value,
      status: $("#fiscal-filter-status").value,
      country: $("#fx-notes-country").value,
      from: $("#fx-notes-from").value,
      to: $("#fx-notes-to").value,
      search: $("#fiscal-filter-search").value.trim(),
    });
    if (state.notes.status) state.notes.group = "";
    state.notes.selected.clear();
    loadNotes();
  }

  function clearNotesFilters() {
    $("#fx-notes-competence").value = state.competence; $("#fiscal-filter-status").value = ""; $("#fx-notes-country").value = "";
    $("#fx-notes-from").value = ""; $("#fx-notes-to").value = ""; $("#fiscal-filter-search").value = "";
    state.notes.group = "";
    applyNotesFilters();
  }

  function toggleSort(scope, key) {
    const f = state[scope];
    if (key === "amount") f.sort = f.sort === "amount" ? "amount_asc" : "amount";
    else f.sort = key;
    f.page = 1;
    $$(`[data-fx-sort^="${scope}:"]`).forEach((b) => {
      const k = b.dataset.fxSort.split(":")[1];
      const active = f.sort === k || (k === "amount" && f.sort === "amount_asc");
      b.classList.toggle("is-active", active);
      const icon = b.querySelector("i");
      if (icon) icon.className = `fa-solid ${active ? (f.sort === "amount_asc" || (active && k !== "amount" && k !== "number") ? "fa-arrow-up" : "fa-arrow-down") : "fa-sort"}`;
    });
    if (scope === "emit") loadEmit(); else loadNotes();
  }

  function setSettingsSection(section, { focus = false } = {}) {
    const key = ["company", "tax", "cert", "api", "prefs"].includes(section) ? section : "company";
    $$('[data-fx-settings-section]').forEach((node) => {
      node.classList.toggle("fx-settings-section-hidden", node.dataset.fxSettingsSection !== key);
    });
    $$('[data-fx-anchor]').forEach((button) => {
      const active = button.dataset.fxAnchor === `fx-sec-${key}`;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    const form = $("#fiscal-profile-form");
    if (form) form.dataset.activeSettingsSection = key;
    if (focus) {
      const target = $(`[data-fx-settings-section="${key}"]`);
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  // ---------- ligação ----------
  function wire() {
    if (!$("#view-fiscal")) return;
    $$("[data-fiscal-tab]").forEach((button) => button.addEventListener("click", () => setTab(button.dataset.fiscalTab)));
    $("#view-fiscal").addEventListener("click", (event) => {
      const goBtn = event.target.closest("[data-fx-go]");
      if (goBtn) return go(goBtn.dataset.fxGo);
      const action = event.target.closest("[data-fiscal-action]");
      if (action && !action.disabled) return runAction(action.dataset.fiscalAction, action.dataset.id);
      const act = event.target.closest("[data-fx-act]");
      if (act) { event.stopPropagation(); return act.dataset.fxAct === "view" ? openView(act.dataset.id) : openMenu(act, act.dataset.id); }
      const pageBtn = event.target.closest("[data-page]");
      if (pageBtn && !pageBtn.disabled) {
        const scope = pageBtn.closest("#fx-notes-pages") ? "notes" : "emit";
        state[scope].page = Number(pageBtn.dataset.page);
        return scope === "emit" ? loadEmit() : loadNotes();
      }
      const sort = event.target.closest("[data-fx-sort]");
      if (sort) { const [scope, key] = sort.dataset.fxSort.split(":"); return toggleSort(scope, key); }
      const groupCard = event.target.closest("[data-fx-group]");
      if (groupCard) { state.notes.group = groupCard.dataset.fxGroup; state.notes.status = ""; $("#fiscal-filter-status").value = ""; state.notes.page = 1; state.notes.selected.clear(); return loadNotes(); }
      const importNotes = event.target.closest("[data-fx-import-notes]");
      if (importNotes) { state.notes.competence = importNotes.dataset.fxImportNotes; $("#fx-notes-competence").value = state.notes.competence; state.notes.group = ""; state.notes.page = 1; setTab("notes"); return loadNotes(); }
      const importCsv = event.target.closest("[data-fx-import-csv]");
      if (importCsv) return exportMonth(importCsv.dataset.fxImportCsv);
      const anchor = event.target.closest("[data-fx-anchor]");
      if (anchor) {
        const section = String(anchor.dataset.fxAnchor || "").replace(/^fx-sec-/, "");
        return setSettingsSection(section, { focus: true });
      }
      if (event.target.closest("#fx-swap-file")) return $("#fiscal-file")?.click();
      if (event.target.closest("[data-fx-close]")) return event.target.closest("dialog")?.close();
    });
    document.addEventListener("click", (event) => { if (!event.target.closest("#fx-menu") && !event.target.closest('[data-fx-act="menu"]')) closeMenu(); });
    window.addEventListener("scroll", closeMenu, true);
    $("#fx-menu")?.addEventListener("click", (event) => {
      const action = event.target.closest("[data-fiscal-action]");
      if (action) runAction(action.dataset.fiscalAction, action.dataset.id);
    });
    $("#fx-view-dialog")?.addEventListener("click", (event) => {
      if (event.target === event.currentTarget) return event.currentTarget.close();
      if (event.target.closest("[data-fx-close]")) return event.currentTarget.close();
      const action = event.target.closest("[data-fiscal-action]");
      if (action) runAction(action.dataset.fiscalAction, action.dataset.id);
    });

    $("#fx-competence")?.addEventListener("change", (event) => changeCompetence(event.target.value));
    $("#fx-env-toggle")?.addEventListener("change", (event) => { state.env = event.target.checked ? "production" : "restricted"; renderEnv(); });
    $$('input[name="fxApiEnv"]').forEach((radio) => radio.addEventListener("change", () => { if (radio.checked) { state.env = radio.value; renderEnv(); } }));

    // Importação
    $("#fiscal-pick-file")?.addEventListener("click", (event) => { event.stopPropagation(); $("#fiscal-file")?.click(); });
    $("#fiscal-file")?.addEventListener("change", (event) => {
      state.file = event.target.files?.[0] || null; state.encoded = null; state.preview = null; state.mapping = null;
      $("#fiscal-file-name").textContent = state.file ? `${state.file.name} · ${(state.file.size / 1024 / 1024).toFixed(2)} MB` : "Formatos aceitos: CSV ou XLSX (máx. 25 MB)";
      $("#fx-import-flow").classList.toggle("hidden", !state.file);
      $("#fiscal-preview-btn").disabled = !state.file; $("#fiscal-import-btn").disabled = true;
      $("#fiscal-preview")?.classList.add("hidden"); $("#fiscal-mapping")?.classList.add("hidden");
      setStatus($("#fiscal-import-status"), "");
      if (state.file) previewFile();
    });
    $("#fiscal-service-date")?.addEventListener("change", () => { $("#fiscal-import-btn").disabled = true; });
    const drop = $("#fiscal-dropzone");
    ["dragenter", "dragover"].forEach((name) => drop?.addEventListener(name, (event) => { event.preventDefault(); drop.classList.add("is-drag"); }));
    ["dragleave", "drop"].forEach((name) => drop?.addEventListener(name, (event) => { event.preventDefault(); drop.classList.remove("is-drag"); }));
    drop?.addEventListener("drop", (event) => { const file = event.dataTransfer?.files?.[0]; if (!file) return; const transfer = new DataTransfer(); transfer.items.add(file); $("#fiscal-file").files = transfer.files; $("#fiscal-file").dispatchEvent(new Event("change")); });
    $("#fiscal-preview-btn")?.addEventListener("click", previewFile);
    $("#fiscal-import-btn")?.addEventListener("click", commitFile);
    $("#fiscal-mapping")?.addEventListener("change", () => { $("#fiscal-import-btn").disabled = true; });

    // Emitir
    $("#fx-emit-filter")?.addEventListener("click", applyEmitFilters);
    $("#fx-emit-clear")?.addEventListener("click", clearEmitFilters);
    ["#fx-emit-competence", "#fx-emit-country", "#fx-emit-status"].forEach((s) => $(s)?.addEventListener("change", applyEmitFilters));
    $("#fx-emit-search")?.addEventListener("keydown", (event) => { if (event.key === "Enter") applyEmitFilters(); });
    $("#fx-emit-size")?.addEventListener("change", (event) => { state.emit.size = Number(event.target.value); state.emit.page = 1; loadEmit(); });
    $("#fx-emit-body")?.addEventListener("change", (event) => {
      const box = event.target.closest('[data-fx-pick="emit"]');
      if (!box) return;
      if (state.emit.all) { state.emit.all = false; (state.emit.data?.drafts || []).forEach((d) => state.emit.selected.add(d.id)); }
      if (box.checked) state.emit.selected.add(box.value); else state.emit.selected.delete(box.value);
      box.closest("tr").classList.toggle("is-selected", box.checked);
      renderEmitSelection();
    });
    const pageToggle = (checked) => {
      state.emit.all = false;
      (state.emit.data?.drafts || []).forEach((d) => (checked ? state.emit.selected.add(d.id) : state.emit.selected.delete(d.id)));
      renderEmit();
    };
    $("#fx-emit-all")?.addEventListener("change", (event) => pageToggle(event.target.checked));
    $("#fx-emit-all-foot")?.addEventListener("change", (event) => { if (event.target.checked) { state.emit.all = true; renderEmit(); } else { state.emit.all = false; state.emit.selected.clear(); renderEmit(); } });
    $("#fx-emit-mark-all")?.addEventListener("click", () => { state.emit.all = true; renderEmit(); });
    $("#fx-emit-unmark")?.addEventListener("click", () => { state.emit.all = false; state.emit.selected.clear(); renderEmit(); });
    $("#fx-emit-delete")?.addEventListener("click", () => deleteSelected("emit"));
    $("#fx-confirm-check")?.addEventListener("change", renderEmitSelection);
    $("#fx-emit-selected-btn")?.addEventListener("click", emitSelected);
    $("#fx-fix-apply")?.addEventListener("click", () => fixSelected({ lookupCnpj: false }));
    $("#fx-fix-cnpj")?.addEventListener("click", () => fixSelected({ lookupCnpj: true }));

    // Notas
    $("#fx-notes-filter")?.addEventListener("click", applyNotesFilters);
    $("#fx-notes-clear")?.addEventListener("click", clearNotesFilters);
    ["#fx-notes-competence", "#fiscal-filter-status", "#fx-notes-country", "#fx-notes-from", "#fx-notes-to"].forEach((s) => $(s)?.addEventListener("change", applyNotesFilters));
    $("#fiscal-filter-search")?.addEventListener("keydown", (event) => { if (event.key === "Enter") applyNotesFilters(); });
    $("#fx-notes-size")?.addEventListener("change", (event) => { state.notes.size = Number(event.target.value); state.notes.page = 1; loadNotes(); });
    $("#fiscal-notes-body")?.addEventListener("change", (event) => {
      const box = event.target.closest('[data-fx-pick="notes"]');
      if (!box) return;
      if (box.checked) state.notes.selected.add(box.value); else state.notes.selected.delete(box.value);
      box.closest("tr").classList.toggle("is-selected", box.checked);
      renderNotesSelection();
    });
    const notesPage = (checked) => { (state.notes.data?.drafts || []).forEach((d) => (checked ? state.notes.selected.add(d.id) : state.notes.selected.delete(d.id))); renderNotes(); };
    $("#fx-notes-all")?.addEventListener("change", (event) => notesPage(event.target.checked));
    $("#fx-notes-all-foot")?.addEventListener("change", (event) => notesPage(event.target.checked));
    $("#fx-notes-cancel")?.addEventListener("click", cancelSelected);
    $("#fx-notes-delete")?.addEventListener("click", () => deleteSelected("notes"));
    $("#fx-notes-download")?.addEventListener("click", downloadSelected);

    // Relatórios
    $("#fiscal-export")?.addEventListener("click", () => exportMonth());
    $("#fx-export-pdf")?.addEventListener("click", exportPdf);
    $("#fx-package")?.addEventListener("click", exportPackage);

    // Configurações
    const profileForm = $("#fiscal-profile-form");
    setSettingsSection(profileForm?.dataset.activeSettingsSection || "company");
    profileForm?.addEventListener("submit", saveProfile);
    profileForm?.addEventListener("change", (event) => {
      if (event.target.name === "fxApiEnv" || event.target.id === "fiscal-cert-file" || event.target.id === "fiscal-cert-password") return;
      if (["taxRegime", "totalsMode"].includes(event.target.name)) syncProfileVisibility();
      renderSettingsSummary();
      // Qualquer mudança fiscal pede nova confirmação do contador.
      if (event.target.name !== "accountantConfirmed" && profileForm.elements.accountantConfirmed.checked) {
        profileForm.elements.accountantConfirmed.checked = false;
        setStatus($("#fiscal-profile-status"), "A configuração mudou: confirme de novo com o contador antes de salvar.");
      }
    });
    profileForm?.addEventListener("input", (event) => { if (["nbsCode", "issRate"].includes(event.target.name)) renderSettingsSummary(); });
    $("#fiscal-cert-file")?.addEventListener("change", () => { state.cert = null; const b = $("#fx-cert-badge"); b.textContent = "Novo arquivo não salvo"; b.className = "fx-badge amber"; });
    $("#fiscal-cert-remove")?.addEventListener("click", removeCertificate);
    $("#fiscal-cnpj-lookup")?.addEventListener("click", lookupCnpj);
    $("#fiscal-uf")?.addEventListener("change", (event) => fillCityOptions(event.target.value));
    $("#fiscal-city")?.addEventListener("change", updateCityCode);
    $("#fiscal-service-preset")?.addEventListener("change", syncServiceCode);
    $("#fiscal-service-other")?.addEventListener("input", syncServiceCode);
    $("#fiscal-cert-test")?.addEventListener("click", testCertificate);
    $("#fiscal-municipality-check")?.addEventListener("click", checkMunicipality);
    $("#fiscal-edit-form")?.addEventListener("submit", saveEdit);
    $("#fiscal-edit-cnpj")?.addEventListener("click", fillEditFromCnpj);
    // Ao digitar num campo destacado, tira o destaque dele.
    $("#fiscal-edit-form")?.addEventListener("input", (event) => {
      if (String(event.target.value || "").trim()) event.target.closest("label.is-missing")?.classList.remove("is-missing");
    });
    $("#fiscal-edit-form")?.elements.country?.addEventListener("input", syncEditVisibility);
    $("#fiscal-edit-cancel")?.addEventListener("click", () => $("#fiscal-edit-dialog")?.close());
    $("#fiscal-edit-x")?.addEventListener("click", () => $("#fiscal-edit-dialog")?.close());

    setTab("overview");
  }

  document.addEventListener("DOMContentLoaded", wire);
  window.FiscalModule = { load, refresh: () => load(true) };
})();
