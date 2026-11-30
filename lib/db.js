/**
 * SQLite persistence for the missing-persons search coordination site.
 * Uses Node's built-in node:sqlite — zero external dependencies.
 * The database file lives in data/site.db and is gitignored.
 *
 * Access tiers:
 *   civilian     — no session; public endpoints only
 *   family       — shared family passphrase + self-chosen tag
 *   investigator — individual approved accounts
 *   admin        — passkey-first owner account
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = process.env.MPA_DB_PATH || join(root, 'data', 'site.db');
export const DATA_DIR = dirname(dbPath);
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,               -- sha256 of bearer token
  tier TEXT NOT NULL CHECK (tier IN ('family','investigator','admin')),
  tag TEXT NOT NULL,                 -- self-chosen display tag (team) or 'admin'
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS sightings (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('public','family','investigator','admin')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','verified','rejected','escalated')),
  -- restricted fields: NEVER returned by public endpoints
  detail TEXT NOT NULL DEFAULT '',
  when_text TEXT,
  area_text TEXT,
  contact TEXT,
  submitter_hash TEXT,
  reporter_tag TEXT,
  confidence TEXT CHECK (confidence IN ('certain','likely','unsure')),
  observed_via TEXT CHECK (observed_via IN ('self','other','item')),
  direction TEXT,
  -- public-safe fields (admin controlled)
  public_title TEXT,
  public_note TEXT,
  lat REAL,
  lng REAL,
  radius_m INTEGER,
  zone TEXT,
  -- review metadata
  reviewed_by_tag TEXT,
  reviewed_by_tier TEXT,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sightings_status ON sightings(status, created_at);

CREATE TABLE IF NOT EXISTS checkins (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  tier TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('once','live')),
  consent INTEGER NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,
  heading REAL,
  speed REAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_checkins_active ON checkins(active, expires_at);

CREATE TABLE IF NOT EXISTS location_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkin_id TEXT NOT NULL REFERENCES checkins(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_locpoints_checkin ON location_points(checkin_id, ts);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('ops','investigators','family','announce')),
  tag TEXT NOT NULL,
  tier TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  zone TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','claimed','done')),
  assignee_tag TEXT,
  created_by_tag TEXT,
  created_tier TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at);

CREATE TABLE IF NOT EXISTS task_helpers (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  member TEXT NOT NULL,                     -- account_id, or session id for family
  tag TEXT NOT NULL,
  tier TEXT,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, member)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_tag TEXT,
  actor_tier TEXT,
  ip TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);

CREATE TABLE IF NOT EXISTS case_photos (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL DEFAULT 'library',  -- legacy column; library model uses assignments
  caption TEXT,
  mime TEXT NOT NULL,
  size INTEGER,
  audience TEXT NOT NULL DEFAULT 'public', -- 'public' | 'team' (investigators-only)
  uploaded_by_tag TEXT,
  uploaded_by_tier TEXT,
  created_at INTEGER NOT NULL
);

-- slot assignments: which library photo is live in each display slot.
-- Append-only events; latest row per slot wins. photo_id NULL = site default.
CREATE TABLE IF NOT EXISTS case_photo_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_id TEXT,
  slot TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_case_photo_slots_slot ON case_photo_slots(slot, created_at);

-- one-time admin recovery codes (break-glass without server access)
CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_by_tag TEXT,
  created_at INTEGER NOT NULL,
  used_at INTEGER,
  used_ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_case_photos_slot ON case_photos(slot, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  uploader_tag TEXT NOT NULL,
  uploader_tier TEXT NOT NULL,
  mime TEXT NOT NULL,
  filename TEXT,
  size INTEGER NOT NULL,
  sighting_id TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_sighting ON media(sighting_id);
CREATE INDEX IF NOT EXISTS idx_media_message ON media(message_id);

CREATE TABLE IF NOT EXISTS investigator_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  passphrase_hash TEXT NOT NULL,          -- salt$hash (scrypt), same format as tier passphrases
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected','disabled')),
  is_founder INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  decided_by_tag TEXT,
  decided_by_tier TEXT,
  decided_at INTEGER
);

CREATE TABLE IF NOT EXISTS enrollment_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,         -- sha256 of the plaintext code
  created_by_tag TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES investigator_accounts(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,     -- base64url credential ID from the authenticator
  public_key_jwk TEXT NOT NULL,           -- JWK JSON — public key only, never private material
  alg TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webauthn_account ON webauthn_credentials(account_id);
`);

// Columns added after initial schema — safe no-op on fresh DBs.
for (const stmt of [
  'ALTER TABLE sightings ADD COLUMN confidence TEXT',
  'ALTER TABLE sightings ADD COLUMN observed_via TEXT',
  'ALTER TABLE sightings ADD COLUMN direction TEXT',
  'ALTER TABLE sightings ADD COLUMN accidental INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE sightings ADD COLUMN board_hidden INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE sightings ADD COLUMN match_state TEXT NOT NULL DEFAULT 'unknown'",
  'ALTER TABLE sightings ADD COLUMN occurred_at INTEGER',
  'ALTER TABLE sightings ADD COLUMN follow_up INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE sightings ADD COLUMN submit_ip TEXT',
  'ALTER TABLE sightings ADD COLUMN submitter_ua TEXT',
  'ALTER TABLE sightings ADD COLUMN submitter_lang TEXT',
  'ALTER TABLE sightings ADD COLUMN submitter_country TEXT',
  'ALTER TABLE sightings ADD COLUMN submitter_referer TEXT',
  'ALTER TABLE sightings ADD COLUMN publish_blocked INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE messages ADD COLUMN media_ids TEXT',
  'ALTER TABLE sessions ADD COLUMN account_id TEXT',
  'ALTER TABLE sessions ADD COLUMN idle_ms INTEGER',
  'ALTER TABLE investigator_accounts ADD COLUMN tier TEXT NOT NULL DEFAULT ' + "'investigator'",
  "ALTER TABLE case_photos ADD COLUMN audience TEXT NOT NULL DEFAULT 'public'"
]) {
  try { db.exec(stmt); } catch { /* column already exists */ }
}

