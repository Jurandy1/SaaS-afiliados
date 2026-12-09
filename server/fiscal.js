"use strict";

const crypto = require("crypto");
const https = require("https");
const zlib = require("zlib");
const forge = require("node-forge");
const municipalityIbge = require("municipios-ibge");
const { unzipSync, zipSync, strFromU8, strToU8 } = require("fflate");
const { DOMParser } = require("@xmldom/xmldom");
const { SignedXml } = require("xml-crypto");
const { validateXML } = require("xmllint-wasm");
const { getSupabaseAdmin, requireUserId } = require("./auth");

const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_CERT_BYTES = 2 * 1024 * 1024;
const NFSE_NS = "http://www.sped.fazenda.gov.br/nfse";
const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
const C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const OFFICIAL_ENDPOINTS = {
  restricted: {
    sefin: { hostname: "sefin.producaorestrita.nfse.gov.br", base: "/API/SefinNacional" },
    adn: { hostname: "adn.producaorestrita.nfse.gov.br", base: "" },
    tpAmb: "2",
  },
  production: {
    sefin: { hostname: "sefin.nfse.gov.br", base: "/SefinNacional" },
    adn: { hostname: "adn.nfse.gov.br", base: "" },
    tpAmb: "1",
  },
};
// opSimpNac do leiaute 1.01: 1 = não optante, 2 = MEI, 3 = ME/EPP optante.
const TAX_REGIMES = {
  MEI: 2,
  "Simples Nacional": 3,
  "Lucro Presumido": 1,
  "Lucro Real": 1,
  "Outro não optante": 1,
};
const DRAFT_STATUSES = ["pending", "ready", "approved", "submitting", "homologating", "authorized", "homologated", "rejected", "uncertain", "cancelled"];
const MUNICIPAL_CHECK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OFFICIAL_XSD_URL = "https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/esquemas-xsd-v1.01-20260209.zip";
const BUNDLED_XSD_FILE = "nfse-esquemas-xsd-v1.01-20260209.zip";
// A produção restrita já usa o pacote de 24/11/2026 (finNFSe e indDest
// obrigatórios no infDPS). A produção segue no pacote atual até a Receita virar;
// FISCAL_RTC_LAYOUT_PRODUCTION=1 passa a produção para o leiaute novo.
const RESTRICTED_XSD_FILE = "nfse-esquemas-xsd-prodrest-v1.01-20261124.zip";
const officialSchemasPromises = new Map();

function rtcLayout(environment) {
  return environment === "restricted" || process.env.FISCAL_RTC_LAYOUT_PRODUCTION === "1";
}

const FIELD_ALIASES = {
  name: [
    "razao social do vendedor", "razao social", "nome do vendedor", "nome da loja",
    "seller legal name", "seller name", "shop name", "nome",
  ],
  document: [
    "cpf cnpj", "cnpj cpf", "cnpj", "cpf", "documento", "tax id",
    "identificacao fiscal", "foreign tax id", "seller cnpj", "seller cpf",
  ],
  value: [
    "comissao total do vendedor", "comissao extra", "comissao do vendedor",
    "taxa total da mcn", "total seller commission", "seller commission",
    "valor da nota", "valor",
  ],
  competence: [
    "mes de conclusao", "mes de competencia", "competencia", "mes",
    "completed month", "month of completion", "completion month",
  ],
  shopId: ["shop id", "id da loja", "id loja", "seller id", "shopid"],
  email: ["e mail", "email", "email do vendedor", "email de contato", "contact email"],
  country: ["pais do vendedor", "pais", "country", "codigo do pais", "seller country"],
  originalAddress: ["endereco do vendedor", "endereco original", "seller address"],
  zip: ["cep", "postal code", "zip"],
  street: ["logradouro", "endereco", "address"],
  number: ["numero", "numero endereco"],
  district: ["bairro"],
  city: ["municipio", "cidade", "city"],
  state: ["uf", "estado", "state"],
  municipalityCode: ["codigo ibge", "codigo do municipio", "municipio ibge", "ibge"],
};

const REQUIRED_MAPPING = ["name", "value", "competence"];
// Endereço da empresa do afiliado: cadastro e relatórios (a DPS usa o cadastro nacional pelo CNPJ).
const COMPANY_ADDRESS_FIELDS = ["stateRegistration", "companyZip", "companyStreet", "companyNumber", "companyComplement", "companyDistrict"];
const PROFILE_FIELDS = [
  "legalName", "tradeName", "cnpj", "municipalRegistration", "municipalityCode",
  "taxRegime", "simpleOption", "simpleAssessmentRegime", "specialTaxRegime",
  "serviceCode", "municipalServiceCode", "nbsCode", "descriptionTemplate", "series",
  "issTaxation", "issRetention", "issRate", "totalsMode", "approximateTaxPct",
  "approximateFederalPct", "approximateStatePct", "approximateMunicipalPct",
  "pisCofinsCst", "pisRate", "cofinsRate", "pisCofinsRetention",
  "irrfRetentionPct", "csllRetentionPct", "cpRetentionPct",
  "competenceRule", "ibscbsStatus", "accountantConfirmed",
  ...COMPANY_ADDRESS_FIELDS,
  "foreignServiceMode", "foreignRelationship", "foreignCurrency", "foreignSupportProvider",
  "foreignSupportRecipient", "foreignTemporaryGoods", "foreignShareMdic", "foreignIssTaxation",
];

function simpleOptionFor(taxRegime) {
  return TAX_REGIMES[taxRegime] || 3;
}

function optionalPct(value) {
  if (value === "" || value == null) return null;
  const number = Number(String(value).replace(",", "."));
  return Number.isFinite(number) ? Math.max(0, Math.min(100, number)) : null;
}

function pctText(value) {
  return value == null ? "" : String(value);
}

function fiscalError(message, code = "FISCAL_ERROR", status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function onlyDigits(value) {
  return String(value || "").replace(/\D/g, "");
}

function validDocument(value) {
  const document = onlyDigits(value);
  if (![11, 14].includes(document.length) || /^(\d)\1+$/.test(document)) return false;
  const weights = document.length === 11
    ? [[10, 9, 8, 7, 6, 5, 4, 3, 2], [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]]
    : [[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]];
  return weights.every((list, index) => {
    const count = document.length - 2 + index;
    const sum = list.reduce((total, weight, i) => total + Number(document[i]) * weight, 0);
    const remainder = sum % 11;
    const digit = remainder < 2 ? 0 : 11 - remainder;
    return Number(document[count]) === digit;
  });
}

function parseMoneyToCents(value) {
  let raw = String(value ?? "").replace(/R\$/gi, "").replace(/\s/g, "");
  if (raw.includes(",")) raw = raw.replace(/\./g, "").replace(",", ".");
  const number = Number(raw);
  if (!Number.isFinite(number) || Math.abs(number) > 9_999_999_999.99) {
    throw fiscalError("Valor inválido. Use, por exemplo, 123,45.", "INVALID_AMOUNT");
  }
  return Math.round(number * 100);
}

function normalizeCompetence(value) {
  const text = String(value || "").trim();
  const months = { jan: 1, feb: 2, fev: 2, mar: 3, apr: 4, abr: 4, may: 5, mai: 5, jun: 6, jul: 7, aug: 8, ago: 8, sep: 9, set: 9, oct: 10, out: 10, nov: 11, dec: 12, dez: 12 };
  let match = text.match(/^([A-Za-zÀ-ÿ]{3})\s+(\d{4})$/);
  if (match && months[normalize(match[1])]) return `${match[2]}-${String(months[normalize(match[1])]).padStart(2, "0")}`;
  match = text.match(/^(\d{4})[-/](\d{1,2})$/);
  if (match) return `${match[1]}-${String(Number(match[2])).padStart(2, "0")}`;
  match = text.match(/^(\d{1,2})[/.\-](\d{4})$/);
  if (match) return `${match[2]}-${String(Number(match[1])).padStart(2, "0")}`;
  return text;
}

function splitCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i += 1; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      row.push(cell); cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell); cell = "";
      if (row.some((item) => String(item).trim())) rows.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  row.push(cell);
  if (row.some((item) => String(item).trim())) rows.push(row);
  return rows;
}

function detectDelimiter(text) {
  const sample = String(text).slice(0, 12000);
  const candidates = [";", ",", "\t"];
  let best = ";";
  let bestScore = -1;
  for (const candidate of candidates) {
    const lines = sample.split(/\r?\n/).slice(0, 8);
    const counts = lines.map((line) => splitCsv(line, candidate)[0]?.length || 0);
    const score = counts.filter((count) => count >= 3).length * 100 + Math.max(...counts, 0);
    if (score > bestScore) { best = candidate; bestScore = score; }
  }
  return best;
}

function childElements(node, name) {
  const result = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (!name || child.localName === name)) result.push(child);
  }
  return result;
}

function descendants(node, name) {
  const result = [];
  const visit = (current) => {
    for (const child of childElements(current)) {
      if (child.localName === name) result.push(child);
      visit(child);
    }
  };
  visit(node);
  return result;
}

function xlsxRows(buffer) {
  let files;
  try { files = unzipSync(new Uint8Array(buffer)); }
  catch (_) { throw fiscalError("Planilha XLSX inválida.", "INVALID_XLSX"); }
  const total = Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0);
  if (total > 80 * 1024 * 1024) throw fiscalError("A planilha descompactada excede 80 MB.", "XLSX_TOO_LARGE");
  const parser = new DOMParser();
  const xml = (name) => {
    if (!files[name]) throw fiscalError("Planilha XLSX incompleta.", "INVALID_XLSX");
    return parser.parseFromString(strFromU8(files[name]), "text/xml");
  };
  const shared = files["xl/sharedStrings.xml"]
    ? descendants(xml("xl/sharedStrings.xml"), "si").map((node) => descendants(node, "t").map((t) => t.textContent || "").join(""))
    : [];
  const workbook = xml("xl/workbook.xml");
  const firstSheet = descendants(workbook, "sheet")[0];
  if (!firstSheet) throw fiscalError("A planilha não tem abas.", "INVALID_XLSX");
  const relId = firstSheet.getAttribute("r:id") || firstSheet.getAttribute("id");
  const rels = xml("xl/_rels/workbook.xml.rels");
  const relation = descendants(rels, "Relationship").find((node) => node.getAttribute("Id") === relId);
  if (!relation) throw fiscalError("Não foi possível ler a primeira aba.", "INVALID_XLSX");
  let target = relation.getAttribute("Target").replace(/^\//, "");
  if (!target.startsWith("xl/")) target = `xl/${target.replace(/^\.\//, "")}`;
  const sheet = xml(target);
  return descendants(sheet, "row").map((row) => {
    const values = new Map();
    let max = 0;
    for (const cell of childElements(row, "c")) {
      const letters = (cell.getAttribute("r") || "A1").replace(/[^A-Z]/gi, "").toUpperCase();
      let index = 0;
      for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
      if (index > 256) throw fiscalError("A planilha excede 256 colunas.", "XLSX_TOO_WIDE");
      const valueNode = childElements(cell, "v")[0];
      const inline = descendants(cell, "t").map((node) => node.textContent || "").join("");
      let value = valueNode?.textContent || inline || "";
      if (cell.getAttribute("t") === "s" && value !== "") value = shared[Number(value)] ?? "";
      values.set(Math.max(index - 1, 0), value);
      max = Math.max(max, index);
    }
    return Array.from({ length: max }, (_, i) => String(values.get(i) ?? ""));
  }).filter((row) => row.some((value) => value.trim()));
}

function decodeImport(payload) {
  let buffer;
  try { buffer = Buffer.from(String(payload.content || ""), "base64"); }
  catch (_) { throw fiscalError("O arquivo não foi recebido corretamente.", "INVALID_FILE"); }
  if (!buffer.length || buffer.length > MAX_IMPORT_BYTES) throw fiscalError("Use um arquivo de até 25 MB.", "FILE_TOO_LARGE");
  const filename = String(payload.filename || "").split(/[\\/]/).pop().slice(0, 180);
  let rows;
  if (/\.xlsx$/i.test(filename)) rows = xlsxRows(buffer);
  else if (/\.csv$/i.test(filename)) {
    let text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    if (text.includes("�")) text = new TextDecoder("windows-1252").decode(buffer);
    rows = splitCsv(text, detectDelimiter(text));
  } else throw fiscalError("Escolha o relatório fiscal da Shopee em CSV ou XLSX.", "UNSUPPORTED_FILE");
  if (rows.length > 50001) throw fiscalError("O arquivo excede 50 mil linhas.", "TOO_MANY_ROWS");
  const headerIndex = rows.slice(0, 20).findIndex((row) => row.filter((value) => String(value).trim()).length >= 3);
  if (headerIndex < 0) throw fiscalError("Não encontramos um cabeçalho com pelo menos três colunas.", "HEADER_NOT_FOUND");
  const headers = rows[headerIndex].map((value) => String(value).trim());
  if (new Set(headers).size !== headers.length) throw fiscalError("Há títulos de coluna repetidos.", "DUPLICATE_HEADERS");
  const records = rows.slice(headerIndex + 1).map((row, index) => ({
    line: headerIndex + index + 2,
    values: Object.fromEntries(headers.map((header, i) => [header, String(row[i] ?? "").trim()])),
  })).filter((record) => Object.values(record.values).some(Boolean));
  if (!records.length) throw fiscalError("O arquivo não contém linhas de dados.", "EMPTY_FILE");
  return { buffer, filename, headers, records };
}

function inferMapping(headers) {
  const mapping = {};
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    const found = headers.filter((header) => aliases.includes(normalize(header)));
    if (found.length === 1) mapping[field] = found[0];
  }
  const normalized = Object.fromEntries(headers.map((header) => [normalize(header), header]));
  if (
    (normalized["cnpj do vendedor"] && normalized["cpf do vendedor"] && normalized["identificacao fiscal estrangeira"])
    || (normalized["seller cnpj"] && normalized["seller cpf"] && normalized["foreign tax id"])
  ) {
    mapping.document = "__shopee_documents__";
    mapping.name = normalized["razao social do vendedor"] || normalized["seller legal name"] || normalized["nome da loja"] || normalized["shop name"];
  }
  return mapping;
}

function splitShopeeAddress(data) {
  if (data.country !== "BR" || !data.originalAddress) return;
  const parts = data.originalAddress.split(",");
  if (parts.length < 3) return;
  const tail = parts.slice(-2).map((item) => item.trim());
  const cityState = tail[0].split(/\s+-\s+/);
  const zip = onlyDigits(tail[1]);
  if (cityState.length < 2 || zip.length !== 8) return;
  const stateNames = { acre: "AC", alagoas: "AL", amapa: "AP", amazonas: "AM", bahia: "BA", ceara: "CE", "distrito federal": "DF", "espirito santo": "ES", goias: "GO", maranhao: "MA", "mato grosso": "MT", "mato grosso do sul": "MS", "minas gerais": "MG", para: "PA", paraiba: "PB", parana: "PR", pernambuco: "PE", piaui: "PI", "rio de janeiro": "RJ", "rio grande do norte": "RN", "rio grande do sul": "RS", rondonia: "RO", roraima: "RR", "santa catarina": "SC", "sao paulo": "SP", sergipe: "SE", tocantins: "TO" };
  const stateSource = cityState.pop() || "";
  const state = stateNames[normalize(stateSource)] || String(stateSource).toUpperCase();
  const prefix = parts.slice(0, -2).join(",").split(",").map((item) => item.trim());
  data.city ||= cityState.join(" - ").trim();
  data.state ||= state;
  data.zip ||= zip;
  data.street ||= prefix[0] || "";
  // Alguns vêm como "Rua X, 223 - Bairro, Cidade - UF, CEP" (número e bairro juntos).
  const numberAndDistrict = String(prefix[1] || "").match(/^(.*?)\s+-\s+(.+)$/);
  data.number ||= numberAndDistrict ? numberAndDistrict[1].trim() : prefix[1] || "";
  if (!data.district && prefix[2]) {
    data.district = prefix[2].replace(/^.*?\s*-\s*/, "").trim();
  }
  if (!data.district && numberAndDistrict) data.district = numberAndDistrict[2].trim();
  data.municipalityCode ||= municipalityIbge(data.state, data.city)
    || (data.state === "SP" && normalize(data.city) === "mogi mirim" ? "3530805" : "");
}

function isRealDate(value) {
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function foreignAddressParts(data) {
  return [data.postalCode || data.zip, data.stateProvince || data.state, data.city, data.street, data.number, data.district]
    .map((value) => String(value || "").trim());
}

function validateRecipient(data, cents) {
  const issues = [];
  const warnings = [];
  if (!data.name) issues.push("Informe nome ou razão social.");
  if (data.country === "BR") {
    data.document = onlyDigits(data.document);
    if (!validDocument(data.document)) issues.push("CPF/CNPJ inválido ou ausente.");
    if (onlyDigits(data.zip).length !== 8) issues.push("Informe um CEP com 8 dígitos.");
    if (!/^(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)$/.test(data.state)) issues.push("Informe uma UF válida.");
    if (!/^\d{7}$/.test(onlyDigits(data.municipalityCode))) issues.push("Informe o código IBGE do município da loja.");
  } else {
    data.document = String(data.document || "").trim();
    if (!/^[A-Z0-9.\-/]{1,40}$/i.test(data.document)) issues.push("Informe a identificação fiscal estrangeira.");
    if (!/^[A-Z]{2}$/.test(data.country) || data.country === "BR") issues.push("Informe o país estrangeiro no padrão ISO2.");
    // O endereço do tomador estrangeiro é opcional no leiaute nacional; o relatório
    // da Shopee traz só um texto livre (em chinês, por exemplo). Ou vai completo ou não vai.
    const filled = foreignAddressParts(data).filter(Boolean).length;
    if (filled && filled < 6) issues.push("Complete o endereço estrangeiro (código postal, província, cidade, logradouro, número e bairro) ou deixe todos em branco.");
  }
  if (data.country === "BR") {
    if (!data.street) issues.push("Informe o logradouro.");
    if (!data.number) issues.push("Informe o número do endereço.");
    if (!data.district) issues.push("Informe o bairro.");
    if (!data.city) issues.push("Informe a cidade.");
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(data.competence)) issues.push("Competência inválida.");
  else if (data.serviceDate && (!/^\d{4}-\d{2}-\d{2}$/.test(data.serviceDate) || data.serviceDate.slice(0, 7) !== data.competence || !isRealDate(data.serviceDate))) {
    issues.push("A data da prestação precisa ser uma data válida dentro do mês da competência.");
  }
  if (!Number.isInteger(cents) || cents <= 0) issues.push("O valor precisa ser maior que zero.");
  // E-mail da loja é opcional: o afiliado baixa a nota no painel (não enviamos à loja por padrão).
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) warnings.push("Confira o e-mail do tomador (opcional).");
  return { issues: [...new Set(issues)], warnings: [...new Set(warnings)] };
}

