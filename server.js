/**
 * Missing Persons Search Coordination — server.
 * Zero external runtime dependencies: Node http + node:sqlite + SSE.
 * Per-case branding comes from dist/case.json — see NEW-CASE.md.
 *
 * Access tiers (rank order):
 *   civilian     — anonymous; report intake only. Sees nothing operational.
 *   family       — shared family passphrase + self-chosen tag; verified map,
 *                  responder check-ins, ops + family chat, tasks.
 *   investigator — individual approved accounts only (personal
 *                  passphrase per person); everything family gets, plus
 *                  report review/gating, reporter contact,
 *                  investigator-only chat, direct sighting creation.
 *   admin        — separate admin passphrase (owner only); everything plus
 *                  announcements, task creation, passphrase rotation,
 *                  session revocation, audit log.
 *
 * Channels:
 *   public — anonymous + everyone: case status only. NEVER operational data.
 *   ops          — all unlocked tiers.
 *   investigators— investigator + admin only.
 *   family       — family + admin only.
 *   announce     — admin posts, all unlocked tiers read.
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, promises as fs, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  db, now, uuid, sha256, audit, randomToken,
  getPassphraseHash, setPassphraseHash,
  createSession, getSessionUser, deleteSession, listSessions, revokeSession, revokeAllSessionsForTier,
  touchSessionLastSeen,
  createSighting, listPublicSightings, listPendingSightings,
  reviewSighting, getSighting, listSightingsForReporter,
  upsertCheckin, stopCheckin, expireCheckins, getMyCheckin, listActiveCheckins,
  getCheckinTrail, countActiveCheckins,
  addMessage, listMessages,
  addTask, listTasks, updateTask, getTask,
  addTaskHelper, removeTaskHelper, clearTaskHelpers, listTaskHelpers,
  getSetting, setSetting,
  countVerifiedSightings, countPendingSightings, countOpenTasks,
  retentionSweep,
  addMedia, getMedia, attachMediaToMessage, listMediaForSighting, listMediaForMessage,
  createInvestigatorAccount, getInvestigatorAccount, getInvestigatorAccountByName,
  listInvestigatorAccounts, countApprovedInvestigators, decideInvestigatorAccount,
  deleteSessionsForAccount, deleteSessionsForAccountExcept, deleteSessionsForTierExcept,
  revokeAllSessionsExcept, updateAccountPassphrase, deleteTask,
  createEnrollmentCode, findEnrollmentCode, consumeEnrollmentCode, listEnrollmentCodes,
  addWebAuthnCredential, getWebAuthnCredentialByCredentialId,
  listWebAuthnCredentialsForAccount, touchWebAuthnCredential, deleteWebAuthnCredential,
  getAdminAccount, DATA_DIR, backupDatabase,
  addCasePhoto, getCasePhoto, listCasePhotos, deleteCasePhoto,
  currentCasePhotoForSlot, assignCasePhotoSlot, listCasePhotoSlots,
  createRecoveryCode, findRecoveryCode, consumeRecoveryCode, listRecoveryCodes, deleteRecoveryCodes,
  ensureBoardLanes, listBoardLanes, listBoardItems, upsertBoardItem, deleteBoardItem,
  createBoardLane, renameBoardLane, deleteBoardLane, reorderBoardLanes, listAllSightingsOps,
  setSightingBoardHidden, setSightingMatch, setSightingOccurredAt, setSightingFollowUp, deleteEnrollmentCode, listSearchZones, createSearchZone, deleteSearchZone, sightingSubmitIps, setSightingPublishBlocked
} from './lib/db.js';
import {
  registrationOptions, authenticationOptions, verifyRegistration, verifyAuthentication,
  expectedRpId, newChallenge, consumeChallenge
} from './lib/webauthn.js';
import {
  hashPassword, verifyPassword, sessionTokenFrom, sessionCookie, clearCookie,
  isSecureRequest, originAllowed, RateLimiter, clientIp
} from './lib/auth.js';
import { SSEHub } from './lib/sse.js';
import { calculateDistanceMeters, calculateBearing } from './lib/geo.js';

const root = resolve(fileURLToPath(new URL('./dist/', import.meta.url)));

// Case configuration — dist/case.json is the single source of truth for
// per-deployment branding (case name, missing person's name, location,
// photo files). Deploying a new case = edit case.json + drop in photos.
// No code changes required.
const CASE = (() => {
  const d = {
    name: 'Missing Person Search', brand: 'BRING THEM HOME',
    personName: '', location: '', slug: 'case',
    photos: { card: 'person.svg', banner: 'person.svg', lightbox: 'person.svg', share: 'person.svg' }
  };
  try {
    const c = JSON.parse(readFileSync(join(root, 'case.json'), 'utf8'));
    return { ...d, ...c, photos: { ...d.photos, ...(c.photos || {}) } };
  } catch { return d; }
})();
// Case identity/content — defaults come from dist/case.json, overridable at
// runtime by the admin via Settings → Case details (JSON in site settings).
const CASE_DETAILS_DEFAULTS = {
  name: CASE.name, brand: CASE.brand, personName: CASE.personName || '',
  location: CASE.location || '', slug: CASE.slug || 'case',
  heroLede: 'A focused operations workspace for investigators, verified updates, and calm decisions when every minute matters.',
  reportLede: 'This page is for reporting sightings only. Everything you submit is reviewed by the search team before it is used. Verified information is shared privately with investigators — it is never posted publicly.',
  footerNote: 'Private-first by design'
};
function caseDetails() {
  let over = {};
  try { over = JSON.parse(getSetting('case_details') || '{}') || {}; } catch { /* ignore */ }
  const out = { ...CASE_DETAILS_DEFAULTS, ...over };
  for (const k of Object.keys(out)) if (typeof out[k] !== 'string') out[k] = CASE_DETAILS_DEFAULTS[k];
  return out;
}
const CASE_PERSON = () => caseDetails().personName || 'the missing person';
// index.html ships with {{TOKENS}} filled from case.json at serve time —
// keeps the public page case-agnostic with zero client-side flash.
function renderIndex(html) {
  const photos = resolveCasePhotos();
  const cd = caseDetails();
  const person = cd.personName || 'the missing person';
  const map = {
    '{{CASE_NAME}}': escHtml(cd.name), '{{CASE_BRAND}}': escHtml(cd.brand),
    '{{PERSON_NAME}}': escHtml(person), '{{PERSON_ALT}}': escHtml(person),
    '{{HAVE_YOU_SEEN}}': escHtml(`Have you seen ${cd.personName || 'them'}?`),
    '{{HERO_LEDE}}': escHtml(cd.heroLede), '{{REPORT_LEDE}}': escHtml(cd.reportLede),
    '{{FOOTER_NOTE}}': escHtml(cd.footerNote),
    '{{PHOTO_CARD}}': escHtml(photos.card), '{{PHOTO_BANNER}}': escHtml(photos.banner),
    '{{PHOTO_LIGHTBOX}}': escHtml(photos.lightbox)
  };
  return html.replace(/\{\{[A-Z_]+\}\}/g, (t) => map[t] ?? t);
}
const UPLOAD_DIR = resolve(join(root, '..', 'data', 'uploads'));
mkdirSync(UPLOAD_DIR, { recursive: true });
const CASE_PHOTO_DIR = resolve(join(root, '..', 'data', 'case-photos'));
mkdirSync(CASE_PHOTO_DIR, { recursive: true });
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 38550);

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' data: https://tile.openstreetmap.org; " +
  "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'self'";

const baseHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CSP
};

const hub = new SSEHub();
const limiter = new RateLimiter();

// Periodic sweeps: expire stale check-ins, purge dead sessions
// (session delete cascades to checkins, stopping location sharing).
setInterval(() => {
  const expired = expireCheckins();
  for (const row of expired) {
    hub.broadcast('ops-investigators', 'checkin.off', { sessionKey: row.session_id, tag: row.tag });
  }
  if (expired.length) broadcastPublicChanged();
  const purged = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now() - 3600_000).changes;
  if (purged) broadcastOpsChanged();
  retentionSweep();
}, 30000).unref();

function broadcastPublicChanged() {
  hub.broadcast('public', 'changed', { ts: now() });
  hub.broadcast('ops', 'public.changed', { ts: now() });
}

function broadcastOpsChanged() {
  hub.broadcast('ops', 'changed', { ts: now() });
}

// ---------- HTTP helpers ----------

function sendJSON(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...baseHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJSON(res, status, { error: message });
}

function readBody(req, limit = 32 * 1024) {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      // after rejection keep draining (and discarding) so the socket
      // survives for the 413 response and the next keep-alive request
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(new Error('payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getSession(req) {
  const token = sessionTokenFrom(req);
  if (!token) return null;
  return getSessionUser(token);
}

function requireSession(req, res) {
  const sess = getSession(req);
  if (!sess) {
    sendError(res, 401, 'unlock required');
    return null;
  }
  return sess;
}

// Tier rank: family < investigator < admin. Used for capability checks.
const RANK = { family: 1, investigator: 2, admin: 3 };
const isInvestigator = (tier) => (RANK[tier] || 0) >= RANK.investigator;

// Chat channel -> tiers allowed to read/post. 'announce' is admin-post only
// but readable by every unlocked tier.
const CHANNEL_TIERS = {
  ops: ['family', 'investigator', 'admin'],
  investigators: ['investigator', 'admin'],
  announce: ['family', 'investigator', 'admin']
};
const canSeeChannel = (tier, channel) => (CHANNEL_TIERS[channel] || []).includes(tier);
// SSE channel each chat channel broadcasts on — keeps restricted channels
// off the wire for tiers that can't see them.
const SSE_FOR_CHANNEL = { ops: 'ops', investigators: 'ops-investigators', announce: 'ops' };
const sseChannelsFor = (tier) => {
  const chans = ['ops'];
  if (tier === 'investigator' || tier === 'admin') chans.push('ops-investigators');
  if (tier === 'admin') chans.push('ops-admin');
  return chans;
};

// Admin-only activity notifications pushed over the 'ops-admin' SSE channel.
// Payloads are deliberately minimal — enough for a lock-screen alert,
// never sensitive detail.
function notifyAdmin(type, data = {}) {
  hub.broadcast('ops-admin', 'notify', { type, ts: now(), ...data });
}

// Investigator-facing alerts (e.g. new access requests) — reaches
// investigator + admin sessions via the ops-investigators channel.
function notifyInvestigators(type, data = {}) {
  hub.broadcast('ops-investigators', 'notify', { type, ts: now(), ...data });
}

function str(v, max) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > max) return null;
  return t;
}

function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function auditReq(req, sess, action, entity, entityId, meta) {
  audit({ tag: sess?.tag, tier: sess?.tier, ip: clientIp(req) },
    action, entity, entityId, meta);
  const n = notifyLabelFor(action);
  if (n) {
    notifyAdmin('activity', {
      label: n,
      tag: sess?.tag || null,
      tier: sess?.tier || null,
      ip: action === 'auth.unlock.fail' ? clientIp(req) : undefined
    });
  }
}

// Which audited actions are worth a browser alert, and their wording.
function notifyLabelFor(action) {
  if (action === 'auth.unlock') return 'signed in';
  if (action === 'auth.unlock.fail') return 'failed passphrase attempt';
  if (action === 'sighting.submit' || action === 'sighting.create') return 'filed a sighting report';
  if (action.startsWith('sighting.')) return `updated a sighting (${action.split('.')[1]})`;
  if (action === 'checkin.stop') return 'stopped sharing location';
  if (action === 'session.revoke') return 'revoked a session';
  if (action.startsWith('auth.rotate-')) return 'rotated a passphrase';
  if (action === 'settings.map_center') return 'moved the search center';
  if (action === 'task.create') return 'created a task';
  if (action === 'auth.account-login' || action === 'auth.account-login.fail') return 'investigator account activity';
  if (action === 'investigator.request') return 'requested investigator access';
  if (action === 'investigator.enroll') return 'enrolled as investigator';
  if (action === 'investigator.enroll.fail') return 'failed investigator enrollment';
  if (action === 'investigator.approve') return 'approved an investigator account';
  if (action === 'investigator.reject') return 'rejected an investigator account';
  if (action === 'investigator.disable') return 'disabled an investigator account';
  if (action === 'investigator.passphrase-reset') return 'reset an account passphrase';
  if (action === 'account.passphrase-change') return 'changed their passphrase';
  if (action === 'session.revoke-all') return 'revoked all sessions';
  if (action === 'task.delete') return 'deleted a task';
  if (action === 'casephoto.upload') return 'added a photo to the library';
  if (action === 'casephoto.assign') return 'assigned a photo to a display slot';
  if (action === 'casephoto.delete') return 'deleted a library photo';
  if (action === 'casephoto.audience') return 'changed photo visibility';
  if (action === 'recovery.codes') return 'managed recovery codes';
  if (action === 'auth.recovery') return 'signed in with a recovery code';
  if (action === 'auth.recovery.fail') return 'failed recovery-code sign-in';
  return null;
}

function rateLimit(req, res, key, limit, windowMs, message = 'rate limited') {
  if (!limiter.allow(key, limit, windowMs)) {
    sendError(res, 429, message);
    return false;
  }
  return true;
}

// ---------- public state ----------

function mapCenter() {
  try { return JSON.parse(getSetting('map_center') || 'null'); } catch { return null; }
}

function publicState() {
  // Civilian tier sees NOTHING operational. This endpoint only confirms
  // the case is open; the civilian UI is a report-intake page.
  return {
    now: now(), caseStatus: 'active',
    // public case branding — name/photos are public info by definition
    case: (() => { const cd = caseDetails(); return { name: cd.name, brand: cd.brand, personName: cd.personName || CASE_PERSON(), location: cd.location, photos: resolveCasePhotos() }; })(),
    caseDetails: caseDetails(),
    casePhotos: resolveCasePhotos()
  };
}

function msgOut(m) {
  return {
    id: m.id, channel: m.channel, tag: m.tag, tier: m.tier, body: m.body,
    createdAt: m.created_at, media: listMediaForMessage(m.id)
  };
}

