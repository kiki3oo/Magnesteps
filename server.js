const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ================= CONFIG (variables d'environnement) =================
const PORT = process.env.PORT || 5500;
const BASE_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(BASE_DIR, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const BLOCKLIST_FILE = path.join(DATA_DIR, 'blocklist.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_ENABLED = ADMIN_PASSWORD.length >= 8;

const SANADOKOM_CONFIG = {
  webhookUrl: process.env.SANADOKOM_WEBHOOK_URL || 'https://app.rovanx.com/api/webhooks/orders',
  webhookSecret: process.env.SANADOKOM_WEBHOOK_SECRET || ''
};

// Les prix sont fixés ici, côté serveur : le navigateur ne décide jamais du prix
const PACKS = {
  1: { title: 'باك زوج واحد (للتجربة)', price: 199 },
  2: { title: 'باك 2 أزواج (الأكثر طلباً)', price: 249 },
  3: { title: 'باك العائلة (3 أزواج)', price: 329 }
};

// ================= PROMO (Black Friday) =================
// Prix promo actifs jusqu'a PROMO_END, puis retour automatique aux prix normaux.
// PROMO_END vide ou "off" = pas de promo. Format ISO, ex: 2026-12-02T23:59:59Z
const PROMO = {
  name: process.env.PROMO_NAME || 'BLACK FRIDAY',
  // Opt-in only: without PROMO_ENABLED=true there is no promo, no countdown, no "regular" price.
  end: process.env.PROMO_ENABLED === 'true' ? (process.env.PROMO_END || 'off') : 'off',
  prices: { 1: 199, 2: 249, 3: 329 }
};
function promoActive(now = Date.now()) {
  if (!PROMO.end || PROMO.end === 'off') return false;
  const end = Date.parse(PROMO.end);
  return Number.isFinite(end) && now < end;
}
function currentPrice(count) {
  return promoActive() ? PROMO.prices[count] : PACKS[count].price;
}
// Habillage de la promo par periode (memes prix) : Black Friday, puis "عرض آخر العام" jusqu'a la fin.
// PROMO_BF_END = fin de l'habillage Black Friday.
const PROMO_BF_END = process.env.PROMO_BF_END || '2026-12-06T23:59:59Z';
function promoPhase(now = Date.now()) {
  const bfEnd = Date.parse(PROMO_BF_END);
  const finalEnd = Date.parse(PROMO.end);
  if (Number.isFinite(bfEnd) && now < bfEnd && bfEnd < finalEnd) return { theme: 'bf', name: 'BLACK FRIDAY', endsAt: bfEnd };
  return { theme: 'ny', name: 'عرض آخر العام', endsAt: finalEnd };
}
function promoConfigForPage() {
  if (!promoActive()) return 'null';
  const ph = promoPhase();
  return JSON.stringify({
    name: ph.name,
    theme: ph.theme,
    endsAt: new Date(ph.endsAt).toISOString(),          // fin de la periode affichee (compte a rebours)
    finalEndsAt: new Date(Date.parse(PROMO.end)).toISOString(), // fin reelle des prix promo
    prices: PROMO.prices,
    regular: { 1: PACKS[1].price, 2: PACKS[2].price, 3: PACKS[3].price }
  });
}

const ALLOWED_STATUSES = ['en_attente', 'confirme', 'en_livraison', 'livre', 'annule'];

// Anti-fake orders (modifiables via variables d'environnement)
const MAX_ORDERS_PER_DEVICE_24H = Number(process.env.MAX_ORDERS_PER_DEVICE_24H) || 2;
const MAX_ORDERS_PER_PHONE_24H = Number(process.env.MAX_ORDERS_PER_PHONE_24H) || 1;
const MAX_ORDERS_PER_IP_24H = Number(process.env.MAX_ORDERS_PER_IP_24H) || 10;

if (!ADMIN_ENABLED) {
  console.warn('[SECURITE] ADMIN_PASSWORD absent ou trop court (min 8 caracteres) : le panneau admin est DESACTIVE.');
}
if (!SANADOKOM_CONFIG.webhookSecret) {
  console.warn("[Sanadokom] SANADOKOM_WEBHOOK_SECRET absent : les commandes ne seront pas envoyees a l'ERP.");
}

// Structured one-line JSON logs (no name/phone/address)
function logEvent(evt, fields) {
  try { console.log(JSON.stringify({ ts: new Date().toISOString(), evt, ...fields })); } catch (e) {}
}

// ================= STOCKAGE =================
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ORDERS_FILE)) {
  // Migration depuis l'ancien emplacement (racine du projet)
  const legacy = path.join(BASE_DIR, 'orders.json');
  if (fs.existsSync(legacy)) {
    fs.copyFileSync(legacy, ORDERS_FILE);
    console.log('[Migration] orders.json copie vers', ORDERS_FILE);
  } else {
    fs.writeFileSync(ORDERS_FILE, '[]');
  }
}

function getOrders() {
  let raw;
  try {
    raw = fs.readFileSync(ORDERS_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e; // disk problem: fail loudly, never continue with an empty list
  }
  try {
    const list = JSON.parse(raw || '[]');
    if (!Array.isArray(list)) throw new Error('orders.json is not an array');
    return list;
  } catch (e) {
    // Corrupt file: keep a copy so no order is ever lost, then start a fresh file
    const backup = ORDERS_FILE.replace(/\.json$/, '') + '.corrupt-' + Date.now() + '.json';
    fs.copyFileSync(ORDERS_FILE, backup);
    console.error(`[ALERTE] orders.json illisible (${e.message}). Copie de securite: ${backup}`);
    fs.writeFileSync(ORDERS_FILE, '[]');
    return [];
  }
}

function saveOrders(orders) {
  const tmp = ORDERS_FILE + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(orders, null, 2), null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, ORDERS_FILE);
}

// True only if the order id is really on disk (read back after the write)
function isPersisted(orderId) {
  try { return getOrders().some(o => o.id === orderId); } catch (e) { return false; }
}

// Is DATA_DIR a mounted volume (survives redeploys) ?
function dataDirIsMount() {
  try {
    const target = path.resolve(DATA_DIR);
    return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
      .some(line => (line.split(' ')[4] || '') === target);
  } catch (e) { return null; }
}

function getBlocklist() {
  try {
    const b = JSON.parse(fs.readFileSync(BLOCKLIST_FILE, 'utf8'));
    return { phones: b.phones || [], devices: b.devices || [], ips: b.ips || [] };
  } catch (e) {
    return { phones: [], devices: [], ips: [] };
  }
}

function saveBlocklist(b) {
  const tmp = BLOCKLIST_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(b, null, 2), 'utf8');
  fs.renameSync(tmp, BLOCKLIST_FILE);
}

