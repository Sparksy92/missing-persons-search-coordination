# Security Policy

## Reporting a vulnerability

Please report security issues privately — do **not** open a public issue.

- Open a [GitHub Security Advisory](https://github.com/Sparksy92/missing-persons-search-coordination/security/advisories/new)
  (private vulnerability reporting), or
- Contact the maintainer directly.

Include: affected version/commit, reproduction steps, and potential impact.
You can expect an acknowledgement within a few days.

## Scope & posture

This application coordinates sensitive real-world search activity, so the
security model is deliberately strict:

- **Zero runtime dependencies** — Node.js standard library only, so there is
  no dependency supply-chain surface.
- **Server-side tier enforcement** — every endpoint checks the session tier;
  hidden UI is never the protection.
- **Credential hygiene** — scrypt password hashing, HttpOnly + SameSite=Lax +
  Secure session cookies, WebAuthn/passkey support, single-use enrollment and
  recovery codes, rate limiting on all auth paths, Origin checks on mutations.
- **Data minimization** — reporter contact details and pending-report counts
  are never sent to lower tiers; public sighting coordinates are quantized.
- **Upload safety** — magic-byte verification, size limits, team-only media
  enforced at the file level.

### Known operational considerations

- Data at rest (SQLite DB, uploads) is **not encrypted by the application** —
  deploy on a disk-encrypted host for sensitive cases.
- The family tier uses a **shared passphrase** by design; treat it as a
  group credential.
- This project has been adversarially tested (injection, XSS, auth bypass,
  IDOR, traversal, rate limits) but has **not** undergone a formal
  penetration test. If your deployment will handle highly sensitive data,
  arrange one before relying on it.
