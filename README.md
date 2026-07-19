# formrelay

Self-hosted, multi-site contact form backend. One small Node service that receives
form submissions from any of your websites, stores every submission on disk, and
emails each one to that site's inbox.

- One endpoint per site: `POST /submit/<siteKey>`
- Per-site destination email, subject, and allowed origins (`sites.json`)
- Every submission appended to `data/<siteKey>.jsonl` before emailing — nothing is lost if SMTP is down
- Honeypot field + per-IP rate limiting (10 submissions / 10 min)
- Runs fine with no SMTP configured (storage-only mode)

## Setup (VPS)

```bash
git clone <this-repo> formrelay
cd formrelay
npm install
cp .env.example .env
nano .env          # fill in SMTP credentials (see below)
nano sites.json    # add your sites
node server.js     # test run, Ctrl+C when happy
pm2 start server.js --name formrelay
pm2 save
```

### SMTP credentials

Any SMTP mailbox works. For a cPanel mailbox: cPanel → Email Accounts → Create
(e.g. `forms@yourdomain.com`), then "Connect Devices" shows the SMTP host/port.
Typical values: host `mail.yourdomain.com`, port `465`, `SMTP_SECURE=true`,
username = the full email address.

## Adding a site

1. Add an entry to `sites.json`:

```json
{
  "mysite": {
    "name": "My Site",
    "to": "owner@mysite.com",
    "subject": "New enquiry from mysite.com",
    "allowedOrigins": ["https://mysite.com", "https://www.mysite.com"]
  }
}
```

2. Restart: `pm2 restart formrelay`

3. In that site's nginx server block, proxy `/api/` to formrelay (same-origin,
   so the browser needs no CORS at all):

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:4600/;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Host $host;
}
```

4. Point the site's form at it:

```js
const res = await fetch('/api/submit/mysite', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name, email, org, message, _gotcha: '' }),
});
```

`_gotcha` is the honeypot — render it as a hidden input; bots fill it, humans don't.

Accepted field names: `name`, `email`, `org` (or `organization`), `message` (or `msg`).

Cross-origin posting (a site hosted elsewhere) also works — list the site's origin
in `allowedOrigins` and post to `https://your-vps-domain/api/submit/<siteKey>`.

## Reading stored submissions

```bash
tail -n 5 data/mysite.jsonl | python3 -m json.tool --json-lines   # pretty
# or just: cat data/mysite.jsonl
```

Optionally set `ADMIN_TOKEN` in `.env` to enable
`GET /submissions/<siteKey>?token=<ADMIN_TOKEN>` over HTTP.

## Health check

`GET /health` → `{ ok, sites, mail }`