function prepareImport(payload) {
  const parsed = decodeImport(payload);
  const inferred = inferMapping(parsed.headers);
  const mapping = { ...inferred, ...(payload.mapping || {}) };
  const needsMapping = REQUIRED_MAPPING.some((field) => !mapping[field]) || !mapping.document;
  if (needsMapping) {
    return {
      needsMapping: true,
      filename: parsed.filename,
      headers: parsed.headers,
      mapping,
      rows: parsed.records.length,
      examples: parsed.records.slice(0, 3),
    };
  }
  for (const [field, header] of Object.entries(mapping)) {
    if (header && header !== "__shopee_documents__" && !parsed.headers.includes(header)) {
      throw fiscalError(`A coluna escolhida para ${field} não existe.`, "INVALID_MAPPING");
    }
  }
  const serviceDate = String(payload.serviceDate || "").trim();
  if (serviceDate && (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate) || !isRealDate(serviceDate))) {
    throw fiscalError("Informe a data da prestação no formato AAAA-MM-DD.", "INVALID_SERVICE_DATE");
  }
  const groups = new Map();
  const seen = new Set();
  let duplicates = 0;
  for (const record of parsed.records) {
    const signature = parsed.headers.map((header) => record.values[header] || "").join("\u001f");
    if (seen.has(signature)) { duplicates += 1; continue; }
    seen.add(signature);
    const data = {};
    for (const field of Object.keys(FIELD_ALIASES)) data[field] = String(record.values[mapping[field]] || "").trim();
    if (mapping.document === "__shopee_documents__") {
      const normalized = Object.fromEntries(Object.entries(record.values).map(([key, value]) => [normalize(key), value]));
      const country = String(data.country || "BR").toUpperCase();
      const candidates = country === "BR" || !country
        ? [normalized["cnpj do vendedor"], normalized["seller cnpj"], normalized["cpf do vendedor"], normalized["seller cpf"]]
        : [normalized["identificacao fiscal estrangeira"], normalized["foreign tax id"]];
      data.document = candidates.find(Boolean) || "";
      data.name ||= normalized["razao social do vendedor"] || normalized["seller legal name"] || normalized["nome da loja"] || normalized["shop name"] || "";
      data.shopName ||= normalized["nome da loja"] || normalized["shop name"] || "";
    }
    data.country = ["", "BRASIL", "BRAZIL", "BRA", "1058"].includes(String(data.country).toUpperCase()) ? "BR" : String(data.country).toUpperCase();
    data.state = String(data.state || "").toUpperCase();
    data.competence = normalizeCompetence(data.competence);
    if (serviceDate) data.serviceDate = serviceDate;
    splitShopeeAddress(data);
    let cents = 0;
    let amountError = null;
    try { cents = parseMoneyToCents(data.value); }
    catch (err) { amountError = err.message; }
    const validation = validateRecipient(data, cents);
    if (amountError) validation.issues.push(amountError);
    // Uma nota por loja: cada linha do relatório da Shopee é a comissão de uma loja
    // (o mesmo CNPJ pode ter várias). Sem ID da loja, agrupa por documento.
    data.shopId = String(data.shopId || "").trim();
    const key = `${data.country}|${data.document || `line-${record.line}`}|${data.shopId}|${data.competence}`;
    if (!groups.has(key)) groups.set(key, { recipient: data, amountCents: 0, sourceLines: [], issues: [], warnings: [] });
    const group = groups.get(key);
    group.amountCents += cents;
    group.sourceLines.push(record.line);
    group.issues = [...new Set([...group.issues, ...validation.issues])];
    group.warnings = [...new Set([...group.warnings, ...validation.warnings])];
    if (group.sourceLines.length === 2) {
      group.warnings = [...new Set([...group.warnings, "A mesma loja aparece em mais de uma linha: os valores foram somados nesta nota."])];
    }
  }
  const drafts = [...groups.values()];
  return {
    needsMapping: false,
    filename: parsed.filename,
    digest: crypto.createHash("sha256").update(parsed.buffer).digest("hex"),
    headers: parsed.headers,
    mapping,
    serviceDate: serviceDate || null,
    rows: parsed.records.length,
    duplicates,
    totalCents: drafts.reduce((sum, draft) => sum + draft.amountCents, 0),
    ready: drafts.filter((draft) => !draft.issues.length).length,
    pending: drafts.filter((draft) => draft.issues.length).length,
    foreign: drafts.filter((draft) => draft.recipient.country !== "BR").length,
    drafts,
  };
}

function publicProfile(row) {
  if (!row) return null;
  const taxRegime = TAX_REGIMES[row.tax_regime] ? row.tax_regime : "Simples Nacional";
  // Comércio exterior: o que vale para afiliado Shopee já vem preenchido; a tributação do ISS fica com o contador.
  const foreign = { ...FOREIGN_RECOMMENDED, ...(row.foreign_defaults || {}) };
  return {
    legalName: row.legal_name || "",
    tradeName: row.trade_name || "",
    cnpj: row.cnpj || "",
    municipalRegistration: row.municipal_registration || "",
    // false quando a Sefin recusou a IM (E0120: o CNC do município não tem dados complementares).
    imInDps: row.im_in_dps !== false,
    municipalityCode: row.municipality_code || "",
    taxRegime,
    simpleOption: simpleOptionFor(taxRegime),
    simpleAssessmentRegime: Number(row.simple_assessment_regime || 1),
    specialTaxRegime: Number(row.special_tax_regime || 0),
    serviceCode: row.service_code || "",
    municipalServiceCode: row.municipal_service_code || "",
    nbsCode: row.nbs_code || "",
    descriptionTemplate: row.description_template || "Serviços de divulgação de produtos como afiliado Shopee, referentes a {mes}/{ano}.",
    series: row.series || "49999",
    nextDpsNumber: Number(row.next_dps_number || 1),
    nextTestDpsNumber: Number(row.next_test_dps_number || 1),
    issTaxation: Number(row.iss_taxation || 1),
    issRetention: Number(row.iss_retention || (row.iss_withheld ? 2 : 1)),
    issWithheld: Number(row.iss_retention || (row.iss_withheld ? 2 : 1)) === 2,
    issRate: pctText(row.iss_rate),
    totalsMode: row.totals_mode || "not_informed",
    approximateTaxPct: pctText(row.approximate_tax_pct),
    approximateFederalPct: pctText(row.approximate_federal_pct),
    approximateStatePct: pctText(row.approximate_state_pct),
    approximateMunicipalPct: pctText(row.approximate_municipal_pct),
    pisCofinsCst: row.pis_cofins_cst || "",
    pisRate: pctText(row.pis_rate),
    cofinsRate: pctText(row.cofins_rate),
    pisCofinsRetention: row.pis_cofins_retention == null ? "" : String(row.pis_cofins_retention),
    irrfRetentionPct: pctText(row.irrf_retention_pct),
    csllRetentionPct: pctText(row.csll_retention_pct),
    cpRetentionPct: pctText(row.cp_retention_pct),
    competenceRule: ["last_day", "per_import"].includes(row.competence_rule) ? row.competence_rule : "",
    foreignDefaults: foreign,
    ...Object.fromEntries(COMPANY_ADDRESS_FIELDS.map((key) => [key, String(row.company_address?.[key] ?? "")])),
    ...Object.fromEntries(FOREIGN_FIELDS.map((key) => [key, foreign[key] == null ? "" : String(foreign[key])])),
    ibscbsStatus: row.ibscbs_status || "pending",
    accountantConfirmed: Boolean(row.accountant_confirmed_at),
    accountantConfirmedAt: row.accountant_confirmed_at || null,
    municipalCheck: row.municipal_params_checked_at ? {
      checkedAt: row.municipal_params_checked_at,
      environment: row.municipal_params?.environment || null,
      ok: Boolean(row.municipal_params?.ok),
      summary: row.municipal_params?.summary || null,
    } : null,
    // Opt-in: só envia e-mail à loja se o afiliado marcar. Padrão off.
    emailToRecipient: Boolean(row.company_address?.emailToRecipient),
    updatedAt: row.updated_at || null,
  };
}

function validPct(value) {
  return value === "" || value == null || (Number(value) >= 0 && Number(value) <= 100);
}

function validateProfile(profile, { production = false } = {}) {
  const issues = [];
  if (!profile.legalName) issues.push("Informe a razão social da sua empresa de afiliado.");
  if (!validDocument(profile.cnpj) || onlyDigits(profile.cnpj).length !== 14) issues.push("Informe um CNPJ válido (use o botão Buscar dados para preencher o resto).");
  if (!/^\d{7}$/.test(onlyDigits(profile.municipalityCode))) issues.push("Escolha a UF e o município da sua empresa de afiliado.");
  if (!/^\d{6}$/.test(onlyDigits(profile.serviceCode))) issues.push("Escolha o serviço prestado (código nacional).");
  if (profile.nbsCode && !/^\d{9}$/.test(onlyDigits(profile.nbsCode))) issues.push("O código NBS deve ter 9 dígitos.");
  if (!TAX_REGIMES[profile.taxRegime]) issues.push("Escolha o regime tributário: MEI, Simples Nacional (ME/EPP), Lucro Presumido, Lucro Real ou outro não optante.");
  const simpleOption = simpleOptionFor(profile.taxRegime);
  if (simpleOption === 3 && ![1, 2, 3].includes(Number(profile.simpleAssessmentRegime))) issues.push("Informe o regime de apuração do Simples Nacional.");
  if (![0, 1, 2, 3, 4, 5, 6, 9].includes(Number(profile.specialTaxRegime))) issues.push("Informe um regime especial de tributação válido.");
  if (![1, 2, 3, 4].includes(Number(profile.issTaxation))) issues.push("Informe a tributação do ISSQN.");
  if (![1, 2, 3].includes(Number(profile.issRetention))) issues.push("Informe o tipo de retenção do ISSQN.");
  if (!validPct(profile.issRate)) issues.push("A alíquota do ISS deve ficar entre 0 e 100%.");
  if (!["not_informed", "simple_rate", "percent"].includes(profile.totalsMode)) issues.push("Informe como os tributos aproximados serão declarados.");
  if (profile.totalsMode === "simple_rate" && simpleOption !== 3) issues.push("O percentual aproximado do Simples só pode ser usado por ME/EPP optante.");
  if (profile.totalsMode === "simple_rate" && !(Number(profile.approximateTaxPct) > 0 && Number(profile.approximateTaxPct) <= 100)) issues.push("Informe o percentual aproximado dos tributos do Simples.");
  if (profile.totalsMode === "percent" && ["approximateFederalPct", "approximateStatePct", "approximateMunicipalPct"].some((key) => profile[key] === "" || profile[key] == null || !validPct(profile[key]))) {
    issues.push("Informe os percentuais aproximados federal, estadual e municipal (0 a 100%).");
  }
  // PIS/COFINS próprios só existem fora do Simples; no Simples eles vão no DAS.
  if (profile.pisCofinsCst && simpleOption !== 1) issues.push("PIS/COFINS por CST só se aplica a empresa não optante do Simples.");
  if (profile.pisCofinsCst && !/^(0[0-9]|49|5[0-6]|6[0-7]|7[0-5]|98|99)$/.test(profile.pisCofinsCst)) issues.push("Informe um CST de PIS/COFINS válido.");
  if (["pisRate", "cofinsRate", "irrfRetentionPct", "csllRetentionPct", "cpRetentionPct"].some((key) => !validPct(profile[key]))) issues.push("Os percentuais de PIS, COFINS e retenções devem ficar entre 0 e 100%.");
  if ((profile.pisRate || profile.cofinsRate) && !profile.pisCofinsCst) issues.push("Informe o CST de PIS/COFINS para usar as alíquotas.");
  if (profile.pisCofinsRetention !== "" && profile.pisCofinsRetention != null && !/^[0-9]$/.test(String(profile.pisCofinsRetention))) issues.push("Informe um tipo de retenção de PIS/COFINS válido.");
  if (!["last_day", "per_import"].includes(profile.competenceRule)) issues.push("Escolha a data de competência: último dia do mês ou data informada na importação.");
  if (!profile.descriptionTemplate) issues.push("Informe a descrição do serviço.");
  if (!/^[1-9]\d{0,4}$/.test(String(profile.series || "")) || Number(profile.series) > 49999) issues.push("Informe uma série DPS entre 1 e 49999.");
  if (production && !profile.accountantConfirmed) issues.push("A configuração precisa ser confirmada pelo contador.");
  if (production) {
    const check = profile.municipalCheck;
    const fresh = check?.checkedAt && Date.now() - new Date(check.checkedAt).getTime() < MUNICIPAL_CHECK_MAX_AGE_MS;
    if (!check?.ok || !fresh || check.environment !== "production") issues.push("Consulte os parâmetros do município em produção (há menos de 30 dias) antes de emitir.");
  }
  if (production && profile.ibscbsStatus !== "not_applicable") {
    issues.push(profile.ibscbsStatus === "configured"
      ? "O caso exige campos IBS/CBS adicionais e permanece bloqueado nesta versão."
      : "Escolha o tratamento de IBS/CBS definido com o contador.");
  }
  return issues;
}

async function getProfile(userId = requireUserId()) {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("fiscal_profiles").select("*").eq("user_id", userId).maybeSingle();
  if (error && error.code !== "PGRST116") throw error;
  return publicProfile(data);
}

async function saveProfile(input, userId = requireUserId()) {
  const clean = {};
  for (const field of PROFILE_FIELDS) clean[field] = input[field];
  const foreignDefaults = {};
  for (const key of FOREIGN_FIELDS) {
    const value = String(clean[key] ?? "").trim();
    if (/^\d{1,3}$/.test(value)) foreignDefaults[key] = value;
  }
  const row = {
    user_id: userId,
    legal_name: String(clean.legalName || "").trim().slice(0, 180),
    trade_name: String(clean.tradeName || "").trim().slice(0, 180),
    cnpj: onlyDigits(clean.cnpj).slice(0, 14),
    municipal_registration: String(clean.municipalRegistration || "").trim().slice(0, 40),
    municipality_code: onlyDigits(clean.municipalityCode).slice(0, 7),
    tax_regime: TAX_REGIMES[clean.taxRegime] ? clean.taxRegime : "Simples Nacional",
    simple_option: simpleOptionFor(TAX_REGIMES[clean.taxRegime] ? clean.taxRegime : "Simples Nacional"),
    simple_assessment_regime: [1, 2, 3].includes(Number(clean.simpleAssessmentRegime)) ? Number(clean.simpleAssessmentRegime) : 1,
    special_tax_regime: [0, 1, 2, 3, 4, 5, 6, 9].includes(Number(clean.specialTaxRegime)) ? Number(clean.specialTaxRegime) : 0,
    service_code: onlyDigits(clean.serviceCode).slice(0, 6),
    municipal_service_code: String(clean.municipalServiceCode || "").trim().slice(0, 20),
    nbs_code: onlyDigits(clean.nbsCode).slice(0, 9),
    description_template: String(clean.descriptionTemplate || "").trim().slice(0, 1000),
    series: String(clean.series || "49999").replace(/\D/g, "").slice(0, 5) || "49999",
    iss_withheld: Number(clean.issRetention) === 2,
    iss_taxation: [1, 2, 3, 4].includes(Number(clean.issTaxation)) ? Number(clean.issTaxation) : 1,
    iss_retention: [1, 2, 3].includes(Number(clean.issRetention)) ? Number(clean.issRetention) : 1,
    iss_rate: optionalPct(clean.issRate),
    totals_mode: ["not_informed", "simple_rate", "percent"].includes(clean.totalsMode) ? clean.totalsMode : "not_informed",
    approximate_tax_pct: optionalPct(clean.approximateTaxPct),
    approximate_federal_pct: optionalPct(clean.approximateFederalPct),
    approximate_state_pct: optionalPct(clean.approximateStatePct),
    approximate_municipal_pct: optionalPct(clean.approximateMunicipalPct),
    pis_cofins_cst: /^\d{2}$/.test(String(clean.pisCofinsCst || "")) ? String(clean.pisCofinsCst) : "",
    pis_rate: optionalPct(clean.pisRate),
    cofins_rate: optionalPct(clean.cofinsRate),
    pis_cofins_retention: /^[0-9]$/.test(String(clean.pisCofinsRetention ?? "")) ? Number(clean.pisCofinsRetention) : null,
    irrf_retention_pct: optionalPct(clean.irrfRetentionPct),
    csll_retention_pct: optionalPct(clean.csllRetentionPct),
    cp_retention_pct: optionalPct(clean.cpRetentionPct),
    competence_rule: ["last_day", "per_import"].includes(clean.competenceRule) ? clean.competenceRule : "",
    foreign_defaults: foreignDefaults,
    company_address: {
      ...Object.fromEntries(COMPANY_ADDRESS_FIELDS.map((key) => [key, String(clean[key] ?? "").trim().slice(0, 120)])),
      emailToRecipient: Boolean(input.emailToRecipient),
    },
    ibscbs_status: ["pending", "not_applicable", "configured"].includes(clean.ibscbsStatus) ? clean.ibscbsStatus : "pending",
    updated_at: new Date().toISOString(),
  };
  const sb = getSupabaseAdmin();
  const { data: previous, error: previousError } = await sb.from("fiscal_profiles").select("*").eq("user_id", userId).maybeSingle();
  if (previousError && previousError.code !== "PGRST116") throw previousError;
  // Qualquer mudança fiscal relevante invalida a confirmação anterior do contador.
  const ignored = ["user_id", "updated_at", "legal_name", "trade_name", "description_template", "company_address"];
  const changed = !previous || Object.keys(row).filter((key) => !ignored.includes(key))
    .some((key) => JSON.stringify(previous[key] ?? null) !== JSON.stringify(row[key] ?? null));
  row.accountant_confirmed_at = clean.accountantConfirmed
    ? (!changed && previous?.accountant_confirmed_at ? previous.accountant_confirmed_at : new Date().toISOString())
    : null;
  // Mudou CNPJ, município ou IM: volta a mandar a IM até a Sefin dizer o contrário.
  if (previous && ["cnpj", "municipality_code", "municipal_registration"].some((key) => previous[key] !== row[key])) row.im_in_dps = true;
  if (previous && ["cnpj", "municipality_code", "service_code"].some((key) => previous[key] !== row[key])) {
    row.municipal_params = null;
    row.municipal_params_checked_at = null;
  }
  const { data, error } = await sb.from("fiscal_profiles").upsert(row, { onConflict: "user_id" }).select("*").single();
  if (error) throw error;
  const profile = publicProfile(data);
  await logEvent(userId, null, "profile_saved", { changed, accountantConfirmed: Boolean(row.accountant_confirmed_at) });
  return { profile, issues: validateProfile(profile) };
}

async function logEvent(userId, draftId, action, details = {}) {
  try {
    await getSupabaseAdmin().from("fiscal_events").insert({
      id: crypto.randomUUID(), user_id: userId, draft_id: draftId || null,
      action: String(action).slice(0, 60), details, created_at: new Date().toISOString(),
    });
  } catch (_) { /* a auditoria não derruba a operação principal */ }
}

const FOREIGN_FIELDS = ["foreignServiceMode", "foreignRelationship", "foreignCurrency", "foreignSupportProvider", "foreignSupportRecipient", "foreignTemporaryGoods", "foreignShareMdic", "foreignIssTaxation"];
const BRL_BACEN_CODE = "790";
const FOREIGN_RECOMMENDED = {
  foreignCurrency: "790",
  foreignServiceMode: "1",
  foreignRelationship: "0",
  foreignSupportProvider: "01",
  foreignSupportRecipient: "01",
  foreignTemporaryGoods: "1",
  foreignShareMdic: "0",
};

function money2(value) {
  return (Math.round(Number(value) * 100) / 100).toFixed(2);
}

// Termos de comércio exterior: o que o contador definiu no perfil vale para
// todos os tomadores estrangeiros, e a prévia pode sobrescrever caso a caso.
function foreignTerms(profile, recipient, cents) {
  const defaults = profile?.foreignDefaults || {};
  const pick = (key) => (recipient[key] !== undefined && recipient[key] !== "" ? recipient[key] : defaults[key]);
  const terms = Object.fromEntries(FOREIGN_FIELDS.map((key) => [key, pick(key) ?? ""]));
  terms.resultCountry = String(recipient.resultCountry || recipient.country || "").toUpperCase();
  terms.foreignAmount = recipient.foreignAmount !== undefined && recipient.foreignAmount !== ""
    ? Number(recipient.foreignAmount)
    : (String(terms.foreignCurrency) === BRL_BACEN_CODE ? cents / 100 : NaN);
  const issues = [];
  if (!["0", "1", "2", "3", "4"].includes(String(terms.foreignServiceMode))) issues.push("Defina o modo de prestação para tomador estrangeiro (comércio exterior).");
  if (!["0", "1", "2", "3", "4", "5", "6", "9"].includes(String(terms.foreignRelationship))) issues.push("Defina o vínculo entre as partes para tomador estrangeiro.");
  if (!/^\d{3}$/.test(String(terms.foreignCurrency))) issues.push("Defina a moeda do contrato pelo código BACEN de 3 dígitos (ex.: 790 para real).");
  if (!(terms.foreignAmount > 0)) issues.push("Informe o valor do serviço na moeda estrangeira.");
  if (!/^0[0-8]$/.test(String(terms.foreignSupportProvider))) issues.push("Defina o mecanismo de apoio ao prestador (comércio exterior).");
  if (!/^\d{2}$/.test(String(terms.foreignSupportRecipient))) issues.push("Defina o mecanismo de apoio ao tomador (comércio exterior).");
  if (!["0", "1", "2", "3"].includes(String(terms.foreignTemporaryGoods))) issues.push("Defina o vínculo com movimentação temporária de bens.");
  if (!["0", "1"].includes(String(terms.foreignShareMdic))) issues.push("Defina se os dados serão compartilhados com o MDIC.");
  if (!["1", "3"].includes(String(terms.foreignIssTaxation))) issues.push("Defina com o contador se o serviço ao exterior é tributável ou exportação.");
  if (String(terms.foreignIssTaxation) === "3" && !/^[A-Z]{2}$/.test(terms.resultCountry)) issues.push("Informe o país onde o resultado do serviço se verifica.");
  return { terms, issues };
}