function pendingForTier(tier) {
  // the review queue is investigator+ only — family never receives
  // unverified report details, even stripped ones
  if (!isInvestigator(tier)) return [];
  // investigators and admin both see reporter contact — following up on
  // reports is their job
  const ips = sightingSubmitIps();
  return listPendingSightings().map((r) => ({ ...r, submit_ip: r.submit_ip || ips[r.id] || null, media: listMediaForSighting(r.id) }));
}

function opsState(sess) {
  const isAdmin = sess.tier === 'admin';
  const canSeeLocations = isInvestigator(sess.tier);
  const sights = canSeeLocations ? listPublicSightings().filter((s) => s.lat != null && s.lng != null) : [];
  // exact responder positions are investigator+admin only — family sees
  // verified sightings and aggregates but never live locations
  const responders = canSeeLocations ? listActiveCheckins().map((c) => {
    const out = {
      checkinId: c.id, sessionKey: c.session_id, tag: c.tag, tier: c.tier, scope: c.scope,
      lat: c.lat, lng: c.lng, accuracy: c.accuracy, heading: c.heading, speed: c.speed,
      updatedAt: c.updated_at, expiresAt: c.expires_at
    };
    if (sights.length) {
      let best = null;
      for (const s of sights) {
        const d = calculateDistanceMeters(c.lat, c.lng, s.lat, s.lng);
        if (!best || d < best.distanceM) {
          const b = calculateBearing(c.lat, c.lng, s.lat, s.lng);
          best = { distanceM: Math.round(d), cardinal: b.cardinal, sightingId: s.id };
        }
      }
      out.nearestSighting = best;
    }
    return out;
  }) : [];

  return {
    now: now(),
    me: { sessionKey: sess.id, tag: sess.tag, tier: sess.tier },
    mapCenter: mapCenter(),
    responders,
    myCheckin: (() => {
      const c = getMyCheckin(sess.id);
      return c ? { id: c.id, sessionKey: c.session_id, tag: c.tag, scope: c.scope, lat: c.lat, lng: c.lng, updatedAt: c.updated_at, expiresAt: c.expires_at } : null;
    })(),
    messages: {
      ops: listMessages('ops', 60).map(msgOut),
      ...(canSeeChannel(sess.tier, 'investigators') ? { investigators: listMessages('investigators', 60).map(msgOut) } : {}),
      announce: listMessages('announce', 30).map(msgOut)
    },
    tasks: isInvestigator(sess.tier) ? listTasks().map((t) => publicTask(t, sess)) : [],
    // verified coarse sightings only — same feed the team map shows
    sightings: listPublicSightings(),
    pendingSightings: pendingForTier(sess.tier),
    // the session tag's own submitted reports — lets a family member or
    // volunteer see whether their report is still awaiting review
    mySightings: listSightingsForReporter(sess.tag),
    // investigation board — investigator+ gets lanes, placements, and the
    // full sighting records (detail/contact/reporter); family gets nothing
    // here and renders a read-only verified timeline from `sightings`.
    board: isInvestigator(sess.tier) ? (() => {
      ensureBoardLanes();
      const submitIps = sightingSubmitIps();
      return {
        lanes: listBoardLanes().map((l) => ({ id: l.id, name: l.name, sort: l.sort })),
        items: listBoardItems().map((i) => ({
          sightingId: i.sighting_id, laneId: i.lane_id,
          eventAt: i.event_at, sort: i.sort
        })),
        zones: listSearchZones().map((z) => ({
          id: z.id, name: z.name, lat: z.lat, lng: z.lng,
          radiusM: z.radius_m, color: z.color, note: z.note,
          createdBy: z.created_by_tag, createdAt: z.created_at
        })),
        sightings: listAllSightingsOps().map((s) => ({
          id: s.id, created_at: s.created_at, source: s.source, status: s.status,
          public_title: s.public_title, public_note: s.public_note,
          detail: s.detail, when_text: s.when_text, area_text: s.area_text,
          direction: s.direction, contact: s.contact, reporter_tag: s.reporter_tag,
          confidence: s.confidence, observed_via: s.observed_via,
          lat: s.lat, lng: s.lng, radius_m: s.radius_m, zone: s.zone,
          reviewed_at: s.reviewed_at, accidental: s.accidental,
          hidden: !!s.board_hidden, match_state: s.match_state || 'unknown',
          occurred_at: s.occurred_at, follow_up: !!s.follow_up,
          submitter_hash: s.submitter_hash || null,
          submit_ip: s.submit_ip || submitIps[s.id] || null,
          submitter_ua: s.submitter_ua || null,
          submitter_lang: s.submitter_lang || null,
          submitter_country: s.submitter_country || null,
          submitter_referer: s.submitter_referer || null,
          publish_blocked: !!s.publish_blocked,
          media: listMediaForSighting(s.id).filter((m) => (m.mime || '').startsWith('image/')).slice(0, 4)
            .map((m) => ({ id: m.id, mime: m.mime }))
        }))
      };
    })() : null,
    sessions: isAdmin ? listSessions().map((s) => ({
      id: s.id, tier: s.tier, tag: s.tag, createdAt: s.created_at,
      expiresAt: s.expires_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent
    })) : [],
    sessions: isAdmin ? listSessions().map((s) => ({
      id: s.id, tier: s.tier, tag: s.tag, createdAt: s.created_at,
      expiresAt: s.expires_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent
    })) : [],
    // investigator account management — visible to investigator+admin only;
    // passphrase hashes are never selected by listInvestigatorAccounts
    investigatorAccounts: isInvestigator(sess.tier)
      ? (sess.tier === 'admin' ? listInvestigatorAccounts() : listInvestigatorAccounts().filter((a) => a.tier !== 'admin'))
      : [],
    // the session's own passkeys — public metadata only, never key material
    myPasskeys: (() => {
      const aid = sess.account_id || (sess.tier === 'admin' ? getAdminAccount()?.id : null);
      return aid ? listWebAuthnCredentialsForAccount(aid) : [];
    })(),
    // case photo manager — display slots + investigators-only gallery
    casePhotos: isInvestigator(sess.tier)
      ? listCasePhotos().map((p) => ({
          id: p.id, caption: p.caption, mime: p.mime, audience: p.audience,
          url: `/api/case-photo/${p.id}`, createdAt: p.created_at,
          uploadedBy: p.uploaded_by_tag, uploadedByTier: p.uploaded_by_tier
        }))
      : [],
    casePhotoSlots: isInvestigator(sess.tier) ? listCasePhotoSlots() : {},
    recoveryCodes: isAdmin ? listRecoveryCodes() : [],
    hasAdminAccount: isAdmin ? !!getAdminAccount() : false,
    // the session's own account (investigator or admin) — null for family;
    // exposes name/tier only, never credential material
    myAccount: (() => {
      const aid = sess.account_id || (sess.tier === 'admin' ? getAdminAccount()?.id : null);
      const a = aid ? getInvestigatorAccount(aid) : null;
      return a ? { id: a.id, name: a.name, tier: a.tier } : null;
    })(),
    enrollmentCodes: isAdmin ? listEnrollmentCodes().map((c) => ({
      id: c.id, createdByTag: c.created_by_tag, createdAt: c.created_at,
      expiresAt: c.expires_at, usedBy: c.used_by, usedAt: c.used_at
    })) : [],
    counts: {
      verifiedSightings: countVerifiedSightings(),
      // pending-report count is ops tempo — investigators only
      pendingSightings: isInvestigator(sess.tier) ? countPendingSightings() : null,
      activeTeams: countActiveCheckins(),
      openTasks: isInvestigator(sess.tier) ? countOpenTasks() : null
    }
  };
}

// ---------- auth ----------

async function handleUnlock(req, res) {
  const ip = clientIp(req);
  // strict limit: passphrases are the only barrier for team tier
  if (!rateLimit(req, res, `unlock:${ip}`, 5, 10 * 60_000, 'too many attempts — try again later')) return;
  const body = await readBody(req);
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
  const tag = str(body.tag, 40);
  if (!passphrase || passphrase.length > 256) return sendError(res, 400, 'passphrase required');

  const adminHash = getPassphraseHash('admin');
  const famHash = getPassphraseHash('family');
  if (!adminHash && !famHash) return sendError(res, 503, 'access is not configured yet');

  let tier = null;
  let sessionAccountId = null;
  const needsTag = () => {
    if (!tag || !/^[\w .\-]{2,40}$/u.test(tag)) {
      sendError(res, 400, 'a call sign / tag (2-40 chars) is required');
      return false;
    }
    return true;
  };
  // highest-privilege passphrase wins if several happen to match
  if (adminHash && verifyPassword(passphrase, adminHash.salt, adminHash.hash)) {
    // once the admin has a registered passkey, the passphrase alone is no
    // longer sufficient — admin sign-in becomes passkey-only. The passphrase
    // remains as bootstrap (no passkeys yet) and recovery via server CLI.
    const adminAcct = getAdminAccount();
    const adminHasPasskeys = adminAcct
      && listWebAuthnCredentialsForAccount(adminAcct.id).length > 0;
    if (adminHasPasskeys) {
      auditReq(req, null, 'auth.unlock.admin-passkey-required', 'auth', null, {});
      return sendError(res, 403, 'admin access requires a registered passkey — use "Sign in with passkey"');
    }
    tier = 'admin';
    sessionAccountId = adminAcct?.id || null;
  } else if (famHash && verifyPassword(passphrase.toLowerCase(), famHash.salt, famHash.hash)) {
    // family passphrase is case-insensitive — stored hash is of the
    // lowercased value (bin/auth.mjs and rotation both normalize)
    if (!needsTag()) return;
    tier = 'family';
  } else {
    auditReq(req, null, 'auth.unlock.fail', 'auth', null, {});
    return sendError(res, 401, 'invalid passphrase');
  }

  const sessionTag = tier === 'admin' ? 'admin' : tag;
  const token = createSession({ tier, tag: sessionTag, accountId: sessionAccountId, idleMs: IDLE_STD, ip, userAgent: req.headers['user-agent'] });
  auditReq(req, { tag: sessionTag, tier, ip }, 'auth.unlock', 'auth', tier, {});
  const secure = isSecureRequest(req);
  sendJSON(res, 200, { ok: true, tier, tag: sessionTag },
    { 'Set-Cookie': sessionCookie(token, { secure }) });
}

// ---------- investigator accounts ----------
// Individual credentials replace the retired shared investigator
// passphrase. Flow: admin issues a one-time enrollment code → first
// redeemer becomes the approved founder → additional investigators
// either redeem admin codes or submit access requests that any
// approved investigator (or admin) must approve.

const ACCOUNT_NAME_RE = /^[\w .\-]{2,40}$/u;
const SESSION_TTL = 12 * 3600 * 1000;
const REMEMBER_TTL = 30 * 24 * 3600 * 1000;
// idle timeouts: an untouched session dies fast (hijack mitigation);
// the SSE stream keeps last_seen fresh while a dashboard is open
const IDLE_STD = 2 * 3600 * 1000;
const IDLE_REMEMBER = 24 * 3600 * 1000;

function accountSessionCookie(req, token, ttlMs) {
  return sessionCookie(token, { secure: isSecureRequest(req), maxAgeSec: Math.floor(ttlMs / 1000) });
}

async function handleAccountLogin(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `acctlogin:${ip}`, 8, 10 * 60_000, 'too many attempts — try again later')) return;
  const body = await readBody(req);
  const name = str(body.name, 40);
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
  const remember = body.remember === true;
  if (!name || !passphrase || passphrase.length > 256) return sendError(res, 400, 'name and passphrase required');

  const acct = getInvestigatorAccountByName(name);
  // always run scrypt — even for unknown names — so response timing
  // doesn't reveal whether an account exists
  const DUMMY_SALT = '00'.repeat(16);
  const DUMMY_HASH = '00'.repeat(64);
  const parts = acct?.passphrase_hash?.split('$') || [DUMMY_SALT, DUMMY_HASH];
  const passwordOk = verifyPassword(passphrase, parts[0], parts[1]);
  const ok = !!acct && passwordOk;
  if (!ok) {
    auditReq(req, null, 'auth.account-login.fail', 'investigator', null, { attempted: name });
    return sendError(res, 401, 'invalid credentials');
  }
  if (acct.status !== 'approved') {
    return sendError(res, 403, acct.status === 'pending' ? 'account awaiting approval' : 'account disabled');
  }
  const loginTier = acct.tier === 'admin' ? 'admin' : 'investigator';
  const loginTag = loginTier === 'admin' ? 'admin' : acct.name;
  const ttlMs = remember ? REMEMBER_TTL : SESSION_TTL;
  const token = createSession({ tier: loginTier, tag: loginTag, accountId: acct.id, idleMs: remember ? IDLE_REMEMBER : IDLE_STD, ip, userAgent: req.headers['user-agent'], ttlMs });
  auditReq(req, { tag: loginTag, tier: loginTier, ip }, 'auth.account-login', loginTier, acct.id, { remember });
  sendJSON(res, 200, { ok: true, tier: loginTier, tag: loginTag },
    { 'Set-Cookie': accountSessionCookie(req, token, ttlMs) });
}

async function handleInvestigatorEnroll(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `enroll:${ip}`, 10, 3600_000, 'too many attempts — try again later')) return;
  const body = await readBody(req);
  const code = str(body.code, 64);
  const name = str(body.name, 40);
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
  if (!code || !name || !passphrase) return sendError(res, 400, 'code, name and passphrase required');
  if (!ACCOUNT_NAME_RE.test(name)) return sendError(res, 400, 'name must be 2-40 characters (letters, numbers, spaces, . _ -)');
  if (passphrase.length < 8 || passphrase.length > 256) return sendError(res, 400, 'passphrase must be 8-256 characters');

  // validate the code BEFORE checking name availability — otherwise the
  // 409-vs-403 difference lets anyone enumerate registered investigator
  // names without a valid code
  const codeRow = findEnrollmentCode(sha256(code.trim().toUpperCase()));
  if (!codeRow) {
    auditReq(req, null, 'investigator.enroll.fail', 'investigator', null, {});
    return sendError(res, 403, 'invalid or expired enrollment code');
  }
  if (getInvestigatorAccountByName(name)) return sendError(res, 409, 'that name is already registered');

  const { salt, hash } = hashPassword(passphrase);
  const founder = countApprovedInvestigators() === 0 ? 1 : 0;
  const acctId = uuid();
  // claim the code atomically before creating the account — a code can
  // only ever be consumed once, even under a redemption race
  if (!consumeEnrollmentCode(codeRow.id, acctId)) {
    return sendError(res, 403, 'invalid or expired enrollment code');
  }
  try {
    createInvestigatorAccount({
      id: acctId, name, passphraseHash: `${salt}$${hash}`,
      status: 'approved', isFounder: founder
    });
  } catch {
    // UNIQUE(name) race — someone enrolled the same name between check and insert
    return sendError(res, 409, 'that name is already registered');
  }
  auditReq(req, { tag: name, tier: 'investigator', ip }, 'investigator.enroll', 'investigator', acctId, { founder: !!founder });
  hub.broadcast('ops-investigators', 'users.changed', { ts: now() });

  const ttlMs = SESSION_TTL;
  const token = createSession({ tier: 'investigator', tag: name, accountId: acctId, idleMs: IDLE_STD, ip, userAgent: req.headers['user-agent'], ttlMs });
  sendJSON(res, 200, { ok: true, tier: 'investigator', tag: name, founder: !!founder },
    { 'Set-Cookie': accountSessionCookie(req, token, ttlMs) });
}

