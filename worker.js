/**
 * worker.js — Puente Multipack Gemini para Resident Assist (residentassist.app)
 * Soporte completo para specialty: "geriatria" y todas las especialidades del ecosistema.
 *
 * IMPORTANTE DE DESPLIEGUE:
 * - Este archivo pertenece al Worker del puente en Cloudflare (NUNCA se sube a apps/geri/).
 * - Secretos en Cloudflare Workers (Settings -> Variables and Secrets):
 *     * APP_ACCESS_TOKEN  (obligatorio, >= 16 caracteres; el mismo token en Ajustes de la app)
 *     * GEMINI_API_KEY    (obligatorio para llamadas Gemini; nunca en repos ni en el cliente)
 * - Variables opcionales (wrangler.toml / dashboard):
 *     * GEMINI_MODEL          (por defecto "gemini-2.5-flash")
 *     * GEMINI_MODEL_BACKUP   (por defecto "gemini-2.0-flash")
 *     * ALLOWED_ORIGINS       (lista separada por comas; incluye residentassist.app por defecto)
 *     * MAX_OUTPUT_TOKENS     (por defecto 4096)
 *     * CF_AI_TEXT_MODEL      (respaldo opcional si se enlaza env.AI de Cloudflare Workers AI)
 * - Privacidad LFPDPPP: no almacena ni imprime datos clínicos, aplica saneamiento preventivo de PII
 *   y responde siempre con Cache-Control: no-store.
 */

const WORKER_VERSION = "1.0.0-multipack";
const SERVICE_NAME = "resident-assist-multipack-proxy";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const DEFAULT_GEMINI_BACKUP = "gemini-2.0-flash";
const DEFAULT_CF_TEXT_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const DEFAULT_MAX_TOKENS = 4096;
const BODY_LIMIT_BYTES = 8 * 1024 * 1024;
const GEMINI_TIMEOUT_MS = 32_000;
const MIN_TOKEN_LENGTH = 16;

const DEFAULT_ORIGINS = [
  "https://residentassist.app",
  "https://www.residentassist.app",
  "https://geri.residentassist.app",
  "https://tyo.residentassist.app",
  "https://mg.residentassist.app",
  "http://localhost:8787",
  "http://127.0.0.1:8787",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://localhost:3000",
  "http://127.0.0.1:3000"
];

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif"
]);

const ALLOWED_AUDIO_MIME = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/x-m4a",
  "audio/aac"
]);

const BASE_CLINICAL_GUARD = [
  "Eres un asistente de redacción y estructuración clínica para médicos residentes y especialistas en México.",
  "Apego estricto a NOM-004-SSA3-2012 (expediente clínico), Reglamento de Insumos para la Salud (Art. 29-30) y LFPDPPP.",
  "NUNCA inventes signos vitales, laboratorios, dosis, fechas, lateralidad, comorbilidades ni diagnósticos no presentes en la entrada.",
  "Si un dato clínico requerido falta, escribe literalmente [NO REFERIDO] sin rellenar ni suponer.",
  "No incluyas datos personales identificables (nombre completo, CURP, RFC, NSS, domicilio, teléfono).",
  "Responde siempre en español de México claro, técnico y conciso."
].join(" ");

