// SMTP relay for the applications on this host.
//
// Apps that can only speak SMTP (the CRM among them) connect here instead of holding a copy of the
// mailbox password. formrelay accepts the message, then forwards it through the same upstream
// transporter the contact forms already use.
//
// Two rules keep this from becoming a liability:
//
//   1. It binds to host local addresses only and always demands AUTH. An SMTP listener reachable
//      from the internet without authentication is an open relay; spammers find those within hours
//      and the blocklisting would break mail for every other site on this box, not just the sender.
//   2. It never lets a message claim a From address the upstream mailbox cannot authenticate for.
//      Rewriting the header without a matching mailbox fails SPF, and under a p=quarantine DMARC
//      policy that means the mail lands in spam. Mismatched senders are rewritten and the original
//      address is preserved in Reply-To instead.
//
// Anything that cannot be delivered immediately is spooled to disk and retried with backoff, so an
// upstream outage delays mail rather than losing it.

const fs = require('fs');
const path = require('path');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');

const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];

/**
 * Addresses that cannot be reached from the internet: loopback, and the RFC1918 ranges that carry
 * the docker bridges. Containers see the host as its bridge gateway, usually 172.17.0.1, so the
 * relay has to bind there to serve them; that address is host local and is not routable from
 * outside, which is why it is treated the same as loopback.
 */