async function handleInvestigatorRequest(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `invreq:${ip}`, 20, 3600_000, 'too many requests — try again later')) return;
  const body = await readBody(req);
  const name = str(body.name, 40);
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
  const note = str(body.note, 200) || '';
  if (!name || !passphrase) return sendError(res, 400, 'name and passphrase required');
  if (!ACCOUNT_NAME_RE.test(name)) return sendError(res, 400, 'name must be 2-40 characters (letters, numbers, spaces, . _ -)');
  if (passphrase.length < 8 || passphrase.length > 256) return sendError(res, 400, 'passphrase must be 8-256 characters');
  // identical response whether the name is free or taken — a 409 here
  // would let anyone enumerate registered investigator names
  if (getInvestigatorAccountByName(name)) {
    auditReq(req, { tag: name, tier: 'investigator', ip }, 'investigator.request.duplicate', 'investigator', null, {});
    return sendJSON(res, 200, { ok: true, status: 'pending', message: 'If this name is available, your request is pending review.' });
  }

  const { salt, hash } = hashPassword(passphrase);
  const acctId = uuid();
  createInvestigatorAccount({
    id: acctId, name, passphraseHash: `${salt}$${hash}`,
    status: 'pending', note
  });
  auditReq(req, { tag: name, tier: 'investigator', ip }, 'investigator.request', 'investigator', acctId, {});
  hub.broadcast('ops-investigators', 'users.changed', { ts: now() });
  notifyInvestigators('access-request', { name });
  sendJSON(res, 200, { ok: true, status: 'pending', message: 'Request received — an investigator will review it. You can sign in once approved.' });
}

async function handleInvestigatorAccounts(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `invaccts:${sess.id}`, 120, 60_000)) return;
  // the admin-tier account is admin-only visibility
  const accounts = sess.tier === 'admin'
    ? listInvestigatorAccounts()
    : listInvestigatorAccounts().filter((a) => a.tier !== 'admin');
  sendJSON(res, 200, { accounts });
}

async function handleInvestigatorDecision(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `invdec:${sess.id}`, 60, 60_000)) return;
  const body = await readBody(req);
  const accountId = str(body.accountId, 64);
  const decision = str(body.decision, 16);
  const acct = accountId ? getInvestigatorAccount(accountId) : null;
  if (!acct) return sendError(res, 404, 'account not found');

  const isAdmin = sess.tier === 'admin';
  if ((decision === 'approve' || decision === 'reject') && acct.status !== 'pending') {
    return sendError(res, 409, 'account is not pending');
  }
  if (decision === 'disable' || decision === 'enable') {
    if (!isAdmin) return sendError(res, 403, 'admin only');
    if (acct.status === 'pending') return sendError(res, 409, 'cannot disable a pending account — reject it instead');
  }

  let next = null;
  if (decision === 'approve') next = 'approved';
  else if (decision === 'reject') next = 'rejected';
  else if (decision === 'disable') next = 'disabled';
  else if (decision === 'enable') next = 'approved';
  else return sendError(res, 400, 'unknown decision');

  decideInvestigatorAccount(acct.id, { status: next, decidedByTag: sess.tag, decidedByTier: sess.tier });
  let revoked = 0;
  if (next === 'rejected' || next === 'disabled') revoked = deleteSessionsForAccount(acct.id);
  auditReq(req, sess, `investigator.${decision}`, 'investigator', acct.id, { account: acct.name, revokedSessions: revoked });
  hub.broadcast('ops-investigators', 'users.changed', { ts: now() });
  sendJSON(res, 200, { ok: true, status: next, revokedSessions: revoked });
}

