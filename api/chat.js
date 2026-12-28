// Función de Vercel: puente entre el asistente del índice y los modelos de lenguaje.
// Cadena de proveedores: Gemini (con varios modelos, cada uno con su propia cuota) y, como reserva, Claude.
// Las claves viven solo en las variables de entorno de Vercel. En el Curso 00 la web es pública: sin sesión, con límite por IP y control del origen.
//
// Variables de entorno:
//   GEMINI_API_KEY      clave de Gemini (como hasta ahora)
//   GEMINI_MODEL        modelo principal de Gemini (opcional)
//   GEMINI_FALLBACK     otros modelos de Gemini separados por comas (opcional)
//   ANTHROPIC_API_KEY   clave de la API de Claude; si existe, se usa como reserva (opcional)
//   CLAUDE_MODEL        modelo de Claude (por defecto claude-haiku-5-5)
//   LLM_ORDER           orden de proveedores, por defecto "gemini,claude"
//   RATE_LIMIT          consultas por IP y hora (por defecto 60; en el Curso 00 se recomienda 20)
//   ALLOWED_HOSTS       dominios desde los que se acepta la petición (por defecto curso00.knocor.ai)
const crypto = require('crypto');

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
// Si el modelo principal está saturado (503) o sin cuota (429) se prueba con estos, en orden.
const FALLBACK = (process.env.GEMINI_FALLBACK || 'gemini-flash-lite-latest,gemini-flash-latest').split(',').map(x => x.trim()).filter(Boolean);
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const ORDER = (process.env.LLM_ORDER || 'gemini,claude').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);

const MAX_BODY = 120000;           // caracteres de system + mensajes
const LIMIT = parseInt(process.env.RATE_LIMIT, 10) || 60; // consultas por IP y hora (mejor esfuerzo, en memoria)
const TIMEOUT_MS = 18000;          // por llamada a Gemini (último modelo de la lista)
const FIRST_TIMEOUT_MS = 12000;    // por llamada a Gemini cuando aún quedan otros modelos detrás
const CLAUDE_TIMEOUT_MS = 25000;   // por llamada a Claude
const TOTAL_MS = 55000;            // presupuesto total; maxDuration de la función son 60 s
const FIRST_SHARE_MS = 24000;      // tiempo máximo del primer proveedor si hay otro de reserva detrás
const CACHE_TTL = 6 * 3600 * 1000; // las preguntas repetidas se sirven de memoria durante 6 h
const CACHE_MAX = 300;

const hits = new Map();
const bad = new Map(); // modelo -> instante hasta el que se salta (timeout, 429, 5xx repetidos, 404)
const cache = new Map();
const wait = ms => new Promise(ok => setTimeout(ok, ms));

const geminiKey = () => process.env.GEMINI_API_KEY || process.env.GEMINI_API || '';
const claudeKey = () => process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY || '';

function limited(ip) {
  const now = Date.now(), win = 3600000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > LIMIT;
}

function isBad(model) {
  const u = bad.get(model);
  if (!u) return false;
  if (Date.now() > u) { bad.delete(model); return false; }
  return true;
}
function markBad(model, ms, trace) { bad.set(model, Date.now() + ms); trace.push('gemini:' + model + ':apartado ' + Math.round(ms / 1000) + 's'); }

function cacheGet(key) {
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.t > CACHE_TTL) { cache.delete(key); return null; }
  return e;
}
function cacheSet(key, text, provider) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { text, provider, t: Date.now() });
}

const errMsg = j => (j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : ''))) || '';

// Mensajes limpios: alternan usuario/asistente, empiezan y terminan en usuario (lo exige la API de Claude).
function cleanChat(arr) {
  const out = [];
  for (const m of arr.slice(-8)) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const content = String((m && m.content) || '').trim();
    if (!content) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n\n' + content;
    else out.push({ role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  while (out.length && out[out.length - 1].role !== 'user') out.pop();
  return out;
}

// ---------- Gemini ----------
// Sin "razonamiento" interno: el asistente solo redacta a partir de los pasajes y así responde en pocos segundos.
function thinking(model) {
  if (/gemini-2\.5-(flash|flash-lite)/.test(model)) return { thinkingBudget: 0 };
  if (/gemini-3/.test(model)) return { thinkingLevel: 'minimal' };
  return null;
}

async function callGemini(key, model, system, contents, maxTokens, withThinking, timeoutMs) {
  const gc = { maxOutputTokens: maxTokens, temperature: 0.2 };
  const th = withThinking ? thinking(model) : null;
  if (th) gc.thinkingConfig = th;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: gc }),
      signal: ctl.signal
    });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  } finally { clearTimeout(timer); }
}