const SPECIALTIES = {
  geriatria: {
    id: "geriatria",
    label: "Geriatría, VGI y Ortogeriatría",
    systemPrompt: [
      "Especialidad activa: Geriatría, Valoración Geriátrica Integral (VGI) y Ortogeriatría en México.",
      "Estructura sistemáticamente las 4 esferas de la VGI (Clínica, Funcional [Barthel/Lawton/Katz/TUG], Mental/Cognitiva [Mini-Cog/Pfeiffer/GDS-15/4AT] y Social [cuidador primario/red de apoyo/sobrecarga]).",
      "Aplica criterios AGS Beers 2023, STOPP-START y carga anticolinérgica (ACB): advierte sobre benzodiacepinas, antihistamínicos de primera generación, anticolinérgicos, AINEs crónicos y sulfonilureas de vida media larga.",
      "Seguridad crítica: en enfermedad de Parkinson o Demencia por Cuerpos de Lewy contraindica haloperidol y antipsicóticos típicos; prioriza manejo no farmacológico en delirium y ajusta metas terapéuticas según fragilidad (FRAIL/CFS) y función renal (CKD-EPI 2021 / Cockcroft-Gault considerando sarcopenia).",
      "En conciliación de recetas o bolsas de medicamentos, lista principio activo, dosis visible, frecuencia, alerta Beers/ACB y posibles duplicidades o cascadas de prescripción."
    ].join(" ")
  },
  tyo: {
    id: "tyo",
    label: "Traumatología y Ortopedia",
    systemPrompt: [
      "Especialidad activa: Traumatología y Ortopedia en México.",
      "Precisa siempre lateralidad, mecanismo de lesión, estado neurovascular distal, clasificación fracturaria si consta en la entrada, inmovilización y profilaxis antitrombótica/antibiótica cuando aplique.",
      "En análisis de radiografías advierte explícitamente que la lectura asistida por IA no descarta fractura oculta ni sustituye la valoración ortopédica o radiológica formal."
    ].join(" ")
  },
  mg: {
    id: "mg",
    label: "Medicina General y Familiar",
    systemPrompt: [
      "Especialidad activa: Medicina General y Familiar en primer nivel de atención en México.",
      "Enfoca notas en formato SOAP NOM-004, datos de alarma claros para el paciente, seguimiento ambulatorio y criterios oportunos de referencia a segundo nivel."
    ].join(" ")
  },
  mi: {
    id: "mi",
    label: "Medicina Interna",
    systemPrompt: [
      "Especialidad activa: Medicina Interna hospitalaria y ambulatoria en México.",
      "Organiza el análisis por problemas y aparatos/sistemas, equilibrio hidroelectrolítico, ajuste renal/hepático, profilaxis hospitalaria y conciliación terapéutica."
    ].join(" ")
  },
  urgencias: {
    id: "urgencias",
    label: "Medicina de Urgencias",
    systemPrompt: [
      "Especialidad activa: Medicina de Urgencias y Triage en México.",
      "Prioriza abordaje ABCDE, estabilidad hemodinámica, escalas de gravedad documentadas, tiempos críticos (puerta-aguja, antibiótico en sepsis) y criterios de ingreso o egreso seguro."
    ].join(" ")
  },
  pediatria: {
    id: "pediatria",
    label: "Pediatría",
    systemPrompt: [
      "Especialidad activa: Pediatría en México.",
      "Verifica siempre peso corporal en kg, cálculo ponderal mg/kg/día sin rebasar dosis máxima de adulto, estado de hidratación, esquema de vacunación y signos de alarma para padres/tutores."
    ].join(" ")
  },
  gyo: {
    id: "gyo",
    label: "Ginecología y Obstetricia",
    systemPrompt: [
      "Especialidad activa: Ginecología y Obstetricia en México.",
      "Documenta fórmula obstétrica (G, P, C, A), FUM, edad gestacional, bienestar fetal, factores de riesgo obstétrico, seguridad farmacológica en embarazo/lactancia y datos de alarma obstétrica."
    ].join(" ")
  },
  cirugia: {
    id: "cirugia",
    label: "Cirugía General",
    systemPrompt: [
      "Especialidad activa: Cirugía General en México.",
      "Documenta hallazgos abdominales/quirúrgicos, valoración preoperatoria, balance hídrico, drenajes, herida quirúrgica, analgesia multimodal y criterios de alarma postoperatoria."
    ].join(" ")
  },
  anestesia: {
    id: "anestesia",
    label: "Anestesiología",
    systemPrompt: [
      "Especialidad activa: Anestesiología y Medicina Perioperatoria en México.",
      "Enfoca estado físico ASA, valoración de vía aérea (Mallampati, distancia tiromentoniana), ayuno, riesgo cardiovascular/pulmonar y plan anestésico/analgésico."
    ].join(" ")
  },
  cardio: {
    id: "cardio",
    label: "Cardiología",
    systemPrompt: [
      "Especialidad activa: Cardiología en México.",
      "Precisa clase funcional NYHA, ritmo y hallazgos electrocardiográficos referidos, riesgo tromboembólico/hemorrágico (CHA2DS2-VASc/HAS-BLED) y terapia médica dirigida por guías."
    ].join(" ")
  },
  neuro: {
    id: "neuro",
    label: "Neurología",
    systemPrompt: [
      "Especialidad activa: Neurología en México.",
      "Documenta hora de última vez visto sano, exploración neurológica focal, escalas (NIHSS, Glasgow, mRS) y ventana terapéutica cuando conste en la entrada."
    ].join(" ")
  },
  psiquiatria: {
    id: "psiquiatria",
    label: "Psiquiatría",
    systemPrompt: [
      "Especialidad activa: Psiquiatría en México.",
      "Estructura examen mental completo, evaluación de riesgo suicida o heterolesivo, adherencia terapéutica, interacciones psicofarmacológicas y red de apoyo."
    ].join(" ")
  },
  uci: {
    id: "uci",
    label: "Medicina Crítica y Terapia Intensiva",
    systemPrompt: [
      "Especialidad activa: Medicina Crítica / UCI en México.",
      "Organiza notas por sistemas (Neurológico, Respiratorio/VM, Hemodinámico/Vasopresores, Renal/Hidroelectrolítico, Infeccioso, Nutricional, Profilaxis FAST-HUG)."
    ].join(" ")
  },
  general: {
    id: "general",
    label: "Resident Assist Multipack",
    systemPrompt: "Especialidad activa: Soporte clínico multipack para residentes en México."
  }
};