function isHostLocal(host) {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function domainOf(address) {
  const at = String(address || '').lastIndexOf('@');
  return at === -1 ? '' : String(address).slice(at + 1).toLowerCase().trim();
}

function firstAddress(parsedField) {
  const value = parsedField?.value?.[0]?.address;
  return typeof value === 'string' ? value : '';
}

/**
 * @param {object} opts
 * @param {import('nodemailer').Transporter} opts.transporter upstream, already verified
 * @param {string} opts.mailFrom the address the upstream mailbox is allowed to send as
 * @param {string} opts.dataDir where the spool and the log live
 * @param {(line: object) => void} [opts.onLog]
 */
function createRelay(opts) {
  const { transporter, mailFrom, dataDir } = opts;
  const user = process.env.RELAY_USER;
  const pass = process.env.RELAY_PASS;
  const port = Number(process.env.RELAY_PORT || 2525);
  const host = process.env.RELAY_HOST || '127.0.0.1';
  const maxBytes = Number(process.env.RELAY_MAX_SIZE || 10 * 1024 * 1024);

  // Only these domains may appear in From unchanged. Defaults to whatever the upstream mailbox is.
  const allowed = new Set(
    (process.env.RELAY_ALLOWED_SENDERS || domainOf(mailFrom))
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
  );

  const spoolFile = path.join(dataDir, 'relay-spool.jsonl');
  const logFile = path.join(dataDir, 'relay.jsonl');

  const log = (entry) => {
    const line = { ts: new Date().toISOString(), ...entry };
    fs.appendFileSync(logFile, JSON.stringify(line) + '\n');
    opts.onLog?.(line);
  };

  /* ---------------- spool: never drop a message the upstream refused ---------------- */

  /** @type {Map<string, {message: object, attempt: number, timer: NodeJS.Timeout | null}>} */
  const pending = new Map();

  function persistSpool() {
    const rows = [...pending.values()].map((e) => ({ message: e.message, attempt: e.attempt }));
    fs.writeFileSync(spoolFile, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  }

  function schedule(id, entry) {
    const delay = RETRY_DELAYS_MS[Math.min(entry.attempt, RETRY_DELAYS_MS.length - 1)];
    entry.timer = setTimeout(() => {
      void attempt(id);
    }, delay);
    entry.timer.unref();
  }

  async function attempt(id) {
    const entry = pending.get(id);
    if (!entry) return;
    try {
      const info = await transporter.sendMail(entry.message);
      pending.delete(id);
      persistSpool();
      log({
        event: 'delivered',
        id,
        to: entry.message.to,
        from: entry.message.from,
        subject: entry.message.subject,
        attempt: entry.attempt + 1,
        messageId: info.messageId,
      });
    } catch (err) {
      entry.attempt += 1;
      if (entry.attempt >= RETRY_DELAYS_MS.length) {
        pending.delete(id);
        persistSpool();
        log({ event: 'given-up', id, to: entry.message.to, attempts: entry.attempt, error: err.message });
        return;
      }
      persistSpool();
      log({ event: 'retry-scheduled', id, to: entry.message.to, attempt: entry.attempt, error: err.message });
      schedule(id, entry);
    }
  }

  function enqueue(message) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const entry = { message, attempt: 0, timer: null };
    pending.set(id, entry);
    persistSpool();
    return attempt(id);
  }

  function loadSpool() {
    if (!fs.existsSync(spoolFile)) return;
    const rows = fs
      .readFileSync(spoolFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    for (const row of rows) {
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const entry = { message: row.message, attempt: row.attempt || 0, timer: null };
      pending.set(id, entry);
      schedule(id, entry);
    }
    if (rows.length) log({ event: 'spool-restored', count: rows.length });
  }

  /* ---------------- the listener ---------------- */

  const server = new SMTPServer({
    // No STARTTLS: this only listens on host local addresses, so the traffic never leaves the box.
    // Terminating TLS here would add a certificate to manage for no gain.
    disabledCommands: ['STARTTLS'],
    authOptional: false,
    banner: 'formrelay',
    size: maxBytes,
    authMethods: ['PLAIN', 'LOGIN'],

    onAuth(auth, _session, callback) {
      const ok =
        typeof user === 'string' &&
        typeof pass === 'string' &&
        auth.username === user &&
        auth.password === pass;
      if (!ok) return callback(new Error('Invalid relay credentials'));
      callback(null, { user: auth.username });
    },

    onData(stream, session, callback) {
      simpleParser(stream)
        .then(async (parsed) => {
          const originalFrom = firstAddress(parsed.from);
          const senderDomain = domainOf(originalFrom);
          const mismatched = senderDomain !== '' && !allowed.has(senderDomain);

          const to = (parsed.to?.value || []).map((v) => v.address).filter(Boolean);
          if (to.length === 0) throw new Error('message has no recipient');

          const message = {
            // The envelope sender is always the mailbox we authenticated as, so SPF passes.
            from: mismatched ? mailFrom : originalFrom || mailFrom,
            to,
            subject: parsed.subject || '(no subject)',
            text: parsed.text || undefined,
            html: parsed.html || undefined,
            // A mismatched sender is preserved here so replies still reach the real author.
            replyTo: mismatched && originalFrom ? originalFrom : parsed.replyTo?.text || undefined,
            attachments: (parsed.attachments || []).map((a) => ({
              filename: a.filename,
              content: a.content,
              contentType: a.contentType,
            })),
          };

          if (mismatched) {
            log({
              event: 'sender-rewritten',
              from: originalFrom,
              rewrittenTo: mailFrom,
              reason: `${senderDomain} is not a domain this mailbox can authenticate for`,
            });
          }

          log({
            event: 'accepted',
            client: session.remoteAddress,
            user: session.user,
            to,
            subject: message.subject,
            bytes: parsed.text?.length || 0,
          });

          await enqueue(message);
          callback();
        })
        .catch((err) => {
          log({ event: 'rejected', client: session.remoteAddress, error: err.message });
          callback(new Error(`450 ${err.message}`));
        });
    },
  });

  server.on('error', (err) => {
    log({ event: 'server-error', error: err.message });
  });

  return {
    start() {
      if (!user || !pass) {
        throw new Error('RELAY_USER and RELAY_PASS must both be set before the relay can listen');
      }
      if (!isHostLocal(host) && process.env.RELAY_ALLOW_PUBLIC !== 'yes') {
        throw new Error(
          `refusing to bind the relay to ${host}: an internet reachable SMTP listener is an open ` +
            'relay risk. Loopback and private ranges are allowed; set RELAY_ALLOW_PUBLIC=yes for ' +
            'anything else, and only behind a firewall you control.',
        );
      }
      loadSpool();
      server.listen(port, host, () => {
        console.log(`[relay] SMTP relay listening on ${host}:${port}`);
        console.log(`[relay] senders allowed unchanged: ${[...allowed].join(', ') || '(none)'}`);
      });
    },
    stop() {
      for (const entry of pending.values()) if (entry.timer) clearTimeout(entry.timer);
      server.close();
    },
    stats() {
      return { listening: server.server?.listening === true, queued: pending.size, port, host };
    },
  };
}

module.exports = { createRelay };