// Problemas que dependem do perfil e não só do cliente (data e exterior).
function draftEmissionIssues(profile, draft) {
  const recipient = draft.recipient || {};
  const issues = [];
  if (recipient.country && recipient.country !== "BR") issues.push(...foreignTerms(profile, recipient, Number(draft.amount_cents ?? draft.amountCents)).issues);
  return issues;
}

function federalTaxesXml(profile, cents) {
  const base = cents / 100;
  const parts = [];
  const filled = (value) => value !== "" && value != null;
  if (profile.pisCofinsCst) {
    const hasRates = filled(profile.pisRate) && filled(profile.cofinsRate);
    const rates = hasRates
      ? `<vBCPisCofins>${money2(base)}</vBCPisCofins><pAliqPis>${Number(profile.pisRate).toFixed(2)}</pAliqPis><pAliqCofins>${Number(profile.cofinsRate).toFixed(2)}</pAliqCofins><vPis>${money2(base * Number(profile.pisRate) / 100)}</vPis><vCofins>${money2(base * Number(profile.cofinsRate) / 100)}</vCofins>`
      : "";
    const retention = filled(profile.pisCofinsRetention) ? `<tpRetPisCofins>${Number(profile.pisCofinsRetention)}</tpRetPisCofins>` : "";
    parts.push(`<piscofins><CST>${profile.pisCofinsCst}</CST>${rates}${retention}</piscofins>`);
  }
  const withheld = (tag, pct) => {
    if (!filled(pct) || !(Number(pct) > 0)) return;
    parts.push(`<${tag}>${money2(base * Number(pct) / 100)}</${tag}>`);
  };
  withheld("vRetCP", profile.cpRetentionPct);
  withheld("vRetIRRF", profile.irrfRetentionPct);
  withheld("vRetCSLL", profile.csllRetentionPct);
  return parts.length ? `<tribFed>${parts.join("")}</tribFed>` : "";
}

function totalsXml(profile) {
  if (profile.totalsMode === "simple_rate") return `<totTrib><pTotTribSN>${Number(profile.approximateTaxPct).toFixed(2)}</pTotTribSN></totTrib>`;
  if (profile.totalsMode === "percent") {
    return `<totTrib><pTotTrib><pTotTribFed>${Number(profile.approximateFederalPct).toFixed(2)}</pTotTribFed><pTotTribEst>${Number(profile.approximateStatePct).toFixed(2)}</pTotTribEst><pTotTribMun>${Number(profile.approximateMunicipalPct).toFixed(2)}</pTotTribMun></pTotTrib></totTrib>`;
  }
  // indTotTrib=0: não informar valores estimados (Decreto 8.264/2014). O grupo
  // totTrib é obrigatório no XSD e nunca pode ficar vazio.
  return "<totTrib><indTotTrib>0</indTotTrib></totTrib>";
}

function buildDpsXml(profile, draft, { environment = "2", series, number } = {}) {
  const productionIssues = validateProfile(profile || {}, { production: environment === "1" });
  if (productionIssues.length) throw fiscalError(productionIssues[0], "PROFILE_INCOMPLETE");
  const recipient = draft.recipient || {};
  // Leiaute novo: a loja tomadora é também a destinatária (indDest 0) e a nota é regular (finNFSe 0).
  const rtc = rtcLayout(environment === "1" ? "production" : "restricted");
  const cents = Number(draft.amount_cents);
  const validation = validateRecipient(recipient, cents);
  if (validation.issues.length) throw fiscalError(validation.issues[0], "DRAFT_HAS_ISSUES");
  const emissionIssues = draftEmissionIssues(profile, draft);
  if (emissionIssues.length) throw fiscalError(emissionIssues[0], "DRAFT_HAS_ISSUES");
  const isForeign = recipient.country !== "BR";
  const cleanCnpj = onlyDigits(profile.cnpj);
  const cleanSeries = String(series || profile.series || "49999");
  const dpsNumber = Number(number || 1);
  if (!Number.isSafeInteger(dpsNumber) || dpsNumber < 1 || dpsNumber > 999999999999999) throw fiscalError("Número da DPS inválido.", "INVALID_DPS_NUMBER");
  const dpsId = `DPS${onlyDigits(profile.municipalityCode)}2${cleanCnpj}${cleanSeries.padStart(5, "0")}${String(dpsNumber).padStart(15, "0")}`;
  const amount = money2(cents / 100);
  const description = renderDescription(profile.descriptionTemplate, draft.competence);
  // Sem data informada, a prestação é o último dia do mês da competência
  // (ou hoje, se o mês ainda não acabou).
  const serviceDate = recipient.serviceDate || defaultServiceDate(draft.competence);
  if (serviceDate > saoPauloIso().slice(0, 10)) throw fiscalError("A data de competência não pode ser futura. Emita depois do fim do período ou informe a data da prestação.", "INVALID_COMPETENCE_DATE");
  const simpleOption = simpleOptionFor(profile.taxRegime);
  // regApTribSN só existe para ME/EPP (opSimpNac=3); MEI e não optante não o informam.
  const regime = `<regTrib><opSimpNac>${simpleOption}</opSimpNac>${simpleOption === 3 ? `<regApTribSN>${Number(profile.simpleAssessmentRegime || 1)}</regApTribSN>` : ""}<regEspTrib>${Number(profile.specialTaxRegime || 0)}</regEspTrib></regTrib>`;
  const recipientDocument = isForeign ? String(recipient.document || "").trim() : onlyDigits(recipient.document);
  const documentTag = isForeign ? "NIF" : (recipientDocument.length === 14 ? "CNPJ" : "CPF");
  const address = isForeign
    ? `<endExt><cPais>${escapeXml(recipient.country)}</cPais><cEndPost>${escapeXml(recipient.postalCode || recipient.zip)}</cEndPost><xCidade>${escapeXml(recipient.city)}</xCidade><xEstProvReg>${escapeXml(recipient.stateProvince || recipient.state)}</xEstProvReg></endExt>`
    : `<endNac><cMun>${onlyDigits(recipient.municipalityCode)}</cMun><CEP>${onlyDigits(recipient.zip)}</CEP></endNac>`;
  const withAddress = !isForeign || foreignAddressParts(recipient).every(Boolean);
  const addressXml = withAddress ? `<end>${address}<xLgr>${escapeXml(recipient.street)}</xLgr><nro>${escapeXml(recipient.number)}</nro>${recipient.complement ? `<xCpl>${escapeXml(recipient.complement)}</xCpl>` : ""}<xBairro>${escapeXml(recipient.district)}</xBairro></end>` : "";
  const recipientXml = `<toma><${documentTag}>${escapeXml(recipientDocument)}</${documentTag}><xNome>${escapeXml(recipient.name)}</xNome>${addressXml}${recipient.email ? `<email>${escapeXml(recipient.email)}</email>` : ""}</toma>`;
  // O afiliado presta o serviço no Brasil; só muda se a prévia disser outro país.
  const serviceLocation = recipient.serviceCountry && recipient.serviceCountry !== "BR"
    ? `<cPaisPrestacao>${escapeXml(recipient.serviceCountry)}</cPaisPrestacao>`
    : `<cLocPrestacao>${onlyDigits(profile.municipalityCode)}</cLocPrestacao>`;
  // No leiaute novo o cNBS vem antes da descrição; no atual, depois.
  const nbsXml = profile.nbsCode ? `<cNBS>${onlyDigits(profile.nbsCode)}</cNBS>` : "";
  const descXml = `<xDescServ>${escapeXml(description)}</xDescServ>`;
  const serviceCode = `<cServ><cTribNac>${onlyDigits(profile.serviceCode)}</cTribNac>${profile.municipalServiceCode ? `<cTribMun>${escapeXml(profile.municipalServiceCode)}</cTribMun>` : ""}${rtc ? `${nbsXml}${descXml}` : `${descXml}${nbsXml}`}</cServ>`;
  let commerce = "";
  let issTaxation = Number(recipient.issTaxation || profile.issTaxation || 1);
  let resultCountry = "";
  if (isForeign) {
    const { terms } = foreignTerms(profile, recipient, cents);
    commerce = `<comExt><mdPrestacao>${Number(terms.foreignServiceMode)}</mdPrestacao><vincPrest>${Number(terms.foreignRelationship)}</vincPrest><tpMoeda>${escapeXml(terms.foreignCurrency)}</tpMoeda>${rtc ? `<vFatura>${money2(terms.foreignAmount)}</vFatura>` : `<vServMoeda>${money2(terms.foreignAmount)}</vServMoeda>`}<mecAFComexP>${escapeXml(terms.foreignSupportProvider)}</mecAFComexP><mecAFComexT>${escapeXml(terms.foreignSupportRecipient)}</mecAFComexT><movTempBens>${Number(terms.foreignTemporaryGoods)}</movTempBens><mdic>${Number(terms.foreignShareMdic)}</mdic></comExt>`;
    issTaxation = Number(recipient.issTaxation || terms.foreignIssTaxation);
    if (issTaxation === 3) resultCountry = terms.resultCountry;
  }
  const issRetention = Number(recipient.issRetention || profile.issRetention || 1);
  // E0625: ME/EPP do Simples (opSimpNac 3) com ISS apurado no Simples (regApTribSN 1)
  // e sem retenção (tpRetISSQN 1) não pode informar alíquota; o ISS vai no DAS.
  const issInSimples = simpleOptionFor(profile.taxRegime) === 3 && Number(profile.simpleAssessmentRegime || 1) === 1 && issRetention === 1;
  const issRate = issTaxation === 1 && !issInSimples && profile.issRate !== "" && profile.issRate != null ? `<pAliq>${Number(profile.issRate).toFixed(2)}</pAliq>` : "";
  const tribMun = `<tribMun><tribISSQN>${issTaxation}</tribISSQN>${resultCountry ? `<cPaisResult>${escapeXml(resultCountry)}</cPaisResult>` : ""}<tpRetISSQN>${issRetention}</tpRetISSQN>${issRate}</tribMun>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<DPS xmlns="${NFSE_NS}" versao="1.01"><infDPS Id="${dpsId}"><tpAmb>${environment}</tpAmb><dhEmi>${saoPauloIso()}</dhEmi><verAplic>Shoplytics_1.0</verAplic><serie>${escapeXml(cleanSeries)}</serie><nDPS>${dpsNumber}</nDPS><dCompet>${serviceDate}</dCompet><tpEmit>1</tpEmit>${rtc ? "<finNFSe>0</finNFSe>" : ""}<cLocEmi>${onlyDigits(profile.municipalityCode)}</cLocEmi><prest><CNPJ>${cleanCnpj}</CNPJ>${profile.municipalRegistration && profile.imInDps !== false ? `<IM>${escapeXml(profile.municipalRegistration)}</IM>` : ""}${regime}</prest>${recipientXml}${rtc ? "<indDest>0</indDest>" : ""}<serv><locPrest>${serviceLocation}</locPrest>${serviceCode}${commerce}</serv><valores><vServPrest><vServ>${amount}</vServ></vServPrest><trib>${tribMun}${federalTaxesXml(profile, cents)}${totalsXml(profile)}</trib></valores></infDPS></DPS>`;
  return { xml, dpsId, description, amount };
}

// Prévia ainda aberta: só atualiza valor/dados. Homologada (teste) ou rejeitada:
// substitui pela nota nova do relatório (mesmo local/empresa, valor corrigido).
const IMPORT_REPLACEABLE_STATUSES = ["pending", "ready", "approved", "rejected", "homologated"];

function draftMatchKey(document, shopId, competence) {
  return `${String(document || "").trim()}|${String(shopId || "").trim()}|${String(competence || "").trim()}`;
}

async function persistPreparedImport(preview, userId) {
  const sb = getSupabaseAdmin();
  const { data: existing } = await sb.from("fiscal_imports").select("id").eq("user_id", userId).eq("digest", preview.digest).maybeSingle();
  if (existing?.id) throw fiscalError("Este arquivo já foi importado.", "DUPLICATE_IMPORT", 409);

  const competences = [...new Set(preview.drafts.map((draft) => draft.recipient.competence).filter(Boolean))];
  let existingQuery = sb.from("fiscal_drafts")
    .select("id,status,recipient_document,recipient_shop_id,competence,amount_cents,version,environment")
    .eq("user_id", userId)
    .neq("status", "cancelled");
  if (competences.length) existingQuery = existingQuery.in("competence", competences);
  const { data: existingDrafts, error: existingError } = await existingQuery;
  if (existingError) throw existingError;

  const byKey = new Map();
  for (const row of existingDrafts || []) {
    byKey.set(draftMatchKey(row.recipient_document, row.recipient_shop_id, row.competence), row);
  }

  const toInsert = [];
  const toUpdate = [];
  const locked = [];
  for (const draft of preview.drafts) {
    const document = String(draft.recipient.document || "");
    const shopId = String(draft.recipient.shopId || "");
    const competence = draft.recipient.competence;
    const key = draftMatchKey(document, shopId, competence);
    const found = byKey.get(key);
    const nextStatus = draft.issues.length ? "pending" : "ready";
    if (!found) {
      toInsert.push({
        id: crypto.randomUUID(), user_id: userId, import_id: null,
        recipient: draft.recipient, competence,
        recipient_document: document, recipient_shop_id: shopId,
        amount_cents: draft.amountCents, status: nextStatus,
        issues: draft.issues, warnings: draft.warnings, source_lines: draft.sourceLines,
      });
      continue;
    }
    // Mesmo local/empresa na competência: a nota nova do relatório substitui a antiga
    // (ex.: comissão corrigida de 1,89 para o total das vendas do mês).
    if (IMPORT_REPLACEABLE_STATUSES.includes(found.status)) {
      toUpdate.push({
        id: found.id,
        version: Number(found.version || 1),
        previousAmount: Number(found.amount_cents || 0),
        previousStatus: found.status,
        resetEmission: ["homologated", "rejected", "approved"].includes(found.status),
        recipient: draft.recipient,
        amountCents: draft.amountCents,
        status: nextStatus,
        issues: draft.issues,
        warnings: draft.warnings,
        sourceLines: draft.sourceLines,
      });
      continue;
    }
    locked.push({
      document, shopId, competence, status: found.status,
      amountCents: Number(found.amount_cents || 0),
    });
  }

  if (!toInsert.length && !toUpdate.length) {
    const sample = locked[0];
    const tip = sample?.status === "authorized"
      ? "Cancele a nota autorizada na Receita antes de reimportar o valor novo."
      : "Concilie a transmissão em andamento antes de importar novamente.";
    throw fiscalError(
      `Já existe nota emitida/travada para esta loja e competência${sample ? ` (${sample.status})` : ""}. ${tip}`,
      "DUPLICATE_FISCAL_DRAFT",
      409,
    );
  }

  const importId = crypto.randomUUID();
  const importRow = {
    id: importId, user_id: userId, filename: preview.filename, digest: preview.digest,
    mapping: preview.mapping, row_count: preview.rows, duplicate_rows: preview.duplicates,
    draft_count: toInsert.length + toUpdate.length, total_cents: preview.totalCents,
  };
  const { error: importError } = await sb.from("fiscal_imports").insert(importRow);
  if (importError) throw importError;

  try {
    for (const row of toInsert) row.import_id = importId;
    for (let i = 0; i < toInsert.length; i += 200) {
      const { error } = await sb.from("fiscal_drafts").insert(toInsert.slice(i, i + 200));
      if (error) throw error;
    }
    for (const item of toUpdate) {
      const now = new Date().toISOString();
      const patch = {
        import_id: importId,
        recipient: item.recipient,
        recipient_document: String(item.recipient.document || ""),
        recipient_shop_id: String(item.recipient.shopId || ""),
        competence: item.recipient.competence,
        amount_cents: item.amountCents,
        status: item.status,
        issues: item.issues,
        warnings: item.warnings,
        source_lines: item.sourceLines,
        approved_at: null,
        updated_at: now,
        version: item.version + 1,
        error_message: null,
        error_code: null,
      };
      if (item.resetEmission) {
        Object.assign(patch, {
          dps_series: null, dps_number: null, dps_id: null, signed_xml: null,
          environment: null, authorized_xml: null, access_key: null, authorized_at: null,
          cancel_xml: null, cancelled_at: null, danfse_path: null, download_token: null,
          email_status: "", email_to: "", email_sent_at: null, email_error: "",
        });
      }
      const { data, error } = await sb.from("fiscal_drafts").update(patch)
        .eq("user_id", userId).eq("id", item.id).eq("version", item.version)
        .in("status", IMPORT_REPLACEABLE_STATUSES).select("id");
      if (error) throw error;
      if (!data?.length) {
        throw fiscalError("Uma prévia existente mudou durante a importação. Atualize a lista e tente de novo.", "DRAFT_CONFLICT", 409);
      }
    }
  } catch (err) {
    await sb.from("fiscal_imports").delete().eq("user_id", userId).eq("id", importId);
    if (err.code === "23505") {
      throw fiscalError("Já existe uma prévia para esta loja e competência. Atualize ou exclua a nota existente antes de importar novamente.", "DUPLICATE_FISCAL_DRAFT", 409);
    }
    throw err;
  }

  await logEvent(userId, null, "import_created", {
    importId,
    filename: preview.filename,
    draftsCreated: toInsert.length,
    draftsUpdated: toUpdate.length,
    draftsLocked: locked.length,
    totalCents: preview.totalCents,
    serviceDate: preview.serviceDate,
  });
  return {
    importId,
    summary: { ...preview, drafts: undefined },
    draftsCreated: toInsert.length,
    draftsUpdated: toUpdate.length,
    draftsLocked: locked.length,
    locked,
  };
}

async function commitImport(payload, userId = requireUserId()) {
  const preview = prepareImport(payload);
  if (preview.needsMapping) throw fiscalError("Confirme o mapeamento das colunas antes de importar.", "MAPPING_REQUIRED");
  return persistPreparedImport(preview, userId);
}

function publicDraft(row) {
  return {
    id: row.id, importId: row.import_id, recipient: row.recipient || {}, competence: row.competence,
    amountCents: Number(row.amount_cents || 0), status: row.status, issues: row.issues || [],
    warnings: row.warnings || [], sourceLines: row.source_lines || [], version: Number(row.version || 1),
    dpsSeries: row.dps_series || null, dpsNumber: row.dps_number == null ? null : Number(row.dps_number),
    dpsId: row.dps_id || null, environment: row.environment || null,
    accessKey: row.access_key || null, errorMessage: row.error_message || null,
    createdAt: row.created_at, updatedAt: row.updated_at, authorizedAt: row.authorized_at || null,
    cancelledAt: row.cancelled_at || null,
    emailStatus: row.email_status || "", emailTo: row.email_to || "", emailSentAt: row.email_sent_at || null, emailError: row.email_error || "",
  };
}

const DRAFT_COLUMNS = "id,import_id,recipient,competence,amount_cents,status,issues,warnings,source_lines,version,dps_series,dps_number,dps_id,environment,access_key,error_message,created_at,updated_at,authorized_at,cancelled_at,email_status,email_to,email_sent_at,email_error";