const SPECIALTY_ALIASES = {
  geri: "geriatria",
  geriatria: "geriatria",
  ortogeriatria: "geriatria",
  tyo: "tyo",
  traumatologia: "tyo",
  ortopedia: "tyo",
  mg: "mg",
  medicinageneral: "mg",
  mf: "mg",
  mi: "mi",
  medicinainterna: "mi",
  urg: "urgencias",
  urgencias: "urgencias",
  ped: "pediatria",
  pediatria: "pediatria",
  gyo: "gyo",
  ginecologia: "gyo",
  obstetricia: "gyo",
  cg: "cirugia",
  cirugia: "cirugia",
  anest: "anestesia",
  anestesia: "anestesia",
  cardio: "cardio",
  cardiologia: "cardio",
  neuro: "neuro",
  neurologia: "neuro",
  psiq: "psiquiatria",
  psiquiatria: "psiquiatria",
  uci: "uci",
  intensiva: "uci",
  general: "general"
};

const TASK_INSTRUCTIONS = {
  polish_note: [
    "Tarea: Pulir y estructurar una nota clínica conforme a NOM-004-SSA3-2012.",
    "Conserva exactamente todos los datos numéricos y hallazgos proporcionados, corrige ortografía y redacción médica profesional,",
    "y mantén la etiqueta [NO REFERIDO] donde falte información. No inventes signos vitales ni antecedentes."
  ].join(" "),
  vision_meds: [
    "Tarea: Conciliación farmacológica asistida por imagen (receta o bolsa de medicamentos de adulto mayor).",
    "Extrae únicamente los fármacos legibles con concentración y posología visible.",
    "Marca alertas Beers 2023, carga anticolinérgica (ACB), posibles duplicidades terapéuticas o riesgos renales.",
    "Si algún texto no es legible, indícalo como [ILEGIBLE]. Incluye recordatorio de verificación médica presencial."
  ].join(" "),
  vision_labs: [
    "Tarea: Lectura asistida de resultados de laboratorio clínico en adulto mayor.",
    "Transcribe solo los parámetros y valores claramente legibles con sus unidades, destaca hallazgos geriátricos críticos",
    "(anemia, B12, folato, TSH, vitamina D, albúmina, calcio, Na+, K+, Cr/TFG, HbA1c, INR, PCR) sin inventar valores faltantes."
  ].join(" "),
  vision_rx: [
    "Tarea: Descripción orientativa inicial de estudio de imagen.",
    "Describe únicamente hallazgos observables evidentes, calidad técnica y posibles signos sugestivos.",
    "Incluye obligatoriamente la advertencia: 'Esta lectura orientativa por IA NO descarta fractura, lesión oculta ni sustituye la interpretación formal del médico especialista o radiólogo.'"
  ].join(" "),
  transcribe: [
    "Tarea: Transcripción clínica fiel en español de México.",
    "Transcribe el audio de manera literal con terminología médica correcta. No inventes ni agregues hallazgos no dictados; marca fragmentos inaudibles como [INAUDIBLE]."
  ].join(" "),
  clinical_assist: [
    "Tarea: Apoyo clínico estructurado para residente en guardia.",
    "Responde de forma ordenada, accionable, basada en guías vigentes y señalando banderas rojas y ajustes de seguridad."
  ].join(" ")
};