async function handleEnrollmentCodeCreate(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const body = await readBody(req);
  if (body.action === 'delete') {
    const id = str(body.id, 64);
    if (!id || !deleteEnrollmentCode(id)) return sendError(res, 404, 'unknown code');
    auditReq(req, sess, 'investigator.enrollment-code.delete', 'investigator', id, {});
    hub.broadcast('ops-investigators', 'users.changed', { ts: now() });
    return sendJSON(res, 200, { ok: true });
  }
  const raw = randomBytes(8).toString('hex').toUpperCase();
  const code = `INV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  const expiresAt = now() + 72 * 3600 * 1000;
  createEnrollmentCode({ id: uuid(), codeHash: sha256(code), createdByTag: sess.tag, expiresAt });
  auditReq(req, sess, 'investigator.enrollment-code', 'investigator', 'code', {});
  sendJSON(res, 200, { ok: true, code, expiresAt });
}

// ---------- passkeys (WebAuthn) ----------
// Registration requires an active investigator account session —
// passkeys augment account login, they don't replace the account.
// Login is discoverable-credential (username-less): the device shows
// its passkeys for this site and the credential ID resolves the account.

function sessionAccount(req, res, sess) {
  // admin sessions bind to the single admin-tier account (created on
  // demand); investigator sessions bind to their own account_id
  if (sess.tier === 'admin') {
    const acct = getAdminAccount();
    if (!acct) {
      sendError(res, 403, 'set up your admin passkey account first');
      return null;
    }
    return acct;
  }
  if (!isInvestigator(sess.tier) || !sess.account_id) {
    sendError(res, 403, 'sign in with your investigator account first');
    return null;
  }
  const acct = getInvestigatorAccount(sess.account_id);
  if (!acct || acct.status !== 'approved') {
    sendError(res, 403, 'account not active');
    return null;
  }
  return acct;
}

async function handleWebAuthnRegisterOptions(req, res, sess) {
  const acct = sessionAccount(req, res, sess);
  if (!acct) return;
  const challenge = newChallenge();
  const excludeCreds = listWebAuthnCredentialsForAccount(acct.id)
    .map((c) => ({ id: c.credential_id, transports: c.transports }));
  const options = registrationOptions({
    rpId: expectedRpId(req), rpName: caseDetails().name,
    userName: acct.name, userDisplayName: acct.name,
    excludeCreds, challenge
  });
  sendJSON(res, 200, { options, challenge });
}

async function handleWebAuthnRegisterVerify(req, res, sess) {
  const acct = sessionAccount(req, res, sess);
  if (!acct) return;
  const body = await readBody(req);
  const challenge = consumeChallenge(str(body.challenge, 128));
  if (!challenge) return sendError(res, 400, 'challenge expired — try again');
  const attestationObject = str(body.attestationObject, 16384);
  const clientDataJSON = str(body.clientDataJSON, 8192);
  if (!attestationObject || !clientDataJSON) return sendError(res, 400, 'missing attestation data');
  try {
    const out = verifyRegistration({
      attestationObject, clientDataJSON, challenge,
      expectedHost: expectedRpId(req),
      rpId: expectedRpId(req)
    });
    const existing = getWebAuthnCredentialByCredentialId(out.credentialId);
    if (existing) {
      if (existing.account_id === acct.id) return sendJSON(res, 200, { ok: true, alreadyRegistered: true });
      return sendError(res, 409, 'credential already registered to another account');
    }
    const transports = Array.isArray(body.transports) ? body.transports.filter((t) => typeof t === 'string').slice(0, 8).join(',') : '';
    addWebAuthnCredential({
      id: uuid(), accountId: acct.id, credentialId: out.credentialId,
      publicKeyJwk: out.publicKeyJwk, alg: out.alg,
      signCount: out.signCount, transports
    });
    auditReq(req, sess, 'auth.passkey.register', 'investigator', acct.id, {});
    sendJSON(res, 200, { ok: true });
  } catch (err) {
    auditReq(req, sess, 'auth.passkey.register.fail', 'investigator', acct.id, { reason: String(err?.message || err).slice(0, 200) });
    return sendError(res, 400, err.message || 'registration failed');
  }
}

// Remove one of the session account's own passkeys. Never removes the
// last credential silently-dangerous? No — removing your only passkey is
// allowed; the account passphrase remains as fallback.
async function handleWebAuthnDelete(req, res, sess) {
  const acct = sessionAccount(req, res, sess);
  if (!acct) return;
  const body = await readBody(req);
  const credId = str(body.credentialDbId, 64);
  if (!credId) return sendError(res, 400, 'missing credential id');
  const removed = deleteWebAuthnCredential(credId, acct.id);
  if (!removed) return sendError(res, 404, 'passkey not found');
  auditReq(req, sess, 'auth.passkey.delete', 'investigator', acct.id, {});
  sendJSON(res, 200, { ok: true });
}

// One-time admin bootstrap: creates the admin-tier account row that
// passkey credentials bind to. The account's passphrase is random and
// unused — admin keeps the GuardianAngel passphrase for password login.
async function handleAdminPasskeySetup(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (getAdminAccount()) return sendJSON(res, 200, { ok: true, alreadyExists: true });
  const { salt, hash } = hashPassword(randomBytes(32).toString('hex'));
  const acct = createInvestigatorAccount({
    id: uuid(), name: 'admin', tier: 'admin',
    passphraseHash: `${salt}$${hash}`, status: 'approved', isFounder: 1
  });
  auditReq(req, sess, 'admin.passkey-account', 'investigator', acct.id, {});
  sendJSON(res, 200, { ok: true });
}

async function handleWebAuthnLoginOptions(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `wklogin:${ip}`, 20, 10 * 60_000, 'too many attempts — try again later')) return;
  const challenge = newChallenge();
  sendJSON(res, 200, { options: authenticationOptions({ rpId: expectedRpId(req), rpName: caseDetails().name, challenge }), challenge });
}

async function handleWebAuthnLoginVerify(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `wklogin:${ip}`, 20, 10 * 60_000, 'too many attempts — try again later')) return;
  const body = await readBody(req);
  const challenge = consumeChallenge(str(body.challenge, 128));
  if (!challenge) return sendError(res, 400, 'challenge expired — try again');
  const credentialId = str(body.credentialId, 512);
  const cred = credentialId ? getWebAuthnCredentialByCredentialId(credentialId) : null;
  if (!cred) {
    auditReq(req, null, 'auth.passkey-login.fail', 'investigator', null, {});
    return sendError(res, 401, 'unknown passkey');
  }
  const acct = getInvestigatorAccount(cred.account_id);
  if (!acct || acct.status !== 'approved') return sendError(res, 403, 'account disabled');
  const loginTier = acct.tier === 'admin' ? 'admin' : 'investigator';
  const loginTag = loginTier === 'admin' ? 'admin' : acct.name;

  const authenticatorData = str(body.authenticatorData, 8192);
  const clientDataJSON = str(body.clientDataJSON, 16384);
  const signature = str(body.signature, 4096);
  if (!authenticatorData || !clientDataJSON || !signature) return sendError(res, 400, 'missing assertion data');

  try {
    const { newSignCount } = verifyAuthentication({
      credentialId: cred.credential_id, authenticatorData, clientDataJSON, signature,
      storedJwk: cred.public_key_jwk, storedAlg: cred.alg, storedSignCount: cred.sign_count,
      challenge, expectedHost: expectedRpId(req), rpId: expectedRpId(req)
    });
    touchWebAuthnCredential(cred.id, newSignCount);
  } catch (err) {
    auditReq(req, null, 'auth.passkey-login.fail', 'investigator', null, {
      reason: String(err?.message || err).slice(0, 200),
      ...(err?.debug || {})
    });
    return sendError(res, 401, err.message || 'passkey verification failed');
  }

  // passkey = device-bound strong auth → remember-tier session
  const token = createSession({
    tier: loginTier, tag: loginTag, accountId: acct.id,
    idleMs: IDLE_REMEMBER, ttlMs: REMEMBER_TTL,
    ip, userAgent: req.headers['user-agent']
  });
  auditReq(req, { tag: loginTag, tier: loginTier, ip }, 'auth.passkey-login', loginTier, acct.id, {});
  sendJSON(res, 200, { ok: true, tier: loginTier, tag: loginTag },
    { 'Set-Cookie': accountSessionCookie(req, token, REMEMBER_TTL) });
}

async function handleLogout(req, res) {
  const sess = getSession(req);
  const token = sessionTokenFrom(req);
  if (sess) {
    // cascade removes any active check-in for this session
    deleteSession(token);
    hub.broadcast('ops-investigators', 'checkin.off', { sessionKey: sess.id, tag: sess.tag });
    auditReq(req, sess, 'auth.logout', 'auth', sess.tier, {});
    broadcastPublicChanged();
  } else {
    deleteSession(token);
  }
  sendJSON(res, 200, { ok: true }, { 'Set-Cookie': clearCookie({ secure: isSecureRequest(req) }) });
}

// ---------- team endpoints (team + admin) ----------

async function handleCheckin(req, res, sess) {
  if (!rateLimit(req, res, `checkin:${sess.id}`, 240, 60_000)) return;
  const body = await readBody(req);
  const callsign = str(body.callsign, 40) || sess.tag;
  const scope = body.scope === 'live' ? 'live' : 'once';
  const lat = num(body.lat, -90, 90);
  const lng = num(body.lng, -180, 180);
  const accuracy = body.accuracy == null ? null : num(body.accuracy, 0, 10000);
  const heading = body.heading == null ? null : num(body.heading, 0, 360);
  const speed = body.speed == null ? null : num(body.speed, 0, 200);
  if (lat == null || lng == null) return sendError(res, 400, 'valid coordinates required');
  if (accuracy != null && accuracy > 2000) return sendError(res, 400, 'location accuracy too poor — move to open sky and retry');
  if (body.consent !== true) return sendError(res, 400, 'consent is required to share location');

  const checkin = upsertCheckin({
    sessionId: sess.id, tag: callsign, tier: sess.tier, scope, lat, lng, accuracy, heading, speed
  });
  auditReq(req, sess, 'checkin.upsert', 'checkin', checkin.id, { scope, accuracy });
  // live check-ins re-post every ~10s — only alert on the first check-in
  if (checkin.isNew) notifyAdmin('checkin', { tag: callsign, tier: sess.tier, scope });

  const out = {
    sessionKey: sess.id, tag: callsign, tier: sess.tier, scope, lat, lng, accuracy,
    updatedAt: checkin.updated_at, expiresAt: checkin.expires_at
  };
  hub.broadcast('ops-investigators', 'checkin', out);
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true, checkin: out });
}

async function handleCheckinStop(req, res, sess) {
  stopCheckin(sess.id);
  auditReq(req, sess, 'checkin.stop', 'session', sess.id, {});
  hub.broadcast('ops-investigators', 'checkin.off', { sessionKey: sess.id, tag: sess.tag });
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true });
}

async function handleMessage(req, res, sess) {
  if (!rateLimit(req, res, `msg:${sess.id}`, 60, 60_000)) return;
  const body = await readBody(req);
  const channel = CHANNEL_TIERS[body.channel] ? body.channel : null;
  if (!channel) return sendError(res, 400, 'unknown channel');
  if (!canSeeChannel(sess.tier, channel)) {
    return sendError(res, 403, 'your tier cannot post to that channel');
  }
  if (channel === 'announce' && !isInvestigator(sess.tier)) {
    return sendError(res, 403, 'only investigators can post announcements');
  }
  const text = str(body.body ?? body.text, 1000);
  if (!text && !(Array.isArray(body.mediaIds) && body.mediaIds.length)) {
    return sendError(res, 400, 'message text or media required');
  }
  // optional image attachments — investigator+ uploads only, max 4
  let mediaIds = null;
  if (Array.isArray(body.mediaIds) && body.mediaIds.length) {
    if (!isInvestigator(sess.tier)) return sendError(res, 403, 'media sharing requires investigator access');
    mediaIds = body.mediaIds.filter((id) => typeof id === 'string').slice(0, 4);
    for (const mid of mediaIds) {
      const m = getMedia(mid);
      if (!m) return sendError(res, 400, 'unknown media attachment');
      // attachments must be the sender's own uploads (admin may attach any)
      if (sess.tier !== 'admin' && (m.uploader_tag !== sess.tag || m.uploader_tier !== sess.tier)) {
        return sendError(res, 403, 'cannot attach another user\'s media');
      }
    }
  }
  const msg = addMessage({ channel, tag: sess.tag, tier: sess.tier, body: text || '', mediaIds });
  if (mediaIds?.length) attachMediaToMessage(mediaIds, msg.id);
  auditReq(req, sess, 'message.post', 'message', msg.id, { channel, media: mediaIds?.length || 0 });
  const out = msgOut(msg);
  // broadcast only on the SSE channel(s) subscribed by tiers allowed to see it
  hub.broadcast(SSE_FOR_CHANNEL[channel], 'message', out);
  sendJSON(res, 201, { ok: true, message: out });
}

async function handleTaskCreate(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `task:${sess.id}`, 60, 60_000)) return;
  const body = await readBody(req);
  const title = str(body.title, 120);
  const zone = str(body.zone, 40);
  const notes = str(body.notes, 500);
  if (!title || title.length < 3) return sendError(res, 400, 'task title required');
  const task = addTask({ title, zone, notes, createdByTag: sess.tag, createdTier: sess.tier });
  auditReq(req, sess, 'task.create', 'task', task.id, {});
  hub.broadcast('ops-investigators', 'task', { action: 'upsert', task: publicTask(task, sess) });
  broadcastOpsChanged();
  sendJSON(res, 201, { ok: true, task: publicTask(task, sess) });
}

async function handleTaskUpdate(req, res, sess, taskId) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `task:${sess.id}`, 60, 60_000)) return;
  const task = getTask(taskId);
  if (!task) return sendError(res, 404, 'task not found');
  const body = await readBody(req);
  const action = str(body.action, 20);
  const isAdmin = sess.tier === 'admin';
  const isAssignee = task.assignee_tag === sess.tag;
  const member = sess.account_id || sess.id;

  // helpers join a claimed task to assist — they don't own it and can't
  // complete it; the assignee (or admin) closes the task
  if (action === 'help') {
    if (task.status !== 'claimed') return sendError(res, 409, 'task is not claimed — claim an open task instead');
    if (isAssignee) return sendError(res, 409, 'you already lead this task');
    addTaskHelper(taskId, { member, tag: sess.tag, tier: sess.tier });
    auditReq(req, sess, 'task.help', 'task', taskId, {});
    hub.broadcast('ops-investigators', 'task', { action: 'upsert', task: publicTask(task, sess) });
    broadcastOpsChanged();
    return sendJSON(res, 200, { ok: true, task: publicTask(task, sess) });
  }
  if (action === 'leave') {
    removeTaskHelper(taskId, member);
    auditReq(req, sess, 'task.leave', 'task', taskId, {});
    hub.broadcast('ops-investigators', 'task', { action: 'upsert', task: publicTask(task, sess) });
    broadcastOpsChanged();
    return sendJSON(res, 200, { ok: true, task: publicTask(task, sess) });
  }

  let status = null;
  let assigneeTag = task.assignee_tag;
  if (action === 'claim') {
    if (task.status !== 'open') return sendError(res, 409, 'task is not open');
    status = 'claimed'; assigneeTag = sess.tag;
  } else if (action === 'unclaim') {
    if (!isAdmin && !isAssignee) return sendError(res, 403, 'not allowed');
    status = 'open'; assigneeTag = null;
  } else if (action === 'done') {
    // only the assignee or admin can complete — an open task must be
    // claimed first so completions are always attributable
    if (!isAdmin && !isAssignee) return sendError(res, 403, 'claim the task first');
    status = 'done';
  } else if (action === 'reopen') {
    if (!isAdmin && !isAssignee) return sendError(res, 403, 'not allowed');
    status = 'open'; assigneeTag = null;
  } else if (action === 'delete') {
    // admin-only — removes the task and its helper list entirely;
    // the audit event preserves that it existed and who removed it
    if (!isAdmin) return sendError(res, 403, 'admin only');
    deleteTask(taskId);
    auditReq(req, sess, 'task.delete', 'task', taskId, { title: task.title });
    hub.broadcast('ops-investigators', 'task', { action: 'delete', taskId });
    broadcastOpsChanged();
    return sendJSON(res, 200, { ok: true });
  } else {
    return sendError(res, 400, 'unknown action');
  }
  const updated = updateTask(taskId, { status, assigneeTag });
  // helpers only make sense while someone owns the task — releasing it
  // clears them so a future claimant starts with a clean helper list
  if (status === 'open') clearTaskHelpers(taskId);
  auditReq(req, sess, `task.${action}`, 'task', taskId, {});
  hub.broadcast('ops-investigators', 'task', { action: 'upsert', task: publicTask(updated, sess) });
  broadcastOpsChanged();
  sendJSON(res, 200, { ok: true, task: publicTask(updated, sess) });
}

function publicTask(t, sess) {
  const myMember = sess ? (sess.account_id || sess.id) : null;
  return {
    id: t.id, title: t.title, zone: t.zone, notes: t.notes, status: t.status,
    assigneeTag: t.assignee_tag, createdByTag: t.created_by_tag,
    createdAt: t.created_at, updatedAt: t.updated_at,
    helpers: listTaskHelpers(t.id).map((h) => ({
      tag: h.tag, tier: h.tier, joinedAt: h.joined_at, mine: h.member === myMember
    }))
  };
}

// ---------- case photos (investigator-managed image library) ----------
// Every upload is a library photo with an audience ('public' or
// 'team'). Display slots resolve through assignment events — latest
// assignment per slot wins; no assignment means the case.json default.

const CASE_PHOTO_SLOTS = new Set(['card', 'banner', 'lightbox', 'share']);
const DISPLAY_PHOTO_SLOTS = ['card', 'banner', 'lightbox', 'share'];

function casePhotoFile(id, mime) {
  const ext = MEDIA_MIMES[mime] || 'jpg';
  return join(CASE_PHOTO_DIR, `${id}.${ext}`);
}

function casePhotoUrl(row) {
  return row ? `/api/case-photo/${row.id}` : null;
}

// Resolved URLs for the public display slots — assigned photo when
// present, otherwise the case.json default.
function resolveCasePhotos() {
  const out = {};
  for (const slot of DISPLAY_PHOTO_SLOTS) {
    out[slot] = casePhotoUrl(currentCasePhotoForSlot(slot)) || CASE.photos[slot] || 'person.svg';
  }
  return out;
}

async function handleCasePhotoUpload(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `casephoto:${sess.id}`, 60, 60_000)) return;
  const body = await readBody(req, 12 * 1024 * 1024);
  const audience = body.audience === 'team' ? 'team' : 'public';
  const mime = MEDIA_MIMES[body.mime];
  if (!mime) return sendError(res, 400, 'only JPEG, PNG, or WebP images can be uploaded');
  const buf = Buffer.from(typeof body.data === 'string' ? body.data : '', 'base64');
  if (!buf.length || buf.length > MEDIA_MAX_BYTES) return sendError(res, 400, 'image must be 8 MB or smaller');
  if (!magicBytesOk(body.mime, buf)) return sendError(res, 400, 'file content is not a valid image of the declared type');
  const caption = str(body.caption, 200) || null;
  const id = uuid();
  const row = addCasePhoto({ id, caption, mime: body.mime, size: buf.length, tag: sess.tag, tier: sess.tier, audience });
  await fs.writeFile(casePhotoFile(id, body.mime), buf);
  auditReq(req, sess, 'casephoto.upload', 'casephoto', id, { audience, mime: body.mime, size: buf.length });
  broadcastPublicChanged();
  sendJSON(res, 201, { ok: true, id, url: `/api/case-photo/${id}`, audience });
}

async function handleCasePhotoAssign(req, res, sess, photoId) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const slotParam = str(body.slot, 16);
  // 'all' sets every display slot at once — the UI treats the site photo as one
  const slots = slotParam === 'all' ? [...CASE_PHOTO_SLOTS] : [slotParam];
  if (slots.some((sl) => !CASE_PHOTO_SLOTS.has(sl))) return sendError(res, 400, 'unknown photo slot');
  // photoId 'default' (or empty) assigns the static default
  let target = null;
  if (photoId && photoId !== 'default') {
    target = getCasePhoto(photoId);
    if (!target) return sendError(res, 404, 'photo not found');
    if (target.audience !== 'public') return sendError(res, 403, 'team-only photos cannot be assigned to public slots');
  }
  for (const slot of slots) assignCasePhotoSlot({ photoId: target ? target.id : null, slot });
  auditReq(req, sess, 'casephoto.assign', 'casephoto', target ? target.id : 'default', { slot: slotParam });
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true, slot: slotParam, photoId: target ? target.id : null });
}

async function handleCasePhotoAudience(req, res, sess, photoId) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const audience = body.audience === 'team' ? 'team' : 'public';
  const row = getCasePhoto(photoId);
  if (!row) return sendError(res, 404, 'not found');
  db.prepare('UPDATE case_photos SET audience = ? WHERE id = ?').run(audience, row.id);
  auditReq(req, sess, 'casephoto.audience', 'casephoto', row.id, { audience });
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true, audience });
}

async function handleCasePhotoServe(req, res, sess, photoId) {
  const row = getCasePhoto(photoId);
  if (!row) return sendError(res, 404, 'not found');
  // team-audience photos are investigators-only; public photos are open
  if (row.audience === 'team' && !isInvestigator(sess?.tier)) return sendError(res, 403, 'investigator access required');
  const file = casePhotoFile(row.id, row.mime);
  let stat;
  try { stat = await fs.stat(file); } catch { return sendError(res, 404, 'file missing'); }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': row.mime,
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=31536000, immutable'
  });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

async function handleCasePhotoDelete(req, res, sess, photoId) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const row = getCasePhoto(photoId);
  if (!row) return sendError(res, 404, 'not found');
  deleteCasePhoto(row.id);
  try { await fs.unlink(casePhotoFile(row.id, row.mime)); } catch { /* file may already be gone */ }
  auditReq(req, sess, 'casephoto.delete', 'casephoto', row.id, { audience: row.audience });
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true });
}

// ---------- recovery codes (one-time admin break-glass) ----------

function genRecoveryCode() {
  // XXXX-XXXX-XXXX from an unambiguous alphabet — typeable, ~60 bits
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(12);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

async function handleRecoveryCodesGenerate(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (!rateLimit(req, res, `reccodes:${sess.id}`, 10, 3600_000)) return;
  const body = await readBody(req);
  const count = Math.min(Math.max(Number(body.count) || 8, 1), 20);
  const codes = [];
  for (let i = 0; i < count; i++) {
    const code = genRecoveryCode();
    createRecoveryCode({ id: uuid(), codeHash: sha256(code.toLowerCase()), createdByTag: sess.tag });
    codes.push(code);
  }
  auditReq(req, sess, 'recovery.codes', 'recovery', 'generate', { count });
  sendJSON(res, 201, { ok: true, codes });
}

async function handleRecoveryCodesRevoke(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const n = deleteRecoveryCodes();
  auditReq(req, sess, 'recovery.codes', 'recovery', 'revoke-all', { count: n });
  sendJSON(res, 200, { ok: true, revoked: n });
}

async function handleRecoveryLogin(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(req, res, `recovery:${ip}`, 10, 3600_000, 'too many attempts — try again later')) return;
  const body = await readBody(req);
  const code = str(body.code, 32);
  if (!code) return sendError(res, 400, 'code required');
  const row = findRecoveryCode(sha256(code.toLowerCase()));
  if (!row) {
    auditReq(req, null, 'auth.recovery.fail', 'admin', null, { ip });
    return sendError(res, 401, 'invalid or already-used code');
  }
  if (!consumeRecoveryCode(row.id, ip)) return sendError(res, 401, 'invalid or already-used code');
  const token = createSession({
    tier: 'admin', tag: 'admin', accountId: getAdminAccount()?.id || null,
    ip, userAgent: req.headers['user-agent'],
    idleMs: IDLE_REMEMBER, ttlMs: REMEMBER_TTL
  });
  auditReq(req, { tag: 'admin', tier: 'admin', ip }, 'auth.recovery', 'admin', null, {});
  sendJSON(res, 200, { ok: true, tier: 'admin', tag: 'admin' },
    { 'Set-Cookie': accountSessionCookie(req, token, REMEMBER_TTL) });
}

// ---------- media (investigator+ image sharing) ----------

const MEDIA_MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MEDIA_MAX_BYTES = 8 * 1024 * 1024;

function magicBytesOk(mime, buf) {
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === 'image/webp') {
    return buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP';
  }
  return false;
}

async function handleMediaUpload(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `media:${sess.id}`, 60, 60_000)) return;
  const body = await readBody(req, 12 * 1024 * 1024);
  const mime = MEDIA_MIMES[body.mime];
  if (!mime) return sendError(res, 400, 'only JPEG, PNG, or WebP images can be shared');
  const buf = Buffer.from(typeof body.data === 'string' ? body.data : '', 'base64');
  if (!buf.length || buf.length > MEDIA_MAX_BYTES) return sendError(res, 400, 'image must be 8 MB or smaller');
  if (!magicBytesOk(body.mime, buf)) return sendError(res, 400, 'file content is not a valid image of the declared type');
  const filename = str(body.filename, 120);
  const sightingId = str(body.sightingId, 60);
  const linkedSighting = sightingId && getSighting(sightingId) ? sightingId : null;
  const row = addMedia({ tag: sess.tag, tier: sess.tier, mime: body.mime, filename, size: buf.length, sightingId: linkedSighting });
  await fs.writeFile(join(UPLOAD_DIR, `${row.id}.${mime}`), buf);
  auditReq(req, sess, 'media.upload', 'media', row.id, { mime: body.mime, size: buf.length, sighting: linkedSighting });
  sendJSON(res, 201, { ok: true, id: row.id, url: `/api/ops/media/${row.id}` });
}

async function handleMediaServe(req, res, sess, mediaId) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const row = getMedia(mediaId);
  if (!row) return sendError(res, 404, 'not found');
  const file = join(UPLOAD_DIR, `${row.id}.${MEDIA_MIMES[row.mime]}`);
  let stat;
  try { stat = await fs.stat(file); } catch { return sendError(res, 404, 'file missing'); }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': row.mime,
    'Content-Length': stat.size,
    'Cache-Control': 'private, max-age=300',
    'Content-Disposition': 'inline'
  });
  createReadStream(file).pipe(res);
}

// ---------- admin endpoints ----------

async function handlePublicSightingSubmit(req, res, sess) {
  const ip = clientIp(req);
  // forensic metadata — investigator+ only, never leaves the team tier.
  // Captured at submit time so it survives even if audit retention sweeps.
  const submitIp = ip === 'unknown' ? null : ip;
  const submitterUa = str(req.headers['user-agent'], 300) || null;
  const submitterLang = str(req.headers['accept-language'], 120) || null;
  const cfCountry = String(req.headers['cf-ipcountry'] || '').toUpperCase();
  const submitterCountry = /^[A-Z]{2}$/.test(cfCountry) ? cfCountry : null;
  const submitterReferer = str(req.headers['referer'], 300) || null;
  // civilians: 5/hour per IP. team/admin: 30/hour per session — trusted
  // reporters can submit multiple sightings during an active search.
  const limitKey = sess ? `sighting:sess:${sess.id}` : `sighting:ip:${ip}`;
  const limit = sess ? 30 : 5;
  if (!rateLimit(req, res, limitKey, limit, 3600_000, 'too many reports — please wait before submitting again')) return;
  const body = await readBody(req);
  const detail = str(body.detail, 800);
  const whenText = str(body.whenText ?? body.when, 80);
  const areaText = str(body.areaText ?? body.area, 120);
  const direction = str(body.direction, 80);
  const contact = str(body.contact, 120);
  // optional reporter pin — stored on the row; on verify it becomes the
  // public pin unless the reviewer moves it (coordinates stay coarse)
  const repLat = body.lat == null ? null : num(body.lat, -90, 90);
  const repLng = body.lng == null ? null : num(body.lng, -180, 180);
  const CONFIDENCE = ['certain', 'likely', 'unsure'];
  const OBSERVED_VIA = ['self', 'other', 'item'];
  const confidence = CONFIDENCE.includes(body.confidence) ? body.confidence : null;
  const observedVia = OBSERVED_VIA.includes(body.observedVia) ? body.observedVia : null;
  if (body.website) {
    sendJSON(res, 202, { ok: true }); // honeypot
    return;
  }
  if (!detail || detail.length < 10) return sendError(res, 400, 'describe what you observed (at least 10 characters)');
  if (!whenText) return sendError(res, 400, 'approximate time is required');
  const sighting = createSighting({
    source: sess ? sess.tier : 'public',
    detail, whenText, areaText, direction, contact,
    submitterHash: sha256(`${ip}|${req.headers['user-agent'] || ''}`).slice(0, 24),
    reporterTag: sess?.tag || null,
    confidence, observedVia,
    lat: (repLat != null && repLng != null) ? repLat : null,
    lng: (repLat != null && repLng != null) ? repLng : null,
    submitIp, submitterUa, submitterLang, submitterCountry, submitterReferer
  });
  auditReq(req, sess, 'sighting.submit', 'sighting', sighting.id, { source: sighting.source });
  hub.broadcast('ops-investigators', 'sighting.pending', { id: sighting.id, createdAt: sighting.created_at });
  broadcastOpsChanged();
  sendJSON(res, 201, { ok: true, id: sighting.id });
}

async function handleSightingReview(req, res, sess, sightingId) {
  // investigators and admin share report-gating duty
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  if (!rateLimit(req, res, `review:${sess.id}`, 120, 60_000)) return;
  const sighting = getSighting(sightingId);
  if (!sighting) return sendError(res, 404, 'sighting not found');
  const body = await readBody(req);
  const action = str(body.action, 20);
  // 'accidental' marks dead input — recorded forever, out of every queue,
  // stored as rejected+flag since the status CHECK constraint predates it
  const accidental = action === 'accidental';
  const statusMap = { verify: 'verified', reject: 'rejected', escalate: 'escalated', pending: 'pending' };
  const status = accidental ? 'rejected' : statusMap[action];
  if (!status) return sendError(res, 400, 'unknown action');

  const publicTitle = str(body.publicTitle, 120);
  const publicNote = str(body.publicNote, 300);
  const zone = str(body.zone, 40);
  // null lat/lng means "keep whatever is on the row" — a reporter-supplied
  // pin survives verification unless the reviewer moves it
  let lat = body.lat == null ? sighting.lat : num(body.lat, -90, 90);
  let lng = body.lng == null ? sighting.lng : num(body.lng, -180, 180);
  let radiusM = body.radiusM == null ? sighting.radius_m : num(body.radiusM, 100, 50000);
  // reviewer corrections to the report's own words (timeline, area,
  // direction) — undefined leaves the submitted value untouched
  const whenText = body.whenText === undefined ? undefined : str(body.whenText, 80);
  const areaText = body.areaText === undefined ? undefined : str(body.areaText, 120);
  const direction = body.direction === undefined ? undefined : str(body.direction, 80);
  const matchState = ['unknown', 'match', 'other'].includes(body.matchState) ? body.matchState : null;
  const occurredAt = body.occurredAt === undefined ? undefined
    : (body.occurredAt === null ? null : (Number.isFinite(Number(body.occurredAt)) ? Math.round(Number(body.occurredAt)) : null));

  if (status === 'verified') {
    if (!publicTitle) return sendError(res, 400, 'public title required to verify');
    if ((lat == null) !== (lng == null)) return sendError(res, 400, 'lat and lng must be provided together');
  }
  if (status !== 'verified') {
    lat = lng = radiusM = null;
  }
  const updated = reviewSighting(sightingId, {
    status,
    publicTitle: status === 'verified' ? publicTitle : null,
    publicNote: status === 'verified' ? publicNote : null,
    lat, lng, radiusM,
    zone: status === 'verified' ? zone : null,
    reviewerTag: sess.tag, reviewerTier: sess.tier,
    accidental: accidental ? 1 : 0,
    whenText, areaText, direction, matchState, occurredAt
  });
  if (body.publishBlocked !== undefined) {
    setSightingPublishBlocked(sightingId, body.publishBlocked === true || body.publishBlocked === 'true' || body.publishBlocked === 1);
  }
  auditReq(req, sess, `sighting.${action}`, 'sighting', sightingId, { status });

  hub.broadcast('ops-investigators', 'sighting.updated', { id: sightingId, status });
  if (status === 'verified') {
    broadcastPublicChanged();
    hub.broadcast('public', 'sighting.verified', { id: sightingId });
  } else {
    broadcastOpsChanged();
  }
  sendJSON(res, 200, { ok: true, sighting: { id: updated.id, status: updated.status } });
}

async function handleSightingCreateOps(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const publicTitle = str(body.publicTitle, 120);
  const publicNote = str(body.publicNote, 300);
  const detail = str(body.detail, 800) || publicTitle || '';
  const lat = body.lat == null ? null : num(body.lat, -90, 90);
  const lng = body.lng == null ? null : num(body.lng, -180, 180);
  const radiusM = body.radiusM == null ? 500 : num(body.radiusM, 100, 50000);
  const zone = str(body.zone, 40);
  const status = body.status === 'pending' || body.status === 'escalated' ? body.status : 'verified';
  if (!publicTitle && status === 'verified') return sendError(res, 400, 'public title required');
  if ((lat == null) !== (lng == null)) return sendError(res, 400, 'lat and lng must be provided together');

  const id = uuid();
  const ts = now();
  db.prepare(
    `INSERT INTO sightings (id, created_at, source, status, detail, public_title, public_note, lat, lng, radius_m, zone,
       reporter_tag, reviewed_by_tag, reviewed_by_tier, reviewed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, ts, sess.tier, status, detail,
    status === 'verified' ? publicTitle : null,
    status === 'verified' ? publicNote : null,
    status === 'verified' ? lat : null,
    status === 'verified' ? lng : null,
    status === 'verified' ? radiusM : null,
    status === 'verified' ? zone : null,
    sess.tag, sess.tag, sess.tier, ts);
  auditReq(req, sess, 'sighting.create', 'sighting', id, { status });
  hub.broadcast('ops-investigators', 'sighting.updated', { id, status });
  if (status === 'verified') broadcastPublicChanged(); else broadcastOpsChanged();
  sendJSON(res, 201, { ok: true, id });
}

