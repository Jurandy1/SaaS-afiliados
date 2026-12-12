"use strict";

const crypto = require("crypto");
const { getSupabaseAdmin } = require("./auth");

const ERROR_TYPES = {
  "WA-SEND-TIMEOUT": {
    area: "Envio",
    label: "A conexão com o WhatsApp expirou",
    action: "Confira a saúde do WuzAPI e a conexão da conta. Tente novamente depois de confirmar se a mensagem não chegou.",
  },
  "WA-SEND-AUTH": {
    area: "Autenticação",
    label: "Falha de autenticação do WhatsApp",
    action: "Confira se a instância continua conectada. Se necessário, refaça a conexão pelo QR Code.",
  },
  "WA-SEND-DISCONNECTED": {
    area: "Conexão",
    label: "A sessão do WhatsApp está desconectada",
    action: "Peça ao afiliado para abrir a Central de WhatsApp e reconectar a instância.",
  },
  "WA-SEND-REJECTED": {
    area: "Provedor",
    label: "O WuzAPI recusou o envio",
    action: "Leia a mensagem e o status HTTP. Confira acesso ao grupo, formato do destino e disponibilidade do WuzAPI.",
  },
  "WA-CONFIG-MISSING": {
    area: "Configuração",
    label: "O serviço WuzAPI não está configurado",
    action: "Confira as variáveis de ambiente WUZAPI_BASE_URL e WUZAPI_ADMIN_TOKEN no serviço SaaS.",
  },
  "WA-QUEUE-DATABASE": {
    area: "Fila de envios",
    label: "Falha ao consultar ou atualizar a fila",
    action: "Confira Supabase/PostgREST e o estado do job associado a este incidente.",
  },
  "WA-QUEUE-STUCK": {
    area: "Fila de envios",
    label: "Um envio permaneceu em processamento",
    action: "Confira o job e os logs do WuzAPI. Antes de retomar, verifique se a mensagem foi entregue para evitar duplicidade.",
  },
  "WA-CORE-UNEXPECTED": {
    area: "Central de WhatsApp",
    label: "Erro inesperado",
    action: "Use o ID da ocorrência para localizar os logs do serviço e investigue a origem indicada.",
  },
};

function classifyWhatsAppError(error, source = "") {
  const code = String(error?.code || "").toUpperCase();
  const message = String(error?.message || error || "").toLowerCase();
  const origin = String(source || "").toLowerCase();
  if (code.includes("TIMEOUT") || message.includes("não respondeu a tempo") || message.includes("timed out")) return "WA-SEND-TIMEOUT";
  if (code === "WA_QUEUE_STALE") return "WA-QUEUE-STUCK";
  if (code === "WUZAPI_NOT_CONFIGURED") return "WA-CONFIG-MISSING";
  if (code.includes("AUTH") || code.includes("LOGGED_OUT") || message.includes("token da instância")) return "WA-SEND-AUTH";
  if (code.includes("DISCONNECTED") || message.includes("whatsapp desconectado")) return "WA-SEND-DISCONNECTED";
  if (code.startsWith("WUZAPI_")) return "WA-SEND-REJECTED";
  if (origin.includes("queue.database") || origin.includes("queue.read")) return "WA-QUEUE-DATABASE";
  return "WA-CORE-UNEXPECTED";
}

function cleanMessage(error) {
  return String(error?.message || error || "Erro sem mensagem")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [oculto]")
    .replace(/\bToken\s*[:=]?\s*[^\s,;]+/gi, "Token [oculto]")
    .replace(/https?:\/\/[^\s]+/gi, "[URL ocultada]")
    .slice(0, 1000);
}

function cleanContext(context = {}) {
  const allowed = new Set(["method", "route", "endpoint", "phase", "httpStatus", "status", "jobId", "campaignId", "groupName", "attemptCount", "instanceId"]);
  const result = {};
  for (const [key, value] of Object.entries(context || {})) {
    if (!allowed.has(key) || value == null || typeof value === "object") continue;
    result[key] = String(value).slice(0, 200);
  }
  return result;
}

function makeIncidentId(now = new Date()) {
  const day = now.toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `WAX-${day}-${suffix}`;
}

async function logWhatsAppError({ userId = null, error, source = "whatsapp", context = {}, severity = "error" } = {}) {
  const now = new Date();
  const errorCode = classifyWhatsAppError(error, source);
  const record = {
    error_id: makeIncidentId(now),
    error_code: errorCode,
    area: ERROR_TYPES[errorCode].area,
    source: String(source || "whatsapp").slice(0, 160),
    severity: ["critical", "error", "warning"].includes(severity) ? severity : "error",
    user_id: userId || null,
    message: cleanMessage(error),
    context: cleanContext(context),
    created_at: now.toISOString(),
  };
  try {
    const { error: insertError } = await getSupabaseAdmin().from("whatsapp_error_logs").insert(record);
    if (insertError) console.warn("[whatsapp error log] não foi possível registrar incidente:", insertError.message);
  } catch (insertError) {
    console.warn("[whatsapp error log] não foi possível registrar incidente:", insertError.message || insertError);
  }
  return record;
}

async function listWhatsAppErrorLogs(limit = 10) {
  const db = getSupabaseAdmin();
  const safeLimit = Math.min(10, Math.max(1, Math.trunc(Number(limit) || 10)));
  const { data, error } = await db.from("whatsapp_error_logs")
    .select("id,error_id,error_code,area,source,severity,user_id,message,context,created_at")
    .order("created_at", { ascending: false }).limit(safeLimit);
  if (error) throw new Error(error.message);
  const userIds = [...new Set((data || []).map((row) => row.user_id).filter(Boolean))];
  let profiles = [];
  if (userIds.length) {
    const { data: rows, error: profileError } = await db.from("user_profiles")
      .select("user_id,email,display_name,company").in("user_id", userIds);
    if (profileError) throw new Error(profileError.message);
    profiles = rows || [];
  }
  const byUser = new Map(profiles.map((row) => [row.user_id, row]));
  return (data || []).map((row) => {
    const type = ERROR_TYPES[row.error_code] || ERROR_TYPES["WA-CORE-UNEXPECTED"];
    const profile = byUser.get(row.user_id);
    return {
      ...row,
      userEmail: profile?.email || "Conta do sistema",
      userName: profile?.display_name || profile?.company || "",
      label: type.label,
      action: type.action,
    };
  });
}

module.exports = { logWhatsAppError, listWhatsAppErrorLogs, ERROR_TYPES };