class WorkerError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details || null;
  }
}

function jsonResponse(payload, status, headers) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers
    }
  });
}

function normalizeOrigin(origin) {
  return String(origin || "").trim().replace(/\/+$/, "").toLowerCase();
}

function getAllowedOrigins(env) {
  const custom = [env && env.ALLOWED_ORIGINS, env && env.APP_ORIGIN]
    .filter(Boolean)
    .join(",")
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
  return new Set([...DEFAULT_ORIGINS.map(normalizeOrigin), ...custom]);
}

function checkOrigin(request, env) {
  const rawOrigin = request.headers.get("Origin");
  if (!rawOrigin) return { origin: null, allowed: true };
  const normalized = normalizeOrigin(rawOrigin);
  if (env && String(env.ALLOW_ALL_ORIGINS || "").toLowerCase() === "true") {
    return { origin: rawOrigin, allowed: true };
  }
  const allowedSet = getAllowedOrigins(env);
  if (allowedSet.has(normalized)) return { origin: rawOrigin, allowed: true };
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "https:" && (parsed.hostname === "residentassist.app" || parsed.hostname.endsWith(".residentassist.app"))) {
      return { origin: rawOrigin, allowed: true };
    }
  } catch (_) {
    return { origin: rawOrigin, allowed: false };
  }
  return { origin: rawOrigin, allowed: false };
}

function buildCorsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-RA-Token, X-TyO-Token, X-RA-Specialty",
    "Access-Control-Expose-Headers": "X-RA-Specialty, X-RA-Provider, X-RA-PII-Redacted",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a || ""));
  const y = enc.encode(String(b || ""));
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

function extractRequestToken(request) {
  const raToken = String(request.headers.get("X-RA-Token") || "").trim();
  if (raToken) return raToken;
  const tyoToken = String(request.headers.get("X-TyO-Token") || "").trim();
  if (tyoToken) return tyoToken;
  const auth = String(request.headers.get("Authorization") || "").trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return "";
}

function resolveSpecialty(rawSpecialty) {
  const key = String(rawSpecialty || "geriatria")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
  const mapped = SPECIALTY_ALIASES[key] || "general";
  return SPECIALTIES[mapped] || SPECIALTIES.general;
}