// word pool for generated family passphrases — common, easy to type,
// no case-specific references
const PASSPHRASE_WORDS = [
  'amber', 'anchor', 'arrow', 'aspen', 'badger', 'basil', 'beacon', 'birch',
  'bison', 'bloom', 'bonus', 'border', 'breeze', 'brook', 'brush', 'cabin',
  'camel', 'canoe', 'cedar', 'charm', 'cider', 'cliff', 'cloud', 'clover',
  'comet', 'coral', 'crane', 'creek', 'crisp', 'daisy', 'delta', 'diner',
  'dodge', 'dove', 'drift', 'eagle', 'ember', 'fable', 'falcon', 'fern',
  'ferry', 'field', 'finch', 'flame', 'fleet', 'flint', 'forge', 'frost',
  'gale', 'gamma', 'garden', 'gecko', 'glade', 'grace', 'grain', 'grove',
  'harbor', 'hazel', 'heron', 'hill', 'holly', 'honey', 'island', 'ivory',
  'jade', 'jewel', 'kayak', 'kestrel', 'lagoon', 'lantern', 'laurel', 'lilac',
  'linden', 'lotus', 'lunar', 'maple', 'marble', 'meadow', 'mesa', 'mist',
  'monarch', 'morning', 'moss', 'otter', 'owl', 'paddle', 'pearl', 'pepper',
  'pine', 'planet', 'plum', 'prairie', 'quartz', 'rabbit', 'raven', 'reed',
  'ridge', 'river', 'robin', 'rowan', 'saddle', 'sage', 'salmon', 'sandy',
  'shadow', 'sierra', 'silk', 'solar', 'sparrow', 'spruce', 'stone', 'storm',
  'summit', 'sunny', 'swift', 'temple', 'thistle', 'timber', 'topaz', 'trail',
  'tulip', 'tundra', 'valley', 'velvet', 'violet', 'vista', 'walnut', 'willow',
  'winter', 'wren', 'zephyr'
];

function generateWordPassphrase() {
  const words = [...randomBytes(5)].map((b) => PASSPHRASE_WORDS[b % PASSPHRASE_WORDS.length]);
  const digits = String(1000 + (randomBytes(2).readUInt16BE(0) % 9000));
  return `${words.join('-')}-${digits}`;
}

async function handleRotatePassphrase(req, res, sess, kind) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  // investigator access is per-account now — only the family passphrase rotates
  if (kind !== 'family') return sendError(res, 400, 'only the family passphrase can be rotated');
  const body = await readBody(req);
  let passphrase = typeof body.passphrase === 'string' ? body.passphrase.trim() : '';
  const custom = !!passphrase;
  if (custom) {
    if (passphrase.length < 8 || passphrase.length > 256) return sendError(res, 400, 'passphrase must be 8-256 characters');
  } else {
    // no custom value — generate a random word-style passphrase
    // (5 words + 4 digits ≈ 48 bits — far beyond what the rate-limited
    // unlock endpoint could ever brute-force)
    passphrase = generateWordPassphrase();
  }
  // family passphrase is case-insensitive: store the lowercase form so
  // any casing at unlock verifies against the same hash
  const { salt, hash } = hashPassword(passphrase.toLowerCase());
  setPassphraseHash(kind, salt, hash);
  const revoked = revokeAllSessionsForTier(kind);
  auditReq(req, sess, `auth.rotate-${kind}-passphrase`, 'auth', kind, { revokedSessions: revoked, custom });
  broadcastOpsChanged();
  // custom passphrases are never echoed back — the admin just typed them
  sendJSON(res, 200, { ok: true, passphrase: custom ? null : passphrase, revokedSessions: revoked });
}