async function getState(options = {}, userId = requireUserId()) {
  const sb = getSupabaseAdmin();
  const page = Math.max(1, Number(options.page) || 1);
  const pageSize = Math.max(20, Math.min(500, Number(options.pageSize) || 100));
  const status = DRAFT_STATUSES.includes(options.status) ? options.status : "";
  const search = String(options.search || "").trim().slice(0, 60);
  const applyFilters = (query) => {
    let next = query.eq("user_id", userId);
    if (status) next = next.eq("status", status);
    if (/^\d{4}-\d{2}$/.test(String(options.competence || ""))) next = next.eq("competence", options.competence);
    if (search) {
      const term = search.replace(/[%_,()]/g, " ").trim();
      const digits = onlyDigits(search);
      const parts = [`recipient->>name.ilike.%${term}%`, `recipient->>shopName.ilike.%${term}%`, `recipient_document.ilike.%${digits || term}%`];
      if (digits) parts.push(`recipient_shop_id.ilike.%${digits}%`);
      next = next.or(parts.join(","));
    }
    const country = String(options.country || "").toUpperCase();
    if (country === "FOREIGN") next = next.neq("recipient->>country", "BR");
    else if (/^[A-Z]{2}$/.test(country)) next = next.eq("recipient->>country", country);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(options.from || ""))) next = next.gte("authorized_at", `${options.from}T00:00:00-03:00`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(options.to || ""))) next = next.lte("authorized_at", `${options.to}T23:59:59-03:00`);
    if (options.group === "issued") next = next.in("status", ["authorized", "homologated"]);
    else if (options.group === "open") next = next.in("status", ["pending", "ready", "approved"]);
    else if (options.group === "error") next = next.in("status", ["rejected", "uncertain"]);
    return next;
  };
  const SORTS = { amount: ["amount_cents", false], amount_asc: ["amount_cents", true], name: ["recipient->>name", true], shop: ["recipient->>shopName", true], number: ["dps_number", false], status: ["status", true] };
  const [sortColumn, sortAsc] = SORTS[options.sort] || ["created_at", false];
  const draftsQuery = applyFilters(sb.from("fiscal_drafts").select(DRAFT_COLUMNS, { count: "exact" }))
    .order(sortColumn, { ascending: sortAsc, nullsFirst: false }).order("id", { ascending: true })
    .range((page - 1) * pageSize, page * pageSize - 1);
  const countFor = (value) => sb.from("fiscal_drafts").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", value);
  const [profileResult, importsResult, draftsResult, ...statusResults] = await Promise.all([
    sb.from("fiscal_profiles").select("*").eq("user_id", userId).maybeSingle(),
    sb.from("fiscal_imports").select("id,filename,row_count,duplicate_rows,draft_count,total_cents,created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(20),
    draftsQuery,
    ...DRAFT_STATUSES.map(countFor),
  ]);
  if (profileResult.error && profileResult.error.code !== "PGRST116") throw profileResult.error;
  if (importsResult.error) throw importsResult.error;
  if (draftsResult.error) throw draftsResult.error;
  const profile = publicProfile(profileResult.data);
  const counts = Object.fromEntries(DRAFT_STATUSES.map((key, index) => [key, Number(statusResults[index]?.count || 0)]));
  const total = Number(draftsResult.count || 0);
  return {
    profile,
    // Sem cadastro salvo, confere sobre os mesmos padrões que a tela já mostra
    // selecionados, para listar só o que realmente falta escolher ou digitar.
    profileIssues: [...(profile ? [] : ["Preencha e salve os seus dados de afiliado."]), ...validateProfile(profile || publicProfile({}))],
    productionIssues: [...(profile ? [] : ["Preencha e salve os seus dados de afiliado."]), ...validateProfile(profile || publicProfile({}), { production: true })],
    productionEnabled: process.env.FISCAL_PRODUCTION_ENABLED === "1",
    restrictedEnabled: process.env.FISCAL_RESTRICTED_ENABLED === "1",
    layoutVersion: process.env.FISCAL_LAYOUT_VERSION || "1.01",
    certificate: await certificateStatus(userId).catch(() => null).then((info) => (info ? { ...info, hasCertificate: true } : { hasCertificate: false })),
    counts,
    pagination: { page, pageSize, total, pages: Math.max(1, Math.ceil(total / pageSize)), status },
    imports: (importsResult.data || []).map((row) => ({ id: row.id, filename: row.filename, rowCount: row.row_count, duplicateRows: row.duplicate_rows, draftCount: row.draft_count, totalCents: Number(row.total_cents || 0), createdAt: row.created_at })),
    drafts: (draftsResult.data || []).map((row) => {
      const draft = publicDraft(row);
      if (["ready", "approved"].includes(draft.status) && profile) draft.emissionIssues = draftEmissionIssues(profile, row);
      return draft;
    }),
  };
}

const EDITABLE_RECIPIENT_FIELDS = ["name", "document", "email", "country", "zip", "postalCode", "street", "number", "complement", "district", "city", "state", "stateProvince", "municipalityCode", "serviceDate", "resultCountry", "foreignAmount", ...FOREIGN_FIELDS];

async function updateDraft(id, input, userId = requireUserId()) {
  const sb = getSupabaseAdmin();
  const current = await getDraftInternal(id, userId);
  if (!["pending", "ready", "approved", "rejected"].includes(current.status)) throw fiscalError("Esta nota não pode mais ser alterada.", "DRAFT_LOCKED", 409);
  const changes = {};
  for (const key of EDITABLE_RECIPIENT_FIELDS) {
    if (input.recipient && Object.prototype.hasOwnProperty.call(input.recipient, key)) changes[key] = String(input.recipient[key] ?? "").trim().slice(0, 300);
  }
  const recipient = { ...(current.recipient || {}), ...changes };
  recipient.country = String(recipient.country || "BR").toUpperCase();
  recipient.state = String(recipient.state || "").toUpperCase();
  recipient.document = recipient.country === "BR" ? onlyDigits(recipient.document) : String(recipient.document || "").trim();
  if (recipient.country === "BR") recipient.zip = onlyDigits(recipient.zip);
  recipient.municipalityCode = onlyDigits(recipient.municipalityCode);
  recipient.competence = normalizeCompetence(input.competence || recipient.competence || current.competence);
  if (!recipient.serviceDate) delete recipient.serviceDate;
  const amountCents = input.amountCents == null ? Number(current.amount_cents) : Math.round(Number(input.amountCents));
  const validation = validateRecipient(recipient, amountCents);
  const row = {
    recipient, recipient_document: String(recipient.document || ""), recipient_shop_id: String(recipient.shopId || ""), competence: recipient.competence, amount_cents: amountCents,
    issues: validation.issues, warnings: validation.warnings,
    status: validation.issues.length ? "pending" : "ready", error_message: null,
    version: Number(current.version || 1) + 1, updated_at: new Date().toISOString(),
  };
  // Concorrência otimista: só grava se ninguém alterou a prévia desde a leitura.
  const { data, error: updateError } = await sb.from("fiscal_drafts").update(row).eq("user_id", userId).eq("id", id)
    .eq("version", Number(current.version || 1)).in("status", ["pending", "ready", "approved", "rejected"]).select("*");
  if (updateError?.code === "23505") throw fiscalError("Já existe uma prévia para este cliente e competência.", "DUPLICATE_FISCAL_DRAFT", 409);
  if (updateError) throw updateError;
  if (!data?.length) throw fiscalError("A prévia foi alterada por outro processo. Atualize a lista.", "DRAFT_CONFLICT", 409);
  await logEvent(userId, id, "draft_updated", { fields: Object.keys(changes), amountChanged: amountCents !== Number(current.amount_cents), previousStatus: current.status });
  return publicDraft(data[0]);
}

// Correção em massa: aplica o mesmo patch (ou lookup CNPJ) em várias prévias editáveis.
async function fixBatch(input = {}, userId = requireUserId()) {
  const ids = Array.isArray(input.ids) ? input.ids.filter((id) => /^[0-9a-f-]{36}$/i.test(String(id))).slice(0, 200) : [];
  if (!ids.length) throw fiscalError("Selecione ao menos uma nota para corrigir.", "FIX_BATCH_EMPTY");
  const patch = input.recipient && typeof input.recipient === "object" ? input.recipient : {};
  const lookupCnpj = Boolean(input.lookupCnpj);
  const results = [];
  for (const id of ids) {
    try {
      const current = await getDraftInternal(id, userId);
      if (!["pending", "ready", "approved", "rejected"].includes(current.status)) {
        results.push({ id, status: "skipped", error: "Nota bloqueada para edição." });
        continue;
      }
      const recipientPatch = { ...patch };
      if (lookupCnpj) {
        const doc = onlyDigits(recipientPatch.document || current.recipient?.document || "");
        if (doc.length === 14 && validDocument(doc)) {
          const company = await lookupCompany(doc);
          recipientPatch.document = doc;
          if (company.legalName) recipientPatch.name = company.legalName;
          if (company.zip) recipientPatch.zip = company.zip;
          if (company.street) recipientPatch.street = company.street;
          if (company.number) recipientPatch.number = company.number;
          if (company.complement) recipientPatch.complement = company.complement;
          if (company.district) recipientPatch.district = company.district;
          if (company.city) recipientPatch.city = company.city;
          if (company.state) recipientPatch.state = company.state;
          if (company.municipalityCode) recipientPatch.municipalityCode = company.municipalityCode;
          recipientPatch.country = "BR";
        } else {
          results.push({ id, status: "skipped", error: "CNPJ inválido para busca." });
          continue;
        }
      }
      const draft = await updateDraft(id, { recipient: recipientPatch }, userId);
      results.push({ id, status: draft.status, issues: draft.issues || [] });
    } catch (err) {
      results.push({ id, status: "error", error: err.message || String(err) });
    }
  }
  const ready = results.filter((r) => r.status === "ready").length;
  const pending = results.filter((r) => r.status === "pending").length;
  await logEvent(userId, null, "batch_fixed", { total: results.length, ready, pending, lookupCnpj });
  return { processed: results.length, ready, pending, results };
}

async function approveDraft(id, userId = requireUserId(), profile = null) {
  const sb = getSupabaseAdmin();
  profile ||= await getProfile(userId);
  const profileIssues = validateProfile(profile || {});
  if (profileIssues.length) throw fiscalError(`Complete a configuração fiscal: ${profileIssues[0]}`, "PROFILE_INCOMPLETE");
  const current = await getDraftInternal(id, userId);
  if ((current.issues || []).length) throw fiscalError("Corrija as pendências antes de aprovar.", "DRAFT_HAS_ISSUES");
  const emissionIssues = draftEmissionIssues(profile, current);
  if (emissionIssues.length) throw fiscalError(emissionIssues[0], "DRAFT_HAS_ISSUES");
  if (current.status === "approved") return publicDraft(current);
  if (current.status !== "ready") throw fiscalError("Esta prévia não pode ser aprovada neste estado.", "INVALID_STATUS", 409);
  const now = new Date().toISOString();
  const { data, error: updateError } = await sb.from("fiscal_drafts").update({ status: "approved", approved_at: now, updated_at: now })
    .eq("user_id", userId).eq("id", id).eq("status", "ready").eq("version", Number(current.version || 1)).select("*");
  if (updateError) throw updateError;
  if (!data?.length) throw fiscalError("A prévia mudou durante a aprovação. Atualize a lista.", "DRAFT_CONFLICT", 409);
  await logEvent(userId, id, "draft_approved", { version: current.version });
  return publicDraft(data[0]);
}

// Aprovação em lote: percorre as prévias prontas (ou as ids informadas) e
// aprova só as que passam nas mesmas regras da aprovação individual.
async function approveBatch(input = {}, userId = requireUserId()) {
  const sb = getSupabaseAdmin();
  const profile = await getProfile(userId);
  const profileIssues = validateProfile(profile || {});
  if (profileIssues.length) throw fiscalError(`Complete a configuração fiscal: ${profileIssues[0]}`, "PROFILE_INCOMPLETE");
  const ids = Array.isArray(input.ids) ? input.ids.filter((id) => /^[0-9a-f-]{36}$/i.test(String(id))).slice(0, 1000) : null;
  let query = sb.from("fiscal_drafts").select("*").eq("user_id", userId).eq("status", "ready");
  if (ids) query = query.in("id", ids);
  if (/^\d{4}-\d{2}$/.test(String(input.competence || ""))) query = query.eq("competence", input.competence);
  const { data, error } = await query.limit(1000);
  if (error) throw error;
  const result = { approved: 0, skipped: [] };
  for (const row of data || []) {
    const issues = [...(row.issues || []), ...draftEmissionIssues(profile, row)];
    if (issues.length) { result.skipped.push({ id: row.id, reason: issues[0] }); continue; }
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await sb.from("fiscal_drafts").update({ status: "approved", approved_at: now, updated_at: now })
      .eq("user_id", userId).eq("id", row.id).eq("status", "ready").eq("version", Number(row.version || 1)).select("id");
    if (updateError || !updated?.length) { result.skipped.push({ id: row.id, reason: "A prévia mudou durante a aprovação." }); continue; }
    result.approved += 1;
  }
  await logEvent(userId, null, "batch_approved", { approved: result.approved, skipped: result.skipped.length });
  return result;
}

function escapeXml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function saoPauloIso(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(date);
  const item = (type) => parts.find((part) => part.type === type)?.value;
  const hour = item("hour") === "24" ? "00" : item("hour");
  return `${item("year")}-${item("month")}-${item("day")}T${hour}:${item("minute")}:${item("second")}-03:00`;
}

function lastDayOfMonth(competence) {
  const [year, month] = competence.split("-").map(Number);
  return `${competence}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, "0")}`;
}

function defaultServiceDate(competence) {
  const last = lastDayOfMonth(competence);
  const today = saoPauloIso().slice(0, 10);
  return last > today && today.slice(0, 7) === competence ? today : last;
}

function renderDescription(template, competence) {
  const [year, month] = competence.split("-");
  return String(template || "").replace(/\{mes\}/g, month).replace(/\{ano\}/g, year);
}

// OIDs ICP-Brasil gravados como otherName no subjectAltName do certificado.
const ICP_OIDS = {
  personData: "2.16.76.1.3.1",       // PF: nascimento(8) + CPF(11) + ...
  responsibleName: "2.16.76.1.3.2",  // PJ: nome do responsável
  cnpj: "2.16.76.1.3.3",             // PJ: CNPJ(14)
  responsibleData: "2.16.76.1.3.4",  // PJ: nascimento(8) + CPF do responsável(11) + ...
};
const CLIENT_AUTH_OID = "1.3.6.1.5.5.7.3.2";

function icpIdentifiers(certificate) {
  const result = { cnpj: "", cpf: "", responsibleCpf: "", responsibleName: "", oids: [] };
  const extension = certificate.extensions.find((item) => item.id === "2.5.29.17");
  if (!extension?.value) return result;
  let san;
  try { san = forge.asn1.fromDer(extension.value); } catch (_) { return result; }
  for (const general of san.value || []) {
    if (general.tagClass !== forge.asn1.Class.CONTEXT_SPECIFIC || general.type !== 0 || !Array.isArray(general.value)) continue;
    const [oidNode, wrapped] = general.value;
    if (!oidNode || oidNode.type !== forge.asn1.Type.OID) continue;
    const oid = forge.asn1.derToOid(oidNode.value);
    const inner = Array.isArray(wrapped?.value) ? wrapped.value[0] : wrapped;
    const text = typeof inner?.value === "string" ? inner.value : "";
    result.oids.push(oid);
    if (oid === ICP_OIDS.cnpj) result.cnpj = onlyDigits(text).slice(0, 14);
    if (oid === ICP_OIDS.personData) result.cpf = onlyDigits(text.slice(8, 19));
    if (oid === ICP_OIDS.responsibleData) result.responsibleCpf = onlyDigits(text.slice(8, 19));
    if (oid === ICP_OIDS.responsibleName) result.responsibleName = text.trim();
  }
  return result;
}

let trustedRootsCache = null;
// ACs ICP-Brasil confiáveis: FISCAL_ICP_ROOTS_PEM (PEM ou caminho) ou, por
// padrão, o pacote oficial do ITI versionado em certs/icp-brasil.pem.
const BUNDLED_ICP_PEM = require("path").join(__dirname, "..", "certs", "icp-brasil.pem");
function trustedRoots() {
  if (trustedRootsCache) return trustedRootsCache;
  const source = String(process.env.FISCAL_ICP_ROOTS_PEM || "").trim() || BUNDLED_ICP_PEM;
  let pem = source;
  if (!source.includes("-----BEGIN")) {
    const file = require("path").isAbsolute(source) ? source : require("path").join(__dirname, "..", source);
    try { pem = require("fs").readFileSync(file, "utf8"); }
    catch (_) { return null; }
  }
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  trustedRootsCache = blocks.flatMap((block) => { try { return [forge.pki.certificateFromPem(block)]; } catch (_) { return []; } });
  return trustedRootsCache.length ? trustedRootsCache : null;
}

function readCertificate(input, expectedCnpj = "", options = {}) {
  let pfx;
  try { pfx = Buffer.from(String(input.content || ""), "base64"); }
  catch (_) { throw fiscalError("Não foi possível ler o certificado.", "INVALID_CERTIFICATE"); }
  if (!pfx.length || pfx.length > MAX_CERT_BYTES) throw fiscalError("Escolha um certificado PFX/P12 de até 2 MB.", "CERTIFICATE_TOO_LARGE");
  const password = String(input.password || "");
  if (password.length > 1024 || /[\r\n\0]/.test(password)) throw fiscalError("A senha contém caracteres não aceitos.", "INVALID_CERTIFICATE_PASSWORD");
  let store;
  try {
    store = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString("binary")), false, password);
  } catch (_) {
    throw fiscalError("Não foi possível abrir o certificado. Confira o arquivo e a senha.", "INVALID_CERTIFICATE");
  }
  const bags = (type) => store.getBags({ bagType: type })[type] || [];
  const keys = [...bags(forge.pki.oids.pkcs8ShroudedKeyBag), ...bags(forge.pki.oids.keyBag)].map((bag) => bag.key).filter(Boolean);
  const certificates = bags(forge.pki.oids.certBag).map((bag) => bag.cert).filter(Boolean);
  if (!keys.length || !certificates.length) throw fiscalError("O arquivo não contém certificado e chave privada.", "INVALID_CERTIFICATE");
  if (keys.some((key) => !key.n)) throw fiscalError("É necessário um certificado A1 com chave RSA.", "UNSUPPORTED_CERTIFICATE");
  // Escolhe o certificado cuja chave pública corresponde à chave privada; os
  // demais do PFX são tratados como cadeia intermediária.
  let certificate = null;
  let privateKey = null;
  for (const key of keys) {
    certificate = certificates.find((cert) => cert.publicKey?.n && cert.publicKey.n.equals(key.n));
    if (certificate) { privateKey = key; break; }
  }
  if (!certificate) throw fiscalError("A chave privada não corresponde a nenhum certificado do arquivo.", "CERTIFICATE_KEY_MISMATCH");
  const intermediates = certificates.filter((cert) => cert !== certificate);
  const now = options.now || new Date();
  if (!(certificate.validity.notBefore <= now && now < certificate.validity.notAfter)) throw fiscalError("O certificado está fora do período de validade.", "CERTIFICATE_EXPIRED");
  const keyUsage = certificate.getExtension("keyUsage");
  if (!keyUsage?.digitalSignature) throw fiscalError("O certificado não permite assinatura digital.", "CERTIFICATE_KEY_USAGE");
  const extKeyUsage = certificate.getExtension("extKeyUsage");
  if (extKeyUsage && !extKeyUsage.clientAuth && !extKeyUsage[CLIENT_AUTH_OID]) throw fiscalError("O certificado não permite autenticação de cliente (mTLS).", "CERTIFICATE_KEY_USAGE");
  if (certificate.isIssuer(certificate)) throw fiscalError("Use um certificado ICP-Brasil emitido por autoridade certificadora, não autoassinado.", "CERTIFICATE_NOT_ICP_BRASIL");
  const icp = icpIdentifiers(certificate);
  if (!icp.cnpj && !icp.cpf) throw fiscalError("O certificado não tem os identificadores ICP-Brasil de CNPJ/CPF.", "CERTIFICATE_NOT_ICP_BRASIL");
  const expected = onlyDigits(expectedCnpj);
  if (expected && icp.cnpj !== expected) throw fiscalError("O certificado não pertence ao CNPJ cadastrado (OID ICP-Brasil 2.16.76.1.3.3).", "CERTIFICATE_CNPJ_MISMATCH");
  // Normaliza via PEM: o índice de emissores do forge usa o hash do DER.
  const roots = (options.trustedRoots || trustedRoots())?.map((cert) => forge.pki.certificateFromPem(forge.pki.certificateToPem(cert))) || null;
  let chainVerified = false;
  if (roots) {
    try {
      const caStore = forge.pki.createCaStore(roots);
      // Intermediárias do PFX entram só como elos da cadeia, nunca como raiz.
      // (no forge, a.isIssuer(b) significa "b emitiu a").
      const chain = [certificate];
      let current = certificate;
      for (let i = 0; i < 6 && !roots.some((root) => current.isIssuer(root)); i += 1) {
        const issuer = intermediates.find((cert) => current.isIssuer(cert) && !chain.includes(cert));
        if (!issuer) break;
        chain.push(issuer);
        current = issuer;
      }
      forge.pki.verifyCertificateChain(caStore, chain, { validityCheckDate: now });
      chainVerified = true;
    } catch (_) {
      throw fiscalError("A cadeia do certificado não termina em uma raiz ICP-Brasil confiável.", "CERTIFICATE_CHAIN_INVALID");
    }
  }
  const subject = certificate.subject.attributes.map((attr) => `${attr.shortName || attr.name}=${attr.value}`).join(", ");
  return {
    pfx, password, certificate,
    certPem: forge.pki.certificateToPem(certificate),
    keyPem: forge.pki.privateKeyToPem(privateKey),
    info: {
      subject, cnpj: icp.cnpj || null, cpf: icp.cpf || null, responsibleCpf: icp.responsibleCpf || null,
      serialNumber: certificate.serialNumber,
      validFrom: certificate.validity.notBefore.toISOString(), validUntil: certificate.validity.notAfter.toISOString(),
      matchesCnpj: expected ? icp.cnpj === expected : null,
      chainVerified,
      // A LCR/OCSP não é consultada localmente; a revogação é barrada pela API
      // oficial na conexão mTLS.
      revocationChecked: false,
    },
  };
}