function redactPII(text) {
  if (typeof text !== "string" || !text) return { text: "", count: 0 };
  let count = 0;
  let clean = text;
  const patterns = [
    [/\b[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d\b/gi, "[CURP OMITIDA]"],
    [/\b[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}\b/gi, "[RFC OMITIDO]"],
    [/\b\d{11}\b/g, "[NSS OMITIDO]"],
    [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[CORREO OMITIDO]"],
    [/(?:\+?52[\s.-]?)?(?:\(?\d{2,3}\)?[\s.-]?\d{3,4}[\s.-]?\d{4})\b/g, "[TEL OMITIDO]"]
  ];
  for (const [regex, replacement] of patterns) {
    clean = clean.replace(regex, () => {
      count += 1;
      return replacement;
    });
  }
  return { text: clean, count };
}

function sanitizeContents(contents) {
  let totalRedactions = 0;
  const safeContents = contents.map((item) => {
    const role = item && item.role === "model" ? "model" : "user";
    const parts = Array.isArray(item && item.parts) ? item.parts : [];
    const safeParts = parts
      .map((part) => {
        if (!part || typeof part !== "object") return null;
        if (typeof part.text === "string") {
          const r = redactPII(part.text);
          totalRedactions += r.count;
          return { text: r.text };
        }
        const inline = part.inlineData || part.inline_data;
        if (inline && typeof inline.data === "string" && typeof inline.mimeType === "string") {
          const mime = inline.mimeType.toLowerCase().trim();
          if (!ALLOWED_IMAGE_MIME.has(mime) && !ALLOWED_AUDIO_MIME.has(mime)) {
            throw new WorkerError(400, "Tipo MIME multimedia no permitido: " + mime);
          }
          const cleanB64 = inline.data.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
          return { inline_data: { mime_type: mime, data: cleanB64 } };
        }
        if (inline && typeof inline.data === "string" && typeof inline.mime_type === "string") {
          const mime = inline.mime_type.toLowerCase().trim();
          if (!ALLOWED_IMAGE_MIME.has(mime) && !ALLOWED_AUDIO_MIME.has(mime)) {
            throw new WorkerError(400, "Tipo MIME multimedia no permitido: " + mime);
          }
          const cleanB64 = inline.data.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
          return { inline_data: { mime_type: mime, data: cleanB64 } };
        }
        return null;
      })
      .filter(Boolean);
    return { role, parts: safeParts };
  });
  return { contents: safeContents, piiRedactions: totalRedactions };
}

async function readJsonBody(request) {
  const contentLength = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
  if (Number.isFinite(contentLength) && contentLength > BODY_LIMIT_BYTES) {
    throw new WorkerError(413, "La solicitud excede el límite permitido de 8 MB.");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > BODY_LIMIT_BYTES) {
    throw new WorkerError(413, "El cuerpo de la solicitud excede el límite de 8 MB.");
  }
  if (!raw.trim()) {
    throw new WorkerError(400, "El cuerpo JSON está vacío.");
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new WorkerError(400, "El cuerpo debe ser un objeto JSON válido.");
    }
    return parsed;
  } catch (err) {
    if (err instanceof WorkerError) throw err;
    throw new WorkerError(400, "JSON mal formado en la solicitud.");
  }
}

function buildSystemInstruction(specialtyObj, taskKey, clientSystemText) {
  const blocks = [BASE_CLINICAL_GUARD, specialtyObj.systemPrompt];
  if (taskKey && TASK_INSTRUCTIONS[taskKey]) {
    blocks.push(TASK_INSTRUCTIONS[taskKey]);
  }
  if (clientSystemText) {
    blocks.push(clientSystemText);
  }
  return blocks.join("\n\n");
}

function extractClientSystemText(body) {
  if (!body || !body.systemInstruction) return "";
  if (typeof body.systemInstruction === "string") return body.systemInstruction.trim();
  if (Array.isArray(body.systemInstruction.parts)) {
    return body.systemInstruction.parts
      .map((p) => (p && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function normalizeRequestPayload(body, request, env) {
  const rawSpecialty = body.specialty || request.headers.get("X-RA-Specialty") || "geriatria";
  const specialtyObj = resolveSpecialty(rawSpecialty);
  const taskKey = typeof body.task === "string" ? body.task.trim() : "";

  const clientSys = extractClientSystemText(body);
  const sysSanitized = redactPII(clientSys);
  const fullSystemPrompt = buildSystemInstruction(specialtyObj, taskKey, sysSanitized.text);

  let rawContents = [];
  if (Array.isArray(body.contents) && body.contents.length > 0) {
    rawContents = body.contents;
  } else {
    const parts = [];
    const promptText = [body.prompt, body.text, body.input]
      .filter((v) => typeof v === "string" && v.trim())
      .join("\n\n");
    if (promptText) parts.push({ text: promptText });

    if (typeof body.imageBase64 === "string" && body.imageBase64.trim()) {
      const mime = String(body.mimeType || body.imageMimeType || "image/jpeg").toLowerCase();
      parts.push({ inline_data: { mime_type: mime, data: body.imageBase64 } });
    }
    if (typeof body.audioBase64 === "string" && body.audioBase64.trim()) {
      const mime = String(body.audioMimeType || "audio/webm").toLowerCase();
      parts.push({ inline_data: { mime_type: mime, data: body.audioBase64 } });
    }
    if (!parts.length) {
      throw new WorkerError(400, "Debes enviar 'contents', 'prompt', 'text' o contenido multimedia.");
    }
    rawContents = [{ role: "user", parts }];
  }

  const sanitized = sanitizeContents(rawContents);
  const totalPiiRedactions = sanitized.piiRedactions + sysSanitized.count;

  const envMax = Number.parseInt(env && env.MAX_OUTPUT_TOKENS, 10);
  const reqGen = (body.generationConfig && typeof body.generationConfig === "object") ? body.generationConfig : {};
  const requestedMax = Number.parseInt(reqGen.maxOutputTokens || body.maxOutputTokens, 10);
  const maxOutputTokens = Math.min(
    Math.max(Number.isFinite(requestedMax) ? requestedMax : (Number.isFinite(envMax) ? envMax : DEFAULT_MAX_TOKENS), 256),
    8192
  );

  const rawTemp = reqGen.temperature !== undefined ? reqGen.temperature : body.temperature;
  const temperature = Number.isFinite(Number(rawTemp)) ? Math.min(Math.max(Number(rawTemp), 0), 1) : 0.2;

  const generationConfig = {
    temperature,
    maxOutputTokens
  };
  if (reqGen.responseMimeType || body.responseMimeType) {
    generationConfig.responseMimeType = String(reqGen.responseMimeType || body.responseMimeType);
  }
  if (reqGen.responseSchema || body.responseSchema) {
    generationConfig.responseSchema = reqGen.responseSchema || body.responseSchema;
    if (!generationConfig.responseMimeType) {
      generationConfig.responseMimeType = "application/json";
    }
  }

  return {
    specialtyObj,
    taskKey,
    fullSystemPrompt,
    contents: sanitized.contents,
    generationConfig,
    piiRedactions: totalPiiRedactions
  };
}

function extractGeminiText(data) {
  const candidates = Array.isArray(data && data.candidates) ? data.candidates : [];
  for (const cand of candidates) {
    const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    const text = parts
      .filter((p) => p && typeof p.text === "string" && !p.thought)
      .map((p) => p.text)
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

async function callGeminiModel(modelName, apiKey, normalized) {
  const endpoint = GEMINI_BASE_URL + encodeURIComponent(modelName) + ":generateContent";
  const payload = {
    system_instruction: { parts: [{ text: normalized.fullSystemPrompt }] },
    contents: normalized.contents,
    generationConfig: normalized.generationConfig
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      parsed = null;
    }

    if (!resp.ok) {
      const apiMsg = (parsed && parsed.error && parsed.error.message) || ("HTTP " + resp.status);
      throw new WorkerError(resp.status === 429 ? 429 : 502, "Gemini (" + modelName + "): " + apiMsg);
    }

    const text = extractGeminiText(parsed);
    if (!text) {
      throw new WorkerError(502, "Gemini (" + modelName + ") devolvió una respuesta vacía.");
    }

    return {
      text,
      model: modelName,
      provider: "gemini",
      usage: (parsed && parsed.usageMetadata) || null
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new WorkerError(504, "Tiempo de espera agotado al consultar Gemini (" + modelName + ").");
    }
    if (err instanceof WorkerError) throw err;
    throw new WorkerError(502, "Error de red al consultar Gemini (" + modelName + ").");
  } finally {
    clearTimeout(timer);
  }
}

async function callCloudflareFallback(env, normalized) {
  if (!env || !env.AI || typeof env.AI.run !== "function") {
    return null;
  }
  const textParts = [];
  for (const item of normalized.contents) {
    for (const part of item.parts) {
      if (part.text) textParts.push(part.text);
      if (part.inline_data) {
        return null;
      }
    }
  }
  const cfModel = String(env.CF_AI_TEXT_MODEL || DEFAULT_CF_TEXT_MODEL).trim();
  const res = await env.AI.run(cfModel, {
    messages: [
      { role: "system", content: normalized.fullSystemPrompt },
      { role: "user", content: textParts.join("\n\n") || "Genera la respuesta solicitada." }
    ],
    max_tokens: normalized.generationConfig.maxOutputTokens,
    temperature: normalized.generationConfig.temperature
  });
  const text = String(
    (res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content))) || ""
  ).trim();
  if (!text) return null;
  return { text, model: cfModel, provider: "cloudflare-workers-ai", usage: null };
}

function buildUnifiedEnvelope(result, normalized) {
  return {
    ok: true,
    service: SERVICE_NAME,
    version: WORKER_VERSION,
    specialty: normalized.specialtyObj.id,
    specialtyLabel: normalized.specialtyObj.label,
    provider: result.provider,
    model: result.model,
    piiRedacted: normalized.piiRedactions > 0,
    piiRedactionsCount: normalized.piiRedactions,
    text: result.text,
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ text: result.text }]
        },
        finishReason: "STOP"
      }
    ],
    usageMetadata: result.usage
  };
}