// Promote board event times onto the sighting record — occurred_at is
// now the canonical "when it happened" used by timelines everywhere.
try {
  db.prepare(`UPDATE sightings SET occurred_at = (
    SELECT bi.event_at FROM board_items bi
    WHERE bi.sighting_id = sightings.id AND bi.event_at IS NOT NULL
  ) WHERE occurred_at IS NULL`).run();
} catch { /* board_items may not exist yet on very old DBs */ }

// Chat consolidation: the old family-only channel merged into the main
// channel — every signed-in tier sees 'ops' now.
try { db.prepare("UPDATE messages SET channel = 'ops' WHERE channel = 'family'").run(); } catch {}

// One-time migration: pre-library case_photos used `slot` as the
// assignment. Convert display-slot rows into assignment events and
// mark team rows as team-audience library photos.
try {
  const legacy = db.prepare("SELECT id, slot, created_at FROM case_photos WHERE slot != 'library'").all();
  if (legacy.length) {
    const ins = db.prepare('INSERT INTO case_photo_slots (photo_id, slot, created_at) VALUES (?,?,?)');
    const aud = db.prepare("UPDATE case_photos SET audience = ?, slot = 'library' WHERE id = ?");
    for (const r of legacy) {
      if (['card', 'banner', 'lightbox', 'share'].includes(r.slot)) {
        ins.run(r.id, r.slot, r.created_at);
        aud.run('public', r.id);
      } else if (r.slot === 'team') {
        aud.run('team', r.id);
      }
    }
  }
} catch { /* fresh DB or already migrated */ }

// One-time migration: location_points created before the FK existed get
// rebuilt so trail rows cascade-delete with their check-in. Trail data is
// transient by design (12 h retention), so a rebuild loses nothing durable.
{
  const fks = db.prepare('PRAGMA foreign_key_list(location_points)').all();
  if (fks.length === 0) {
    db.exec(`
      DROP TABLE location_points;
      CREATE TABLE location_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checkin_id TEXT NOT NULL REFERENCES checkins(id) ON DELETE CASCADE,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_locpoints_checkin ON location_points(checkin_id, ts);
    `);
  }
}

// ---------- investigation board ----------
// Custom lanes + per-sighting placement. Investigators drag sightings onto
// lanes; event_at (optional ms timestamp) positions cards in time, sort
// gives manual order within a lane when no timestamp is known.
db.exec(`
CREATE TABLE IF NOT EXISTS board_lanes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS board_items (
  sighting_id TEXT PRIMARY KEY,
  lane_id TEXT,
  event_at INTEGER,
  sort REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_board_items_lane ON board_items(lane_id, sort);
CREATE TABLE IF NOT EXISTS search_zones (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  radius_m INTEGER NOT NULL,
  color TEXT NOT NULL,
  note TEXT,
  created_by_tag TEXT,
  created_at INTEGER NOT NULL
);
`);

export const now = () => Date.now();
export const uuid = () => randomUUID();
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function audit(actor, action, entity, entityId, meta = {}) {
  try {
    db.prepare(
      'INSERT INTO audit_events (ts, actor_tag, actor_tier, ip, action, entity, entity_id, meta) VALUES (?,?,?,?,?,?,?,?)'
    ).run(now(), actor?.tag || null, actor?.tier || null,
      actor?.ip || null, action, entity || null, entityId || null, JSON.stringify(meta));
  } catch (err) {
    console.error('audit write failed:', err.message);
  }
}

// Consistent point-in-time snapshot via SQLite's online backup — safe to
// run while the site is live; used by the admin on-demand backup download.
export function backupDatabase(destPath) {
  db.exec(`VACUUM INTO '${String(destPath).replace(/'/g, "''")}'`);
}

// ---------- passphrases (stored as scrypt hashes in settings) ----------