// Normalise un numero marocain : 0612345678 / +212612345678 -> 0612345678
function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('212') && d.length === 12) return '0' + d.slice(3);
  return d;
}

function isBlocked(order, bl) {
  return (order.phone && bl.phones.includes(normPhone(order.phone))) ||
    (order.deviceId && bl.devices.includes(order.deviceId)) ||
    (order.ip && bl.ips.includes(order.ip));
}

// Raison de rejet silencieux d'une commande publique (null = OK)
function fraudReason(order, orders) {
  const bl = getBlocklist();
  if (isBlocked(order, bl)) return 'blocked';
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const recent = orders.filter(o => !o.isTest && o.suspectReason !== 'blocked' && o.timestamp && Date.parse(o.timestamp) > since);
  const phone = normPhone(order.phone);
  if (recent.filter(o => normPhone(o.phone) === phone).length >= MAX_ORDERS_PER_PHONE_24H) return 'duplicate-phone';
  if (order.deviceId && recent.filter(o => o.deviceId === order.deviceId).length >= MAX_ORDERS_PER_DEVICE_24H) return 'device-limit';
  if (order.ip && recent.filter(o => o.ip === order.ip).length >= MAX_ORDERS_PER_IP_24H) return 'ip-limit';
  return null;
}

// Ajoute des indicateurs de fraude a chaque commande (pour le panneau admin)
function withFraudFlags(orders) {
  const bl = getBlocklist();
  const byDevice = {}, byIp = {}, byPhone = {}, cancelledPhones = new Set();
  orders.forEach(o => {
    if (o.deviceId) byDevice[o.deviceId] = (byDevice[o.deviceId] || 0) + 1;
    if (o.ip) byIp[o.ip] = (byIp[o.ip] || 0) + 1;
    const ph = normPhone(o.phone);
    if (ph) byPhone[ph] = (byPhone[ph] || 0) + 1;
    if (o.status === 'annule' && ph) cancelledPhones.add(ph);
  });
  return orders.map(o => ({
    ...o,
    flags: {
      blocked: Boolean(isBlocked(o, bl)),
      sameDevice: o.deviceId ? byDevice[o.deviceId] - 1 : 0,
      sameIp: o.ip ? byIp[o.ip] - 1 : 0,
      samePhone: (byPhone[normPhone(o.phone)] || 1) - 1,
      phoneCancelledBefore: o.status !== 'annule' && cancelledPhones.has(normPhone(o.phone))
    }
  }));
}

