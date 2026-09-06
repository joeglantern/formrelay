// formrelay — self-hosted multi-site contact form backend.
// Each site in sites.json gets its own endpoint (POST /submit/:site),
// its own destination inbox, and its own JSONL log under data/.

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { createRelay } = require('./smtp-relay');

const SITES_FILE = path.join(__dirname, 'sites.json');
const DATA_DIR = path.join(__dirname, 'data');
const PORT = process.env.PORT || 4600;

const sites = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'));
fs.mkdirSync(DATA_DIR, { recursive: true });

let transporter = null;
if (process.env.SMTP_HOST) {
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  });
  transporter.verify().then(
    () => console.log('[mail] SMTP connection verified'),
    (err) => console.warn('[mail] SMTP verify failed:', err.message)
  );
} else {
  console.warn('[mail] SMTP_HOST not set - running in storage-only mode');
}

const app = express();
app.set('trust proxy', true); // running behind nginx
app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));

/* ---------------- rate limit: 10 submissions / 10 min / IP ---------------- */
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 10;
const hits = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of hits) {
    const fresh = arr.filter((t) => now - t < WINDOW_MS);
    if (fresh.length) hits.set(ip, fresh);
    else hits.delete(ip);
  }
}, WINDOW_MS).unref();

function rateLimit(req, res, next) {
  const now = Date.now();
  const arr = (hits.get(req.ip) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= MAX_HITS) {
    return res.status(429).json({ ok: false, error: 'Too many submissions, try again later.' });
  }
  arr.push(now);
  hits.set(req.ip, arr);
  next();
}

/* ---------------- per-site CORS (for cross-origin use) ---------------- */
function cors(req, res, next) {
  const site = sites[req.params.site];
  const origin = req.headers.origin;
  if (site && origin && (site.allowedOrigins || []).includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

/* ---------------- helpers ---------------- */
const clean = (v, max = 5000) =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';
const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

function store(siteKey, record) {
  fs.appendFileSync(
    path.join(DATA_DIR, `${siteKey}.jsonl`),
    JSON.stringify(record) + '\n'
  );
}

async function sendMail(site, record) {
  if (!transporter) return 'skipped (no SMTP configured)';
  const lines = [
    `Name:         ${record.name}`,
    `Email:        ${record.email}`,
    record.org ? `Organization: ${record.org}` : null,
    '',
    'Message:',
    record.message,
    '',
    '--',
    `Sent via formrelay | site: ${record.site} | ${record.ts} | IP ${record.ip}`,
  ].filter((l) => l !== null);
  await transporter.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: site.to,
    replyTo: record.email,
    subject: site.subject || `New enquiry (${site.name})`,
    text: lines.join('\n'),
  });
  return 'sent';
}

/* ---------------- routes ---------------- */
app.options('/submit/:site', cors);
app.post('/submit/:site', cors, rateLimit, async (req, res) => {
  const siteKey = req.params.site;
  const site = sites[siteKey];
  if (!site) return res.status(404).json({ ok: false, error: 'Unknown site.' });

  const b = req.body || {};

  // Honeypot: real users never fill this hidden field. Pretend success for bots.
  if (clean(b._gotcha)) return res.json({ ok: true });

  const record = {
    ts: new Date().toISOString(),
    site: siteKey,
    ip: req.ip,
    name: clean(b.name, 200),
    email: clean(b.email, 200),
    org: clean(b.org || b.organization, 300),
    message: clean(b.msg || b.message),
    userAgent: clean(req.headers['user-agent'], 300),
  };

  if (!record.name || !record.email || !record.message) {
    return res.status(400).json({ ok: false, error: 'Name, email, and message are required.' });
  }
  if (!validEmail(record.email)) {
    return res.status(400).json({ ok: false, error: 'That email address does not look valid.' });
  }

  store(siteKey, record); // never lose a submission, even if email fails

  let mail;
  try {
    mail = await sendMail(site, record);
  } catch (err) {
    console.error(`[mail] send failed for ${siteKey}:`, err.message);
    mail = 'failed (stored on disk)';
  }
  console.log(`[submit] ${siteKey} from ${record.email} - mail: ${mail}`);
  res.json({ ok: true });
});

// Optional read-back of stored submissions, guarded by ADMIN_TOKEN.
app.get('/submissions/:site', (req, res) => {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return res.status(404).end();
  if (req.query.token !== token) return res.status(403).json({ ok: false });
  const file = path.join(DATA_DIR, `${req.params.site}.jsonl`);
  if (!fs.existsSync(file)) return res.json([]);
  const rows = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  res.json(rows);
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    sites: Object.keys(sites),
    mail: Boolean(transporter),
    relay: relay ? relay.stats() : { enabled: false },
  });
});

/* ---------------- SMTP relay for the other applications on this host ---------------- */
// Off unless asked for, so an upgrade never opens a listener the operator did not choose.
let relay = null;
if (process.env.RELAY_ENABLED === 'true') {
  if (!transporter) {
    console.warn('[relay] not started: no upstream SMTP is configured');
  } else {
    try {
      relay = createRelay({
        transporter,
        mailFrom: process.env.MAIL_FROM || process.env.SMTP_USER,
        dataDir: DATA_DIR,
      });
      relay.start();
    } catch (err) {
      console.error('[relay] refused to start:', err.message);
      relay = null;
    }
  }
}

const httpServer = app.listen(PORT, '127.0.0.1', () => {
  console.log(`formrelay listening on 127.0.0.1:${PORT}`);
  console.log(`sites: ${Object.keys(sites).join(', ')}`);
});

// Finish what is in flight rather than dropping connections mid message.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[shutdown] ${signal} received`);
    relay?.stop();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