export function getPassphraseHash(kind) {
  // kind: 'family' | 'investigator' | 'admin' — returns {salt, hash} or null
  const raw = getSetting(`auth.${kind}.hash`);
  if (!raw) return null;
  const [salt, hash] = raw.split('$');
  return salt && hash ? { salt, hash } : null;
}

export function setPassphraseHash(kind, salt, hash) {
  setSetting(`auth.${kind}.hash`, `${salt}$${hash}`);
}

// ---------- sessions ----------

export function createSession({ tier, tag, ip, userAgent, accountId = null, idleMs = null, ttlMs = 12 * 3600 * 1000 }) {
  const token = randomUUID() + randomUUID();
  const id = sha256(token);
  const ts = now();
  db.prepare(
    'INSERT INTO sessions (id, tier, tag, account_id, idle_ms, created_at, expires_at, last_seen, ip, user_agent) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, tier, tag, accountId, idleMs, ts, ts + ttlMs, ts, ip || null, (userAgent || '').slice(0, 200));
  return token;
}

export function getSessionUser(token) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sha256(token));
  if (!row || row.expires_at < now()) return null;
  // idle timeout: sessions unused for idle_ms are dead — a stolen cookie
  // that nobody uses expires quickly instead of living out its TTL
  if (row.idle_ms && now() - row.last_seen > row.idle_ms) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id);
    return null;
  }
  // touch last_seen at most once per 60s
  if (now() - row.last_seen > 60000) {
    db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now(), row.id);
  }
  return row;
}

// Called by the SSE stream so an open dashboard counts as activity.
export function touchSessionLastSeen(sessionId) {
  db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now(), sessionId);
}

export function deleteSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(sha256(token));
}

export function listSessions() {
  return db.prepare(
    'SELECT id, tier, tag, created_at, expires_at, last_seen, ip FROM sessions WHERE expires_at > ? ORDER BY last_seen DESC'
  ).all(now());
}

export function revokeSession(id) {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
}

export function revokeAllSessionsForTier(tier) {
  return db.prepare('DELETE FROM sessions WHERE tier = ?').run(tier).changes;
}

// ---------- sightings ----------