function signXml(xml, identity, { referenceTag, rootTag }) {
  const signer = new SignedXml({
    privateKey: identity.keyPem,
    publicCert: identity.certPem,
    canonicalizationAlgorithm: C14N,
    signatureAlgorithm: `${DS_NS}rsa-sha1`,
  });
  signer.addReference({
    xpath: `//*[local-name()='${referenceTag}']`,
    transforms: [`${DS_NS}enveloped-signature`, C14N],
    digestAlgorithm: `${DS_NS}sha1`,
  });
  signer.computeSignature(xml, { location: { reference: `/*[local-name()='${rootTag}']`, action: "append" }, prefix: "" });
  const signed = signer.getSignedXml();
  const document = new DOMParser().parseFromString(signed, "text/xml");
  const signature = childElements(document.documentElement, "Signature")[0];
  if (!signature) throw fiscalError("A assinatura XML não foi criada.", "SIGNATURE_FAILED");
  const verifier = new SignedXml({ publicCert: identity.certPem });
  verifier.loadSignature(signature);
  if (!verifier.checkSignature(signed)) throw fiscalError("A assinatura XML não passou na conferência local.", "SIGNATURE_FAILED");
  return signed;
}

function signDpsXml(xml, identity) {
  return signXml(xml, identity, { referenceTag: "infDPS", rootTag: "DPS" });
}

function downloadHttps(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(fiscalError("Muitos redirecionamentos ao obter o XSD oficial.", "XSD_DOWNLOAD_FAILED", 503));
    const request = https.get(url, { headers: { "User-Agent": "Shoplytics-NFSe/1.0", Accept: "application/zip" }, timeout: 20000 }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        return resolve(downloadHttps(new URL(response.headers.location, url).toString(), redirects + 1));
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(fiscalError(`Não foi possível obter o XSD oficial (HTTP ${response.statusCode}).`, "XSD_DOWNLOAD_FAILED", 503));
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 5 * 1024 * 1024) request.destroy(fiscalError("O pacote oficial de XSD excedeu o limite esperado.", "XSD_DOWNLOAD_FAILED", 503));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    request.on("timeout", () => request.destroy(fiscalError("Tempo esgotado ao obter o XSD oficial.", "XSD_DOWNLOAD_FAILED", 503)));
    request.on("error", reject);
  });
}

async function officialSchemas(environment = "production") {
  const layout = rtcLayout(environment) ? "rtc" : "current";
  if (!officialSchemasPromises.has(layout)) {
    // Usa o pacote oficial guardado no projeto (o gov.br já trocou o endereço do
    // arquivo e a emissão parou). FISCAL_XSD_PATH / FISCAL_XSD_URL trocam a fonte.
    const fs = require("fs");
    const bundled = require("path").join(__dirname, "assets", layout === "rtc" ? RESTRICTED_XSD_FILE : BUNDLED_XSD_FILE);
    const load = layout === "rtc"
      ? Promise.resolve(fs.readFileSync(bundled))
      : process.env.FISCAL_XSD_PATH
      ? Promise.resolve(fs.readFileSync(process.env.FISCAL_XSD_PATH))
      : !process.env.FISCAL_XSD_URL && fs.existsSync(bundled)
        ? Promise.resolve(fs.readFileSync(bundled))
        : downloadHttps(process.env.FISCAL_XSD_URL || OFFICIAL_XSD_URL);
    officialSchemasPromises.set(layout, load.then((archive) => {
      const files = unzipSync(new Uint8Array(archive));
      // O pacote atual traz os arquivos em Schemas/1.01/; o da produção restrita, na raiz.
      const read = (name) => {
        const key = Object.keys(files).find((path) => path === name || path.endsWith(`/${name}`));
        const entry = key ? files[key] : null;
        if (!entry) throw fiscalError(`O pacote oficial não contém ${name}.`, "XSD_PACKAGE_INVALID", 503);
        let contents = strFromU8(entry);
        // libxml2 não aceita âncoras ^$ em xs:pattern; o padrão equivalente é mantido.
        if (name === "tiposSimples_v1.01.xsd") contents = contents.replace('value="^0{0,4}\\d{1,5}$"', 'value="[0-9]{1,5}"');
        return { fileName: name, contents };
      };
      const shared = [read("tiposComplexos_v1.01.xsd"), read("tiposSimples_v1.01.xsd"), read("xmldsig-core-schema.xsd")];
      return {
        dps: { main: read("DPS_v1.01.xsd"), dependencies: shared },
        event: { main: read("pedRegEvento_v1.01.xsd"), dependencies: [read("tiposEventos_v1.01.xsd"), ...shared] },
      };
    }).catch((error) => {
      officialSchemasPromises.delete(layout);
      throw error;
    }));
  }
  return officialSchemasPromises.get(layout);
}

async function validateXsd(xml, kind = "dps", environment = "production") {
  const schemas = (await officialSchemas(environment))[kind];
  const result = await validateXML({
    xml: [{ fileName: `${kind}.xml`, contents: xml }],
    schema: [schemas.main],
    preload: schemas.dependencies,
    maxMemoryPages: 1024,
  });
  if (!result.valid) {
    const details = (result.errors || []).slice(0, 3).map((item) => item.message || item.rawMessage || String(item)).join(" | ");
    throw fiscalError(`O XML não passou no XSD oficial: ${details || "estrutura inválida"}`, kind === "dps" ? "DPS_XSD_INVALID" : "EVENT_XSD_INVALID");
  }
  return true;
}

function validateDpsXsd(xml, environment = "production") {
  return validateXsd(xml, "dps", environment);
}

function resolveEnvironment(value) {
  return value === "production" ? "production" : "restricted";
}

function officialRequest({ method, path, identity, body = null, timeoutMs = 30000, environment = "restricted", service = "sefin", binary = false }) {
  return new Promise((resolve, reject) => {
    const endpoint = (OFFICIAL_ENDPOINTS[resolveEnvironment(environment)] || OFFICIAL_ENDPOINTS.restricted)[service];
    const encoded = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({
      hostname: endpoint.hostname, port: 443, method, path: `${endpoint.base}${path}`,
      pfx: identity.pfx, passphrase: identity.password, minVersion: "TLSv1.2",
      rejectUnauthorized: true, timeout: timeoutMs,
      headers: { Accept: binary ? "application/pdf" : "application/json", ...(encoded ? { "Content-Type": "application/json", "Content-Length": encoded.length } : {}) },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size <= 10 * 1024 * 1024) chunks.push(chunk);
        else req.destroy(fiscalError("Resposta fiscal grande demais.", "FISCAL_RESPONSE_TOO_LARGE"));
      });
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        const raw = buffer.toString("utf8");
        let json = null;
        if (!binary || !String(res.headers["content-type"] || "").includes("pdf")) {
          try { json = raw ? JSON.parse(raw) : null; } catch (_) { /* mantém o texto bruto */ }
        }
        resolve({ status: res.statusCode || 0, headers: res.headers, json, raw: raw.slice(0, 20000), buffer: binary ? buffer : null });
      });
    });
    req.on("timeout", () => req.destroy(fiscalError("A resposta da API fiscal ficou inconclusiva.", "FISCAL_TIMEOUT", 504)));
    req.on("error", reject);
    if (encoded) req.write(encoded);
    req.end();
  });
}

function apiMessage(response) {
  const json = response?.json || {};
  const list = json.erros || json.erro || json.mensagens || json.Erros;
  const first = Array.isArray(list) ? list[0] : list;
  const code = first?.codigo || first?.Codigo || json.codigo || "";
  const text = first?.descricao || first?.Descricao || first?.mensagem || json.mensagem || json.message || "";
  // Erros de esquema (E1235) trazem o campo exato no "Complemento".
  const extra = first?.complemento || first?.Complemento || first?.detalhe || first?.Detalhe || "";
  const others = Array.isArray(list) ? list.slice(1, 3).map((item) => [item?.codigo || item?.Codigo, item?.descricao || item?.Descricao].filter(Boolean).join(" – ")).filter(Boolean) : [];
  const full = [text, extra && extra !== text ? `Detalhe: ${extra}` : "", others.length ? `Outros: ${others.join("; ")}` : ""].filter(Boolean).join(" ");
  return { code: String(code || ""), text: String(full || `Resposta fiscal HTTP ${response?.status}`) };
}

function decodeGzipBase64(value) {
  const compressed = Buffer.from(String(value || ""), "base64");
  if (!compressed.length) throw fiscalError("A API não retornou o XML esperado.", "INVALID_FISCAL_RECEIPT");
  return zlib.gunzipSync(compressed, { maxOutputLength: 10 * 1024 * 1024 }).toString("utf8");
}

function childPath(node, ...names) {
  let current = node;
  for (const name of names) {
    current = childElements(current, name)[0];
    if (!current) return null;
  }
  return current;
}

function text(node) {
  return String(node?.textContent || "").trim();
}

// Confere o XML autorizado pela estrutura (caminhos do leiaute), e não por
// busca de texto: emitente, cliente, valor, ambiente, Id da DPS e assinatura da
// Sefin sobre infNFSe.
function validateAuthorizedXml(xml, profile, draft, receipt, { dpsId, environment } = {}) {
  const document = new DOMParser().parseFromString(xml, "text/xml");
  const root = document.documentElement;
  if (!root || root.localName !== "NFSe" || root.namespaceURI !== NFSE_NS) throw fiscalError("A API retornou um XML que não é uma NFS-e.", "INVALID_FISCAL_RECEIPT");
  const infNFSe = childPath(root, "infNFSe");
  const infDPS = childPath(infNFSe, "DPS", "infDPS");
  if (!infNFSe || !infDPS) throw fiscalError("O XML autorizado não segue o leiaute da NFS-e.", "INVALID_FISCAL_RECEIPT");
  if (text(childPath(infDPS, "prest", "CNPJ")) !== onlyDigits(profile.cnpj)) throw fiscalError("O XML autorizado não corresponde à sua empresa de afiliado.", "INVALID_FISCAL_RECEIPT");
  const recipient = draft.recipient || {};
  const isForeign = recipient.country && recipient.country !== "BR";
  const recipientDocument = isForeign ? String(recipient.document || "").trim() : onlyDigits(recipient.document);
  const toma = childPath(infDPS, "toma");
  const tomaDocument = text(childPath(toma, isForeign ? "NIF" : (recipientDocument.length === 14 ? "CNPJ" : "CPF")));
  if (tomaDocument !== recipientDocument) throw fiscalError("O XML autorizado não corresponde à loja que pagou a comissão.", "INVALID_FISCAL_RECEIPT");
  if (text(childPath(infDPS, "valores", "vServPrest", "vServ")) !== money2(Number(draft.amount_cents) / 100)) throw fiscalError("O XML autorizado não corresponde ao valor solicitado.", "INVALID_FISCAL_RECEIPT");
  if (dpsId && infDPS.getAttribute("Id") !== dpsId) throw fiscalError("O XML autorizado pertence a outra DPS.", "INVALID_FISCAL_RECEIPT");
  if (environment && text(childPath(infDPS, "tpAmb")) !== OFFICIAL_ENDPOINTS[resolveEnvironment(environment)].tpAmb) throw fiscalError("O XML autorizado é de outro ambiente.", "INVALID_FISCAL_RECEIPT");
  const infId = infNFSe.getAttribute("Id") || "";
  const signature = childElements(root, "Signature")[0];
  const reference = signature ? descendants(signature, "Reference")[0]?.getAttribute("URI") : "";
  const encodedCertificate = signature ? descendants(signature, "X509Certificate")[0]?.textContent?.replace(/\s/g, "") : "";
  if (!signature || !encodedCertificate || reference !== `#${infId}`) throw fiscalError("O XML autorizado não possui a assinatura da Sefin sobre a NFS-e.", "INVALID_FISCAL_RECEIPT");
  const publicCert = `-----BEGIN CERTIFICATE-----\n${encodedCertificate.match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----`;
  const verifier = new SignedXml({ publicCert });
  verifier.loadSignature(signature);
  if (!verifier.checkSignature(xml)) throw fiscalError("A assinatura do XML autorizado é inválida.", "INVALID_FISCAL_RECEIPT");
  // A chave oficial tem 50 posições. O XSD vigente ainda restringe as letras ao
  // trecho do CNPJ, mas a Sefin já devolveu chaves com letras em outro trecho.
  // Essa variação só é aceita quando o Id assinado e o recibo oficial coincidem.
  const normalizeKey = (value) => String(value ?? "").trim().toUpperCase().replace(/^NFS/, "").replace(/[^0-9A-Z]/g, "");
  const xsdKey = (value) => /^(?:[0-9]{6}[0-9A-Z]{14}[0-9]{30}|[0-9]{9}[0-9A-Z]{14}[0-9]{27})$/.test(value);
  const compatibleKey = (value) => /^[0-9A-Z]{50}$/.test(value);
  const keyFromId = normalizeKey(infId);
  const keyFromReceipt = typeof receipt?.chaveAcesso === "string" || typeof receipt?.chaveAcesso === "number" ? normalizeKey(receipt.chaveAcesso) : "";
  const exactOfficialMatch = compatibleKey(keyFromId) && keyFromReceipt === keyFromId;
  const accessKey = xsdKey(keyFromId) || exactOfficialMatch ? keyFromId : "";
  if (!accessKey || (keyFromReceipt && keyFromReceipt !== accessKey)) {
    throw fiscalError(`A API não retornou uma chave de acesso válida (Id: ${infId.slice(0, 60) || "vazio"}; recibo: ${String(receipt?.chaveAcesso ?? "sem chave").slice(0, 60)}).`, "INVALID_FISCAL_RECEIPT");
  }
  return accessKey;
}

async function getDraftInternal(id, userId) {
  const { data, error } = await getSupabaseAdmin().from("fiscal_drafts").select("*").eq("user_id", userId).eq("id", id).single();
  if (error || !data) throw fiscalError("Prévia não encontrada.", "DRAFT_NOT_FOUND", 404);
  return data;
}

async function previewXml(id, userId = requireUserId()) {
  const profile = await getProfile(userId);
  const draft = await getDraftInternal(id, userId);
  const result = buildDpsXml(profile, draft, { environment: "2", series: profile.series, number: 1 });
  let xsd = { valid: null, error: null };
  try { await validateDpsXsd(result.xml, "restricted"); xsd = { valid: true, error: null }; }
  catch (err) { xsd = { valid: err.code === "DPS_XSD_INVALID" ? false : null, error: err.message }; }
  return { xml: result.xml, dpsId: result.dpsId, environment: "previa-local", signed: false, transmitted: false, xsd };
}

function environmentGate(environment, confirmation) {
  const isProduction = environment === "production";
  if (isProduction && process.env.FISCAL_PRODUCTION_ENABLED !== "1") throw fiscalError("A emissão real ainda está bloqueada no servidor.", "FISCAL_PRODUCTION_DISABLED", 503);
  if (!isProduction && process.env.FISCAL_RESTRICTED_ENABLED !== "1") throw fiscalError("A produção restrita (homologação) está bloqueada no servidor.", "FISCAL_RESTRICTED_DISABLED", 503);
  // Sem variável no Railway, assume 1.01 (mesmo default do state).
  const layout = String(process.env.FISCAL_LAYOUT_VERSION || "1.01").trim() || "1.01";
  if (layout !== "1.01") throw fiscalError("A versão fiscal configurada no servidor não foi homologada.", "FISCAL_LAYOUT_NOT_APPROVED", 503);
  const expected = isProduction ? "EMITIR" : "HOMOLOGAR";
  if (confirmation !== expected) throw fiscalError(`Digite ${expected} para confirmar a transmissão.`, "EMISSION_CONFIRMATION_REQUIRED");
}

// Certificado A1 salvo: PFX e senha cifrados com AES-256-GCM numa chave do
// servidor. O navegador nunca recebe o arquivo nem a senha de volta.
const CERT_SEAL_PREFIX = "seal:v1.";

function certificateKey() {
  const source = String(
    process.env.FISCAL_CERT_ENCRYPTION_KEY || process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY || process.env.WUZAPI_ADMIN_TOKEN || "",
  ).trim();
  if (source.length < 16) throw fiscalError("O servidor não tem chave para guardar certificados (FISCAL_CERT_ENCRYPTION_KEY).", "ENCRYPTION_NOT_CONFIGURED", 503);
  return crypto.createHash("sha256").update(`fiscal-certificate:${source}`).digest();
}

function sealCertificate(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", certificateKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return `${CERT_SEAL_PREFIX}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

function openCertificate(text) {
  if (!String(text || "").startsWith(CERT_SEAL_PREFIX)) throw fiscalError("Certificado salvo ilegível. Envie o arquivo de novo.", "CERTIFICATE_UNREADABLE");
  const [iv, tag, data] = text.slice(CERT_SEAL_PREFIX.length).split(".");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", certificateKey(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8"));
  } catch (err) {
    if (err.code === "ENCRYPTION_NOT_CONFIGURED") throw err;
    throw fiscalError("Certificado salvo ilegível. Envie o arquivo de novo.", "CERTIFICATE_UNREADABLE");
  }
}

async function saveCertificate(input, userId = requireUserId()) {
  const profile = await getProfile(userId);
  const identity = readCertificate(input, profile?.cnpj || "");
  const sealed = sealCertificate({ filename: String(input.filename || "certificado.pfx").slice(0, 200), content: String(input.content || ""), password: String(input.password || "") });
  const info = { ...identity.info, filename: String(input.filename || "").slice(0, 200) };
  const { error } = await getSupabaseAdmin().from("fiscal_certificates").upsert({ user_id: userId, sealed, info, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) throw error;
  await logEvent(userId, null, "certificate_saved", { cnpj: info.cnpj, validUntil: info.validUntil });
  return info;
}

async function certificateStatus(userId = requireUserId()) {
  const { data, error } = await getSupabaseAdmin().from("fiscal_certificates").select("info, updated_at").eq("user_id", userId).maybeSingle();
  if (error && error.code !== "PGRST116") throw error;
  return data ? { ...data.info, savedAt: data.updated_at } : null;
}

async function deleteCertificate(userId = requireUserId()) {
  const { error } = await getSupabaseAdmin().from("fiscal_certificates").delete().eq("user_id", userId);
  if (error) throw error;
  await logEvent(userId, null, "certificate_removed", {});
}

// Usa o arquivo enviado nesta chamada; sem ele, o certificado salvo do usuário.
async function certificateInputFor(input, userId) {
  if (input && input.content) return input;
  const { data, error } = await getSupabaseAdmin().from("fiscal_certificates").select("sealed").eq("user_id", userId).maybeSingle();
  if (error && error.code !== "PGRST116") throw error;
  if (!data) throw fiscalError("Carregue o certificado A1 em Configurações › Certificado A1.", "CERTIFICATE_REQUIRED");
  return openCertificate(data.sealed);
}

async function loadIdentity(certificateInput, profile, environment, userId = requireUserId()) {
  const identity = readCertificate(await certificateInputFor(certificateInput, userId), profile.cnpj);
  if (environment === "production" && !identity.info.chainVerified) {
    throw fiscalError("Não foi possível validar a cadeia do certificado nas raízes ICP-Brasil confiáveis.", "CERTIFICATE_CHAIN_UNVERIFIED", 503);
  }
  return identity;
}

// Reserva atômica por compare-and-swap no contador do perfil. Um número
// reservado e não usado vira lacuna, nunca duplicidade.
async function reserveDpsNumber(userId, environment) {
  const sb = getSupabaseAdmin();
  const column = environment === "production" ? "next_dps_number" : "next_test_dps_number";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: row, error } = await sb.from("fiscal_profiles").select(`${column},series`).eq("user_id", userId).single();
    if (error || !row) throw fiscalError("Perfil fiscal não encontrado.", "PROFILE_INCOMPLETE");
    const number = Number(row[column] || 1);
    const { data: updated, error: updateError } = await sb.from("fiscal_profiles")
      .update({ [column]: number + 1, updated_at: new Date().toISOString() })
      .eq("user_id", userId).eq(column, number).select(column);
    if (updateError) throw updateError;
    if (updated?.length) return { number, series: row.series || "49999" };
  }
  throw fiscalError("Não foi possível reservar a numeração da DPS. Tente novamente.", "DPS_NUMBER_CONFLICT", 409);
}

function isFinalReceipt(environment) {
  return environment === "production" ? "authorized" : "homologated";
}

async function markDraft(userId, id, fromStatuses, changes) {
  const { data, error } = await getSupabaseAdmin().from("fiscal_drafts")
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq("user_id", userId).eq("id", id).in("status", fromStatuses).select("*");
  if (error) throw error;
  return data?.[0] || null;
}

