# Missing Persons Search Coordination

Private operations console for a missing-person search case. Zero external
runtime dependencies: Node.js standard library + `node:sqlite` + Server-Sent
Events. Serves a static frontend from `dist/` with vendored Leaflet.

## Why this exists

This started as a personal project: someone in my local community went
missing, and the search effort needed a private coordination tool that
family members, volunteers, and investigators could all use safely —
without exposing sensitive details to the public internet or requiring a
hosted service that could see the data.

It has since been generalized for reuse by anyone running a similar
search. No names or case details from the original are included — every
deployment configures its own case via `dist/case.json` and the admin
dashboard.

**A note on provenance:** this project was built with heavy assistance
from AI pair-programming (Devin, by Cognition). The architecture,
security model, and feature decisions were directed by a human; the
implementation was AI-generated and adversarially reviewed/tested along
the way. It works, it's tested — but read the code with that in mind.

Deploying a new case? See **NEW-CASE.md** — per-case branding lives in
`dist/case.json`; no code changes are needed. Case name, branding, hero copy,
and footer text are editable at runtime from the admin dashboard
(Settings → Case details) — no redeploy required.

## Features

- **Four access tiers** — anonymous report intake, family, investigators
  (individual accounts), admin — every endpoint tier-gated server-side
- **Sighting pipeline** — public intake with optional map-pin pickup,
  investigator review queue with timeline/location editing before publish,
  reporter-facing status tracking ("my reports")
- **Live ops map** — verified sightings (coarse public coords) + responder
  check-ins with trails (team-only)
- **Task board** — claim / help / done workflow, investigator+
- **Chat** — Main chat (all tiers) + Investigators channel (private to
  investigators + admin), announcements, photo attachments
- **Photo library** — upload, caption, team-only flag, assign as the single
  site photo used across card/banner/lightbox/share
- **Passkeys** — WebAuthn with zero dependencies (platform biometrics, QR
  phone sign-in, security keys); admin becomes passkey-only once enrolled
- **Account requests** — investigators request access, peers/admin approve;
  single-use enrollment codes as the alternative
- **Admin tooling** — audit log, case-file export (print/JSON), backup
  download, session revocation, recovery codes, map-center setting
- **Live nav badges** — unread chat, pending reviews, task activity, and
  access requests surfaced on the top nav per tier

## Access tiers

| Tier | Credential | What you can do |
|---|---|---|
| **Civilian** | none | Report intake only — a focused form, no map, no sightings, no chat, no team data. |
| **Family** | shared family passphrase + self-chosen tag | Verified sightings feed + map, main chat + announcements, check in to search, submit tagged reports, track own reports through review. Cannot see the review queue, task board, reporter contact info, live responder positions, pending-report counts, or location trails. |
| **Investigator** | personal account (enrollment code or approved request) + own passphrase | Everything family gets, plus: sighting review queue (verify/reject/escalate/accidental, with timeline/location editing before publish), reporter contact info, investigators-only chat, live responder positions + trails, task board, photo library, access approvals, enrollment codes. Passkeys optional per device. |
| **Admin** | passkey (required once registered); passphrase is break-glass bootstrap/recovery only | Everything plus: announcements, family passphrase set/rotate, account passphrase reset, session revocation (incl. revoke-all), audit log, case-file export, case-details editing (name/branding/hero copy without redeploy), on-demand backup download. |

- Passphrases and passkey public keys are stored only as hashes/keys in
  `data/site.db` — never in git or env files at runtime.
- Non-admin tiers pick a **tag** at unlock or use their account name. Every
  message, check-in, task claim, and review is stamped with it.
- Chat channels are tier-scoped and enforced server-side: `ops` — Main chat
  (all unlocked tiers), `investigators` (investigator+admin only — the
  family never receives these messages), `announce` (admin posts, all read).
- Sessions are HttpOnly `SameSite=Lax` cookies with idle + absolute expiry;
  Secure when the request arrives over HTTPS (e.g. Cloudflare Tunnel).
- Unlock and enrollment attempts are rate-limited per IP. State-changing
  requests are origin-checked.
- WebAuthn passkeys are implemented with zero dependencies (`lib/webauthn.js`).

## Setup

```bash
# 1. configure the case — edit dist/case.json, drop in photos (see NEW-CASE.md)

# 2. set passphrases (min 3 chars; prompts, or MPA_* env vars)
node bin/auth.mjs set-admin         # MPA_ADMIN_PASSPHRASE env also works
node bin/auth.mjs set-family        # MPA_FAMILY_PASSPHRASE env also works
node bin/auth.mjs status            # show which are configured

# 3. run
npm start                           # or: node server.js
```

Environment variables:

| Var | Purpose |
|---|---|
| `PORT` | listen port (default 38550) |
| `HOST` | bind address (default 127.0.0.1 — keep loopback behind a tunnel/proxy) |
| `MPA_DB_PATH` | SQLite path (default `data/site.db`) |
| `MPA_ADMIN_PASSPHRASE` / `MPA_FAMILY_PASSPHRASE` | non-interactive passphrase seeding for `bin/auth.mjs` (investigator access is per-account — see below) |

## CLI tools (`bin/`)

- `bin/auth.mjs set-admin|set-family|status` — passphrase management (`set-investigator` is a legacy no-op; investigators use individual accounts)
- `bin/auth.mjs mint-admin-session` — break-glass: prints a 12 h admin session
  token for manual cookie insertion (for lost-all-passkeys recovery)
- `bin/create-user.mjs` — legacy helper, prefer enrollment codes