export function createSighting({ source, detail, whenText, areaText, direction, contact, submitterHash, reporterTag, confidence, observedVia, lat = null, lng = null, status = 'pending', submitIp = null, submitterUa = null, submitterLang = null, submitterCountry = null, submitterReferer = null }) {
  const id = uuid();
  db.prepare(
    `INSERT INTO sightings (id, created_at, source, status, detail, when_text, area_text, direction, contact, submitter_hash, reporter_tag, confidence, observed_via, lat, lng,
       submit_ip, submitter_ua, submitter_lang, submitter_country, submitter_referer)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, now(), source, status, detail, whenText || null, areaText || null, direction || null, contact || null, submitterHash || null, reporterTag || null, confidence || null, observedVia || null, lat, lng,
    submitIp, submitterUa, submitterLang, submitterCountry, submitterReferer);
  return db.prepare('SELECT * FROM sightings WHERE id = ?').get(id);
}

export function listPublicSightings() {
  // Only sightings confirmed as the missing person reach the public/family
  // feed — 'unknown' identity stays internal until resolved. Coordinates
  // are quantized to ~110 m and the radius is floored so exact pins never
  // go public.
  return db.prepare(
    `SELECT id, created_at, public_title, public_note, zone, radius_m, reviewed_at, lat, lng, when_text, occurred_at
     FROM sightings WHERE status = 'verified' AND match_state = 'match' AND publish_blocked = 0 ORDER BY created_at DESC LIMIT 100`
  ).all().map((s) => ({
    id: s.id,
    created_at: s.created_at,
    public_title: s.public_title,
    public_note: s.public_note,
    zone: s.zone,
    when_text: s.when_text,
    radius_m: Math.max(s.radius_m || 500, 400),
    reviewed_at: s.reviewed_at,
    occurred_at: s.occurred_at,
    lat: s.lat == null ? null : Math.round(s.lat * 1000) / 1000,
    lng: s.lng == null ? null : Math.round(s.lng * 1000) / 1000
  }));
}

export function listPendingSightings() {
  return db.prepare(
    `SELECT id, created_at, source, status, detail, when_text, area_text, direction, contact, reporter_tag,
            confidence, observed_via, submitter_hash, submit_ip, submitter_ua, submitter_lang, submitter_country, submitter_referer, publish_blocked,
            public_title, public_note, lat, lng, radius_m, zone, reviewed_by_tag, reviewed_at, match_state, occurred_at
     FROM sightings WHERE status IN ('pending','escalated') ORDER BY created_at DESC LIMIT 200`
  ).all();
}

export function listAllSightingsOps() {
  return db.prepare(
    `SELECT id, created_at, source, status, public_title, public_note, lat, lng, radius_m, zone,
            detail, when_text, area_text, direction, contact, reporter_tag, confidence, observed_via, submitter_hash, submit_ip, submitter_ua, submitter_lang, submitter_country, submitter_referer, publish_blocked, reviewed_by_tag, reviewed_at, board_hidden, match_state, occurred_at, follow_up
     FROM sightings ORDER BY created_at DESC LIMIT 200`
  ).all();
}

export function reviewSighting(id, { status, publicTitle, publicNote, lat, lng, radiusM, zone, reviewerTag, reviewerTier, accidental = 0, whenText, areaText, direction, matchState = null, occurredAt = undefined }) {
  db.prepare(
    `UPDATE sightings SET status=?, public_title=?, public_note=?, lat=?, lng=?, radius_m=?, zone=?,
       reviewed_by_tag=?, reviewed_by_tier=?, reviewed_at=?, accidental=?, match_state=COALESCE(?, match_state) WHERE id=?`
  ).run(status, publicTitle ?? null, publicNote ?? null,
    lat ?? null, lng ?? null, radiusM ?? null, zone ?? null,
    reviewerTag, reviewerTier, now(), accidental ? 1 : 0, matchState, id);
  // reviewer corrections to the report's own words — undefined means
  // "leave as submitted", empty string clears the field
  const sets = [], vals = [];
  if (whenText !== undefined) { sets.push('when_text=?'); vals.push(whenText || null); }
  if (areaText !== undefined) { sets.push('area_text=?'); vals.push(areaText || null); }
  if (direction !== undefined) { sets.push('direction=?'); vals.push(direction || null); }
  if (occurredAt !== undefined) { sets.push('occurred_at=?'); vals.push(occurredAt ?? null); }
  if (sets.length) {
    db.prepare(`UPDATE sightings SET ${sets.join(', ')} WHERE id=?`).run(...vals, id);
  }
  return db.prepare('SELECT * FROM sightings WHERE id = ?').get(id);
}

// ---------- investigation board ----------

export function listBoardLanes() {
  return db.prepare('SELECT id, name, sort, created_at FROM board_lanes ORDER BY sort, created_at').all();
}

export function createBoardLane(name, sort) {
  const id = uuid();
  db.prepare('INSERT INTO board_lanes (id, name, sort, created_at) VALUES (?,?,?,?)').run(id, name, sort ?? now(), now());
  return id;
}

export function renameBoardLane(id, name) {
  return db.prepare('UPDATE board_lanes SET name = ? WHERE id = ?').run(name, id).changes;
}

export function deleteBoardLane(id) {
  // items in the lane fall back to the unassigned pool
  db.prepare('UPDATE board_items SET lane_id = NULL WHERE lane_id = ?').run(id);
  return db.prepare('DELETE FROM board_lanes WHERE id = ?').run(id).changes;
}

export function reorderBoardLanes(orderIds) {
  const stmt = db.prepare('UPDATE board_lanes SET sort = ? WHERE id = ?');
  orderIds.forEach((id, i) => stmt.run(i * 1000 + 1, id));
}

export function listBoardItems() {
  return db.prepare('SELECT sighting_id, lane_id, event_at, sort, updated_at, updated_by FROM board_items').all();
}

export function upsertBoardItem(sightingId, { laneId = null, eventAt = null, sort = null } = {}, byTag = null) {
  const s = sort ?? now();
  db.prepare(
    `INSERT INTO board_items (sighting_id, lane_id, event_at, sort, updated_at, updated_by)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(sighting_id) DO UPDATE SET lane_id=excluded.lane_id, event_at=excluded.event_at,
       sort=excluded.sort, updated_at=excluded.updated_at, updated_by=excluded.updated_by`
  ).run(sightingId, laneId, eventAt, s, now(), byTag);
}

export function deleteBoardItem(sightingId) {
  return db.prepare('DELETE FROM board_items WHERE sighting_id = ?').run(sightingId).changes;
}

export function setSightingBoardHidden(id, hidden) {
  return db.prepare('UPDATE sightings SET board_hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id).changes;
}

export function setSightingMatch(id, matchState) {
  return db.prepare('UPDATE sightings SET match_state = ? WHERE id = ?').run(matchState, id).changes;
}

export function setSightingOccurredAt(id, occurredAt) {
  return db.prepare('UPDATE sightings SET occurred_at = ? WHERE id = ?').run(occurredAt ?? null, id).changes;
}

export function setSightingFollowUp(id, on) {
  return db.prepare('UPDATE sightings SET follow_up = ? WHERE id = ?').run(on ? 1 : 0, id).changes;
}

export function setSightingPublishBlocked(id, blocked) {
  return db.prepare('UPDATE sightings SET publish_blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id).changes;
}

// Submitter IPs live in audit_events (sighting.submit rows), not on the
// sighting itself — one pass builds { sightingId: ip } for investigator
// display. Earliest submit event wins.
export function sightingSubmitIps() {
  const rows = db.prepare(
    `SELECT entity_id, ip FROM audit_events
     WHERE action = 'sighting.submit' AND entity_id IS NOT NULL ORDER BY ts ASC`
  ).all();
  const out = {};
  for (const r of rows) if (r.entity_id && !(r.entity_id in out)) out[r.entity_id] = r.ip;
  return out;
}

// ---------- search zones (investigation map) ----------

export function listSearchZones() {
  return db.prepare('SELECT * FROM search_zones ORDER BY created_at').all();
}

export function createSearchZone({ name, lat, lng, radiusM, color, note }, tag) {
  const id = uuid();
  db.prepare(
    'INSERT INTO search_zones (id, name, lat, lng, radius_m, color, note, created_by_tag, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(id, name, lat, lng, radiusM, color, note || null, tag, now());
  return id;
}

export function deleteSearchZone(id) {
  return db.prepare('DELETE FROM search_zones WHERE id = ?').run(id).changes;
}

// First-use seed: a couple of starter lanes so the board isn't empty.
export function ensureBoardLanes() {
  if (listBoardLanes().length) return;
  createBoardLane('Confirmed', 1);
  createBoardLane('Possible', 2);
  createBoardLane('Vehicle', 3);
  createBoardLane('Unsorted', 4);
}

// Reports filed by a given session tag — powers the reporter's own
// "my reports" status view. Tag-scoped: family members share the
// passphrase anyway, so tag collisions inside the family tier are
// acceptable; investigator/admin tags are unique names.
export function listSightingsForReporter(tag) {
  if (!tag) return [];
  return db.prepare(
    `SELECT id, created_at, status, public_title, when_text, area_text, reviewed_at
     FROM sightings WHERE reporter_tag = ? ORDER BY created_at DESC LIMIT 50`
  ).all(tag);
}

export function getSighting(id) {
  return db.prepare('SELECT * FROM sightings WHERE id = ?').get(id) || null;
}

// ---------- checkins / live locations ----------

export const LIVE_TTL_MS = 30 * 60 * 1000;
export const ONCE_TTL_MS = 2 * 3600 * 1000;

export function upsertCheckin({ sessionId, tag, tier, scope, lat, lng, accuracy, heading, speed }) {
  const ts = now();
  const ttl = scope === 'live' ? LIVE_TTL_MS : ONCE_TTL_MS;
  const existing = db.prepare('SELECT id FROM checkins WHERE session_id = ?').get(sessionId);
  const id = existing?.id || uuid();
  if (existing) {
    db.prepare(
      `UPDATE checkins SET tag=?, tier=?, scope=?, consent=1, lat=?, lng=?, accuracy=?, heading=?, speed=?,
       updated_at=?, expires_at=?, active=1 WHERE id=?`
    ).run(tag, tier, scope, lat, lng, accuracy ?? null, heading ?? null, speed ?? null, ts, ts + ttl, id);
  } else {
    db.prepare(
      `INSERT INTO checkins (id, session_id, tag, tier, scope, consent, lat, lng, accuracy, heading, speed, created_at, updated_at, expires_at, active)
       VALUES (?,?,?,?,?,1,?,?,?,?,?,?,?,?,1)`
    ).run(id, sessionId, tag, tier, scope, lat, lng, accuracy ?? null, heading ?? null, speed ?? null, ts, ts, ts + ttl);
  }
  recordLocationPoint(id, lat, lng, ts);
  return { ...db.prepare('SELECT * FROM checkins WHERE id = ?').get(id), isNew: !existing };
}

function recordLocationPoint(checkinId, lat, lng, ts) {
  // Throttle trail points: at most one per 20s unless moved > 25 m.
  const last = db.prepare(
    'SELECT lat, lng, ts FROM location_points WHERE checkin_id = ? ORDER BY ts DESC LIMIT 1'
  ).get(checkinId);
  if (last) {
    const dt = ts - last.ts;
    let moved = true;
    if (dt < 20000) {
      const dLat = (lat - last.lat) * 111320;
      const dLng = (lng - last.lng) * 111320 * Math.cos((lat * Math.PI) / 180);
      moved = Math.hypot(dLat, dLng) > 25;
    }
    if (dt < 20000 && !moved) return;
  }
  db.prepare('INSERT INTO location_points (checkin_id, lat, lng, ts) VALUES (?,?,?,?)')
    .run(checkinId, lat, lng, ts);
  db.prepare(
    `DELETE FROM location_points WHERE checkin_id = ? AND id NOT IN (
       SELECT id FROM location_points WHERE checkin_id = ? ORDER BY ts DESC LIMIT 400)`
  ).run(checkinId, checkinId);
  db.prepare('DELETE FROM location_points WHERE ts < ?').run(ts - 12 * 3600 * 1000);
}

export function stopCheckin(sessionId) {
  db.prepare('UPDATE checkins SET active = 0, updated_at = ? WHERE session_id = ?').run(now(), sessionId);
}

export function deactivateCheckinBySession(sessionId) {
  db.prepare('UPDATE checkins SET active = 0 WHERE session_id = ?').run(sessionId);
}

export function expireCheckins() {
  const expired = db.prepare(
    'SELECT id, session_id, tag FROM checkins WHERE active = 1 AND expires_at < ?'
  ).all(now());
  if (expired.length) {
    const stmt = db.prepare('UPDATE checkins SET active = 0 WHERE id = ?');
    for (const row of expired) stmt.run(row.id);
  }
  return expired;
}

export function getMyCheckin(sessionId) {
  const row = db.prepare('SELECT * FROM checkins WHERE session_id = ?').get(sessionId);
  if (!row || !row.active || row.expires_at < now()) return null;
  return row;
}

export function listActiveCheckins() {
  expireCheckins();
  // exact coordinates — team/admin channel only, never public
  return db.prepare(
    `SELECT c.id, c.session_id, c.tag, c.tier, c.scope, c.lat, c.lng, c.accuracy, c.heading, c.speed,
            c.created_at, c.updated_at, c.expires_at
     FROM checkins c
     WHERE c.active = 1 AND c.expires_at > ? ORDER BY c.updated_at DESC`
  ).all(now());
}

// Retention sweep — run periodically. Purges:
//   - location trail points older than 12 h (or orphaned by a deleted
//     check-in, which can happen for rows created before the FK existed)
//   - inactive check-ins whose expiry was more than 7 days ago (their
//     last-known coordinates are not kept indefinitely)
export function retentionSweep() {
  const ts = now();
  db.prepare('DELETE FROM location_points WHERE ts < ? OR checkin_id NOT IN (SELECT id FROM checkins)')
    .run(ts - 12 * 3600 * 1000);
  db.prepare('DELETE FROM checkins WHERE active = 0 AND expires_at < ?')
    .run(ts - 7 * 24 * 3600 * 1000);
}

export function getCheckinTrail(checkinId, sinceTs = 0) {
  return db.prepare(
    'SELECT lat, lng, ts FROM location_points WHERE checkin_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 400'
  ).all(checkinId, sinceTs);
}

export function countActiveCheckins() {
  expireCheckins();
  return db.prepare('SELECT COUNT(*) AS n FROM checkins WHERE active = 1 AND expires_at > ?').get(now()).n;
}

// ---------- messages ----------

export function addMessage({ channel, tag, tier, body, mediaIds = null }) {
  const id = uuid();
  db.prepare(
    'INSERT INTO messages (id, channel, tag, tier, body, media_ids, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(id, channel, tag, tier, body, mediaIds?.length ? JSON.stringify(mediaIds) : null, now());
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
}

export function listMessages(channel, limit = 50) {
  return db.prepare(
    'SELECT id, channel, tag, tier, body, created_at FROM messages WHERE channel = ? ORDER BY created_at DESC LIMIT ?'
  ).all(channel, limit).reverse();
}

// ---------- tasks ----------

export function addTask({ title, zone, notes, createdByTag, createdTier }) {
  const id = uuid();
  const ts = now();
  db.prepare(
    'INSERT INTO tasks (id, title, zone, notes, status, created_by_tag, created_tier, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(id, title, zone || null, notes || null, 'open', createdByTag, createdTier, ts, ts);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

export function listTasks() {
  return db.prepare(
    `SELECT * FROM tasks
     ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END, updated_at DESC LIMIT 200`
  ).all();
}

export function updateTask(id, { status, assigneeTag }) {
  db.prepare('UPDATE tasks SET status = ?, assignee_tag = ?, updated_at = ? WHERE id = ?')
    .run(status, assigneeTag ?? null, now(), id);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

export function getTask(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) || null;
}

// helpers who joined a claimed task — the assignee stays the single owner
export function addTaskHelper(taskId, { member, tag, tier }) {
  db.prepare(
    'INSERT OR IGNORE INTO task_helpers (task_id, member, tag, tier, joined_at) VALUES (?,?,?,?,?)'
  ).run(taskId, member, tag, tier || null, now());
}

export function removeTaskHelper(taskId, member) {
  return db.prepare('DELETE FROM task_helpers WHERE task_id = ? AND member = ?').run(taskId, member).changes;
}

export function clearTaskHelpers(taskId) {
  return db.prepare('DELETE FROM task_helpers WHERE task_id = ?').run(taskId).changes;
}

export function listTaskHelpers(taskId) {
  return db.prepare(
    'SELECT member, tag, tier, joined_at FROM task_helpers WHERE task_id = ? ORDER BY joined_at'
  ).all(taskId);
}

// ---------- settings ----------

export function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, value);
}

export function countVerifiedSightings() {
  return db.prepare(`SELECT COUNT(*) AS n FROM sightings WHERE status = 'verified' AND match_state != 'other'`).get().n;
}

export function countPendingSightings() {
  return db.prepare(`SELECT COUNT(*) AS n FROM sightings WHERE status IN ('pending','escalated')`).get().n;
}

export function countOpenTasks() {
  return db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status != 'done'`).get().n;
}