// Consulta da DPS na Sefin. A API recusa o Id com o prefixo "DPS" (E2400:
// "deve conter 42 números"), então consulta pelos 42 dígitos; se mesmo assim
// vier 400, tenta o Id completo.
async function dpsRequest(method, dpsId, identity, environment, timeoutMs = 30000) {
  const digits = String(dpsId || "").replace(/^DPS/i, "");
  const first = await officialRequest({ method, path: `/dps/${encodeURIComponent(digits)}`, identity, environment, timeoutMs });
  if (first.status !== 400 || digits === dpsId) return first;
  return officialRequest({ method, path: `/dps/${encodeURIComponent(dpsId)}`, identity, environment, timeoutMs });
}

// Desde 08/12/2026 (NT 009, Release 3) a produção restrita só aceita versao="1.02"
// na raiz <DPS>; a produção segue em 1.01. O pacote XSD 1.02 ainda não saiu, então
// a nota é validada no pacote de 24/11 e só o atributo da raiz muda no envio. A
// assinatura cobre o <infDPS>, não a raiz, e continua válida.
// FISCAL_RESTRICTED_DPS_VERSION / FISCAL_PRODUCTION_DPS_VERSION trocam os valores.
function withTransmissionVersion(xml, environment) {
  const version = environment === "restricted"
    ? process.env.FISCAL_RESTRICTED_DPS_VERSION || "1.02"
    : process.env.FISCAL_PRODUCTION_DPS_VERSION || "1.01";
  if (!/^1\.\d{2}$/.test(version)) return xml;
  return xml.replace(/(<DPS\s[^>]*\bversao=")1\.01(")/, `$1${version}$2`);
}

const RELEASED_DPS = { status: "approved", dps_series: null, dps_number: null, dps_id: null, signed_xml: null, environment: null, submitted_at: null };

// O HEAD não traz corpo: repete como GET só para mostrar o motivo da Receita.
async function precheckFailureMessage(head, dpsId, identity, environment) {
  let reason = "";
  try {
    const lookup = await dpsRequest("GET", dpsId, identity, environment, 15000);
    const { code, text } = apiMessage(lookup);
    if (lookup.json || lookup.raw) reason = `${code ? `${code}: ` : ""}${text}`;
  } catch (_) { /* fica só com o HTTP */ }
  return `A Receita recusou a consulta prévia da DPS (HTTP ${head.status})${reason ? ` – ${reason}` : ""}.`;
}

async function transmitDraft({ userId, profile, identity, draft, environment, retried = false }) {
  if (draft.status !== "approved") throw fiscalError("A prévia precisa estar aprovada antes da emissão.", "DRAFT_NOT_APPROVED", 409);
  const isProduction = environment === "production";
  const inFlight = isProduction ? "submitting" : "homologating";
  const tpAmb = OFFICIAL_ENDPOINTS[environment].tpAmb;
  // Monta e valida antes de consumir numeração, para erros de cadastro não abrirem lacunas.
  buildDpsXml(profile, draft, { environment: tpAmb, series: profile.series, number: 1 });
  const { number, series } = await reserveDpsNumber(userId, environment);
  const built = buildDpsXml(profile, draft, { environment: tpAmb, series, number });
  const signedXml = signDpsXml(built.xml, identity);
  await validateDpsXsd(signedXml, environment);
  const sentXml = withTransmissionVersion(signedXml, environment);
  const locked = await markDraft(userId, draft.id, ["approved"], {
    status: inFlight, environment, dps_series: series, dps_number: number, dps_id: built.dpsId,
    signed_xml: sentXml, submitted_at: new Date().toISOString(), error_message: null, error_code: null,
  });
  if (!locked) throw fiscalError("A nota já foi reservada por outro processo.", "DRAFT_CONFLICT", 409);
  await logEvent(userId, draft.id, "emission_started", { environment, dpsId: built.dpsId, number });
  try {
    const exists = await dpsRequest("HEAD", built.dpsId, identity, environment);
    if (exists.status === 200) {
      // O número já existe na Sefin: bloqueia para conciliação.
      await markDraft(userId, draft.id, [inFlight], { status: "uncertain", error_message: "Este número de DPS já existe na Receita. Faça a conciliação.", response_payload: { precheck: { status: exists.status } } });
      await logEvent(userId, draft.id, "emission_precheck_exists", { status: exists.status });
      throw fiscalError("Este número de DPS já existe na Receita. A nota foi bloqueada para conciliação.", "DPS_PRECHECK_INCONCLUSIVE", 409);
    }
    if (exists.status !== 404) {
      // A consulta falhou antes de qualquer envio: nada foi transmitido, então a
      // prévia volta para aprovada (o número reservado vira lacuna).
      const detail = await precheckFailureMessage(exists, built.dpsId, identity, environment);
      await markDraft(userId, draft.id, [inFlight], { ...RELEASED_DPS, error_message: detail.slice(0, 2000), error_code: `PRECHECK_HTTP_${exists.status}` });
      await logEvent(userId, draft.id, "emission_precheck_failed", { status: exists.status, message: detail.slice(0, 500) });
      throw fiscalError(`${detail} Nada foi enviado; a nota continua aguardando emissão.`, "DPS_PRECHECK_FAILED", 502);
    }
    const payload = { dpsXmlGZipB64: zlib.gzipSync(Buffer.from(sentXml)).toString("base64") };
    const receipt = await officialRequest({ method: "POST", path: "/nfse", identity, body: payload, environment });
    if ([200, 201].includes(receipt.status) && receipt.json?.nfseXmlGZipB64) {
      const authorizedXml = decodeGzipBase64(receipt.json.nfseXmlGZipB64);
      const accessKey = validateAuthorizedXml(authorizedXml, profile, draft, receipt.json, { dpsId: built.dpsId, environment });
      const saved = await markDraft(userId, draft.id, [inFlight], {
        status: isFinalReceipt(environment), authorized_xml: authorizedXml, access_key: accessKey,
        response_payload: { ...receipt.json, nfseXmlGZipB64: undefined }, authorized_at: new Date().toISOString(),
      });
      await logEvent(userId, draft.id, "emission_authorized", { environment, accessKey, alerts: receipt.json.alertas || null });
      // Prepara XML/PDF e envia a nota para o e-mail do afiliado (não da loja).
      if (saved) {
        try { await prepareInvoiceDownload({ userId, profile, draft: saved }); }
        catch (_) { /* download fica disponível depois via danfse/xml */ }
        try { await deliverInvoiceEmail({ userId, profile, draft: saved }); }
        catch (err) {
          await logEvent(userId, draft.id, "email_failed", { error: String(err.message || err).slice(0, 300) }).catch(() => {});
        }
      }
      return saved ? publicDraft(saved) : publicDraft(await getDraftInternal(draft.id, userId));
    }
    const { code, text: message } = apiMessage(receipt);
    const rejected = receipt.status >= 400 && receipt.status < 500;
    // E0120: o CNC do município não tem dados complementares, então a IM não pode
    // ir na DPS. Guarda isso no perfil e reenvia uma vez sem a IM (novo número).
    if (rejected && code === "E0120" && !retried && built.xml.includes("<IM>")) {
      await getSupabaseAdmin().from("fiscal_profiles").update({ im_in_dps: false }).eq("user_id", userId);
      profile.imInDps = false; // as próximas notas do mesmo lote já saem sem a IM
      await markDraft(userId, draft.id, [inFlight], { ...RELEASED_DPS, error_message: null, error_code: null, response_payload: receipt.json || { raw: receipt.raw } });
      await logEvent(userId, draft.id, "im_removed_from_dps", { environment, dpsId: built.dpsId, code });
      throw fiscalError("Reenviar sem a inscrição municipal.", "RETRY_WITHOUT_IM");
    }
    await markDraft(userId, draft.id, [inFlight], {
      status: rejected ? "rejected" : "uncertain", error_message: `${code ? `${code}: ` : ""}${message}`.slice(0, 2000),
      error_code: code || `HTTP_${receipt.status}`, response_payload: receipt.json || { raw: receipt.raw },
    });
    await logEvent(userId, draft.id, rejected ? "emission_rejected" : "emission_uncertain", { status: receipt.status, code, message: message.slice(0, 500) });
    throw fiscalError(rejected ? `Emissão rejeitada: ${code ? `${code} – ` : ""}${message}` : "A emissão ficou inconclusiva e não será reenviada automaticamente.", rejected ? "FISCAL_REJECTED" : "FISCAL_UNCERTAIN", rejected ? 422 : 503);
  } catch (err) {
    if (err.code === "RETRY_WITHOUT_IM") {
      return transmitDraft({ userId, profile, identity, draft: await getDraftInternal(draft.id, userId), environment, retried: true });
    }
    if (["DPS_PRECHECK_INCONCLUSIVE", "DPS_PRECHECK_FAILED", "FISCAL_REJECTED", "FISCAL_UNCERTAIN"].includes(err.code)) throw err;
    await markDraft(userId, draft.id, [inFlight], { status: "uncertain", error_message: String(err.message || err).slice(0, 2000), error_code: err.code || "TRANSPORT_ERROR" });
    await logEvent(userId, draft.id, "emission_uncertain", { error: String(err.message || err).slice(0, 500) });
    throw fiscalError(`A transmissão ficou inconclusiva (${String(err.message || err).slice(0, 300)}). Não tente emitir novamente; faça a conciliação desta DPS.`, "FISCAL_UNCERTAIN", 503);
  }
}

async function emitDraft(id, certificateInput, confirmation, userId = requireUserId(), environment = "restricted") {
  environment = resolveEnvironment(environment);
  environmentGate(environment, confirmation);
  const profile = await getProfile(userId);
  const profileIssues = validateProfile(profile || {}, { production: environment === "production" });
  if (profileIssues.length) throw fiscalError(profileIssues[0], "PROFILE_INCOMPLETE");
  const identity = await loadIdentity(certificateInput, profile, environment, userId);
  const draft = await getDraftInternal(id, userId);
  return transmitDraft({ userId, profile, identity, draft, environment });
}

// Emissão em lote: sequencial (concorrência 1), limitada por chamada, e para
// no primeiro resultado inconclusivo para não acumular DPS sem conciliação.
async function emitBatch(input, userId = requireUserId()) {
  const environment = resolveEnvironment(input.environment);
  environmentGate(environment, input.confirmation);
  const profile = await getProfile(userId);
  const profileIssues = validateProfile(profile || {}, { production: environment === "production" });
  if (profileIssues.length) throw fiscalError(profileIssues[0], "PROFILE_INCOMPLETE");
  const identity = await loadIdentity(input.certificate || {}, profile, environment, userId);
  const limit = Math.max(1, Math.min(50, Number(input.limit) || 20));
  let query = getSupabaseAdmin().from("fiscal_drafts").select("*").eq("user_id", userId).eq("status", "approved").order("created_at", { ascending: true }).limit(limit);
  if (Array.isArray(input.ids)) query = query.in("id", input.ids.filter((value) => /^[0-9a-f-]{36}$/i.test(String(value))).slice(0, limit));
  const { data, error } = await query;
  if (error) throw error;
  const results = [];
  for (const draft of data || []) {
    try {
      const done = await transmitDraft({ userId, profile, identity, draft, environment });
      results.push({ id: draft.id, status: done.status, accessKey: done.accessKey });
    } catch (err) {
      results.push({ id: draft.id, status: "error", code: err.code, error: err.message });
      if (["FISCAL_UNCERTAIN", "DPS_PRECHECK_INCONCLUSIVE", "DPS_PRECHECK_FAILED", "DPS_NUMBER_CONFLICT"].includes(err.code)) break;
    }
  }
  const remaining = await getSupabaseAdmin().from("fiscal_drafts").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "approved");
  return { processed: results.length, results, remainingApproved: Number(remaining.count || 0) };
}

async function fetchNfseXml(accessKey, identity, environment) {
  const response = await officialRequest({ method: "GET", path: `/nfse/${encodeURIComponent(accessKey)}`, identity, environment });
  if (response.status !== 200 || !response.json?.nfseXmlGZipB64) {
    const { code, text: message } = apiMessage(response);
    throw fiscalError(`Não foi possível consultar a NFS-e: ${code ? `${code} – ` : ""}${message}`, "NFSE_QUERY_FAILED", response.status >= 500 ? 503 : 422);
  }
  return decodeGzipBase64(response.json.nfseXmlGZipB64);
}

// Conciliação após timeout ou resposta inconclusiva: consulta a DPS pelo Id.
async function reconcileDraft(id, certificateInput, userId = requireUserId()) {
  const profile = await getProfile(userId);
  const draft = await getDraftInternal(id, userId);
  if (!["uncertain", "submitting", "homologating"].includes(draft.status) || !draft.dps_id) throw fiscalError("Só notas em conciliação podem ser conferidas.", "INVALID_STATUS", 409);
  if (draft.status !== "uncertain" && Date.now() - new Date(draft.submitted_at || 0).getTime() < 2 * 60 * 1000) {
    throw fiscalError("A transmissão ainda pode estar em andamento. Aguarde dois minutos e tente de novo.", "RECONCILE_TOO_EARLY", 409);
  }
  // Travada só pela consulta prévia (antes desta correção): nada foi enviado.
  const precheck = draft.response_payload?.precheck;
  if (draft.status === "uncertain" && precheck && precheck.status !== 200) {
    const saved = await markDraft(userId, id, ["uncertain"], {
      ...RELEASED_DPS, error_message: `Conciliação: a DPS ${draft.dps_id} não chegou a ser enviada (a consulta prévia falhou com HTTP ${precheck.status}); a nota voltou para aguardando emissão.`, error_code: null,
    });
    await logEvent(userId, id, "reconciled_not_sent", { dpsId: draft.dps_id, precheck: precheck.status });
    return { outcome: "not_found", draft: saved ? publicDraft(saved) : publicDraft(await getDraftInternal(id, userId)) };
  }
  const environment = resolveEnvironment(draft.environment || (draft.status === "homologating" ? "restricted" : "production"));
  const identity = readCertificate(await certificateInputFor(certificateInput, userId), profile.cnpj);
  const lookup = await dpsRequest("GET", draft.dps_id, identity, environment);
  if (lookup.status === 200 && lookup.json?.chaveAcesso) {
    const xml = await fetchNfseXml(String(lookup.json.chaveAcesso), identity, environment);
    const accessKey = validateAuthorizedXml(xml, profile, draft, lookup.json, { dpsId: draft.dps_id, environment });
    const saved = await markDraft(userId, id, ["uncertain", "submitting", "homologating"], {
      status: isFinalReceipt(environment), authorized_xml: xml, access_key: accessKey, authorized_at: new Date().toISOString(), error_message: null, error_code: null,
    });
    await logEvent(userId, id, "reconciled_authorized", { environment, accessKey });
    return { outcome: "authorized", draft: saved ? publicDraft(saved) : publicDraft(await getDraftInternal(id, userId)) };
  }
  if (lookup.status === 404) {
    const head = await dpsRequest("HEAD", draft.dps_id, identity, environment);
    if (head.status === 404) {
      // A DPS não existe na Sefin: libera a prévia para nova emissão com outro número.
      const saved = await markDraft(userId, id, ["uncertain", "submitting", "homologating"], {
        ...RELEASED_DPS,
        error_message: `Conciliação: a DPS ${draft.dps_id} não foi gerada; a prévia voltou para aprovada.`, error_code: null,
      });
      await logEvent(userId, id, "reconciled_not_found", { environment, dpsId: draft.dps_id });
      return { outcome: "not_found", draft: saved ? publicDraft(saved) : publicDraft(await getDraftInternal(id, userId)) };
    }
  }
  const { code, text: message } = apiMessage(lookup);
  await logEvent(userId, id, "reconcile_inconclusive", { status: lookup.status, code });
  throw fiscalError(`A conciliação continua inconclusiva: ${message}`, "RECONCILE_INCONCLUSIVE", 503);
}

async function danfsePdf(id, _certificateInput, userId = requireUserId()) {
  const profile = await getProfile(userId);
  const draft = await getDraftInternal(id, userId);
  if (!draft.access_key || !["authorized", "homologated", "cancelled"].includes(draft.status)) throw fiscalError("Esta nota não possui chave de acesso.", "XML_NOT_AVAILABLE", 404);
  try { return await renderDanfsePdf(profile, draft); }
  catch (err) {
    console.error("[fiscal] DANFSe falhou:", String(err.message || err).slice(0, 800));
    throw fiscalError(`Não foi possível gerar o DANFSe: ${String(err.message || err).slice(0, 300)}`, "DANFSE_FAILED", 503);
  }
}