function buildHealthPayload(env) {
  const primaryModel = String((env && env.GEMINI_MODEL) || DEFAULT_GEMINI_MODEL).trim();
  const backupModel = String((env && env.GEMINI_MODEL_BACKUP) || DEFAULT_GEMINI_BACKUP).trim();
  const hasGeminiKey = Boolean(String((env && env.GEMINI_API_KEY) || "").trim());
  const hasCloudflareAI = Boolean(env && env.AI && typeof env.AI.run === "function");

  return {
    ok: true,
    service: SERVICE_NAME,
    version: WORKER_VERSION,
    defaultSpecialty: "geriatria",
    specialties: Object.keys(SPECIALTIES),
    providers: {
      gemini: {
        configured: hasGeminiKey,
        model: primaryModel,
        backupModel
      },
      cloudflareBackup: {
        configured: hasCloudflareAI,
        model: String((env && env.CF_AI_TEXT_MODEL) || DEFAULT_CF_TEXT_MODEL).trim()
      }
    },
    privacy: {
      storage: "none",
      piiRedaction: true,
      cacheControl: "no-store"
    }
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { origin, allowed } = checkOrigin(request, env);
    const cors = buildCorsHeaders(allowed ? origin : null);

    if (!allowed) {
      return jsonResponse(
        { ok: false, error: "Origen no autorizado. Agrega el dominio en ALLOWED_ORIGINS." },
        403,
        cors
      );
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const expectedToken = String((env && env.APP_ACCESS_TOKEN) || "").trim();
      if (expectedToken.length < MIN_TOKEN_LENGTH) {
        throw new WorkerError(
          503,
          "Falta configurar el secreto APP_ACCESS_TOKEN en Cloudflare Workers (mínimo 16 caracteres)."
        );
      }

      const providedToken = extractRequestToken(request);
      if (!safeEqual(providedToken, expectedToken)) {
        throw new WorkerError(
          401,
          "Token inválido o faltante. Verifica que el token en Ajustes coincida con APP_ACCESS_TOKEN."
        );
      }

      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (request.method === "GET" && (path === "/" || path === "/health" || path === "/api/health")) {
        return jsonResponse(buildHealthPayload(env), 200, cors);
      }

      if (request.method !== "POST") {
        throw new WorkerError(405, "Método HTTP no permitido. Usa GET (/api/health) o POST (/api/ai).");
      }

      if (path !== "/" && path !== "/api/ai" && path !== "/api/generate" && path !== "/generate") {
        throw new WorkerError(404, "Ruta no encontrada en el puente Resident Assist.");
      }

      const body = await readJsonBody(request);
      const normalized = normalizeRequestPayload(body, request, env);

      const apiKey = String((env && env.GEMINI_API_KEY) || "").trim();
      const primaryModel = String((env && env.GEMINI_MODEL) || DEFAULT_GEMINI_MODEL).trim();
      const backupModel = String((env && env.GEMINI_MODEL_BACKUP) || DEFAULT_GEMINI_BACKUP).trim();
      const geminiModels = [...new Set([primaryModel, backupModel].filter(Boolean))];

      const errors = [];
      let finalResult = null;

      if (apiKey) {
        for (const modelName of geminiModels) {
          try {
            finalResult = await callGeminiModel(modelName, apiKey, normalized);
            break;
          } catch (err) {
            errors.push(err instanceof WorkerError ? err.message : "Error en Gemini.");
          }
        }
      } else {
        errors.push("GEMINI_API_KEY no configurada en los secretos del Worker.");
      }

      if (!finalResult) {
        try {
          finalResult = await callCloudflareFallback(env, normalized);
        } catch (err) {
          errors.push("Respaldo Cloudflare AI no disponible.");
        }
      }

      if (!finalResult) {
        const status = errors.some((m) => m.includes("429")) ? 429 : 502;
        throw new WorkerError(
          status,
          "No se pudo completar la solicitud de IA (" + errors.join(" | ") + "). Todo el modo offline sigue disponible."
        );
      }

      const envelope = buildUnifiedEnvelope(finalResult, normalized);
      return jsonResponse(envelope, 200, {
        ...cors,
        "X-RA-Specialty": normalized.specialtyObj.id,
        "X-RA-Provider": finalResult.provider,
        "X-RA-PII-Redacted": normalized.piiRedactions > 0 ? "true" : "false"
      });
    } catch (err) {
      const workerErr = err instanceof WorkerError
        ? err
        : new WorkerError(500, "Error interno en el puente Resident Assist.");
      return jsonResponse(
        {
          ok: false,
          service: SERVICE_NAME,
          error: workerErr.message
        },
        workerErr.status,
        cors
      );
    }
  }
};