// ---------- helpers ----------

export function randomToken() {
  return randomBytes(24).toString('base64url');
}

// ---------- media (investigator+ uploads: photos, docs for verification) ----------

export function addMedia({ tag, tier, mime, filename, size, sightingId = null }) {
  const id = uuid();
  db.prepare(
    'INSERT INTO media (id, uploader_tag, uploader_tier, mime, filename, size, sighting_id, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(id, tag, tier, mime, filename || null, size, sightingId || null, now());
  return db.prepare('SELECT * FROM media WHERE id = ?').get(id);
}

export function getMedia(id) {
  return db.prepare('SELECT * FROM media WHERE id = ?').get(id) || null;
}

export function attachMediaToMessage(mediaIds, messageId) {
  const stmt = db.prepare('UPDATE media SET message_id = ? WHERE id = ? AND message_id IS NULL');
  for (const mid of mediaIds) stmt.run(messageId, mid);
}

export function listMediaForSighting(sightingId) {
  return db.prepare('SELECT id, mime, filename, size, uploader_tag, created_at FROM media WHERE sighting_id = ? ORDER BY created_at').all(sightingId);
}

export function listMediaForMessage(messageId) {
  return db.prepare('SELECT id, mime, filename, size FROM media WHERE message_id = ? ORDER BY created_at').all(messageId);
}

// ---------- investigator accounts ----------
// Individual investigator credentials. The shared 'investigator' tier
// passphrase is retired — accounts are the only way in for that tier.
// status: pending (awaiting approval) | approved | rejected | disabled

const ACCT_COLS = 'id, name, tier, status, is_founder, note, created_at, decided_by_tag, decided_by_tier, decided_at';

export function createInvestigatorAccount({ id, name, passphraseHash, status = 'pending', isFounder = 0, note = '', tier = 'investigator' }) {
  db.prepare(
    `INSERT INTO investigator_accounts (id, name, tier, passphrase_hash, status, is_founder, note, created_at) VALUES (?,?,?,?,?,?,?,?)`
  ).run(id, name, tier, passphraseHash, status, isFounder, note, now());
  return getInvestigatorAccount(id);
}

export function getInvestigatorAccount(id) {
  return db.prepare(`SELECT ${ACCT_COLS}, passphrase_hash FROM investigator_accounts WHERE id = ?`).get(id) || null;
}

export function getInvestigatorAccountByName(name) {
  return db.prepare(`SELECT ${ACCT_COLS}, passphrase_hash FROM investigator_accounts WHERE name = ? COLLATE NOCASE`).get(name) || null;
}

export function listInvestigatorAccounts() {
  // never expose passphrase_hash to API consumers
  return db.prepare(`SELECT ${ACCT_COLS} FROM investigator_accounts ORDER BY created_at`).all();
}

export function countApprovedInvestigators() {
  return db.prepare(`SELECT COUNT(*) n FROM investigator_accounts WHERE status = 'approved'`).get().n;
}

export function decideInvestigatorAccount(id, { status, decidedByTag, decidedByTier }) {
  db.prepare(
    `UPDATE investigator_accounts SET status = ?, decided_by_tag = ?, decided_by_tier = ?, decided_at = ? WHERE id = ?`
  ).run(status, decidedByTag || null, decidedByTier || null, now(), id);
  return getInvestigatorAccount(id);
}

export function deleteSessionsForAccount(accountId) {
  return db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId).changes;
}