async function tryGemini(key, system, chat, maxTokens, kind, until, trace) {
  const contents = chat.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  // Las palabras clave son una tarea ligera: se empieza por el modelo pequeño para no gastar la cuota del principal.
  const all = kind === 'kw' ? FALLBACK.concat([MODEL]) : [MODEL].concat(FALLBACK);
  const uniq = all.filter((m, i) => all.indexOf(m) === i);
  // Se saltan los modelos que fallaron hace poco; si están todos apartados, se prueban todos.
  const ok = uniq.filter(m => !isBad(m));
  const models = ok.length ? ok : uniq;
  let last = { status: 0, message: 'Gemini no respondió' };
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    const tmo = mi < models.length - 1 ? FIRST_TIMEOUT_MS : TIMEOUT_MS;
    for (let intento = 0; intento < 2; intento++) {
      const left = until - Date.now();
      if (left < 2000) return last;
      let out;
      try {
        out = await callGemini(key, model, system, contents, maxTokens, true, Math.min(tmo, left));
        // Si el modelo no admite la configuración de razonamiento, se repite sin ella.
        if (out.r.status === 400 && /think/i.test(errMsg(out.j))) out = await callGemini(key, model, system, contents, maxTokens, false, Math.min(tmo, until - Date.now()));
      } catch (e) {
        const t = e && e.name === 'AbortError';
        trace.push('gemini:' + model + ':' + (t ? 'timeout' : 'red'));
        last = { status: t ? 504 : 0, message: t ? 'Gemini tardó demasiado en responder' : 'No se pudo contactar con Gemini' };
        if (t) markBad(model, 5 * 60000, trace);
        break; // siguiente modelo
      }
      const { r, j } = out;
      trace.push('gemini:' + model + ':' + r.status);
      if (r.ok) {
        const c = j.candidates && j.candidates[0];
        const text = c && c.content && c.content.parts ? c.content.parts.map(p => p.text || '').join('') : '';
        if (text) return { text };
        last = { status: 502, message: 'Gemini no devolvió texto' + (c && c.finishReason ? ' (' + c.finishReason + ')' : '') };
        break;
      }
      last = { status: r.status, message: errMsg(j) || ('Gemini respondió ' + r.status) };
      if (r.status === 401 || r.status === 403) return last;           // clave mala: no tiene sentido seguir con Gemini
      if (r.status === 429) { markBad(model, 2 * 60000, trace); break; } // otro modelo tiene su propia cuota
      if (r.status === 404) { markBad(model, 30 * 60000, trace); break; }
      if (r.status === 400) break;
      if ([500, 503, 504].includes(r.status)) {
        if (intento === 0) { await wait(1000); continue; }
        markBad(model, 2 * 60000, trace);
      }
      break;
    }
  }
  return last;
}

// ---------- Claude (reserva) ----------
async function postClaude(key, system, chat, maxTokens, withTemp, timeoutMs) {
  const body = { model: CLAUDE_MODEL, max_tokens: maxTokens, system, messages: chat };
  if (withTemp) body.temperature = 0.2;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  } finally { clearTimeout(timer); }
}

async function tryClaude(key, system, chat, maxTokens, until, trace) {
  let last = { status: 0, message: 'Claude no respondió' };
  let withTemp = true;
  for (let intento = 0; intento < 2; intento++) {
    const left = until - Date.now();
    if (left < 2000) return last;
    let out;
    try {
      out = await postClaude(key, system, chat, maxTokens, withTemp, Math.min(CLAUDE_TIMEOUT_MS, left));
      // Algunos modelos no aceptan "temperature": se repite sin ella.
      if (out.r.status === 400 && withTemp && /temperature/i.test(errMsg(out.j))) {
        withTemp = false;
        out = await postClaude(key, system, chat, maxTokens, false, Math.min(CLAUDE_TIMEOUT_MS, until - Date.now()));
      }
    } catch (e) {
      const t = e && e.name === 'AbortError';
      trace.push('claude:' + CLAUDE_MODEL + ':' + (t ? 'timeout' : 'red'));
      return { status: t ? 504 : 0, message: t ? 'Claude tardó demasiado en responder' : 'No se pudo contactar con Claude' };
    }
    const { r, j } = out;
    trace.push('claude:' + CLAUDE_MODEL + ':' + r.status);
    if (r.ok) {
      const text = Array.isArray(j.content) ? j.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('') : '';
      if (text) return { text };
      return { status: 502, message: 'Claude no devolvió texto' + (j.stop_reason ? ' (' + j.stop_reason + ')' : '') };
    }
    last = { status: r.status, message: errMsg(j) || ('Claude respondió ' + r.status) };
    if ([429, 500, 502, 503, 529].includes(r.status) && intento === 0) { await wait(1200); continue; }
    break;
  }
  return last;
}