// ---------- E-mail da nota ao tomador (Amazon SES) ----------
function centsBrl(cents) {
  return (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function htmlEscape(value) {
  return String(value || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const FISCAL_BUCKET = "fiscal-docs";
let fiscalBucketReady = false;

function publicBaseUrl() {
  const value = String(process.env.PUBLIC_BASE_URL || process.env.PUBLIC_APP_URL || "https://www.shoplytics.com.br").trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function documentText(value) {
  const digits = onlyDigits(value);
  if (digits.length === 14) return digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
  if (digits.length === 11) return digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  return String(value || "");
}

function dateText(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "—";
}

function danfseHtml(profile, draft) {
  const recipient = draft.recipient || {};
  const company = profile.tradeName || profile.legalName || "Emitente";
  const address = [recipient.street, recipient.number, recipient.complement, recipient.district, recipient.city, recipient.state, recipient.zip].filter(Boolean).join(", ");
  let description = profile.descriptionTemplate || "Serviços prestados";
  try {
    if (!draft.authorized_xml) throw new Error("XML ausente");
    const xml = new DOMParser().parseFromString(String(draft.authorized_xml || ""), "text/xml");
    description = text(descendants(xml, "xDescServ")[0]) || description;
  } catch (_) { /* mantém a descrição do perfil */ }
  const test = draft.environment === "restricted" || draft.status === "homologated";
  const row = (label, value) => `<div class="row"><span>${htmlEscape(label)}</span><b>${htmlEscape(value || "—")}</b></div>`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><style>
    @page{size:A4;margin:12mm}*{box-sizing:border-box}body{margin:0;color:#172033;font:12px/1.45 Arial,sans-serif}.page{border:1px solid #cbd5e1;border-radius:10px;overflow:hidden}.head{padding:18px 20px;background:#f8fafc;border-bottom:3px solid #f97316;display:flex;justify-content:space-between;gap:20px}.head h1{margin:0 0 4px;font-size:20px}.head p{margin:2px 0;color:#475569}.number{text-align:right}.number strong{display:block;font-size:18px;color:#ea580c}.test{padding:9px;text-align:center;background:#fff7ed;color:#c2410c;font-weight:700}.section{padding:15px 20px;border-top:1px solid #e2e8f0}.section h2{margin:0 0 10px;font-size:11px;letter-spacing:.08em;color:#64748b;text-transform:uppercase}.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 24px}.row{display:flex;justify-content:space-between;gap:16px;padding:5px 0;border-bottom:1px dotted #e2e8f0}.row span{color:#64748b}.row b{text-align:right}.desc{padding:12px;border-radius:7px;background:#f8fafc}.value{font-size:22px;color:#047857}.key{font:11px/1.5 monospace;word-break:break-all}.foot{padding:15px 20px;color:#64748b;font-size:10px;border-top:1px solid #e2e8f0}
  </style></head><body><main class="page"><header class="head"><div><h1>Documento Auxiliar da NFS-e</h1><p>${htmlEscape(company)}</p><p>${htmlEscape(documentText(profile.cnpj))}</p></div><div class="number"><span>Número da DPS</span><strong>${htmlEscape(draft.dps_number || "—")}</strong><span>Emissão: ${htmlEscape(dateText(draft.authorized_at))}</span></div></header>${test ? '<div class="test">NFS-e SEM VALIDADE JURÍDICA — AMBIENTE DE HOMOLOGAÇÃO</div>' : ""}
  <section class="section"><h2>Prestador</h2><div class="grid">${row("Razão social", profile.legalName)}${row("CNPJ", documentText(profile.cnpj))}${row("Inscrição municipal", profile.municipalRegistration)}${row("Regime", profile.taxRegime)}</div></section>
  <section class="section"><h2>Tomador</h2><div class="grid">${row("Nome / razão social", recipient.name)}${row("CPF / CNPJ / NIF", documentText(recipient.document))}${row("E-mail", recipient.email)}${row("Endereço", address)}</div></section>
  <section class="section"><h2>Serviço</h2><div class="desc">${htmlEscape(description)}</div><div class="grid" style="margin-top:10px">${row("Competência", draft.competence)}${row("Código do serviço", profile.serviceCode)}${row("Valor do serviço", centsBrl(draft.amount_cents))}<div class="row"><span>Valor da NFS-e</span><b class="value">${htmlEscape(centsBrl(draft.amount_cents))}</b></div></div></section>
  <section class="section"><h2>Autenticidade</h2><p>Consulte a autenticidade no Portal Nacional da NFS-e usando a chave abaixo.</p><div class="key">${htmlEscape(draft.access_key)}</div></section><footer class="foot">Documento gerado pelo Shoplytics a partir do XML autorizado da NFS-e. O XML assinado é o documento fiscal eletrônico oficial.</footer></main></body></html>`;
}

// Navegadores candidatos para o PDF: o do sistema (Nix no Railway) e o Chrome que
// o Puppeteer baixa. O "chromium" do apt no Ubuntu é só um atalho para o snap,
// que não roda em container, então é descartado.
let chromiumCandidatesCache;
function chromiumCandidates() {
  if (chromiumCandidatesCache) return chromiumCandidatesCache;
  const fs = require("fs");
  const found = [];
  if (process.env.PUPPETEER_EXECUTABLE_PATH) found.push(process.env.PUPPETEER_EXECUTABLE_PATH);
  if (process.platform !== "win32") {
    for (const name of ["chromium", "chromium-browser", "google-chrome-stable"]) {
      try {
        const path = require("child_process").execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (!path) continue;
        const real = fs.realpathSync(path);
        const head = fs.readFileSync(real).subarray(0, 4096).toString("latin1");
        if (/snap/i.test(real) || (head.startsWith("#!") && /snap/i.test(head))) continue;
        if (!found.includes(real)) found.push(real);
      } catch (_) { /* não instalado */ }
    }
  }
  found.push(undefined); // Chrome baixado pelo Puppeteer
  chromiumCandidatesCache = found;
  return found;
}

async function launchPdfBrowser() {
  const puppeteer = require("puppeteer");
  const errors = [];
  for (const executablePath of chromiumCandidates()) {
    try {
      return await puppeteer.launch({ headless: true, executablePath, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
    } catch (err) {
      errors.push(`${executablePath || "chrome do puppeteer"}: ${String(err.message || err).split(/\r?\n/)[0].slice(0, 200)}`);
    }
  }
  throw new Error(`nenhum navegador abriu (${errors.join(" | ")})`);
}

async function renderDanfsePdf(profile, draft) {
  const browser = await launchPdfBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(danfseHtml(profile, draft), { waitUntil: "domcontentloaded" });
    const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "8mm", right: "8mm", bottom: "8mm", left: "8mm" } });
    return Buffer.from(pdf);
  } finally { await browser.close(); }
}

async function ensureFiscalBucket() {
  if (fiscalBucketReady) return;
  const storage = getSupabaseAdmin().storage;
  const { data } = await storage.getBucket(FISCAL_BUCKET);
  if (!data) {
    const { error } = await storage.createBucket(FISCAL_BUCKET, { public: false });
    if (error && !/exist/i.test(error.message)) throw new Error(error.message);
  }
  fiscalBucketReady = true;
}

// Gera o DANFSe localmente (a antiga API pública de PDF foi suspensa) e o guarda
// no armazenamento privado antes de criar o link enviado por e-mail.
async function prepareInvoiceDownload({ userId, profile, draft }) {
  const sb = getSupabaseAdmin();
  const changes = {};
  let pdfPath = draft.danfse_path || "";
  if (!pdfPath) {
    try {
      const pdf = await renderDanfsePdf(profile, draft);
      await ensureFiscalBucket();
      const path = `${userId}/${draft.id}.pdf`;
      const { error } = await sb.storage.from(FISCAL_BUCKET).upload(path, pdf, { contentType: "application/pdf", upsert: true });
      if (error) throw error;
      pdfPath = path;
      changes.danfse_path = path;
    } catch (_) { /* sem PDF: o link ainda entrega o XML */ }
  }
  let token = draft.download_token || "";
  if (!token) { token = crypto.randomBytes(24).toString("base64url"); changes.download_token = token; }
  if (Object.keys(changes).length) {
    await sb.from("fiscal_drafts").update({ ...changes, updated_at: new Date().toISOString() }).eq("user_id", userId).eq("id", draft.id);
  }
  return { url: `${publicBaseUrl()}/nota/${token}`, hasPdf: Boolean(pdfPath) };
}

// Conta demo (teste@gmail.com) não é o e-mail real do operador — redireciona.
const DEMO_ACCOUNT_EMAIL = String(process.env.ADMIN_EMAIL || process.env.DEMO_EMAIL || "teste@gmail.com").trim().toLowerCase();
const DEMO_INVOICE_EMAIL = String(process.env.FISCAL_DEMO_EMAIL || "mestreafil@gmail.com").trim().toLowerCase();

async function resolveAffiliateEmail(userId, toOverride = "") {
  const override = String(toOverride || "").trim();
  if (override) return override;
  const sb = getSupabaseAdmin();
  let accountEmail = "";
  try { accountEmail = String((await sb.auth.admin.getUserById(userId)).data?.user?.email || "").trim(); } catch (_) { /* sem e-mail */ }
  const normalized = accountEmail.toLowerCase();
  if (normalized && normalized === DEMO_ACCOUNT_EMAIL) return DEMO_INVOICE_EMAIL;
  return accountEmail;
}

async function deliverInvoiceEmail({ userId, profile, draft, to: toOverride = "" }) {
  const { sendEmail, isMailConfigured } = require("./mailer");
  const sb = getSupabaseAdmin();
  // A nota vai para o afiliado (conta), não para a loja tomadora.
  const to = await resolveAffiliateEmail(userId, toOverride);
  const record = (changes) => sb.from("fiscal_drafts").update({ ...changes, updated_at: new Date().toISOString() }).eq("user_id", userId).eq("id", draft.id);
  // Mesmo sem e-mail, deixa o PDF guardado e o link pronto.
  const download = await prepareInvoiceDownload({ userId, profile, draft }).catch(() => null);
  if (!to) {
    await record({ email_status: "skipped", email_error: "Afiliado sem e-mail na conta." });
    return { status: "skipped" };
  }
  if (!isMailConfigured()) {
    await record({ email_status: "pending", email_to: to, email_error: "Envio de e-mail ainda não configurado no servidor." });
    return { status: "pending" };
  }
  if (!download) {
    await record({ email_status: "failed", email_to: to, email_error: "Não foi possível preparar o link da nota." });
    return { status: "failed", error: "Não foi possível preparar o link da nota." };
  }
  const company = profile?.tradeName || profile?.legalName || profile?.trade_name || profile?.legal_name || "Shoplytics";
  const [year, month] = String(draft.competence || "").split("-");
  const period = month && year ? `${month}/${year}` : draft.competence || "";
  const number = draft.dps_number ? ` nº ${draft.dps_number}` : "";
  const shop = draft.recipient?.name || draft.recipient?.shopName || "tomador";
  const subject = `Sua NFS-e${number} – ${company} – ${period}`;
  const text = [
    "Olá!",
    "",
    `A NFS-e${number} que você emitiu como afiliado (${company}), referente a ${period}, para ${shop}, no valor de ${centsBrl(draft.amount_cents)}, está disponível.`,
    "",
    `Baixe a nota aqui: ${download.url}`,
    "",
    `Chave de acesso: ${draft.access_key}`,
    "",
    "Shopylitcs",
  ].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a;line-height:1.6;max-width:560px">
<p>Olá!</p>
<p>A NFS-e${htmlEscape(number)} que você emitiu como afiliado (<b>${htmlEscape(company)}</b>), referente a <b>${htmlEscape(period)}</b>, para <b>${htmlEscape(shop)}</b>, no valor de <b>${centsBrl(draft.amount_cents)}</b>, está disponível.</p>
<p style="margin:24px 0"><a href="${htmlEscape(download.url)}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:#059669;color:#fff;font-weight:bold;text-decoration:none">Baixar nota fiscal</a></p>
<p style="color:#64748b;font-size:12px">Se o botão não abrir, copie este endereço no navegador:<br>${htmlEscape(download.url)}</p>
<p style="color:#475569;font-size:12px">Chave de acesso: ${htmlEscape(draft.access_key)}</p>
<p>Shopylitcs</p></div>`;
  try {
    const sent = await sendEmail({ fromName: company, to, subject, text, html });
    await record({ email_status: "sent", email_to: to, email_sent_at: new Date().toISOString(), email_error: "" });
    await logEvent(userId, draft.id, "email_sent", { to, messageId: sent.messageId, pdf: download.hasPdf, affiliate: true });
    return { status: "sent", to };
  } catch (err) {
    await record({ email_status: "failed", email_to: to, email_error: String(err.message || err).slice(0, 500) });
    await logEvent(userId, draft.id, "email_failed", { to, error: String(err.message || err).slice(0, 300) });
    return { status: "failed", error: err.message };
  }
}

// ---------- Página pública da nota (link do e-mail) ----------
async function draftByDownloadToken(token) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ""))) return null;
  const { data } = await getSupabaseAdmin().from("fiscal_drafts")
    .select("id,user_id,recipient,competence,amount_cents,status,dps_number,access_key,authorized_xml,danfse_path,authorized_at,cancelled_at")
    .eq("download_token", token).maybeSingle();
  if (!data || !data.access_key || !["authorized", "homologated", "cancelled"].includes(data.status)) return null;
  return data;
}

async function handlePublicInvoice(pathname, res, sendText) {
  const m = pathname.match(/^\/nota\/([A-Za-z0-9_-]{20,64})(?:\/(pdf|xml))?\/?$/);
  if (!m) return false;
  const html = (status, body) => sendText(res, status, `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Nota fiscal</title></head><body style="margin:0;background:#f1f5f9;font-family:Arial,sans-serif;color:#0f172a"><div style="max-width:520px;margin:40px auto;padding:28px;background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(15,23,42,.08)">${body}</div></body></html>`, "text/html; charset=utf-8", { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  const draft = await draftByDownloadToken(m[1]);
  if (!draft) {
    html(404, "<h1 style=\"font-size:20px\">Nota não encontrada</h1><p style=\"color:#64748b\">O link está incorreto ou a nota não está mais disponível.</p>");
    return true;
  }
  const fileName = `NFSe-${draft.dps_number || draft.access_key}`;
  if (m[2] === "xml") {
    sendText(res, 200, draft.authorized_xml || "", "application/xml; charset=utf-8", { "Content-Disposition": `attachment; filename=${fileName}.xml`, "Cache-Control": "no-store" });
    return true;
  }
  if (m[2] === "pdf") {
    if (!draft.danfse_path) {
      html(404, "<h1 style=\"font-size:20px\">PDF indisponível</h1><p style=\"color:#64748b\">Baixe o XML ou consulte a nota pela chave de acesso no portal da NFS-e.</p>");
      return true;
    }
    const { data, error } = await getSupabaseAdmin().storage.from(FISCAL_BUCKET).download(draft.danfse_path);
    if (error || !data) {
      html(503, "<h1 style=\"font-size:20px\">PDF indisponível no momento</h1><p style=\"color:#64748b\">Tente novamente em alguns minutos.</p>");
      return true;
    }
    sendText(res, 200, Buffer.from(await data.arrayBuffer()), "application/pdf", { "Content-Disposition": `attachment; filename=${fileName}.pdf`, "Cache-Control": "no-store" });
    return true;
  }
  const { data: profile } = await getSupabaseAdmin().from("fiscal_profiles").select("trade_name,legal_name").eq("user_id", draft.user_id).maybeSingle();
  const company = profile?.trade_name || profile?.legal_name || "";
  const [year, month] = String(draft.competence || "").split("-");
  const base = `/nota/${m[1]}`;
  const cancelled = draft.status === "cancelled";
  const button = (href, label, primary) => `<a href="${href}" style="display:block;margin-top:10px;padding:13px;border-radius:11px;text-align:center;font-weight:bold;text-decoration:none;${primary ? "background:#059669;color:#fff" : "background:#f1f5f9;color:#0f172a"}">${label}</a>`;
  html(200, `<p style="margin:0;color:#059669;font-size:11px;font-weight:bold;letter-spacing:.08em">NOTA FISCAL DE SERVIÇO (NFS-e)</p>
<h1 style="margin:6px 0 4px;font-size:22px">${htmlEscape(company || "Nota fiscal")}</h1>
<p style="margin:0;color:#64748b">${draft.dps_number ? `Nº ${htmlEscape(draft.dps_number)} · ` : ""}${htmlEscape(month && year ? `${month}/${year}` : draft.competence)} · <b style="color:#0f172a">${centsBrl(draft.amount_cents)}</b></p>
${draft.recipient?.name ? `<p style="margin:14px 0 0;color:#475569">Tomador: ${htmlEscape(draft.recipient.name)}</p>` : ""}
${cancelled ? `<p style="margin:16px 0 0;padding:10px 12px;border-radius:10px;background:#fee2e2;color:#b91c1c;font-weight:bold">Esta nota foi cancelada.</p>` : ""}
<div style="margin-top:18px">${draft.danfse_path ? button(`${base}/pdf`, "Baixar PDF (DANFSe)", true) : ""}${button(`${base}/xml`, "Baixar XML", !draft.danfse_path)}</div>
<p style="margin:18px 0 0;color:#94a3b8;font-size:11px;word-break:break-all">Chave de acesso: ${htmlEscape(draft.access_key)}</p>`);
  return true;
}


async function sendInvoiceEmail(id, input = {}, userId = requireUserId()) {
  const profile = await getProfile(userId);
  const draft = await getDraftInternal(id, userId);
  if (!["authorized", "homologated"].includes(draft.status) || !draft.access_key) {
    throw fiscalError("Só notas autorizadas ou homologadas (teste) podem ser enviadas por e-mail.", "INVALID_STATUS", 409);
  }
  const toOverride = String(input.to || input.email || "").trim();
  const result = await deliverInvoiceEmail({ userId, profile, draft, to: toOverride });
  if (result.status === "failed") throw fiscalError(`Não foi possível enviar o e-mail: ${result.error}`, "EMAIL_FAILED", 502);
  if (result.status === "skipped") throw fiscalError("A conta do afiliado não tem e-mail para receber a nota.", "EMAIL_MISSING", 422);
  if (result.status === "pending") throw fiscalError("O envio de e-mail ainda não está configurado no servidor.", "MAIL_NOT_CONFIGURED", 503);
  return { draft: publicDraft(await getDraftInternal(id, userId)), to: result.to };
}

const CANCEL_REASONS = { 1: "Erro na Emissão", 2: "Serviço não Prestado", 9: "Outros" };

function buildCancelEventXml({ accessKey, cnpj, environment, reasonCode, reasonText }) {
  // XSD 1.01: "PRE" + chave(50) + tipo do evento(6) = PRE[0-9]{56}.
  const id = `PRE${accessKey}101101`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<pedRegEvento xmlns="${NFSE_NS}" versao="1.01"><infPedReg Id="${id}"><tpAmb>${OFFICIAL_ENDPOINTS[resolveEnvironment(environment)].tpAmb}</tpAmb><verAplic>Shoplytics_1.0</verAplic><dhEvento>${saoPauloIso()}</dhEvento><CNPJAutor>${onlyDigits(cnpj)}</CNPJAutor><chNFSe>${accessKey}</chNFSe><e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>${reasonCode}</cMotivo><xMotivo>${escapeXml(reasonText)}</xMotivo></e101101></infPedReg></pedRegEvento>`;
}

async function cancelDraft(id, input, userId = requireUserId()) {
  const draft = await getDraftInternal(id, userId);
  const environment = resolveEnvironment(draft.environment);
  if (!["authorized", "homologated"].includes(draft.status) || !draft.access_key) throw fiscalError("Só notas autorizadas podem ser canceladas.", "INVALID_STATUS", 409);
  if (input.confirmation !== "CANCELAR") throw fiscalError("Digite CANCELAR para confirmar o cancelamento.", "CANCEL_CONFIRMATION_REQUIRED");
  if (environment === "production" && process.env.FISCAL_PRODUCTION_ENABLED !== "1") throw fiscalError("Eventos em produção estão bloqueados no servidor.", "FISCAL_PRODUCTION_DISABLED", 503);
  const reasonCode = Number(input.reasonCode);
  const reasonText = String(input.reason || "").trim();
  if (!CANCEL_REASONS[reasonCode]) throw fiscalError("Escolha o motivo do cancelamento.", "INVALID_CANCEL_REASON");
  if (reasonText.length < 15 || reasonText.length > 255) throw fiscalError("Descreva o motivo com 15 a 255 caracteres.", "INVALID_CANCEL_REASON");
  const profile = await getProfile(userId);
  const identity = await loadIdentity(input.certificate || {}, profile, environment, userId);
  const xml = buildCancelEventXml({ accessKey: draft.access_key, cnpj: profile.cnpj, environment, reasonCode, reasonText });
  const signed = signXml(xml, identity, { referenceTag: "infPedReg", rootTag: "pedRegEvento" });
  await validateXsd(signed, "event", environment);
  await logEvent(userId, id, "cancel_requested", { environment, reasonCode });
  const response = await officialRequest({
    method: "POST", path: `/nfse/${encodeURIComponent(draft.access_key)}/eventos`, identity, environment,
    body: { pedidoRegistroEventoXmlGZipB64: zlib.gzipSync(Buffer.from(signed)).toString("base64") },
  });
  if (![200, 201].includes(response.status) || !response.json?.eventoXmlGZipB64) {
    const { code, text: message } = apiMessage(response);
    await logEvent(userId, id, "cancel_rejected", { status: response.status, code, message: message.slice(0, 500) });
    throw fiscalError(`Cancelamento não registrado: ${code ? `${code} – ` : ""}${message}`, "CANCEL_REJECTED", response.status >= 500 ? 503 : 422);
  }
  const eventXml = decodeGzipBase64(response.json.eventoXmlGZipB64);
  const document = new DOMParser().parseFromString(eventXml, "text/xml");
  const keyInEvent = text(descendants(document, "chNFSe")[0]);
  const typeOk = descendants(document, "e101101").length > 0;
  if (keyInEvent !== draft.access_key || !typeOk) throw fiscalError("O evento retornado não corresponde ao cancelamento desta nota.", "INVALID_EVENT_RECEIPT");
  const saved = await markDraft(userId, id, ["authorized", "homologated"], { status: "cancelled", cancelled_at: new Date().toISOString(), cancel_xml: eventXml });
  await logEvent(userId, id, "cancelled", { environment, reasonCode });
  return saved ? publicDraft(saved) : publicDraft(await getDraftInternal(id, userId));
}

// Consulta dos parâmetros municipais (convênio e serviço). O caminho exato
// difere entre a documentação do ADN e a da Sefin, então os candidatos são
// tentados em ordem e o que respondeu fica registrado.
// Ordem: caminho do manual oficial (API Sefin Nacional), depois o do ADN usado pelos SDKs.
const MUNICIPAL_PATHS = [
  { service: "sefin", prefix: "/parametros_municipais" },
  { service: "adn", prefix: "/parametrizacao" },
];

async function municipalQuery(identity, environment, suffix) {
  const custom = process.env.FISCAL_PARAMS_PREFIX ? [{ service: process.env.FISCAL_PARAMS_SERVICE === "sefin" ? "sefin" : "adn", prefix: process.env.FISCAL_PARAMS_PREFIX }] : [];
  let last = null;
  for (const candidate of [...custom, ...MUNICIPAL_PATHS]) {
    const response = await officialRequest({ method: "GET", path: `${candidate.prefix}${suffix}`, identity, environment, service: candidate.service, timeoutMs: 20000 });
    last = { ...candidate, status: response.status, json: response.json };
    if (response.status !== 404 || response.json) return last;
  }
  return last;
}

function summarize(value, depth = 0) {
  if (value == null || typeof value !== "object") return typeof value === "string" ? value.slice(0, 200) : value;
  if (depth > 3) return "…";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => summarize(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, summarize(item, depth + 1)]));
}

async function checkMunicipality(input, userId = requireUserId()) {
  const profile = await getProfile(userId);
  if (!profile) throw fiscalError("Salve a configuração fiscal antes da consulta.", "PROFILE_INCOMPLETE");
  const environment = resolveEnvironment(input.environment);
  const identity = readCertificate(await certificateInputFor(input.certificate, userId), profile.cnpj);
  const city = onlyDigits(profile.municipalityCode);
  const service = onlyDigits(profile.serviceCode);
  if (!/^\d{7}$/.test(city) || !/^\d{6}$/.test(service)) throw fiscalError("Informe município e código de serviço antes da consulta.", "PROFILE_INCOMPLETE");
  const agreement = await municipalQuery(identity, environment, `/${city}/convenio`);
  const serviceParams = await municipalQuery(identity, environment, `/${city}/${service}`);
  const withholdings = await municipalQuery(identity, environment, `/${city}/${onlyDigits(profile.cnpj)}`);
  const ok = agreement?.status === 200 && serviceParams?.status === 200;
  const result = {
    environment, ok, checkedAt: new Date().toISOString(),
    summary: {
      convenio: { status: agreement?.status, endpoint: `${agreement?.service}${agreement?.prefix}`, data: summarize(agreement?.json) },
      servico: { status: serviceParams?.status, data: summarize(serviceParams?.json) },
      contribuinte: { status: withholdings?.status, data: summarize(withholdings?.json) },
    },
  };
  const { error } = await getSupabaseAdmin().from("fiscal_profiles").update({ municipal_params: result, municipal_params_checked_at: result.checkedAt }).eq("user_id", userId);
  if (error) throw error;
  await logEvent(userId, null, "municipality_checked", { environment, ok, statuses: [agreement?.status, serviceParams?.status, withholdings?.status] });
  return result;
}

async function draftXml(id, userId = requireUserId(), kind = "authorized") {
  const draft = await getDraftInternal(id, userId);
  const xml = kind === "cancel" ? draft.cancel_xml : draft.authorized_xml;
  if (!xml) throw fiscalError("Esta nota ainda não possui o XML solicitado.", "XML_NOT_AVAILABLE", 404);
  return xml;
}

async function reopenHomologated(id, userId = requireUserId()) {
  const saved = await markDraft(userId, id, ["homologated", "rejected"], {
    status: "approved", dps_series: null, dps_number: null, dps_id: null, signed_xml: null, environment: null,
    authorized_xml: null, access_key: null, authorized_at: null, error_message: null, error_code: null,
  });
  if (!saved) throw fiscalError("Só notas homologadas em teste ou rejeitadas podem voltar para aprovação.", "INVALID_STATUS", 409);
  await logEvent(userId, id, "reopened", {});
  return publicDraft(saved);
}

// Remove a prévia/nota do painel. Não cancela na Receita: notas autorizadas em
// produção precisam ser canceladas antes. Homologadas (teste) podem ser apagadas.
const DELETABLE_DRAFT_STATUSES = ["pending", "ready", "approved", "rejected", "uncertain", "cancelled", "homologated"];

async function deleteDraft(id, userId = requireUserId()) {
  const current = await getDraftInternal(id, userId);
  if (current.status === "authorized") {
    throw fiscalError("Nota autorizada em produção: cancele na Receita antes de excluir do painel.", "DELETE_REQUIRES_CANCEL", 409);
  }
  if (["submitting", "homologating"].includes(current.status)) {
    throw fiscalError("Aguarde a transmissão terminar (ou concilie) antes de excluir.", "INVALID_STATUS", 409);
  }
  if (!DELETABLE_DRAFT_STATUSES.includes(current.status)) {
    throw fiscalError("Esta nota não pode ser excluída neste estado.", "INVALID_STATUS", 409);
  }
  const { error } = await getSupabaseAdmin().from("fiscal_drafts").delete().eq("user_id", userId).eq("id", id).eq("status", current.status);
  if (error) throw error;
  await logEvent(userId, null, "draft_deleted", {
    draftId: id,
    status: current.status,
    competence: current.competence,
    amountCents: current.amount_cents,
    document: current.recipient_document || current.recipient?.document || "",
  });
  return { id, deleted: true };
}

async function deleteBatch(input = {}, userId = requireUserId()) {
  const ids = Array.isArray(input.ids) ? input.ids.filter((id) => /^[0-9a-f-]{36}$/i.test(String(id))).slice(0, 200) : [];
  if (!ids.length) throw fiscalError("Selecione ao menos uma nota para excluir.", "DELETE_BATCH_EMPTY");
  const results = [];
  for (const id of ids) {
    try {
      await deleteDraft(id, userId);
      results.push({ id, status: "deleted" });
    } catch (err) {
      results.push({ id, status: "error", error: err.message || String(err), code: err.code });
    }
  }
  const deleted = results.filter((row) => row.status === "deleted").length;
  await logEvent(userId, null, "batch_deleted", { total: results.length, deleted });
  return { processed: results.length, deleted, results };
}

async function draftEvents(id, userId = requireUserId()) {
  const { data, error } = await getSupabaseAdmin().from("fiscal_events").select("action,details,created_at").eq("user_id", userId).eq("draft_id", id).order("created_at", { ascending: false }).limit(100);
  if (error) throw error;
  return (data || []).map((row) => ({ action: row.action, details: row.details, createdAt: row.created_at }));
}

function csvCell(value) {
  const textValue = String(value ?? "");
  return /[";\n\r]/.test(textValue) ? `"${textValue.replace(/"/g, '""')}"` : textValue;
}

// Exportação mensal para o contador (notas de produção e canceladas).
async function exportCompetence(competence, userId = requireUserId()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(competence || ""))) throw fiscalError("Informe a competência no formato AAAA-MM.", "INVALID_COMPETENCE");
  const { data, error } = await getSupabaseAdmin().from("fiscal_drafts")
    .select("recipient,competence,amount_cents,status,dps_series,dps_number,access_key,authorized_at,cancelled_at,environment")
    .eq("user_id", userId).eq("competence", competence).eq("environment", "production").in("status", ["authorized", "cancelled"])
    .order("dps_number", { ascending: true }).limit(20000);
  if (error) throw error;
  const header = ["competencia", "situacao", "serie", "numero_dps", "chave_acesso", "data_autorizacao", "data_cancelamento", "pais", "documento_tomador", "nome_tomador", "valor"];
  const lines = (data || []).map((row) => [
    row.competence, row.status === "cancelled" ? "cancelada" : "autorizada", row.dps_series, row.dps_number, row.access_key,
    row.authorized_at, row.cancelled_at, row.recipient?.country, row.recipient?.document, row.recipient?.name,
    (Number(row.amount_cents) / 100).toFixed(2).replace(".", ","),
  ].map(csvCell).join(";"));
  return `﻿${header.join(";")}\n${lines.join("\n")}\n`;
}