export function deleteSessionsForAccountExcept(accountId, sessionRowId) {
  return db.prepare('DELETE FROM sessions WHERE account_id = ? AND id != ?').run(accountId, sessionRowId).changes;
}

export function deleteSessionsForTierExcept(tier, sessionRowId) {
  return db.prepare('DELETE FROM sessions WHERE tier = ? AND id != ?').run(tier, sessionRowId).changes;
}

export function revokeAllSessionsExcept(sessionRowId) {
  return db.prepare('DELETE FROM sessions WHERE id != ?').run(sessionRowId).changes;
}

export function updateAccountPassphrase(id, passphraseHash) {
  db.prepare('UPDATE investigator_accounts SET passphrase_hash = ? WHERE id = ?').run(passphraseHash, id);
}

export function deleteTask(id) {
  db.prepare('DELETE FROM task_helpers WHERE task_id = ?').run(id);
  return db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes;
}

// ---------- enrollment codes (one-time investigator bootstrap/invite codes) ----------

export function createEnrollmentCode({ id, codeHash, createdByTag, expiresAt }) {
  db.prepare(
    'INSERT INTO enrollment_codes (id, code_hash, created_by_tag, created_at, expires_at) VALUES (?,?,?,?,?)'
  ).run(id, codeHash, createdByTag || null, now(), expiresAt);
}

