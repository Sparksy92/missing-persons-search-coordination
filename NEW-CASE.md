# New Case Runbook

Standing up a new missing-person case takes ~30 minutes. Everything
case-specific lives in `dist/case.json` + photo files + infra config —
**no code changes are required**.

## 1 · Case pack (5 min)

```bash
# clone or copy this repo to a working dir
git clone <this-repo> case-<slug>
cd case-<slug>
```

Edit `dist/case.json`:

```json
{
  "name": "Bring Jane Home",
  "brand": "BRING JANE HOME",
  "personName": "Jane",
  "location": "Kingston, Ontario",
  "slug": "jane",
  "photos": {
    "card": "jane.webp",
    "banner": "jane-thumb.webp",
    "lightbox": "jane-large.webp",
    "share": "jane.webp"
  }
}
```

| Field | Used for |
|---|---|
| `name` | page `<title>`, WebAuthn passkey prompts, case-file print header, startup log, backup prefix (via `slug`) |
| `brand` | topbar brand, footer, share-sheet title, print header |
| `personName` | "Have you seen ___?", photo alt text (empty → "them" / "the missing person") |
| `location` | case-file print header line |
| `slug` | backup filename prefix — keep it short, lowercase, unique |
| `photos.*` | filenames in `dist/` for the report card, banner thumbnail, lightbox, and share sheet |

Drop the missing person's photos into `dist/` under the names you chose
(webp/jpg/png all work — the `<img>` tags just reference the filename).
Delete `person.svg` if unused.

**Sanity check:** `node server.js` → open `http://127.0.0.1:38550` →
brand, title, "Have you seen ___?", photos, and footer should all show
the new case. `curl localhost:38550/api/public/state | jq .case` confirms
the config the app received.

## 2 · Server (10 min)

On the host (see `DEPLOY-HOME-SERVER.md` for the full reference):

```bash
mkdir -p ~/projects/<slug>/app
rsync -az --delete --exclude 'data/' --exclude 'node_modules/' \
  ./ <user>@<host>:projects/<slug>/app/
```

- systemd user unit `<slug>.service` — copy the template in
  DEPLOY-HOME-SERVER.md, set `PORT` (pick a free one, e.g. 38551+),
  `WorkingDirectory`, `MPA_DB_PATH`
- `systemctl --user enable --now <slug>.service`

## 3 · Domain + tunnel (5 min)

Cloudflare dashboard → tunnel → Public Hostname:
`<slug>.yourdomain.com` → `http://127.0.0.1:<port>`.

## 4 · Credentials (5 min)

```bash
ssh <user>@<host>
cd ~/projects/<slug>/app
node bin/auth.mjs set-admin      # prompts; MPA_ADMIN_PASSPHRASE env works too
node bin/auth.mjs set-family     # shared family passphrase
```

Then in the browser:

1. Sign in with the **admin passphrase** → ⚙ Settings → Enable admin
   passkey → Add passkey on this device (phone QR / security key / platform).
   After this, admin sign-in is **passkey-only** — the passphrase becomes
   break-glass (`bin/auth.mjs mint-admin-session` if ever needed).
2. Team → Security & passphrase controls → set a **custom family
   passphrase** the family will recognize.
3. Team → Access & accounts → **Generate enrollment code** per
   investigator — send each privately (single-use, 72 h expiry).

## 5 · Go-live checklist

- [ ] `case.json` reviewed — name, person name, location, photos all correct
- [ ] https://<slug>.domain loads with correct branding (hard-refresh)
- [ ] Admin passkey registered; passphrase sign-in now returns passkey-required
- [ ] Family passphrase set to a memorable per-case phrase
- [ ] At least one enrollment code generated and tested end-to-end
- [ ] Map center set if the default view is wrong (admin → map settings)
- [ ] Optional: post a welcome announcement; verify backup timer exists

## What carries over vs. what doesn't

- **Carries over:** the code — every feature, fix, and hardening measure.
- **Does NOT carry over:** the database. Each case starts empty — no
  sightings, accounts, chats, or sessions from any other case. Passphrases,
  passkeys, and enrollment codes are all per-deployment.