// ---------- Resumo da competência (visão geral, emissão e relatórios) ----------
const ISSUED = ["authorized", "homologated"];
const OPEN = ["pending", "ready", "approved"];

async function allDraftRows(userId, columns, filter = (query) => query) {
  const sb = getSupabaseAdmin();
  const rows = [];
  for (let from = 0; from < 200000; from += 1000) {
    const { data, error } = await filter(sb.from("fiscal_drafts").select(columns).eq("user_id", userId))
      .order("id", { ascending: true }).range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function getSummary(options = {}, userId = requireUserId()) {
  const sb = getSupabaseAdmin();
  const rows = await allDraftRows(userId, "id,import_id,competence,status,amount_cents,recipient->>country,authorized_at,environment");
  const competences = [...new Set(rows.map((row) => row.competence).filter(Boolean))].sort().reverse();
  const competence = competences.includes(options.competence) ? options.competence : (competences[0] || "");
  const current = rows.filter((row) => row.competence === competence && row.status !== "cancelled");
  const sum = (list) => list.reduce((total, row) => total + Number(row.amount_cents || 0), 0);
  const byStatus = (list, statuses) => list.filter((row) => statuses.includes(row.status));
  const countries = new Map();
  for (const row of current) {
    const code = String(row.country || "BR").toUpperCase();
    const item = countries.get(code) || { country: code, stores: 0, cents: 0 };
    item.stores += 1; item.cents += Number(row.amount_cents || 0);
    countries.set(code, item);
  }
  const counts = Object.fromEntries(DRAFT_STATUSES.map((status) => [status, current.filter((row) => row.status === status).length]));
  const months = competences.slice(0, 6).reverse().map((month) => {
    const list = rows.filter((row) => row.competence === month && row.status !== "cancelled");
    return { competence: month, cents: sum(list), issuedCents: sum(byStatus(list, ISSUED)), records: list.length, issued: byStatus(list, ISSUED).length };
  });
  const [importsResult, eventsResult] = await Promise.all([
    sb.from("fiscal_imports").select("id,filename,row_count,draft_count,total_cents,created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(24),
    sb.from("fiscal_events").select("action,details,created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(8),
  ]);
  if (importsResult.error) throw importsResult.error;
  const imports = (importsResult.data || []).map((row) => {
    const list = rows.filter((item) => item.import_id === row.id);
    const months = [...new Set(list.map((item) => item.competence))].sort();
    const issued = byStatus(list, ISSUED).length;
    const open = byStatus(list, OPEN).length;
    return {
      id: row.id, filename: row.filename, competence: months[months.length - 1] || "", rows: row.row_count, drafts: row.draft_count,
      totalCents: Number(row.total_cents || 0), issued, open, createdAt: row.created_at,
      situation: !list.length ? "removed" : (open === 0 ? "done" : (issued ? "partial" : "imported")),
    };
  });
  const lastImport = imports.find((item) => item.competence === competence) || imports[0] || null;
  const issued = byStatus(current, ISSUED);
  const errors = byStatus(current, ["rejected", "uncertain", "submitting", "homologating"]);
  return {
    competence,
    competences,
    totals: {
      records: current.length,
      cents: sum(current),
      nationalCents: sum(current.filter((row) => String(row.country || "BR") === "BR")),
      nationalStores: current.filter((row) => String(row.country || "BR") === "BR").length,
      foreignCents: sum(current.filter((row) => String(row.country || "BR") !== "BR")),
      foreignStores: current.filter((row) => String(row.country || "BR") !== "BR").length,
      pending: counts.pending, ready: counts.ready + counts.approved,
      issued: issued.length, issuedCents: sum(issued),
      open: byStatus(current, OPEN).length, openCents: sum(byStatus(current, OPEN)),
      errors: errors.length, errorCents: sum(errors),
    },
    counts,
    countries: [...countries.values()].sort((a, b) => b.cents - a.cents),
    months,
    imports,
    lastImport,
    events: (eventsResult.data || []).map((row) => ({ action: row.action, details: row.details || {}, createdAt: row.created_at })),
  };
}

// Pacote para a contabilidade: planilha da competência + XML de cada nota autorizada e cancelada.
async function accountantPackage(competence, userId = requireUserId()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(competence || ""))) throw fiscalError("Informe a competência no formato AAAA-MM.", "INVALID_COMPETENCE");
  const rows = await allDraftRows(userId, "id,dps_series,dps_number,access_key,authorized_xml,cancel_xml,status",
    (query) => query.eq("competence", competence).eq("environment", "production").in("status", ["authorized", "cancelled"]));
  const files = { [`NFSe-${competence}.csv`]: strToU8(await exportCompetence(competence, userId)) };
  for (const row of rows) {
    const name = row.access_key || `${row.dps_series || "DPS"}-${row.dps_number || row.id}`;
    if (row.authorized_xml) files[`xml/${name}.xml`] = strToU8(row.authorized_xml);
    if (row.cancel_xml) files[`cancelamentos/${name}-cancelamento.xml`] = strToU8(row.cancel_xml);
  }
  await logEvent(userId, null, "package_exported", { competence, notes: rows.length });
  return zipSync(files, { level: 6 });
}

// Dados públicos do CNPJ (Receita Federal via BrasilAPI) para preencher o
// cadastro do afiliado: razão social, município IBGE e opção MEI/Simples.
function lookupCompany(cnpj) {
  if (!validDocument(cnpj) || cnpj.length !== 14) throw fiscalError("CNPJ inválido.", "INVALID_CNPJ");
  return new Promise((resolve, reject) => {
    const request = https.get(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, { headers: { Accept: "application/json", "User-Agent": "Shoplytics-NFSe/1.0" }, timeout: 15000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) { /* resposta inválida */ }
        if (response.statusCode === 404) return reject(fiscalError("CNPJ não encontrado na Receita Federal.", "CNPJ_NOT_FOUND", 404));
        if (response.statusCode !== 200 || !json) return reject(fiscalError("A consulta do CNPJ não respondeu. Preencha os dados manualmente.", "CNPJ_LOOKUP_FAILED", 503));
        const taxRegime = json.opcao_pelo_mei ? "MEI" : (json.opcao_pelo_simples ? "Simples Nacional" : "");
        resolve({
          legalName: String(json.razao_social || "").trim(),
          tradeName: String(json.nome_fantasia || "").trim(),
          municipalityCode: /^\d{7}$/.test(String(json.codigo_municipio_ibge || "")) ? String(json.codigo_municipio_ibge) : "",
          city: json.municipio || "",
          state: json.uf || "",
          taxRegime,
          status: json.descricao_situacao_cadastral || "",
          mainActivity: json.cnae_fiscal_descricao || "",
          zip: onlyDigits(json.cep || ""),
          street: [json.descricao_tipo_de_logradouro, json.logradouro].filter(Boolean).join(" ").trim(),
          number: String(json.numero || "").trim(),
          complement: String(json.complemento || "").trim(),
          district: String(json.bairro || "").trim(),
        });
      });
    });
    request.on("timeout", () => request.destroy(fiscalError("A consulta do CNPJ demorou demais. Tente de novo.", "CNPJ_LOOKUP_FAILED", 503)));
    request.on("error", (err) => reject(err.status ? err : fiscalError("A consulta do CNPJ falhou. Preencha os dados manualmente.", "CNPJ_LOOKUP_FAILED", 503)));
  });
}

async function handleFiscalRoute({ pathname, req, res, readBody, sendJson, sendText }) {
  if (!pathname.startsWith("/api/fiscal")) return false;
  try {
    const url = new URL(req.url, "http://localhost");
    if (pathname === "/api/fiscal/state" && req.method === "GET") {
      const query = Object.fromEntries(["page", "pageSize", "status", "competence", "search", "country", "from", "to", "group", "sort"].map((key) => [key, url.searchParams.get(key)]));
      sendJson(res, 200, { success: true, ...(await getState(query)) });
      return true;
    }
    if (pathname === "/api/fiscal/summary" && req.method === "GET") {
      sendJson(res, 200, { success: true, ...(await getSummary({ competence: url.searchParams.get("competence") })) });
      return true;
    }
    if (pathname === "/api/fiscal/package" && req.method === "GET") {
      const competence = url.searchParams.get("competence");
      const zip = await accountantPackage(competence);
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename=NFSe-${competence}-contabilidade.zip`, "Cache-Control": "no-store" });
      res.end(Buffer.from(zip));
      return true;
    }
    if (pathname === "/api/fiscal/profile" && req.method === "POST") {
      sendJson(res, 200, { success: true, ...(await saveProfile(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/import/preview" && req.method === "POST") {
      const preview = prepareImport(await readBody(req));
      if (preview.drafts) preview.drafts = preview.drafts.slice(0, 50);
      sendJson(res, 200, { success: true, preview });
      return true;
    }
    if (pathname === "/api/fiscal/import" && req.method === "POST") {
      sendJson(res, 201, { success: true, ...(await commitImport(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/certificate/test" && req.method === "POST") {
      const body = await readBody(req);
      const profile = await getProfile();
      const identity = readCertificate(body, profile?.cnpj || "");
      sendJson(res, 200, { success: true, certificate: identity.info });
      return true;
    }
    if (pathname === "/api/fiscal/certificate" && req.method === "GET") {
      sendJson(res, 200, { success: true, certificate: await certificateStatus() });
      return true;
    }
    if (pathname === "/api/fiscal/certificate" && req.method === "POST") {
      sendJson(res, 200, { success: true, certificate: await saveCertificate(await readBody(req)) });
      return true;
    }
    if (pathname === "/api/fiscal/certificate" && req.method === "DELETE") {
      await deleteCertificate();
      sendJson(res, 200, { success: true });
      return true;
    }
    const cnpjMatch = pathname.match(/^\/api\/fiscal\/cnpj\/(\d{14})$/);
    if (cnpjMatch && req.method === "GET") {
      sendJson(res, 200, { success: true, company: await lookupCompany(cnpjMatch[1]) });
      return true;
    }
    if (pathname === "/api/fiscal/municipality/check" && req.method === "POST") {
      sendJson(res, 200, { success: true, result: await checkMunicipality(await readBody(req)) });
      return true;
    }
    if (pathname === "/api/fiscal/drafts/approve-batch" && req.method === "POST") {
      sendJson(res, 200, { success: true, ...(await approveBatch(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/drafts/fix-batch" && req.method === "POST") {
      sendJson(res, 200, { success: true, ...(await fixBatch(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/drafts/emit-batch" && req.method === "POST") {
      sendJson(res, 200, { success: true, ...(await emitBatch(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/drafts/delete-batch" && req.method === "POST") {
      sendJson(res, 200, { success: true, ...(await deleteBatch(await readBody(req))) });
      return true;
    }
    if (pathname === "/api/fiscal/export" && req.method === "GET") {
      const competence = url.searchParams.get("competence");
      sendText(res, 200, await exportCompetence(competence), "text/csv; charset=utf-8", { "Content-Disposition": `attachment; filename=NFSe-${competence}.csv`, "Cache-Control": "no-store" });
      return true;
    }
    const draftMatch = pathname.match(/^\/api\/fiscal\/drafts\/([0-9a-f-]{36})(?:\/(approve|preview-xml|emit|xml|cancel-xml|reconcile|danfse|cancel|reopen|events|send-email))?$/i);
    if (draftMatch) {
      const [, id, action] = draftMatch;
      if (!action && req.method === "DELETE") {
        sendJson(res, 200, { success: true, ...(await deleteDraft(id)) });
        return true;
      }
      if (!action && req.method === "POST") {
        sendJson(res, 200, { success: true, draft: await updateDraft(id, await readBody(req)) });
        return true;
      }
      if (action === "approve" && req.method === "POST") {
        sendJson(res, 200, { success: true, draft: await approveDraft(id) });
        return true;
      }
      if (action === "preview-xml" && req.method === "POST") {
        sendJson(res, 200, { success: true, preview: await previewXml(id) });
        return true;
      }
      if (action === "emit" && req.method === "POST") {
        const body = await readBody(req);
        sendJson(res, 200, { success: true, draft: await emitDraft(id, body.certificate || {}, body.confirmation, undefined, body.environment) });
        return true;
      }
      if (action === "reconcile" && req.method === "POST") {
        const body = await readBody(req);
        sendJson(res, 200, { success: true, ...(await reconcileDraft(id, body.certificate || {})) });
        return true;
      }
      if (action === "cancel" && req.method === "POST") {
        sendJson(res, 200, { success: true, draft: await cancelDraft(id, await readBody(req)) });
        return true;
      }
      if (action === "reopen" && req.method === "POST") {
        sendJson(res, 200, { success: true, draft: await reopenHomologated(id) });
        return true;
      }
      if (action === "danfse" && req.method === "POST") {
        const body = await readBody(req);
        sendText(res, 200, await danfsePdf(id, body.certificate || {}), "application/pdf", { "Content-Disposition": `attachment; filename=DANFSe-${id}.pdf`, "Cache-Control": "no-store" });
        return true;
      }
      if (action === "send-email" && req.method === "POST") {
        const body = await readBody(req);
        sendJson(res, 200, { success: true, ...(await sendInvoiceEmail(id, body || {})) });
        return true;
      }
      if (action === "events" && req.method === "GET") {
        sendJson(res, 200, { success: true, events: await draftEvents(id) });
        return true;
      }
      if ((action === "xml" || action === "cancel-xml") && req.method === "GET") {
        const kind = action === "xml" ? "authorized" : "cancel";
        sendText(res, 200, await draftXml(id, undefined, kind), "application/xml; charset=utf-8", { "Content-Disposition": `attachment; filename=${kind === "cancel" ? "Cancelamento" : "NFSe"}-${id}.xml`, "Cache-Control": "no-store" });
        return true;
      }
    }
    sendJson(res, 404, { success: false, error: "Rota fiscal não encontrada", code: "NOT_FOUND" });
    return true;
  } catch (err) {
    const status = err.status || (err.code === "23505" ? 409 : 400);
    sendJson(res, status, { success: false, error: err.message || String(err), code: err.code || "FISCAL_ERROR" });
    return true;
  }
}

module.exports = {
  handleFiscalRoute,
  handlePublicInvoice,
  prepareImport,
  validateProfile,
  validDocument,
  buildDpsXml,
  buildCancelEventXml,
  readCertificate,
  signDpsXml,
  signXml,
  validateXsd,
  validateDpsXsd,
  validateAuthorizedXml,
  danfseHtml,
  renderDanfsePdf,
  publicProfile,
  draftEmissionIssues,
  sealCertificate,
  openCertificate,
  icpIdentifiers,
  sendInvoiceEmail,
  deliverInvoiceEmail,
};
