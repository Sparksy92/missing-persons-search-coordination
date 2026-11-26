#!/usr/bin/env node
/**
 * Set or rotate access passphrases for the missing-persons search coordination site.
 * Passphrases are stored as scrypt hashes in the database — never in env
 * files or git. Run on the host that owns the database.
 *
 * Tiers: admin (site owner) > investigator > family. Civilian needs none.
 *
 * Usage:
 *   MPA_DB_PATH=data/site.db node bin/auth.mjs set-admin
 *   MPA_ADMIN_PASSPHRASE='...' node bin/auth.mjs set-admin   # non-interactive
 *   node bin/auth.mjs set-investigator
 *   node bin/auth.mjs set-family
 *   node bin/auth.mjs status
 */
import readline from 'node:readline';
import { scryptSync, randomBytes } from 'node:crypto';
import { getPassphraseHash, setPassphraseHash, revokeAllSessionsForTier, createSession, getAdminAccount, db } from '../lib/db.js';

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEY_LEN = 64;
const KINDS = ['admin', 'investigator', 'family'];
const ENV_NAMES = { admin: 'MPA_ADMIN_PASSPHRASE', investigator: 'MPA_INVESTIGATOR_PASSPHRASE', family: 'MPA_FAMILY_PASSPHRASE' };

function hashPassphrase(pw) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(pw, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }).toString('hex');
  return { salt, hash };
}

function promptSecret(kind) {
  return new Promise((resolvePromise) => {
    if (process.env[ENV_NAMES[kind]]) return resolvePromise(process.env[ENV_NAMES[kind]]);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const label = kind[0].toUpperCase() + kind.slice(1);
    // mute echo for the secret prompt
    const onData = (char) => {
      char = char + '';
      switch (char) {
        case '\n': case '\r': case '': rl._writeToOutput = () => {}; break;
        case '': rl._writeToOutput = () => {}; process.exit(1); break;
        default: rl._writeToOutput = () => {};
      }
    };
    rl.input.on('data', onData);
    rl.question(`${label} passphrase (min 3 chars): `, (answer) => {
      rl.input.removeListener('data', onData);
      rl.close();
      process.stdout.write('\n');
      resolvePromise(answer);
    });
  });
}

const [cmd, arg] = process.argv.slice(2);
const kind = cmd === 'set-team' ? 'family' : arg || cmd?.replace(/^set-/, '');

if (cmd === 'status') {
  for (const k of KINDS) {
    const h = getPassphraseHash(k);
    console.log(`${k.padEnd(13)} passphrase: ${h ? 'set (' + h.salt.slice(0, 8) + '…)' : 'NOT SET'}`);
  }
  const sessions = db.prepare('SELECT tier, COUNT(*) n FROM sessions WHERE expires_at > ? GROUP BY tier').all(Date.now());
  for (const s of sessions) console.log(`active ${s.tier} sessions: ${s.n}`);
  process.exit(0);
}

if (cmd === 'set-admin' || cmd === 'set-investigator' || cmd === 'set-family' || cmd === 'set-team') {
  if (!KINDS.includes(kind)) {
    console.error(`unknown tier "${kind}" — use admin, investigator, or family`);
    process.exit(1);
  }
  const pw = await promptSecret(kind);
  // family passphrase is case-insensitive (stored + verified lowercased);
  // investigator and admin are case-sensitive
  const normalized = kind === 'family' ? pw.toLowerCase() : pw;
  if (normalized.length < 3) {
    console.error('passphrase must be at least 3 characters');
    process.exit(1);
  }
  const { salt, hash } = hashPassphrase(normalized);
  setPassphraseHash(kind, salt, hash);
  const revoked = revokeAllSessionsForTier(kind);
  console.log(`${kind} passphrase updated — ${revoked} active session(s) revoked`);
  console.log('All sessions for that tier must re-unlock.');
  process.exit(0);
}

// Break-glass recovery: admin sign-in is passkey-only once a passkey is
// registered, so a lost-device scenario needs a server-side session mint.
// Only runnable by someone with shell access to the host — that IS the
// security boundary. Session is short-lived (2h idle / 12h absolute).
if (cmd === 'mint-admin-session') {
  const acct = getAdminAccount();
  const token = createSession({
    tier: 'admin', tag: 'admin', accountId: acct?.id || null,
    ip: 'server-cli', userAgent: 'server-cli-recovery',
    idleMs: 2 * 3600 * 1000, ttlMs: 12 * 3600 * 1000
  });
  console.log('Admin recovery session created (12h max, 2h idle).');
  console.log("In your browser on this site's domain, devtools → Application →");
  console.log('Cookies → add:  mpa_session = ' + token);
  console.log('Then reload — you are signed in as admin. Register a new passkey');
  console.log('in Settings, then revoke this session from the sessions panel.');
  process.exit(0);
}

console.error('usage: node bin/auth.mjs set-admin | set-investigator | set-family | status | mint-admin-session');
process.exit(1);