// ================= SECURITE =================
function isAdmin(req) {
  if (!ADMIN_ENABLED) return false;
  const given = String(req.headers['x-admin-key'] || '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// Limite : 5 commandes publiques par IP toutes les 10 minutes
const rateBuckets = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (rateBuckets.get(ip) || []).filter(t => now - t < windowMs);
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return hits.length > PUBLIC_POSTS_PER_10MIN;
}
// Moroccan mobile networks put many customers behind one IP: keep this generous.
const PUBLIC_POSTS_PER_10MIN = Number(process.env.PUBLIC_POSTS_PER_10MIN) || 30;

// Limite login admin : 10 essais ratés par IP toutes les 15 minutes
const loginFails = new Map();
function loginBlocked(ip) {
  const now = Date.now();
  const fails = (loginFails.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
  loginFails.set(ip, fails);
  return fails.length >= 10;
}
function recordLoginFail(ip) {
  const fails = loginFails.get(ip) || [];
  fails.push(Date.now());
  loginFails.set(ip, fails);
  if (loginFails.size > 5000) loginFails.clear();
}

// Derriere Easypanel (Traefik), le proxy AJOUTE la vraie IP a la fin de X-Forwarded-For.
// Les valeurs au debut peuvent etre inventees par le client : on prend donc la derniere.
// TRUSTED_PROXY_HOPS = nombre de proxys de confiance (1 = Traefik seul, 2 = Cloudflare + Traefik...)
const TRUSTED_PROXY_HOPS = Number(process.env.TRUSTED_PROXY_HOPS || 1);
function clientIp(req) {
  const direct = String(req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  if (TRUSTED_PROXY_HOPS < 1) return direct;
  const list = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!list.length) return direct;
  return list[Math.max(0, list.length - TRUSTED_PROXY_HOPS)].replace(/^::ffff:/, '');
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F<>]/g, ' ').trim().slice(0, max);
}

function readBody(req, res, cb) {
  let body = '';
  let tooBig = false;
  req.on('data', chunk => {
    if (tooBig) return;
    body += chunk;
    if (body.length > 20000) {
      tooBig = true;
      sendJson(res, 413, { success: false, error: 'Requete trop grande' });
      req.destroy();
    }
  });
  req.on('end', () => {
    if (tooBig) return;
    let data;
    try { data = JSON.parse(body || '{}'); }
    catch (e) { return sendJson(res, 400, { success: false, error: 'JSON invalide' }); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return sendJson(res, 400, { success: false, error: 'JSON invalide' });
    }
    try { cb(data); }
    catch (e) {
      console.error('[API Error]', e.message);
      sendJson(res, 500, { success: false, error: 'Erreur serveur' });
    }
  });
}