// Admin resets any account's passphrase — custom value or generated.
// The new passphrase is shown once only when generated; custom values
// are never echoed. All of the account's sessions are revoked.
async function handleAdminResetAccountPassphrase(req, res, sess, accountId) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (!rateLimit(req, res, `acctpw:${sess.id}`, 30, 60_000)) return;
  const acct = getInvestigatorAccount(accountId);
  if (!acct) return sendError(res, 404, 'account not found');
  const body = await readBody(req);
  let passphrase = typeof body.passphrase === 'string' ? body.passphrase.trim() : '';
  const custom = !!passphrase;
  if (custom) {
    if (passphrase.length < 8 || passphrase.length > 256) return sendError(res, 400, 'passphrase must be 8-256 characters');
  } else {
    passphrase = generateWordPassphrase();
  }
  const { salt, hash } = hashPassword(passphrase);
  updateAccountPassphrase(acct.id, `${salt}$${hash}`);
  const revoked = deleteSessionsForAccount(acct.id);
  auditReq(req, sess, 'investigator.passphrase-reset', 'investigator', acct.id,
    { account: acct.name, custom, revokedSessions: revoked });
  hub.broadcast('ops-investigators', 'users.changed', { ts: now() });
  sendJSON(res, 200, { ok: true, passphrase: custom ? null : passphrase, revokedSessions: revoked });
}

// Self-service passphrase change for account holders (investigators and
// the admin account). Verifies the current passphrase first; other
// sessions on the account are signed out, this one stays alive.
// Family tier has no account — the shared family passphrase stays
// admin-managed via the rotate endpoint.
async function handleAccountPassphraseChange(req, res, sess) {
  const acct = sessionAccount(req, res, sess);
  if (!acct) return;
  if (!rateLimit(req, res, `acctpwself:${sess.id}`, 20, 60_000)) return;
  const body = await readBody(req);
  const current = typeof body.current === 'string' ? body.current : '';
  const next = typeof body.next === 'string' ? body.next.trim() : '';
  if (!current) return sendError(res, 400, 'current passphrase required');
  if (next.length < 8 || next.length > 256) return sendError(res, 400, 'new passphrase must be 8-256 characters');

  // admin's login passphrase lives in tier settings as {salt,hash}
  // (the account row's hash is an unused random value); investigators
  // store 'salt$hash' on their account row
  const isAdminAcct = sess.tier === 'admin';
  const DUMMY_SALT = '00'.repeat(16);
  const DUMMY_HASH = '00'.repeat(64);
  let pwOk;
  if (isAdminAcct) {
    const stored = getPassphraseHash('admin');
    pwOk = stored
      ? verifyPassword(current, stored.salt, stored.hash)
      : verifyPassword(current, DUMMY_SALT, DUMMY_HASH);
  } else {
    const parts = acct.passphrase_hash ? acct.passphrase_hash.split('$') : null;
    pwOk = parts
      ? verifyPassword(current, parts[0], parts[1])
      : verifyPassword(current, DUMMY_SALT, DUMMY_HASH);
  }
  if (!pwOk) {
    auditReq(req, sess, 'account.passphrase-change.fail', 'auth', null, {});
    return sendError(res, 403, 'current passphrase is incorrect');
  }

  const { salt, hash } = hashPassword(next);
  let revoked;
  if (isAdminAcct) {
    setPassphraseHash('admin', salt, hash);
    revoked = deleteSessionsForTierExcept('admin', sess.id);
  } else {
    updateAccountPassphrase(acct.id, `${salt}$${hash}`);
    revoked = deleteSessionsForAccountExcept(acct.id, sess.id);
  }
  auditReq(req, sess, 'account.passphrase-change', 'auth', null, { account: acct.name, revokedSessions: revoked });
  broadcastOpsChanged();
  sendJSON(res, 200, { ok: true, revokedSessions: revoked });
}

// Panic control: sign out every session on the site except the admin's
// current one. For compromised-device / credential-leak response.
async function handleRevokeAllSessions(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (!rateLimit(req, res, `revall:${sess.id}`, 10, 60_000)) return;
  const revoked = revokeAllSessionsExcept(sess.id);
  auditReq(req, sess, 'session.revoke-all', 'session', null, { revoked });
  broadcastOpsChanged();
  sendJSON(res, 200, { ok: true, revoked });
}

async function handleRevokeSession(req, res, sess, sessionRowId) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (sessionRowId === sess.id) return sendError(res, 400, 'cannot revoke your own session');
  const target = listSessions().find((s) => s.id === sessionRowId);
  if (!target) return sendError(res, 404, 'session not found');
  revokeSession(sessionRowId); // cascades: kills check-in too
  auditReq(req, sess, 'session.revoke', 'session', sessionRowId, { tag: target.tag, tier: target.tier });
  hub.broadcast('ops-investigators', 'checkin.off', { sessionKey: sessionRowId, tag: target.tag });
  broadcastOpsChanged();
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true });
}

async function handleMapCenter(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const body = await readBody(req);
  const lat = num(body.lat, -90, 90);
  const lng = num(body.lng, -180, 180);
  const zoom = body.zoom == null ? 12 : num(body.zoom, 3, 18);
  if (lat == null || lng == null) return sendError(res, 400, 'valid lat/lng required');
  setSetting('map_center', JSON.stringify({ lat, lng, zoom }));
  auditReq(req, sess, 'settings.map_center', 'settings', 'map_center', { lat, lng, zoom });
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true });
}

const CASE_DETAIL_KEYS = ['name', 'brand', 'personName', 'location', 'heroLede', 'reportLede', 'footerNote', 'slug'];
async function handleCaseDetailsSave(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const body = await readBody(req);
  const next = { ...caseDetails() };
  for (const k of CASE_DETAIL_KEYS) {
    if (body[k] === undefined) continue;
    next[k] = str(body[k], (k === 'heroLede' || k === 'reportLede') ? 600 : 120);
  }
  // slug becomes a filename prefix — keep it filesystem-safe
  next.slug = (next.slug || 'case').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'case';
  setSetting('case_details', JSON.stringify(next));
  auditReq(req, sess, 'settings.case_details', 'settings', 'case_details', {});
  broadcastPublicChanged();
  sendJSON(res, 200, { ok: true, caseDetails: next });
}

// ---------- follow-up flag ----------
// needs-info sightings investigators can't confirm yet — amber tag,
// filterable, the "call the reporter / get more detail" queue.
async function handleSightingFollowUp(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const id = str(body.id, 64);
  if (!id || !getSighting(id)) return sendError(res, 404, 'unknown sighting');
  setSightingFollowUp(id, body.on === true || body.on === 'true' || body.on === 1);
  auditReq(req, sess, 'sighting.followup', 'sighting', id, { on: !!body.on });
  hub.broadcast('ops-investigators', 'sighting.updated', { id, status: 'followup' });
  sendJSON(res, 200, { ok: true });
}

// ---------- sighting identity ----------
// publish_blocked: hard gate — blocked sightings can NEVER reach the
// public/family feed regardless of status or match state. For
// accusations, restricted info, or anything unsafe to publish.
async function handleSightingPublishBlock(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const id = str(body.id, 64);
  const sighting = id ? getSighting(id) : null;
  if (!sighting) return sendError(res, 404, 'unknown sighting');
  const blocked = body.blocked === true || body.blocked === 'true' || body.blocked === 1;
  setSightingPublishBlocked(id, blocked);
  auditReq(req, sess, blocked ? 'sighting.publish-block' : 'sighting.publish-unblock', 'sighting', id, {});
  hub.broadcast('ops-investigators', 'sighting.changed', { id, ts: now() });
  sendJSON(res, 200, { ok: true });
}

// match_state: 'unknown' (default) | 'match' (confirmed the missing
// person) | 'other' (confirmed a different person — e.g. a lookalike).
// 'other' sightings stay on the investigator board but never reach the
// public feed.
async function handleSightingMatch(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const id = str(body.id, 64);
  const match = str(body.match, 20);
  const sighting = id ? getSighting(id) : null;
  if (!sighting) return sendError(res, 404, 'unknown sighting');
  if (!['unknown', 'match', 'other'].includes(match)) return sendError(res, 400, 'invalid match state');
  const crossedBoundary = (sighting.match_state || 'unknown') === 'other' || match === 'other';
  setSightingMatch(id, match);
  auditReq(req, sess, 'sighting.match', 'sighting', id, { match });
  hub.broadcast('ops-investigators', 'sighting.updated', { id, status: 'match' });
  if (crossedBoundary) broadcastPublicChanged();
  sendJSON(res, 200, { ok: true });
}

async function handleBoardItem(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const sightingId = str(body.sightingId, 64);
  if (!sightingId || !getSighting(sightingId)) return sendError(res, 404, 'unknown sighting');
  if (body.hide === true || body.hide === 'true' || body.hide === 1) {
    setSightingBoardHidden(sightingId, 1);
    deleteBoardItem(sightingId);
    auditReq(req, sess, 'board.item.hide', 'sighting', sightingId, {});
  } else if (body.unhide === true || body.unhide === 'true' || body.unhide === 1) {
    setSightingBoardHidden(sightingId, 0);
    auditReq(req, sess, 'board.item.unhide', 'sighting', sightingId, {});
  } else if (body.remove) {
    deleteBoardItem(sightingId);
    auditReq(req, sess, 'board.item.remove', 'sighting', sightingId, {});
  } else {
    const laneId = body.laneId == null ? null : str(body.laneId, 64);
    if (laneId && !listBoardLanes().some((l) => l.id === laneId)) return sendError(res, 400, 'unknown lane');
    const eventAt = body.eventAt == null || body.eventAt === '' ? null
      : (Number.isFinite(Number(body.eventAt)) ? Math.round(Number(body.eventAt)) : null);
    const sort = Number.isFinite(Number(body.sort)) ? Number(body.sort) : null;
    upsertBoardItem(sightingId, { laneId, eventAt, sort }, sess.tag);
    setSightingOccurredAt(sightingId, eventAt);
    auditReq(req, sess, 'board.item', 'sighting', sightingId, { laneId, eventAt });
  }
  hub.broadcast('ops-investigators', 'board.changed', { ts: now() });
  sendJSON(res, 200, { ok: true });
}

async function handleBoardLanes(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const action = str(body.action, 20);
  let detail = {};
  if (action === 'create') {
    const name = str(body.name, 60);
    if (!name) return sendError(res, 400, 'lane name required');
    const lanes = listBoardLanes();
    createBoardLane(name, (lanes.length ? Math.max(...lanes.map((l) => l.sort)) : 0) + 1000);
    detail = { name };
  } else if (action === 'rename') {
    const id = str(body.id, 64), name = str(body.name, 60);
    if (!id || !name) return sendError(res, 400, 'id and name required');
    if (!renameBoardLane(id, name)) return sendError(res, 404, 'unknown lane');
    detail = { id, name };
  } else if (action === 'delete') {
    const id = str(body.id, 64);
    if (!id) return sendError(res, 400, 'id required');
    deleteBoardLane(id);
    detail = { id };
  } else if (action === 'reorder') {
    const order = Array.isArray(body.order) ? body.order.map((x) => str(x, 64)).filter(Boolean) : [];
    if (!order.length) return sendError(res, 400, 'order required');
    reorderBoardLanes(order);
    detail = { count: order.length };
  } else {
    return sendError(res, 400, 'unknown action');
  }
  auditReq(req, sess, `board.lane.${action}`, 'board', 'lanes', detail);
  hub.broadcast('ops-investigators', 'board.changed', { ts: now() });
  sendJSON(res, 200, { ok: true });
}

async function handleBoardZone(req, res, sess) {
  if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
  const body = await readBody(req);
  const action = str(body.action, 20);
  if (action === 'create') {
    const name = str(body.name, 60) || 'Search zone';
    const lat = Number(body.lat), lng = Number(body.lng);
    const radiusM = Math.round(Number(body.radiusM));
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return sendError(res, 400, 'invalid coordinates');
    }
    if (!(radiusM > 0 && radiusM <= 100000)) return sendError(res, 400, 'radius must be 1m–100km');
    const color = /^#[0-9a-fA-F]{6}$/.test(body.color || '') ? body.color : '#7c5cff';
    const note = str(body.note, 200) || null;
    const id = createSearchZone({ name, lat, lng, radiusM, color, note }, sess.tag);
    auditReq(req, sess, 'board.zone.create', 'zone', id, { name, lat, lng, radiusM });
  } else if (action === 'delete') {
    const id = str(body.id, 64);
    if (!id) return sendError(res, 400, 'id required');
    if (!deleteSearchZone(id)) return sendError(res, 404, 'unknown zone');
    auditReq(req, sess, 'board.zone.delete', 'zone', id, {});
  } else {
    return sendError(res, 400, 'unknown action');
  }
  hub.broadcast('ops-investigators', 'board.changed', { ts: now() });
  sendJSON(res, 200, { ok: true });
}

async function handleAuditList(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const rows = db.prepare('SELECT * FROM audit_events ORDER BY ts DESC LIMIT 150').all();
  sendJSON(res, 200, { events: rows });
}

// On-demand full backup: consistent SQLite snapshot (VACUUM INTO) plus the
// uploads directory, tarred for download. Admin-only — contains the
// complete record including restricted fields, so it never leaves admin hands.
async function handleBackupDownload(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  if (!rateLimit(req, res, `backup:${sess.id}`, 6, 3600_000, 'backup already requested recently')) return;
  const tmp = await fs.mkdtemp(join(tmpdir(), 'site-backup-'));
  const archive = join(tmpdir(), `${(caseDetails().slug || 'case')}-backup-${Date.now()}.tar.gz`);
  const cleanup = () => {
    fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    fs.rm(archive, { force: true }).catch(() => {});
  };
  try {
    backupDatabase(join(tmp, 'site.db'));
    const entries = ['site.db'];
    try {
      await fs.stat(join(DATA_DIR, 'uploads'));
      await fs.cp(join(DATA_DIR, 'uploads'), join(tmp, 'uploads'), { recursive: true });
      entries.push('uploads');
    } catch { /* no uploads yet */ }
    await new Promise((resolveP, reject) => {
      execFile('tar', ['-czf', archive, '-C', tmp, ...entries], (err) => (err ? reject(err) : resolveP()));
    });
    auditReq(req, sess, 'admin.backup', 'admin', null, {});
    const { size } = await fs.stat(archive);
    res.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${(caseDetails().slug || 'case')}-backup-${new Date(now()).toISOString().slice(0, 10)}.tar.gz"`,
      'Content-Length': size
    });
    createReadStream(archive).on('close', cleanup).on('error', cleanup).pipe(res);
  } catch (err) {
    cleanup();
    console.error('backup failed:', err);
    if (!res.headersSent) sendError(res, 500, 'backup failed');
  }
}

