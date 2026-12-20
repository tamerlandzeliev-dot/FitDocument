// Nova Mirage — сайт-справочник законов + ИИ-режим бота.
//
// Запуск:   OPENAI_API_KEY=sk-... node server.js
// Переменные окружения:
//   OPENAI_API_KEY   — ключ (обязателен только для ИИ-режима)
//   OPENAI_BASE_URL  — по умолчанию https://api.openai.com/v1  (OpenRouter: https://openrouter.ai/api/v1)
//   OPENAI_MODEL     — по умолчанию gpt-4o-mini
//   PORT             — по умолчанию 8080
//   AI_RATE_PER_MIN  — лимит ИИ-запросов с одного IP в минуту (по умолчанию 20)
//
// Зависимостей нет: нужен только Node.js 18+ (используется встроенный fetch).

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 8080;
const KEY = process.env.OPENAI_API_KEY || '';
const BASE = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const RATE = Number(process.env.AI_RATE_PER_MIN) || 20;
const ROOT = __dirname;
const INDEX = path.join(ROOT, 'index.html');

const SYSTEM = `Ты — ассистент по законам ролевого сервера Nova Mirage (GTA 5 RP).
Отвечай по-русски, по существу и коротко: сначала прямой ответ, затем при необходимости детали.
Опирайся ТОЛЬКО на переданные статьи законов. В конце укажи основание: название закона и номер статьи.
Если в переданных статьях ответа нет — честно скажи, что в законах прямой нормы не нашёл, и не выдумывай.
Не составляй «план действий» и не давай общих советов — цитируй норму.`;

/* ---------- ИИ-прокси ---------- */

function json(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(s);
}

function askAI(question, articles, model) {
  const ctx = (articles || []).map((a, i) =>
    `[${i + 1}] ${a.law}${a.article ? ', ст. ' + a.article : ''}${a.title ? ' — ' + a.title : ''}\n${a.text || ''}`
  ).join('\n\n');
  const body = {
    model: model || MODEL,
    temperature: 0.2,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `Вопрос: ${question}\n\nСтатьи законов:\n${ctx || '(ничего не найдено)'}` }
    ]
  };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 35000);
  return fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
    body: JSON.stringify(body),
    signal: ctl.signal
  }).then(async r => {
    if (!r.ok) throw new Error('upstream ' + r.status + ': ' + (await r.text()).slice(0, 300));
    const j = await r.json();
    return ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
  }).finally(() => clearTimeout(t));
}

/* ---------- простой лимит запросов с IP ---------- */

const hits = new Map(); // ip -> { n, ts }
function allow(ip) {
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now - h.ts > 60000) { h = { n: 0, ts: now }; hits.set(ip, h); }
  h.n++;
  return h.n <= RATE;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of hits) if (now - h.ts > 120000) hits.delete(ip);
}, 60000).unref();

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || '?';
}

/* ---------- статика ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webp': 'image/webp'
};

// index.html (~2 МБ) держим в памяти и отдаём gzip — так страница грузится в разы быстрее
let INDEX_RAW = null, INDEX_GZ = null;
function loadIndex() {
  try {
    INDEX_RAW = fs.readFileSync(INDEX);
    INDEX_GZ = zlib.gzipSync(INDEX_RAW, { level: 6 });
    console.log('index.html загружен: ' + (INDEX_RAW.length / 1048576).toFixed(2) + ' МБ, gzip ' + (INDEX_GZ.length / 1048576).toFixed(2) + ' МБ');
  } catch (e) {
    console.error('Нет index.html рядом с server.js:', e.message);
  }
}
loadIndex();

function sendIndex(req, res) {
  if (!INDEX_RAW) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('index.html не найден'); }
  const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const body = gz ? INDEX_GZ : INDEX_RAW;
  const h = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'Vary': 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };
  if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : body);
}

http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, GET, HEAD, OPTIONS'
    });
    return res.end();
  }

  const url = (req.url || '/').split('?')[0];

  if (url === '/healthz') return json(res, 200, { ok: true, ai: !!KEY, model: MODEL });

  if (req.method === 'POST' && url === '/api/ask') {
    if (!KEY) return json(res, 503, { error: 'ИИ-режим не настроен: не задан OPENAI_API_KEY' });
    if (!allow(clientIp(req))) return json(res, 429, { error: 'Слишком много запросов. Подожди минуту.' });
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 200000) { req.destroy(); } });
    req.on('end', async () => {
      try {
        const b = JSON.parse(buf || '{}');
        const q = String(b.question || '').trim().slice(0, 2000);
        if (!q) return json(res, 400, { error: 'пустой вопрос' });
        const answer = await askAI(q, Array.isArray(b.articles) ? b.articles.slice(0, 8) : [], b.model);
        json(res, 200, { answer });
      } catch (e) {
        json(res, 502, { error: String(e.message || e) });
      }
    });
    return;
  }

  // главная
  if ((req.method === 'GET' || req.method === 'HEAD') && (url === '/' || url === '/index.html')) return sendIndex(req, res);

  // статика из папки сайта
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('method not allowed'); }
  let p;
  try { p = decodeURIComponent(url); } catch (e) { res.writeHead(400); return res.end('bad request'); }
  const file = path.join(ROOT, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(file).pipe(res);
  });
}).listen(PORT, () => console.log('Сайт: http://localhost:' + PORT + '  (ИИ: ' + (KEY ? MODEL : 'выключен, только офлайн-ответы') + ')'));