function sendJson(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function newOrderId() {
  return 'CMD-' + Date.now().toString().slice(-6) + crypto.randomBytes(2).toString('hex').toUpperCase();
}

// Construit une commande publique a partir des seuls champs autorises
function buildPublicOrder(input, ip, userAgent) {
  let count = parseInt(input.packCount, 10);
  if (!PACKS[count]) {
    // compatibilite : deduire le pack depuis le prix envoye
    const byPrice = Object.keys(PACKS).find(k => PACKS[k].price === Number(input.price) || PROMO.prices[k] === Number(input.price));
    count = byPrice ? Number(byPrice) : 2;
  }
  const phone = cleanText(input.phone, 20).replace(/[\s.-]/g, '');
  if (!/^(0[5-7]\d{8}|\+?212[5-7]\d{8})$/.test(phone)) return { error: 'Numero de telephone invalide' };
  const name = cleanText(input.name, 80);
  const address = cleanText(input.address, 250);
  if (name.length < 2) return { error: 'Nom invalide' };
  if (address.length < 3) return { error: 'Adresse invalide' };

  const now = new Date();
  return {
    order: {
      id: newOrderId(),
      name,
      phone,
      address,
      pack: PACKS[count].title,
      packCount: count,
      price: currentPrice(count),
      promo: promoActive() ? promoPhase().name : null,
      status: 'en_attente',
      utmSource: cleanText(input.utmSource, 100) || 'Landing Page',
      utmCampaign: cleanText(input.utmCampaign, 100) || null,
      adSet: cleanText(input.adSet, 100) || null,
      utmContent: cleanText(input.utmContent, 100) || null,
      utmTerm: cleanText(input.utmTerm, 100) || null,
      deviceId: /^[A-Za-z0-9-]{8,64}$/.test(String(input.deviceId || '')) ? String(input.deviceId) : null,
      // Meta: shared event ID (browser pixel <-> Sanadokom CAPI) + click/browser IDs for matching
      eventId: /^lead_\d{10,16}_[a-z0-9]{1,12}$/.test(String(input.eventId || '')) ? String(input.eventId) : null,
      fbc: /^fb\.\d\.\d{10,16}\.[A-Za-z0-9_\-]{1,500}$/.test(String(input.fbc || '')) ? String(input.fbc) : null,
      fbp: /^fb\.\d\.\d{10,16}\.\d{1,25}$/.test(String(input.fbp || '')) ? String(input.fbp) : null,
      sourceUrl: /^https?:\/\//.test(String(input.sourceUrl || '')) ? cleanText(input.sourceUrl, 1000) : null,
      ip,
      userAgent: cleanText(userAgent, 200),
      date: now.toLocaleDateString('fr-FR', { timeZone: 'Africa/Casablanca' }),
      time: now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Casablanca' }),
      timestamp: now.toISOString()
    }
  };
}

// ================= ERP SANADOKOM =================
// ---------------------------------------------------------------------------
// Sanadokom sync = persistent queue stored on each order (survives restarts).
// Status flow: queued -> sending -> sent
//                                 -> retry_wait  (request surely NOT received: retried later)
//                                 -> uncertain   (timeout / 5xx / reset: may have been received,
//                                                 NEVER auto-resent, to avoid duplicates)
//                                 -> rejected    (4xx: payload refused, needs a human)
// Orders found in "sending" at startup become "uncertain" (the server died mid-request).
// ---------------------------------------------------------------------------
const SYNC_MAX_ATTEMPTS = 48;                 // safe retries for ~1 day
const SYNC_BACKOFF_S = [30, 60, 120, 300, 600, 1800];
const SAFE_NET_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const inFlight = new Set();

function updateOrder(orderId, patch) {
  const orders = getOrders();
  const o = orders.find(x => x.id === orderId);
  if (!o) return null;
  Object.assign(o, patch);
  saveOrders(orders);
  return o;
}

function syncAlert(order, status, reason) {
  console.error(`[ALERTE] Commande ${order.id} -> Sanadokom ${status} (${reason}). Verifier dans Sanadokom avant toute ressaisie.`);
}

function forwardToSanadokom(order) {
  if (inFlight.has(order.id)) return;
  if (!SANADOKOM_CONFIG.webhookSecret || !SANADOKOM_CONFIG.webhookUrl) {
    updateOrder(order.id, { sanadokomStatus: 'not_configured', sanadokomAt: new Date().toISOString() });
    logEvent('sanadokom_sync', { orderId: order.id, status: 'not_configured' });
    return;
  }
  const attempt = (Number(order.sanadokomAttempts) || 0) + 1;
  // Mark "sending" on disk BEFORE the request: if the process dies now, startup recovery
  // sees "sending" and marks it "uncertain" instead of sending it twice.
  updateOrder(order.id, { sanadokomStatus: 'sending', sanadokomAttempts: attempt, sanadokomAt: new Date().toISOString() });
  inFlight.add(order.id);

  let settled = false;
  const finish = (status, detail, extra = {}) => {
    if (settled) return;
    settled = true;
    inFlight.delete(order.id);
    updateOrder(order.id, { sanadokomStatus: status, sanadokomDetail: detail || null, sanadokomAt: new Date().toISOString(), ...extra });
    logEvent('sanadokom_sync', { orderId: order.id, status, detail, attempt });
    if (status === 'uncertain' || status === 'rejected' || status === 'failed') syncAlert(order, status, detail);
  };
  const safeRetry = (detail) => {
    if (attempt >= SYNC_MAX_ATTEMPTS) return finish('failed', detail);
    const wait = SYNC_BACKOFF_S[Math.min(attempt - 1, SYNC_BACKOFF_S.length - 1)];
    finish('retry_wait', detail, { sanadokomNextAt: new Date(Date.now() + wait * 1000).toISOString() });
  };

  try {
    const url = new URL(SANADOKOM_CONFIG.webhookUrl);
    let quantity = Number(order.packCount) || 0;
    if (!quantity) {
      quantity = 1;
      if (order.pack && (order.pack.includes('زوجين') || order.pack.includes('2'))) quantity = 2;
      else if (order.pack && (order.pack.includes('3') || order.pack.includes('ثلاثة'))) quantity = 3;
    }
    const total = Number(order.price) || 199;
    const payload = JSON.stringify({
      webhookSecret: SANADOKOM_CONFIG.webhookSecret,
      customerName: order.name,
      customerPhone: order.phone,
      customerCity: order.city || order.address || 'Maroc',
      customerAddress: order.address || '',
      customerNote: `${order.suspectReason ? '⚠️ A VERIFIER (' + order.suspectReason + ') • ' : ''}Pack: ${order.pack || 'Standard'} • CMD: ${order.id}`,
      totalAmount: total,
      items: [{
        sku: 'MAGNE-STEPS-01',
        productName: 'فرشات MagneSteps الأصلية',
        quantity,
        unitPrice: Math.round(total / quantity)
      }],
      source: order.utmSource || 'MagneSteps Landing Page',
      utmSource: order.utmSource || null,
      utmCampaign: order.utmCampaign || null,
      adSet: order.adSet || null,
      utmContent: order.utmContent || null,
      utmTerm: order.utmTerm || null,
      // Meta Conversions API (Lead dedup with the browser pixel + matching).
      // Suspect orders carry no eventId so they are not reported as Leads.
      eventId: order.suspectReason ? null : (order.eventId || null),
      fbc: order.fbc || null,
      fbp: order.fbp || null,
      sourceUrl: order.sourceUrl || null,
      clientIpAddress: order.ip || null,
      clientUserAgent: order.userAgent || null
    });
    const isHttps = url.protocol === 'https:';
    const req = (isHttps ? https : http).request({
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Idempotency-Key': order.id
      },
      timeout: 10000
    }, (res) => {
      res.resume();
      const c = res.statusCode;
      if (c >= 200 && c < 300) finish('sent', 'HTTP ' + c);
      else if (c === 429 || c === 503) safeRetry('HTTP ' + c);       // explicitly not processed
      else if (c >= 400 && c < 500) finish('rejected', 'HTTP ' + c);
      else finish('uncertain', 'HTTP ' + c);                            // 5xx: may have been created
    });
    req.on('error', err => SAFE_NET_ERRORS.has(err.code) ? safeRetry(err.code) : finish('uncertain', err.code || err.message));
    req.on('timeout', () => { req.destroy(new Error('timeout')); finish('uncertain', 'timeout'); });
    req.write(payload);
    req.end();
  } catch (err) {
    finish('uncertain', err.message);
  }
}