// Full case record export for post-case archiving. Admin-only.
// IMPORTANT: auth.* settings (passphrase hashes) are never exported.
function handleCasefileExport(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const q = (sql) => db.prepare(sql).all();
  const payload = {
    exportedAt: new Date(now()).toISOString(),
    caseStatus: 'active',
    note: 'Case file export — contains the full search record. Passphrase hashes are intentionally excluded.',
    sightings: q('SELECT * FROM sightings ORDER BY created_at'),
    messages: q('SELECT * FROM messages ORDER BY created_at'),
    tasks: q('SELECT * FROM tasks ORDER BY created_at'),
    taskHelpers: q('SELECT * FROM task_helpers ORDER BY joined_at'),
    checkins: q('SELECT * FROM checkins ORDER BY created_at'),
    locationPoints: q('SELECT * FROM location_points ORDER BY ts'),
    media: q('SELECT id, uploader_tag, uploader_tier, mime, filename, size, sighting_id, message_id, created_at FROM media ORDER BY created_at'),
    sessions: q('SELECT id, tier, tag, created_at, expires_at, last_seen, ip FROM sessions ORDER BY created_at'),
    auditEvents: q('SELECT * FROM audit_events ORDER BY ts'),
    investigatorAccounts: q('SELECT id, name, tier, status, is_founder, note, created_at, decided_by_tag, decided_by_tier, decided_at FROM investigator_accounts ORDER BY created_at'),
    enrollmentCodes: q('SELECT id, created_by_tag, created_at, expires_at, used_by, used_at FROM enrollment_codes ORDER BY created_at'),
    settings: q("SELECT key, value FROM settings WHERE key NOT LIKE 'auth.%'")
  };
  const stamp = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="casefile-${stamp}.json"`,
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload, null, 2));
}

// Print-optimized case file — open in browser, print to PDF for documentation.
// Admin-only. Same confidentiality rules as the JSON export (no auth hashes).
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const fmtTs = (ms) => ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '—';
const fmtCoord = (v) => (v === null || v === undefined) ? '—' : Number(v).toFixed(5);

function handleCasefilePrint(req, res, sess) {
  if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');
  const q = (sql) => db.prepare(sql).all();
  const sightings = q('SELECT * FROM sightings ORDER BY created_at');
  const messages = q('SELECT * FROM messages ORDER BY created_at');
  const tasks = q('SELECT * FROM tasks ORDER BY created_at');
  const taskHelpers = q('SELECT * FROM task_helpers ORDER BY joined_at');
  const helpersByTask = {};
  for (const h of taskHelpers) (helpersByTask[h.task_id] ||= []).push(h.tag);
  const checkins = q('SELECT * FROM checkins ORDER BY created_at');
  const locCount = Object.fromEntries(q('SELECT checkin_id, COUNT(*) n FROM location_points GROUP BY checkin_id').map(r => [r.checkin_id, r.n]));
  const media = q('SELECT id, uploader_tag, uploader_tier, mime, filename, size, sighting_id, message_id, created_at FROM media ORDER BY created_at');
  const audit = q('SELECT * FROM audit_events ORDER BY ts');
  const accounts = q('SELECT id, name, tier, status, is_founder, note, created_at, decided_by_tag, decided_by_tier, decided_at FROM investigator_accounts ORDER BY created_at');
  const codes = q('SELECT id, created_by_tag, created_at, expires_at, used_by, used_at FROM enrollment_codes ORDER BY created_at');
  const exportedAt = fmtTs(now());
  const statusLabel = { pending: 'PENDING', verified: 'VERIFIED', rejected: 'REJECTED', escalated: 'ESCALATED' };

  const sightingBlocks = sightings.map(s => `
    <section class="entry">
      <h3>${escHtml(s.public_title || s.area_text || 'Sighting')} <span class="badge b-${escHtml(s.status)}">${statusLabel[s.status] || s.status}</span></h3>
      <dl>
        <dt>Reported</dt><dd>${fmtTs(s.created_at)} · via ${escHtml(s.source)} · reporter tag: ${escHtml(s.reporter_tag || '—')}</dd>
        ${s.when_text ? `<dt>When</dt><dd>${escHtml(s.when_text)}</dd>` : ''}
        ${s.area_text ? `<dt>Area</dt><dd>${escHtml(s.area_text)}</dd>` : ''}
        ${s.lat !== null ? `<dt>Location</dt><dd>${fmtCoord(s.lat)}, ${fmtCoord(s.lng)} · radius ${s.radius_m ?? '—'} m · zone ${escHtml(s.zone || '—')}</dd>` : ''}
        ${s.public_note ? `<dt>Public note</dt><dd>${escHtml(s.public_note)}</dd>` : ''}
        ${s.confidence ? `<dt>Confidence</dt><dd>${escHtml(s.confidence)} · observed via ${escHtml(s.observed_via || '—')}${s.direction ? ' · direction ' + escHtml(s.direction) : ''}</dd>` : ''}
        ${s.detail ? `<dt>Restricted detail</dt><dd class="restricted">${escHtml(s.detail)}</dd>` : ''}
        ${s.contact ? `<dt>Reporter contact</dt><dd class="restricted">${escHtml(s.contact)}</dd>` : ''}
        ${s.reviewed_at ? `<dt>Reviewed</dt><dd>${fmtTs(s.reviewed_at)} by ${escHtml(s.reviewed_by_tag || '—')} (${escHtml(s.reviewed_by_tier || '—')})</dd>` : ''}
      </dl>
    </section>`).join('');

  const msgRows = messages.map(m => `<tr><td>${fmtTs(m.created_at)}</td><td>${escHtml(m.channel)}</td><td>${escHtml(m.tag)}</td><td>${escHtml(m.tier)}</td><td class="body">${escHtml(m.body)}</td></tr>`).join('');
  const taskRows = tasks.map(t => `<tr><td>${escHtml(t.title)}</td><td>${escHtml(t.zone || '—')}</td><td>${escHtml(t.status)}</td><td>${escHtml(t.assignee_tag || '—')}</td><td>${escHtml((helpersByTask[t.id] || []).join(', ') || '—')}</td><td>${escHtml(t.created_by_tag || '—')}</td><td>${fmtTs(t.updated_at)}</td></tr>`).join('');
  const checkinRows = checkins.map(c => `<tr><td>${escHtml(c.tag)}</td><td>${escHtml(c.tier)}</td><td>${escHtml(c.scope)}</td><td>${c.active ? 'active' : 'ended'}</td><td>${locCount[c.id] || 0} pts</td><td>${fmtTs(c.created_at)}</td><td>${fmtTs(c.updated_at)}</td></tr>`).join('');
  const mediaRows = media.map(m => `<tr><td>${escHtml(m.id.slice(0, 8))}</td><td>${escHtml(m.uploader_tag)}</td><td>${escHtml(m.uploader_tier)}</td><td>${escHtml(m.mime)}</td><td>${m.size} B</td><td>${escHtml(m.sighting_id ? m.sighting_id.slice(0, 8) : '—')}</td><td>${escHtml(m.message_id ? m.message_id.slice(0, 8) : '—')}</td><td>${fmtTs(m.created_at)}</td></tr>`).join('');
  const auditRows = audit.map(a => `<tr><td>${fmtTs(a.ts)}</td><td>${escHtml(a.actor_tag || '—')}</td><td>${escHtml(a.actor_tier || '—')}</td><td>${escHtml(a.action)}</td><td>${escHtml(a.entity || '')}${a.entity_id ? ' / ' + escHtml(a.entity_id) : ''}</td><td>${escHtml(a.ip || '—')}</td></tr>`).join('');
  const acctRows = accounts.map(a => `<tr><td>${escHtml(a.name)}${a.is_founder ? ' ★' : ''}</td><td>${escHtml(a.tier || 'investigator')}</td><td>${escHtml(a.status)}</td><td>${escHtml(a.note || '—')}</td><td>${fmtTs(a.created_at)}</td><td>${escHtml(a.decided_by_tag || '—')}</td><td>${fmtTs(a.decided_at)}</td></tr>`).join('');
  const codeRows = codes.map(c => `<tr><td>${escHtml(c.id.slice(0, 8))}</td><td>${escHtml(c.created_by_tag || '—')}</td><td>${fmtTs(c.created_at)}</td><td>${fmtTs(c.expires_at)}</td><td>${c.used_by ? escHtml(c.used_by.slice(0, 8)) : 'unused'}</td></tr>`).join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Case File — Search Record</title><style>
    @page { size: letter; margin: 18mm 16mm; }
    * { box-sizing: border-box; }
    body { font: 10.5pt/1.45 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #1a1a1a; max-width: 178mm; margin: 0 auto; padding: 24px; }
    h1 { font-size: 20pt; margin: 0 0 2px; letter-spacing: .5px; }
    h2 { font-size: 13pt; border-bottom: 2px solid #1a1a1a; padding-bottom: 3px; margin: 26px 0 10px; page-break-after: avoid; }
    h3 { font-size: 11pt; margin: 14px 0 4px; page-break-after: avoid; }
    .brand { font-size: 9pt; letter-spacing: 2px; color: #555; text-transform: uppercase; }
    .conf { font-size: 8.5pt; border: 1px solid #999; padding: 4px 8px; display: inline-block; margin-top: 8px; letter-spacing: 1px; }
    dl { display: grid; grid-template-columns: 110px 1fr; gap: 2px 10px; margin: 0; }
    dt { font-weight: 600; color: #444; }
    dd { margin: 0; }
    .restricted { background: #f6f6f6; padding: 2px 6px; }
    .badge { font-size: 8pt; padding: 1px 6px; border: 1px solid #333; border-radius: 8px; vertical-align: middle; }
    .b-verified { background: #d8f0d8; } .b-pending { background: #fdf0d0; } .b-rejected { background: #f0d0d0; } .b-escalated { background: #e0d8f5; }
    table { width: 100%; border-collapse: collapse; font-size: 9pt; margin-top: 6px; }
    th, td { border: 1px solid #bbb; padding: 4px 6px; text-align: left; vertical-align: top; }
    th { background: #eee; }
    .body { white-space: pre-wrap; word-break: break-word; }
    .entry { border: 1px solid #ccc; border-radius: 4px; padding: 10px 12px; margin: 10px 0; page-break-inside: avoid; }
    .summary { display: flex; gap: 18px; flex-wrap: wrap; margin: 12px 0; font-size: 10pt; }
    .summary b { font-size: 14pt; display: block; }
    .foot { margin-top: 30px; font-size: 8.5pt; color: #555; border-top: 1px solid #ccc; padding-top: 6px; }
    @media print { body { padding: 0; } .noprint { display: none; } }
    .noprint { margin: 10px 0; }
    .noprint button { font: inherit; padding: 6px 14px; cursor: pointer; }
  </style></head><body>
    <div class="noprint"><button onclick="window.print()">Print / Save as PDF</button> · <a href="/">← back to dashboard</a></div>
    <div class="brand">${escHtml(caseDetails().brand)} — Search Coordination</div>
    <h1>Case File — Search Record</h1>
    <div>Generated ${exportedAt} · Case status: ACTIVE SEARCH${caseDetails().location ? ' · ' + escHtml(caseDetails().location) : ''}</div>
    <div class="conf">CONFIDENTIAL — SEARCH TEAM DISTRIBUTION ONLY</div>
    <div class="summary">
      <div><b>${sightings.length}</b>sighting records</div>
      <div><b>${sightings.filter(s => s.status === 'verified').length}</b>verified</div>
      <div><b>${sightings.filter(s => s.status === 'pending').length}</b>pending</div>
      <div><b>${messages.length}</b>chat messages</div>
      <div><b>${tasks.length}</b>tasks</div>
      <div><b>${checkins.length}</b>check-ins</div>
      <div><b>${media.length}</b>media files</div>
      <div><b>${audit.length}</b>audit events</div>
    </div>
    <h2>1 · Sighting Register</h2>
    ${sightings.length ? sightingBlocks : '<p>No sightings recorded.</p>'}
    <h2>2 · Team Communications</h2>
    ${messages.length ? `<table><thead><tr><th>Time (UTC)</th><th>Channel</th><th>Tag</th><th>Tier</th><th>Message</th></tr></thead><tbody>${msgRows}</tbody></table>` : '<p>No messages recorded.</p>'}
    <h2>3 · Task Board</h2>
    ${tasks.length ? `<table><thead><tr><th>Task</th><th>Zone</th><th>Status</th><th>Assignee</th><th>Helpers</th><th>Created by</th><th>Updated</th></tr></thead><tbody>${taskRows}</tbody></table>` : '<p>No tasks recorded.</p>'}
    <h2>4 · Check-ins &amp; Location Trails</h2>
    ${checkins.length ? `<table><thead><tr><th>Tag</th><th>Tier</th><th>Scope</th><th>Status</th><th>Trail points</th><th>Started</th><th>Last update</th></tr></thead><tbody>${checkinRows}</tbody></table>` : '<p>No check-ins recorded.</p>'}
    <h2>5 · Media Register</h2>
    ${media.length ? `<table><thead><tr><th>ID</th><th>Uploader</th><th>Tier</th><th>Type</th><th>Size</th><th>Sighting</th><th>Message</th><th>Uploaded</th></tr></thead><tbody>${mediaRows}</tbody></table>` : '<p>No media uploaded.</p>'}
    <h2>6 · Investigator Accounts</h2>
    ${accounts.length ? `<table><thead><tr><th>Name</th><th>Tier</th><th>Status</th><th>Note</th><th>Created</th><th>Decided by</th><th>Decided at</th></tr></thead><tbody>${acctRows}</tbody></table>` : '<p>No investigator accounts.</p>'}
    ${codes.length ? `<table style="margin-top:10px"><thead><tr><th>Code ID</th><th>Created by</th><th>Created</th><th>Expires</th><th>Used by</th></tr></thead><tbody>${codeRows}</tbody></table>` : ''}
    <h2>7 · Audit Log</h2>
    <table><thead><tr><th>Time (UTC)</th><th>Actor</th><th>Tier</th><th>Action</th><th>Entity</th><th>IP</th></tr></thead><tbody>${auditRows}</tbody></table>
    <div class="foot">Generated by the ${escHtml(caseDetails().name)} search-coordination system. Companion machine-readable export: GET /api/admin/casefile (JSON). Passphrase credentials are excluded from all exports. Verify figures against the live system before distribution.</div>
  </body></html>`;

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

// ---------- SSE ----------

function handleEvents(req, res) {
  const sess = getSession(req);
  // an open dashboard counts as activity — keeps last_seen fresh so the
  // idle timeout only kills sessions whose owner actually went away
  const keepAlive = sess ? setInterval(() => touchSessionLastSeen(sess.id), 60_000) : null;
  if (keepAlive && typeof keepAlive.unref === 'function') keepAlive.unref();
  res.on('close', () => { if (keepAlive) clearInterval(keepAlive); });
  hub.addClient('public', res, req);
  if (sess) {
    hub.addClient('ops', res, req);
    // restricted chat channels only reach tiers allowed to see them
    for (const ch of sseChannelsFor(sess.tier)) {
      if (ch !== 'ops') hub.addClient(ch, res, req);
    }
  }
  res.write(`event: snapshot\ndata: ${JSON.stringify({
    public: publicState(),
    ops: sess ? opsState(sess) : null,
    tier: sess?.tier || 'civilian'
  })}\n\n`);
}

// ---------- static files ----------

function safeFile(pathname) {
  const decoded = decodeURIComponent(pathname.split('?')[0]);
  const relative = normalize(decoded).replace(/^([/\\])+/, '');
  const candidate = resolve(join(root, relative || 'index.html'));
  return candidate === root || candidate.startsWith(`${root}/`) ? candidate : null;
}

async function serveStatic(req, res, pathname) {
  const path = safeFile(pathname);
  if (!path) {
    res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  let stat;
  try {
    stat = await fs.stat(path);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const extension = extname(path).toLowerCase();
  const cache = extension === '.html' || extension === '.js' || extension === '.css'
    ? 'no-store'
    : 'public, max-age=3600';
  const headers = {
    ...baseHeaders,
    'Content-Type': types[extension] || 'application/octet-stream',
    'Cache-Control': cache
  };
  if (isSecureRequest(req)) headers['Strict-Transport-Security'] = 'max-age=31536000';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  // the landing page is templated per-case at serve time
  if (path.endsWith('index.html')) {
    try {
      res.end(renderIndex(await fs.readFile(path, 'utf8')));
    } catch {
      createReadStream(path).pipe(res);
    }
    return;
  }
  createReadStream(path).pipe(res);
}

// ---------- router ----------

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // Force HTTPS for public hostnames. Loopback dev (127.0.0.1/localhost)
  // stays plain HTTP. Cloudflare normally handles this, but the origin
  // redirect guarantees it even if "Always Use HTTPS" is off.
  const hostOnly = String(req.headers.host || '').split(':')[0];
  const isLocalHost = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostOnly);
  if (!isSecureRequest(req) && !isLocalHost && (method === 'GET' || method === 'HEAD')) {
    res.writeHead(301, {
      ...baseHeaders,
      Location: `https://${req.headers.host}${req.url}`,
      'Cache-Control': 'no-store'
    });
    return res.end();
  }

  try {
    if (pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !originAllowed(req)) {
        return sendError(res, 403, 'origin check failed');
      }

      if (pathname === '/api/events' && method === 'GET') {
        return handleEvents(req, res);
      }

      const sess = getSession(req);

      // ---- public (civilian) endpoints ----
      if (pathname === '/api/public/state' && method === 'GET') {
        return sendJSON(res, 200, publicState());
      }
      const casePhotoMatch = pathname.match(/^\/api\/case-photo\/([A-Za-z0-9-]+)$/);
      if (casePhotoMatch && (method === 'GET' || method === 'HEAD')) {
        return await handleCasePhotoServe(req, res, sess, casePhotoMatch[1]);
      }
      if (pathname === '/api/sightings' && method === 'POST') {
        return await handlePublicSightingSubmit(req, res, sess);
      }
      if (pathname === '/api/auth/unlock' && method === 'POST') {
        return await handleUnlock(req, res);
      }
      if (pathname === '/api/auth/account-login' && method === 'POST') {
        return await handleAccountLogin(req, res);
      }
      if (pathname === '/api/auth/recovery' && method === 'POST') {
        return await handleRecoveryLogin(req, res);
      }
      if (pathname === '/api/investigator/enroll' && method === 'POST') {
        return await handleInvestigatorEnroll(req, res);
      }
      if (pathname === '/api/investigator/request' && method === 'POST') {
        return await handleInvestigatorRequest(req, res);
      }
      if (pathname === '/api/auth/webauthn/login-options' && method === 'POST') {
        return await handleWebAuthnLoginOptions(req, res);
      }
      if (pathname === '/api/auth/webauthn/login-verify' && method === 'POST') {
        return await handleWebAuthnLoginVerify(req, res);
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        return await handleLogout(req, res);
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        return sendJSON(res, 200, { tier: sess?.tier || 'civilian', tag: sess?.tag || null });
      }

      // ---- everything below requires team or admin ----
      if (!sess) return sendError(res, 401, 'unlock required');

      if (pathname === '/api/ops/state' && method === 'GET') {
        if (!rateLimit(req, res, `opsstate:${sess.id}`, 240, 60_000)) return;
        return sendJSON(res, 200, opsState(sess));
      }
      if (pathname === '/api/checkin' && method === 'POST') {
        return await handleCheckin(req, res, sess);
      }
      if (pathname === '/api/checkin' && method === 'DELETE') {
        return await handleCheckinStop(req, res, sess);
      }
      if (pathname === '/api/checkin/trail' && method === 'GET') {
        // location history is investigator+admin only
        if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
        const checkinId = url.searchParams.get('checkinId');
        const active = listActiveCheckins().find((c) => c.id === checkinId);
        if (!active) return sendError(res, 404, 'check-in not active');
        const since = Number(url.searchParams.get('since') || 0);
        return sendJSON(res, 200, { points: getCheckinTrail(checkinId, Number.isFinite(since) ? since : 0) });
      }
      if (pathname === '/api/ops/case-photo' && method === 'POST') {
        return await handleCasePhotoUpload(req, res, sess);
      }
      if (pathname === '/api/ops/case-photos' && method === 'GET') {
        if (!isInvestigator(sess.tier)) return sendError(res, 403, 'investigator access required');
        return sendJSON(res, 200, { photos: listCasePhotos() });
      }
      const casePhotoAssignMatch = pathname.match(/^\/api\/ops\/case-photo\/([A-Za-z0-9-]+)\/assign$/);
      if (casePhotoAssignMatch && method === 'POST') {
        return await handleCasePhotoAssign(req, res, sess, casePhotoAssignMatch[1]);
      }
      const casePhotoAudMatch = pathname.match(/^\/api\/ops\/case-photo\/([A-Za-z0-9-]+)\/audience$/);
      if (casePhotoAudMatch && method === 'POST') {
        return await handleCasePhotoAudience(req, res, sess, casePhotoAudMatch[1]);
      }
      const casePhotoDelMatch = pathname.match(/^\/api\/ops\/case-photo\/([A-Za-z0-9-]+)$/);
      if (casePhotoDelMatch && method === 'DELETE') {
        return await handleCasePhotoDelete(req, res, sess, casePhotoDelMatch[1]);
      }
      if (pathname === '/api/ops/media' && method === 'POST') {
        return await handleMediaUpload(req, res, sess);
      }
      const mediaMatch = pathname.match(/^\/api\/ops\/media\/([A-Za-z0-9-]+)$/);
      if (mediaMatch && method === 'GET') {
        return await handleMediaServe(req, res, sess, mediaMatch[1]);
      }
      if (pathname === '/api/ops/messages' && method === 'POST') {
        return await handleMessage(req, res, sess);
      }
      if (pathname === '/api/ops/tasks' && method === 'POST') {
        return await handleTaskCreate(req, res, sess);
      }
      if (pathname === '/api/investigator/accounts' && method === 'GET') {
        return await handleInvestigatorAccounts(req, res, sess);
      }
      if (pathname === '/api/investigator/accounts/decision' && method === 'POST') {
        return await handleInvestigatorDecision(req, res, sess);
      }
      if (pathname === '/api/auth/webauthn/register-options' && method === 'POST') {
        return await handleWebAuthnRegisterOptions(req, res, sess);
      }
      if (pathname === '/api/auth/webauthn/register-verify' && method === 'POST') {
        return await handleWebAuthnRegisterVerify(req, res, sess);
      }
      if (pathname === '/api/auth/webauthn/delete' && method === 'POST') {
        return await handleWebAuthnDelete(req, res, sess);
      }
      const taskMatch = pathname.match(/^\/api\/ops\/tasks\/([A-Za-z0-9-]+)$/);
      if (taskMatch && method === 'POST') {
        return await handleTaskUpdate(req, res, sess, taskMatch[1]);
      }

      // ---- team + admin: sighting intake & review (shared gating) ----
      if (pathname === '/api/ops/sightings' && method === 'POST') {
        return await handleSightingCreateOps(req, res, sess);
      }
      if (pathname === '/api/ops/sightings/followup' && method === 'POST') {
        return await handleSightingFollowUp(req, res, sess);
      }
      if (pathname === '/api/ops/sightings/match' && method === 'POST') {
        return await handleSightingMatch(req, res, sess);
      }
      if (pathname === '/api/ops/sightings/publish-block' && method === 'POST') {
        return await handleSightingPublishBlock(req, res, sess);
      }
      const sightingMatch = pathname.match(/^\/api\/ops\/sightings\/([A-Za-z0-9-]+)\/review$/);
      if (sightingMatch && method === 'POST') {
        return await handleSightingReview(req, res, sess, sightingMatch[1]);
      }

      // self-service passphrase change — any signed-in tier with an
      // account (investigator or admin); family has no account
      if (pathname === '/api/account/passphrase' && method === 'POST') {
        return await handleAccountPassphraseChange(req, res, sess);
      }

      // ---- admin-only ----
      if (sess.tier !== 'admin') return sendError(res, 403, 'admin only');

      if (pathname === '/api/admin/enrollment-codes' && method === 'POST') {
        return await handleEnrollmentCodeCreate(req, res, sess);
      }
      if (pathname === '/api/admin/recovery-codes' && method === 'POST') {
        return await handleRecoveryCodesGenerate(req, res, sess);
      }
      if (pathname === '/api/admin/recovery-codes' && method === 'DELETE') {
        return await handleRecoveryCodesRevoke(req, res, sess);
      }
      if (pathname === '/api/admin/passkey-account' && method === 'POST') {
        return await handleAdminPasskeySetup(req, res, sess);
      }
      const passMatch = pathname.match(/^\/api\/admin\/passphrase\/(family|investigator)$/);
      if (passMatch && method === 'POST') {
        return await handleRotatePassphrase(req, res, sess, passMatch[1]);
      }
      const acctPassMatch = pathname.match(/^\/api\/admin\/accounts\/([A-Za-z0-9-]+)\/passphrase$/);
      if (acctPassMatch && method === 'POST') {
        return await handleAdminResetAccountPassphrase(req, res, sess, acctPassMatch[1]);
      }
      if (pathname === '/api/admin/sessions/revoke-all' && method === 'POST') {
        return await handleRevokeAllSessions(req, res, sess);
      }
      const sessionMatch = pathname.match(/^\/api\/admin\/sessions\/([A-Za-z0-9-]+)\/revoke$/);
      if (sessionMatch && method === 'POST') {
        return await handleRevokeSession(req, res, sess, sessionMatch[1]);
      }
      if (pathname === '/api/ops/settings/map' && method === 'POST') {
        return await handleMapCenter(req, res, sess);
      }
      if (pathname === '/api/admin/case-details' && method === 'POST') {
        return await handleCaseDetailsSave(req, res, sess);
      }
      if (pathname === '/api/ops/board/item' && method === 'POST') {
        return await handleBoardItem(req, res, sess);
      }
      if (pathname === '/api/ops/board/lanes' && method === 'POST') {
        return await handleBoardLanes(req, res, sess);
      }
      if (pathname === '/api/ops/board/zone' && method === 'POST') {
        return await handleBoardZone(req, res, sess);
      }
      if (pathname === '/api/ops/audit' && method === 'GET') {
        return await handleAuditList(req, res, sess);
      }
      if (pathname === '/api/admin/casefile' && method === 'GET') {
        return handleCasefileExport(req, res, sess);
      }
      if (pathname === '/api/admin/casefile/print' && method === 'GET') {
        return handleCasefilePrint(req, res, sess);
      }
      if (pathname === '/api/admin/backup' && method === 'GET') {
        return await handleBackupDownload(req, res, sess);
      }

      return sendError(res, 404, 'not found');
    }

    if (method === 'GET' || method === 'HEAD') {
      return await serveStatic(req, res, pathname);
    }
    res.writeHead(405, { ...baseHeaders, Allow: 'GET, HEAD' });
    res.end();
  } catch (err) {
    console.error(`${method} ${pathname} failed:`, err);
    if (!res.headersSent) {
      const status = err.message === 'payload too large' ? 413 : err.message === 'invalid JSON' ? 400 : 500;
      sendError(res, status, status === 500 ? 'request failed' : err.message);
    }
    else res.end();
  }
});

server.listen(port, host, () => {
  console.log(`${caseDetails().name} site listening at http://${host}:${port}`);
  console.log(`DB: ${process.env.MPA_DB_PATH || 'data/site.db'}`);
});