// ---------- Función ----------
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const keys = { gemini: geminiKey(), claude: claudeKey() };
  const avail = { gemini: !!keys.gemini, claude: !!keys.claude };
  // Orden pedido, más cualquier proveedor disponible que falte en la lista.
  const providers = ORDER.filter((p, i) => avail[p] && ORDER.indexOf(p) === i);
  Object.keys(avail).forEach(p => { if (avail[p] && !providers.includes(p)) providers.push(p); });

  if (req.method === 'GET') return res.status(200).json({ ok: providers.length > 0, model: MODEL, providers });
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'Método no permitido' } });
  // Curso 00 (web pública): solo se aceptan peticiones que vengan del propio sitio.
  // ALLOWED_HOSTS en Vercel, separados por comas (por defecto curso00.knocor.ai y los dominios *.vercel.app del proyecto).
  const hosts = (process.env.ALLOWED_HOSTS || 'curso00.knocor.ai').split(',').map(x => x.trim()).filter(Boolean);
  const from = String(req.headers.origin || req.headers.referer || '');
  let fromHost = ''; try { fromHost = new URL(from).host; } catch (e) {}
  if (!fromHost || !(hosts.includes(fromHost) || fromHost.endsWith('.vercel.app'))) return res.status(403).json({ error: { message: 'Origen no permitido' } });
  if (!providers.length) return res.status(503).json({ error: { message: 'Falta GEMINI_API_KEY (o ANTHROPIC_API_KEY) en el servidor' } });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b || !Array.isArray(b.messages) || !b.messages.length) return res.status(400).json({ error: { message: 'Petición no válida' } });
  const system = String(b.system || '');
  const chat = cleanChat(b.messages);
  if (!chat.length) return res.status(400).json({ error: { message: 'Petición no válida' } });
  if (system.length + chat.reduce((n, m) => n + m.content.length, 0) > MAX_BODY) return res.status(413).json({ error: { message: 'Petición demasiado grande' } });
  const kind = b.kind === 'kw' ? 'kw' : 'chat';
  const max = Math.min(Math.max(parseInt(b.max_tokens, 10) || 1000, 100), 2000);

  // Una pregunta ya contestada se sirve de memoria: no gasta cuota ni cuenta para el límite por IP.
  const ckey = crypto.createHash('sha1').update(kind + '\u0000' + system + '\u0000' + JSON.stringify(chat)).digest('hex');
  const cached = cacheGet(ckey);
  if (cached) return res.status(200).json({ text: cached.text, provider: cached.provider, cached: true });

  const ip = String(req.headers['x-forwarded-for'] || 'x').split(',')[0].trim();
  if (limited(ip)) return res.status(429).json({ error: { message: 'Límite de consultas alcanzado', code: 'local' } });

  const t0 = Date.now(), trace = [], errs = [];
  for (let i = 0; i < providers.length; i++) {
    if (Date.now() > t0 + TOTAL_MS - 3000) break;
    const p = providers[i];
    const until = i < providers.length - 1 ? t0 + FIRST_SHARE_MS : t0 + TOTAL_MS;
    const out = p === 'gemini'
      ? await tryGemini(keys.gemini, system, chat, Math.min(max * 2, 4096), kind, until, trace)
      : await tryClaude(keys.claude, system, chat, max, until, trace);
    if (out.text) {
      cacheSet(ckey, out.text, p);
      console.log('[chat]', JSON.stringify(kind === 'kw' ? { kind, ms: Date.now() - t0, provider: p, trace, kw: String(out.text).slice(0, 300) } : { kind, ms: Date.now() - t0, provider: p, trace }));
      return res.status(200).json({ text: out.text, provider: p });
    }
    errs.push(out);
  }

  console.error('[chat] fallo', JSON.stringify({ kind, ms: Date.now() - t0, trace, errs }));
  const allRate = errs.length > 0 && errs.every(e => e.status === 429);
  if (allRate) return res.status(429).json({ error: { message: 'Los modelos de IA han alcanzado su límite en este momento', code: 'upstream' } });
  const last = errs[errs.length - 1] || { status: 0, message: 'No se pudo contactar con el modelo' };
  if (errs.some(e => e.status === 504) && !errs.some(e => e.status === 429)) return res.status(504).json({ error: { message: last.message, code: 'timeout' } });
  return res.status(502).json({ error: { message: last.message, code: 'upstream' } });
};