// Startup + every minute: resend only what surely never reached Sanadokom.
function recoverSanadokomQueue(isStartup) {
  let orders;
  try { orders = getOrders(); } catch (e) { return console.error('[Sanadokom] file read error:', e.message); }
  const now = Date.now();
  if (isStartup) {
    const stuck = orders.filter(o => o.sanadokomStatus === 'sending' && !inFlight.has(o.id));
    stuck.forEach(o => {
      updateOrder(o.id, { sanadokomStatus: 'uncertain', sanadokomDetail: 'server restarted during send' });
      syncAlert(o, 'uncertain', 'server restarted during send');
    });
  }
  const due = orders.filter(o => !o.isTest && !inFlight.has(o.id) && (
    o.sanadokomStatus === 'queued' ||
    (o.sanadokomStatus === 'retry_wait' && (!o.sanadokomNextAt || Date.parse(o.sanadokomNextAt) <= now)) ||
    (o.sanadokomStatus === 'not_configured' && SANADOKOM_CONFIG.webhookSecret)
  ));
  due.forEach(o => forwardToSanadokom(o));
  if (due.length) logEvent('sanadokom_recovery', { resent: due.length, startup: Boolean(isStartup) });
}

// ================= FICHIERS PUBLICS =================
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};
// Seuls ces fichiers JS sont publics (jamais server.js, api.php, orders.json...)
const PUBLIC_JS = new Set([]); // aucun fichier JS public pour l'instant

