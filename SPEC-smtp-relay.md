# formrelay as an SMTP relay for the other applications on this host

## Why this exists

There are around a dozen applications on this VPS and several of them need to send transactional
email. Without a shared path, each one ends up holding its own copy of a mailbox password, and
there is nowhere to look when someone says an email never arrived.

formrelay already holds a verified connection to the upstream mailbox for the contact forms. This
adds a second front door to the same machinery: an SMTP listener that applications can point at.
The CRM is the first consumer, because its mailer speaks SMTP and nothing else.

## What it does not solve

Worth stating plainly, because it is easy to expect more than it gives.

It does not improve deliverability. Mail still leaves through the same upstream mailbox from the
same IP, with one extra hop. If messages were landing in spam before, they still will.

It does not fix a wrong From address. That is a DNS and mailbox question. See the sender rewriting
section below for why the relay actively refuses to pretend otherwise.

## Design

    application ──SMTP──▶ formrelay ──SMTP──▶ upstream mailbox ──▶ recipient
                          (172.23.0.1:2525)    (cPanel, port 465)

One process, two listeners. The HTTP form endpoints are untouched and keep working exactly as
before. The relay is off unless `RELAY_ENABLED=true`, so upgrading the service never opens a
listener the operator did not ask for.

### Refusing to become an open relay

An SMTP listener reachable from the internet without authentication will be found by spammers
within hours. The consequence is not limited to this service: the IP gets blocklisted, and mail
for every other site on the box stops being delivered.

Two guards:

- `authOptional: false`. Every session must authenticate with `RELAY_USER` and `RELAY_PASS`. These
  are credentials for the applications, deliberately not the mailbox password, so a compromised
  app does not hand over the mailbox.
- The listener refuses to start on anything but a host local address unless `RELAY_ALLOW_PUBLIC=yes`
  is set explicitly. The error names the risk rather than failing quietly.

STARTTLS is disabled on purpose. The traffic never leaves the machine, so terminating TLS here
would mean a certificate to renew for no gain.

### Sender rewriting, and why

The upstream mailbox can only pass SPF for its own domain. A message claiming to be from a domain
that mailbox does not own fails SPF, and under a `p=quarantine` DMARC policy that puts it in spam.

So the relay checks the From domain against `RELAY_ALLOWED_SENDERS`, which defaults to the domain
of `MAIL_FROM`:

- Sender is within an allowed domain: passed through unchanged.
- Sender is anything else: From is rewritten to `MAIL_FROM`, and the original address is preserved
  in Reply-To so replies still reach the real author. The rewrite is logged with the reason.

This is why pointing an app at the relay does not let it send as an arbitrary domain. Fixing that
means a mailbox on that domain, not a change here.

### Not losing mail

Anything the upstream refuses is written to `data/relay-spool.jsonl` and retried with backoff at
thirty seconds, two minutes, ten minutes, thirty minutes and an hour. The spool is reloaded on
boot, so a restart during an upstream outage does not drop the queue. After the last attempt the
message is logged as given up rather than silently discarded.

### Observability

Every event lands in `data/relay.jsonl` as one JSON object per line: accepted, delivered,
retry-scheduled, given-up, sender-rewritten, rejected, spool-restored. Metadata only. Message
bodies and credentials are never written.

`GET /health` reports whether the relay is listening and how many messages are queued.

## Reaching it from a container

Containers do not share the host loopback interface, so the relay cannot bind to 127.0.0.1 if a
containerised app is meant to use it. A container reaches the host at the gateway of its own
docker network, which for the CRM is 172.23.0.1.

Two consequences, both learned the hard way during the first rollout:

- `host.docker.internal:host-gateway` resolves to the docker0 bridge, 172.17.0.1. Containers on a
  named compose network cannot route there, so it times out. Use the network gateway instead.
- Docker assigns subnets in creation order, so the gateway address moves if an unrelated stack is
  recreated first. The CRM compose pins its edge network to 172.23.0.0/16 to keep it stable.

The bind guard permits loopback and the RFC1918 ranges, since a docker bridge gateway is host
local and not routable from the internet. Anything else needs `RELAY_ALLOW_PUBLIC=yes`.

### The firewall rule

ufw drops traffic from container subnets to host ports by default. Without this rule the
connection times out rather than being refused, which looks like the relay is down:

    sudo ufw allow from 172.23.0.0/16 to any port 2525 proto tcp comment 'formrelay smtp relay'

Scope it to the subnet and the port. Opening 2525 broadly would expose the relay to every
container on the host.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELAY_ENABLED` | `false` | Must be exactly `true` for the listener to start |
| `RELAY_HOST` | `127.0.0.1` | Interface to bind. Must be the docker gateway to serve containers |
| `RELAY_PORT` | `2525` | Port to bind |
| `RELAY_USER` | none | Username applications authenticate with |
| `RELAY_PASS` | none | Password applications authenticate with |
| `RELAY_MAX_SIZE` | `10485760` | Largest accepted message, bytes |
| `RELAY_ALLOWED_SENDERS` | domain of `MAIL_FROM` | Domains allowed in From unchanged |
| `RELAY_ALLOW_PUBLIC` | unset | Required to bind outside loopback and the private ranges |

The relay will not start without both `RELAY_USER` and `RELAY_PASS`.

## Using it from an application

    SMTP_URL=smtp://apps:the-relay-password@172.23.0.1:2525

No TLS, because the traffic stays on the machine. For the CRM this replaces the mailbox
credentials in its own `.env`, so the mailbox password lives in one place instead of two.

## Operating it

Check state:

    curl -s http://127.0.0.1:4600/health

Watch what it is doing:

    tail -f /home/liban/formrelay/data/relay.jsonl

See what is stuck:

    wc -l < /home/liban/formrelay/data/relay-spool.jsonl

## Known limits

The queue is in memory with a disk mirror, not a real message store. It is sized for transactional
volume, not bulk sending.

It is a single point of failure for application email. If formrelay is down, senders get a
connection refused and must retry themselves.

There is no per-application rate limit yet. The HTTP form endpoints are rate limited; the relay is
not, since it only listens on host local addresses and requires authentication.