export function findEnrollmentCode(codeHash) {
  return db.prepare(
    'SELECT * FROM enrollment_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?'
  ).get(codeHash, now()) || null;
}

export function consumeEnrollmentCode(id, accountId) {
  // atomic claim — returns 1 only if this call actually consumed the code,
  // so two simultaneous redeems can't both succeed
  return db.prepare('UPDATE enrollment_codes SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL').run(accountId, now(), id).changes;
}

export function listEnrollmentCodes() {
  return db.prepare(
    'SELECT id, created_by_tag, created_at, expires_at, used_by, used_at FROM enrollment_codes ORDER BY created_at DESC LIMIT 20'
  ).all();
}

export function deleteEnrollmentCode(id) {
  return db.prepare('DELETE FROM enrollment_codes WHERE id = ?').run(id).changes;
}

// ---------- webauthn credentials (passkeys) ----------
// Public keys only — private keys never leave the authenticator.

export function addWebAuthnCredential({ id, accountId, credentialId, publicKeyJwk, alg, signCount = 0, transports = '' }) {
  db.prepare(
    'INSERT INTO webauthn_credentials (id, account_id, credential_id, public_key_jwk, alg, sign_count, transports, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(id, accountId, credentialId, JSON.stringify(publicKeyJwk), alg, signCount, transports || '', now());
  return getWebAuthnCredentialByCredentialId(credentialId);
}

export function getWebAuthnCredentialByCredentialId(credentialId) {
  const row = db.prepare('SELECT * FROM webauthn_credentials WHERE credential_id = ?').get(credentialId);
  if (!row) return null;
  return { ...row, public_key_jwk: JSON.parse(row.public_key_jwk) };
}

export function listWebAuthnCredentialsForAccount(accountId) {
  return db.prepare(
    'SELECT id, credential_id, alg, sign_count, transports, created_at, last_used_at FROM webauthn_credentials WHERE account_id = ? ORDER BY created_at'
  ).all(accountId);
}

export function touchWebAuthnCredential(id, signCount) {
  db.prepare('UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?').run(signCount, now(), id);
}

export function deleteWebAuthnCredential(id, accountId) {
  return db.prepare('DELETE FROM webauthn_credentials WHERE id = ? AND account_id = ?').run(id, accountId).changes;
}

// The single admin-tier access account — created on demand when the
// admin first sets up a passkey. tier='admin' rows never go through
// the request/approval flow.
export function getAdminAccount() {
  return db.prepare(`SELECT ${ACCT_COLS}, passphrase_hash FROM investigator_accounts WHERE tier = 'admin' ORDER BY created_at LIMIT 1`).get() || null;
}

// ---------- case photos (investigator-managed image library) ----------
// Every upload is a library photo with an audience ('public' or
// 'team'). Display slots are filled by assignment events — latest
// assignment per slot wins, NULL photo_id means the site default.

export function addCasePhoto({ id, caption, mime, size, tag, tier, audience = 'public' }) {
  db.prepare(
    'INSERT INTO case_photos (id, slot, caption, mime, size, audience, uploaded_by_tag, uploaded_by_tier, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(id, 'library', caption || null, mime, size, audience === 'team' ? 'team' : 'public', tag, tier, now());
  return getCasePhoto(id);
}

export function getCasePhoto(id) {
  return db.prepare('SELECT * FROM case_photos WHERE id = ?').get(id) || null;
}

export function listCasePhotos() {
  return db.prepare('SELECT * FROM case_photos ORDER BY created_at DESC').all();
}

export function deleteCasePhoto(id) {
  db.prepare('DELETE FROM case_photo_slots WHERE photo_id = ?').run(id);
  return db.prepare('DELETE FROM case_photos WHERE id = ?').run(id).changes;
}

// photoId null = assign the site default for that slot
export function assignCasePhotoSlot({ photoId, slot }) {
  db.prepare('INSERT INTO case_photo_slots (photo_id, slot, created_at) VALUES (?,?,?)').run(photoId || null, slot, now());
}

export function currentCasePhotoForSlot(slot) {
  const a = db.prepare('SELECT photo_id FROM case_photo_slots WHERE slot = ? ORDER BY created_at DESC LIMIT 1').get(slot);
  if (!a || !a.photo_id) return null;
  return getCasePhoto(a.photo_id);
}

export function listCasePhotoSlots() {
  // latest assignment per display slot → { card: photo_id|null, ... }
  const out = {};
  for (const slot of ['card', 'banner', 'lightbox', 'share']) {
    const a = db.prepare('SELECT photo_id FROM case_photo_slots WHERE slot = ? ORDER BY created_at DESC LIMIT 1').get(slot);
    out[slot] = a ? a.photo_id : null;
  }
  return out;
}

// ---------- recovery codes (one-time admin break-glass) ----------

export function createRecoveryCode({ id, codeHash, createdByTag }) {
  db.prepare('INSERT INTO recovery_codes (id, code_hash, created_by_tag, created_at) VALUES (?,?,?,?)')
    .run(id, codeHash, createdByTag || null, now());
}

export function findRecoveryCode(codeHash) {
  return db.prepare('SELECT * FROM recovery_codes WHERE code_hash = ? AND used_at IS NULL').get(codeHash) || null;
}

export function consumeRecoveryCode(id, ip) {
  return db.prepare('UPDATE recovery_codes SET used_at = ?, used_ip = ? WHERE id = ? AND used_at IS NULL').run(now(), ip || null, id).changes;
}

export function listRecoveryCodes() {
  return db.prepare('SELECT id, created_by_tag, created_at, used_at, used_ip FROM recovery_codes ORDER BY created_at DESC').all();
}

export function deleteRecoveryCodes() {
  return db.prepare('DELETE FROM recovery_codes').run().changes;
}