function isPublicPath(p) {
  if (p.split('/').some(seg => seg.startsWith('.'))) return false; // .git, .env, .htaccess...
  if (p.startsWith('/data/') || p.startsWith('/node_modules/')) return false;
  const ext = path.extname(p).toLowerCase();
  if (!MIME_TYPES[ext]) return false;
  if (ext === '.js' && !PUBLIC_JS.has(p)) return false;
  return true;
}

// ================= SERVEUR =================
const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  let parsedUrl, pathname;
  try {
    parsedUrl = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch (e) {
    res.writeHead(400); res.end('Bad Request'); return;
  }

  if (pathname === '/api/orders') {
    const ip = clientIp(req);
    const triedAdmin = Boolean(req.headers['x-admin-key']);
    if (triedAdmin && loginBlocked(ip)) {
      return sendJson(res, 429, { success: false, error: 'Trop de tentatives, reessayez dans 15 minutes' });
    }
    const admin = isAdmin(req);
    if (triedAdmin && !admin) recordLoginFail(ip);

    if (req.method === 'POST') {
      return readBody(req, res, (input) => {
        const orders = getOrders();

        if (admin) {
          // Admin : ajout manuel / synchronisation (champs controles)
          const order = {
            ...input,
            id: cleanText(input.id, 40) || newOrderId(),
            name: cleanText(input.name, 80),
            phone: cleanText(input.phone, 20),
            address: cleanText(input.address, 250),
            pack: cleanText(input.pack, 100),
            price: Number(input.price) || 0,
            status: ALLOWED_STATUSES.includes(input.status) ? input.status : 'en_attente'
          };
          delete order.flags; // calcule par le serveur, jamais stocke
          const idx = orders.findIndex(o => o.id === order.id);
          if (idx !== -1) {
            orders[idx] = { ...orders[idx], ...order };
          } else {
            order.sanadokomStatus = 'queued';
            orders.unshift(order);
          }
          saveOrders(orders);
          if (idx === -1) forwardToSanadokom(order);
          return sendJson(res, 201, { success: true, order });
        }

        // Public : formulaire du site
        if (input.website || input.b_extra_hp) { // honeypot (bots): logged, not saved
          logEvent('order', { outcome: 'honeypot' });
          return sendJson(res, 201, { success: true });
        }
        if (rateLimited(ip)) return sendJson(res, 429, { success: false, error: 'Trop de commandes, reessayez plus tard' });

        const startedAt = Date.now();
        const built = buildPublicOrder(input, ip, req.headers['user-agent']);
        if (built.error) {
          logEvent('order', { outcome: 'invalid', reason: built.error, utmContent: cleanText(input.utmContent, 100) || null });
          return sendJson(res, 400, { success: false, error: built.error });
        }
        const order = built.order;

        if (order.eventId) {
          const existing = orders.find(o => o.eventId === order.eventId);
          if (existing) {
            logEvent('order', { outcome: 'idempotent_replay', orderId: existing.id });
            return sendJson(res, 201, { success: true, tracked: Boolean(existing.tracked), order: { id: existing.id, price: existing.price, pack: existing.pack, packCount: existing.packCount } });
          }
        }

        // QA order (?qa=1): stored as a test, never sent to Sanadokom, never reported to Meta
        if (input.qa === true) {
          order.isTest = true;
          order.status = 'annule';
          order.sanadokomStatus = 'skipped_test';
          orders.unshift(order);
          saveOrders(orders);
          const ok = isPersisted(order.id);
          logEvent('order', { outcome: ok ? 'qa_saved' : 'qa_not_persisted', orderId: order.id, price: order.price });
          if (!ok) return sendJson(res, 500, { success: false, error: 'Erreur serveur' });
          return sendJson(res, 201, { success: true, tracked: false, qa: true, persisted: true, order: { id: order.id, price: order.price, pack: order.pack, packCount: order.packCount } });
        }

        // Anti-fraud never drops an order silently. Blocked (admin blocklist) orders are kept for
        // audit as cancelled and not forwarded; other suspicious orders are saved and forwarded
        // with a "verify" note, but are not reported to Meta as Leads.
        const reason = fraudReason(order, orders);
        if (reason === 'blocked') {
          order.status = 'annule';
          order.suspectReason = 'blocked';
          order.sanadokomStatus = 'skipped_blocked';
          orders.unshift(order);
          saveOrders(orders);
          logEvent('order', { outcome: 'blocked_kept', orderId: order.id });
          return sendJson(res, 201, { success: true, tracked: false, order: { id: order.id, price: order.price, pack: order.pack } });
        }
        if (reason) order.suspectReason = reason;

        order.tracked = !reason;
        order.sanadokomStatus = 'queued';
        orders.unshift(order);
        saveOrders(orders);
        if (!isPersisted(order.id)) {
          logEvent('order', { outcome: 'not_persisted', orderId: order.id });
          return sendJson(res, 500, { success: false, error: 'Erreur serveur' });
        }
        forwardToSanadokom(order);
        console.log(`[Order Saved] ${order.id} - ${order.price} DH${reason ? ' (a verifier: ' + reason + ')' : ''}`);
        logEvent('order', { outcome: reason ? 'saved_suspect' : 'saved', reason: reason || null, orderId: order.id, packCount: order.packCount, price: order.price, utmCampaign: order.utmCampaign, utmContent: order.utmContent, ms: Date.now() - startedAt });
        // On ne renvoie au navigateur que le strict minimum
        // tracked = commande reellement enregistree -> le navigateur peut envoyer "Purchase" au pixel
        return sendJson(res, 201, { success: true, tracked: order.tracked, persisted: true, order: { id: order.id, price: order.price, pack: order.pack, packCount: order.packCount } });
      });
    }

    // Lire / modifier / supprimer = admin uniquement
    if (!admin) return sendJson(res, 401, { success: false, error: 'Non autorise' });

    if (req.method === 'GET') return sendJson(res, 200, withFraudFlags(getOrders()));

    if (req.method === 'PUT') {
      return readBody(req, res, ({ id, status, notes }) => {
        const orders = getOrders();
        const o = orders.find(x => x.id === id);
        if (!o) return sendJson(res, 404, { success: false, error: 'Commande introuvable' });
        if (status !== undefined) {
          if (!ALLOWED_STATUSES.includes(status)) return sendJson(res, 400, { success: false, error: 'Statut invalide' });
          o.status = status;
        }
        if (notes !== undefined) o.notes = cleanText(notes, 500);
        saveOrders(orders);
        return sendJson(res, 200, { success: true });
      });
    }

    if (req.method === 'DELETE') {
      const id = parsedUrl.searchParams.get('id');
      if (!id) return sendJson(res, 400, { success: false, error: 'ID requis' });
      saveOrders(getOrders().filter(o => o.id !== id));
      return sendJson(res, 200, { success: true });
    }

    return sendJson(res, 405, { error: 'Methode non autorisee' });
  }

  // ================= HEALTH (public, no PII, no sales figures) =================
  if (pathname === '/api/health' && req.method === 'GET') {
    let writable = false;
    try { fs.accessSync(DATA_DIR, fs.constants.W_OK); writable = true; } catch (e) {}
    let readable = false;
    try { getOrders(); readable = true; } catch (e) {}
    return sendJson(res, 200, {
      ok: writable && readable,
      dataDirWritable: writable,
      ordersFileReadable: readable,
      dataDirIsVolume: dataDirIsMount(),
      sanadokomConfigured: Boolean(SANADOKOM_CONFIG.webhookSecret && SANADOKOM_CONFIG.webhookUrl),
      adminEnabled: ADMIN_ENABLED,
      promoActive: promoActive(),
      prices: { 1: currentPrice(1), 2: currentPrice(2), 3: currentPrice(3) },
      build: 'liquidation-prelaunch-2'
    });
  }

  // ================= CLIENT ERRORS (public, write-only) =================
  if (pathname === '/api/client-errors') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Methode non autorisee' });
    const ip = clientIp(req);
    if (rateLimited('err:' + ip)) return sendJson(res, 429, { success: false });
    return readBody(req, res, (input) => {
      logEvent('client_error', {
        code: cleanText(input.code, 40) || 'unknown',
        eventId: cleanText(input.eventId, 60) || null,
        path: cleanText(input.url, 100) || null
      });
      return sendJson(res, 202, { success: true });
    });
  }

  // ================= BLOCKLIST (admin) =================
  // POST /api/block  { orderId, block: true|false, blockIp: true|false }
  // Bloque (ou debloque) le telephone et l'appareil de cette commande (+ l'IP si blockIp)
  if (pathname === '/api/block') {
    const ip = clientIp(req);
    if (req.headers['x-admin-key'] && loginBlocked(ip)) return sendJson(res, 429, { success: false, error: 'Trop de tentatives' });
    if (!isAdmin(req)) {
      if (req.headers['x-admin-key']) recordLoginFail(ip);
      return sendJson(res, 401, { success: false, error: 'Non autorise' });
    }
    if (req.method === 'GET') return sendJson(res, 200, getBlocklist());
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Methode non autorisee' });
    return readBody(req, res, ({ orderId, block, blockIp }) => {
      const orders = getOrders();
      const o = orders.find(x => x.id === orderId);
      if (!o) return sendJson(res, 404, { success: false, error: 'Commande introuvable' });
      const bl = getBlocklist();
      const items = [['phones', normPhone(o.phone)], ['devices', o.deviceId], ['ips', o.ip]];
      // Tous les numeros utilises depuis le meme appareil sont bloques/debloques ensemble
      if (o.deviceId) {
        orders.filter(x => x.deviceId === o.deviceId && x.phone)
          .forEach(x => items.push(['phones', normPhone(x.phone)]));
      }
      items.forEach(([key, val]) => {
        if (!val) return;
        if (block !== false) {
          if (key === 'ips' && !blockIp) return; // IP partagee possible (4G) : seulement si demande
          if (!bl[key].includes(val)) bl[key].push(val);
        } else {
          bl[key] = bl[key].filter(v => v !== val);
        }
      });
      saveBlocklist(bl);
      if (block !== false) {
        // Les commandes du meme telephone/appareil passent en "annule"
        const ph = normPhone(o.phone);
        orders.forEach(x => {
          if ((normPhone(x.phone) === ph || (o.deviceId && x.deviceId === o.deviceId)) && x.status === 'en_attente') x.status = 'annule';
        });
        saveOrders(orders);
      }
      return sendJson(res, 200, { success: true, blocked: block !== false });
    });
  }

  // ================= STATIC =================
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }

  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(BASE_DIR, safePath);

  if (!filePath.startsWith(BASE_DIR + path.sep) || !isPublicPath(safePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const headers = { 'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] };
    if (safePath === '/admin.html') {
      headers['X-Robots-Tag'] = 'noindex, nofollow';
      headers['Cache-Control'] = 'no-store';
    }
    if (safePath === '/index.html') {
      // Injecte la config promo (prix + date de fin) : la page affiche exactement les prix du serveur
      headers['Cache-Control'] = 'no-cache';
      fs.readFile(filePath, 'utf8', (e, html) => {
        if (e) { res.writeHead(500); return res.end(); }
        const body = html.replace('window.MAGNE_PROMO = null;', 'window.MAGNE_PROMO = ' + promoConfigForPage() + ';');
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
});

recoverSanadokomQueue(true);
setInterval(() => recoverSanadokomQueue(false), 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MagneSteps Server running on http://localhost:${PORT}`);
  console.log(promoActive() ? `[Promo] prix ${JSON.stringify(PROMO.prices)} jusqu'a ${PROMO.end} (habillage Black Friday jusqu'a ${PROMO_BF_END}, puis "عرض آخر العام")` : '[Promo] aucune promo active');
});
