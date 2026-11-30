/* Missing Persons Search Coordination frontend.
 * Talks only to same-origin /api/* endpoints.
 * Tiers: civilian (anonymous) < family < investigator < admin.
 * Responder locations are only ever sent to unlocked sessions.
 */
'use strict';

const state = {
  user: null,        // { tier: 'family'|'investigator'|'admin', tag }
  activeChannel: 'ops',
  public: null,
  ops: null,
  es: null,
  map: null,
  sightingLayer: null,
  responderLayer: null,
  reviewPin: null,
  reviewTarget: null,
  reviewPinCoords: null, // { id, lat, lng } — survives modal re-open during pin pick
  pendingPinPick: false,
  centerPickMode: false,
  geoWatchId: null,
  lastCheckinPost: 0,
  checkinScope: 'once',
  pendingMedia: [],  // [{id, name}] — chat attachments awaiting send
  viewSeen: {},      // { view: ms timestamp } — last-seen per nav tab (localStorage)
  seenPrimed: false  // first ops payload seeds baselines so old items don't badge
};

const VIEW_SEEN_KEY = 'mpa_view_seen_v1';
try { state.viewSeen = JSON.parse(localStorage.getItem(VIEW_SEEN_KEY) || '{}') || {}; } catch { state.viewSeen = {}; }
function saveViewSeen() {
  try { localStorage.setItem(VIEW_SEEN_KEY, JSON.stringify(state.viewSeen)); } catch {}
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isAdmin = () => state.user?.tier === 'admin';
const RANK = { family: 1, investigator: 2, admin: 3 };
const TIER_LABEL = { family: 'FAMILY', investigator: 'INVESTIGATOR', admin: 'ADMIN' };
const isUnlocked = () => state.user && RANK[state.user.tier] != null;
const isInvestigator = () => isUnlocked() && RANK[state.user.tier] >= RANK.investigator;
// isTeam() = any unlocked tier (family, investigator, admin)
const isTeam = isUnlocked;
// chat channels this tier may see (mirrors server CHANNEL_TIERS)
const CHANNEL_ACCESS = {
  ops: ['family', 'investigator', 'admin'],
  investigators: ['investigator', 'admin'],
  announce: ['family', 'investigator', 'admin']
};
const canChannel = (ch) => isUnlocked() && (CHANNEL_ACCESS[ch] || []).includes(state.user.tier);

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 3600);
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const nowD = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === nowD.toDateString()) {
    const mins = Math.floor(Math.max(0, nowD - d) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    return time;
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

const fmtCoord = (n, digits = 4) => Number(n).toFixed(digits);

// ---------- API ----------

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(data?.error || `request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- modal helpers ----------

function openModal(html) {
  $('#modal-content').innerHTML = html;
  $('#modal-backdrop').hidden = false;
  document.body.style.overflow = 'hidden';
  const first = $('#modal-content input:not([type=hidden]), #modal-content textarea, #modal-content select, #modal-content button');
  if (first) first.focus();
}

function closeModal() {
  $('#modal-backdrop').hidden = true;
  document.body.style.overflow = '';
  state.reviewTarget = null;
  state.reviewPinCoords = null;
  state.pendingPinPick = false;
  clearReviewPin();
}

function clearReviewPin() {
  if (state.reviewPin && state.map) state.map.removeLayer(state.reviewPin);
  state.reviewPin = null;
}

// ---------- views (hash-routed) ----------

const VIEW_ALIASES = { map: 'overview', team: 'tasks', comms: 'chat' };
const TIER_RANK = { family: 1, investigator: 2, admin: 3 };

function viewAllowed(name) {
  const tab = document.querySelector(`#view-nav [data-view="${name}"]`);
  if (!tab) return false;
  const min = tab.dataset.minTier;
  return !min || (TIER_RANK[state.user?.tier] || 0) >= TIER_RANK[min];
}

function showView(name) {
  if (!isTeam() || !viewAllowed(name)) name = 'overview';
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== name; });
  $$('#view-nav .view-tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  state.view = name;
  const hash = '#/' + name;
  if (location.hash !== hash) history.replaceState(null, '', hash);
  window.scrollTo({ top: 0 });
  renderViewBadges();
  if (name === 'overview' && state.map) setTimeout(() => state.map.invalidateSize(), 150);
  if (name === 'investmap' && state.investMap) setTimeout(() => state.investMap.invalidateSize(), 150);
}

function navigate(view) {
  const target = VIEW_ALIASES[view] || view;
  const hash = '#/' + target;
  if (location.hash !== hash) history.pushState(null, '', hash);
  showView(target);
}

function openView(view) { navigate(view); }

// top-nav tabs are real buttons — wire them here (delegated, survives re-renders)
document.addEventListener('click', (event) => {
  const tab = event.target.closest('.view-tab');
  if (tab && tab.dataset.view) navigate(tab.dataset.view);
});

function renderNavTabs() {
  $$('#view-nav .view-tab').forEach((tab) => {
    const min = tab.dataset.minTier;
    tab.hidden = !!(min && (TIER_RANK[state.user?.tier] || 0) < TIER_RANK[min]);
  });
  if (state.view && !viewAllowed(state.view)) showView('overview');
}

// ---------- nav badges: what's new since you last opened each tab ----------
// Chat/tasks/sightings(family) count items newer than the stored timestamp;
// Sightings(investigator)/Access show live queue depth. The active tab is
// always "seen" — its timestamp advances on every ops refresh.
function renderViewBadges() {
  const ops = state.ops;
  const nowMs = Date.now();
  if (ops && !state.seenPrimed) {
    // first payload after sign-in: baseline everything so history doesn't badge
    for (const v of ['chat', 'sightings', 'tasks', 'access']) state.viewSeen[v] = nowMs;
    state.seenPrimed = true;
    saveViewSeen();
  }
  if (state.view && ['chat', 'sightings', 'tasks', 'access', 'photos', 'admin'].includes(state.view)) {
    state.viewSeen[state.view] = nowMs;
    saveViewSeen();
  }
  const counts = {};
  if (ops) {
    if (state.view !== 'chat') {
      const seenTs = state.viewSeen.chat || 0;
      const chans = ['ops', 'investigators', 'announce'].filter((c) => Array.isArray(ops.messages?.[c]));
      let unread = 0;
      for (const ch of chans) {
        for (const m of ops.messages[ch]) {
          const own = state.user?.tier !== 'family' && m.tag === state.user?.tag && m.tier === state.user?.tier;
          if (!own && (m.createdAt || 0) > seenTs) unread++;
        }
      }
      counts.chat = unread;
    }
    if (state.view !== 'sightings') {
      if (isInvestigator()) counts.sightings = (ops.pendingSightings || []).length;
      else {
        const seenTs = state.viewSeen.sightings || 0;
        counts.sightings = (ops.sightings || []).filter((s) => (s.reviewed_at || s.created_at || 0) > seenTs).length;
      }
    }
    if (isInvestigator() && state.view !== 'tasks') {
      const seenTs = state.viewSeen.tasks || 0;
      counts.tasks = (ops.tasks || []).filter((t) => (t.updatedAt || 0) > seenTs).length;
    }
    if (isInvestigator() && state.view !== 'access') {
      counts.access = (ops.investigatorAccounts || []).filter((a) => a.status === 'pending').length;
    }
    if (isInvestigator() && state.view !== 'board' && state.ops?.board) {
      const placed = new Set((state.ops.board.items || []).filter((i) => i.laneId).map((i) => i.sightingId));
      counts.board = (state.ops.board.sightings || []).filter((s) => !s.hidden && !placed.has(s.id) && !DISMISSED_STATUS.has(s.status)).length;
    }
  }
  $$('#view-nav .view-tab').forEach((tab) => {
    tab.querySelector('.view-badge')?.remove();
    const n = counts[tab.dataset.view] || 0;
    if (n > 0) {
      const b = document.createElement('span');
      b.className = 'view-badge' + (tab.dataset.view === 'chat' || tab.dataset.view === 'tasks' ? '' : ' warn');
      b.textContent = n > 99 ? '99+' : String(n);
      tab.appendChild(b);
    }
  });
}

window.addEventListener('hashchange', () => {
  const v = location.hash.replace(/^#\/?/, '');
  if (v) showView(v);
});

// ---------- auth ----------

function unlockModal() {
  return `
    <p class="eyebrow">ACCESS</p>
    <h2 id="modal-title">Sign in</h2>

    <div id="auth-main">
      <p class="modal-intro">Sign in with the family passphrase, then pick any tag or name — it's just an identifier shown next to activity. <strong>Investigators sign in with a personal account</strong> — use the options below.</p>
      <form class="form-grid" id="unlock-form">
        <label>Passphrase<input name="passphrase" type="password" required maxlength="256" autocomplete="off" /></label>
        <label>Call sign / tag<input name="tag" maxlength="40" placeholder="e.g. Mike, Team Cedar, blue jay" /><small>Required for family access — your choice, shown next to your activity. Admin passphrase ignores this field.</small></label>
        <div class="modal-actions">
          <button type="button" class="button button-secondary" data-action="close-modal">Cancel</button>
          <button class="button button-primary" type="submit">Sign in</button>
        </div>
      </form>
      <div class="auth-alt">
        <p class="auth-alt-label">Investigator access:</p>
        <button type="button" class="text-link" data-action="auth-mode" data-mode="login">Sign in with account</button>
        <button type="button" class="text-link" data-action="auth-mode" data-mode="request">Request access</button>
        <button type="button" class="text-link" data-action="auth-mode" data-mode="enroll">Redeem enrollment code</button>
        <button type="button" class="text-link" data-action="auth-mode" data-mode="recovery">Use a recovery code</button>
      </div>
    </div>

    <div id="auth-login" hidden>
      <p class="modal-intro">Sign in with your approved investigator account.</p>
      <form class="form-grid" id="account-login-form">
        <label>Name<input name="name" required maxlength="40" autocomplete="username" /></label>
        <label>Passphrase<input name="passphrase" type="password" required maxlength="256" autocomplete="current-password" /></label>
        <label class="check-row"><input type="checkbox" name="remember" /> Remember this device for 30 days</label>
        <div class="modal-actions">
          <button type="button" class="button button-secondary" data-action="auth-mode" data-mode="main">Back</button>
          <button class="button button-primary" type="submit">Sign in</button>
        </div>
      </form>
      <button type="button" class="button button-secondary button-full" data-action="passkey-login" style="margin-top:10px">Sign in with passkey</button>
      <p class="form-fineprint">No passkey yet? Sign in with your passphrase, then add one in Settings (⚙ icon, top right).</p>
    </div>

    <div id="auth-request" hidden>
      <p class="modal-intro">Request investigator access. An approved investigator or the admin must approve your account before you can sign in.</p>
      <form class="form-grid" id="investigator-request-form">
        <label>Your name<input name="name" required maxlength="40" placeholder="e.g. Sarah K." /></label>
        <label>Choose a passphrase<input name="passphrase" type="password" required minlength="8" maxlength="256" autocomplete="new-password" /><small>Minimum 8 characters. You'll use this to sign in after approval.</small></label>
        <label>Note for approvers (optional)<input name="note" maxlength="200" placeholder="e.g. referred by a teammate" /></label>
        <div class="modal-actions">
          <button type="button" class="button button-secondary" data-action="auth-mode" data-mode="main">Back</button>
          <button class="button button-primary" type="submit">Request access</button>
        </div>
      </form>
    </div>

    <div id="auth-enroll" hidden>
      <p class="modal-intro">Redeem a one-time enrollment code from the admin or an approved investigator. This creates your account immediately.</p>
      <form class="form-grid" id="enroll-form">
        <label>Enrollment code<input name="code" required maxlength="64" placeholder="INV-XXXX-XXXX-XXXX-XXXX" /></label>
        <label>Your name<input name="name" required maxlength="40" placeholder="e.g. Sarah K." /></label>
        <label>Choose a passphrase<input name="passphrase" type="password" required minlength="8" maxlength="256" autocomplete="new-password" /><small>Minimum 8 characters — this is your personal sign-in.</small></label>
        <div class="modal-actions">
          <button type="button" class="button button-secondary" data-action="auth-mode" data-mode="main">Back</button>
          <button class="button button-primary" type="submit">Activate account</button>
        </div>
      </form>
    </div>

    <div id="auth-recovery" hidden>
      <p class="modal-intro">Admin break-glass — enter one of your recovery codes. Each code works once.</p>
      <form class="form-grid" id="recovery-form">
        <label>Recovery code<input name="code" required maxlength="32" placeholder="XXXX-XXXX-XXXX" autocomplete="off" /></label>
        <div class="modal-actions">
          <button type="button" class="button button-secondary" data-action="auth-mode" data-mode="main">Back</button>
          <button class="button button-primary" type="submit">Sign in</button>
        </div>
      </form>
    </div>`;
}

function setAuthMode(mode) {
  for (const m of ['main', 'login', 'request', 'enroll', 'recovery']) {
    const el = $(`#auth-${m}`);
    if (el) el.hidden = m !== mode;
  }
}

async function doUnlock(form) {
  const fd = new FormData(form);
  try {
    await api('/api/auth/unlock', {
      method: 'POST',
      body: { passphrase: fd.get('passphrase'), tag: fd.get('tag') }
    });
    // session cookie is set — reload so boot() picks up the new tier cleanly
    location.reload();
  } catch (err) {
    showToast(err.message || 'unlock failed');
  }
}

// ---------- passkeys (WebAuthn) ----------

const b64uToBuf = (s) => Uint8Array.from(
  atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)
).buffer;
const bufToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function prepareCreateOptions(o) {
  return {
    ...o,
    challenge: b64uToBuf(o.challenge),
    user: { ...o.user, id: b64uToBuf(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) }))
  };
}
function prepareGetOptions(o) {
  return { ...o, challenge: b64uToBuf(o.challenge) };
}

async function passkeyLogin() {
  if (!window.PublicKeyCredential) { showToast('Passkeys are not supported on this device'); return; }
  try {
    const { options, challenge } = await api('/api/auth/webauthn/login-options', { method: 'POST', body: {} });
    const cred = await navigator.credentials.get({ publicKey: prepareGetOptions(options) });
    const r = cred.response;
    await api('/api/auth/webauthn/login-verify', {
      method: 'POST',
      body: {
        challenge,
        credentialId: bufToB64u(cred.rawId),
        authenticatorData: bufToB64u(r.authenticatorData),
        clientDataJSON: bufToB64u(r.clientDataJSON),
        signature: bufToB64u(r.signature)
      }
    });
    location.reload();
  } catch (err) {
    if (err?.name === 'NotAllowedError') showToast('Passkey prompt cancelled');
    else showToast(err.message || 'passkey sign-in failed');
  }
}

async function setupAdminPasskey() {
  try {
    await api('/api/admin/passkey-account', { method: 'POST', body: {} });
    showToast('Admin passkey account ready — registering…');
    await registerPasskey();
  } catch (err) {
    showToast(err.message || 'setup failed');
  }
}

async function registerPasskey() {
  if (!window.PublicKeyCredential) { showToast('Passkeys are not supported on this device'); return; }
  try {
    const { options, challenge } = await api('/api/auth/webauthn/register-options', { method: 'POST', body: {} });
    const cred = await navigator.credentials.create({ publicKey: prepareCreateOptions(options) });
    const r = cred.response;
    await api('/api/auth/webauthn/register-verify', {
      method: 'POST',
      body: {
        challenge,
        attestationObject: bufToB64u(r.attestationObject),
        clientDataJSON: bufToB64u(r.clientDataJSON),
        transports: typeof r.getTransports === 'function' ? r.getTransports() : []
      }
    });
    showToast('Passkey registered on this device');
    await refetchOps();
    // if the settings modal is open, refresh it so the new passkey appears
    if (!$('#modal-backdrop').hidden && $('#modal-content [data-settings-modal]')) {
      openModal(settingsModal());
    }
  } catch (err) {
    if (err?.name === 'NotAllowedError') showToast('Passkey setup cancelled');
    else showToast(err.message || 'passkey registration failed');
  }
}

async function deletePasskey(credDbId) {
  try {
    await api('/api/auth/webauthn/delete', { method: 'POST', body: { credentialDbId: credDbId } });
    showToast('Passkey removed');
    await refetchOps();
    if (!$('#modal-backdrop').hidden && $('#modal-content [data-settings-modal]')) {
      openModal(settingsModal());
    }
  } catch (err) {
    showToast(err.message || 'could not remove passkey');
  }
}

// Settings modal — account + passkey management for every signed-in tier.
function settingsModal() {
  const u = state.user || {};
  const cd = state.ops?.caseDetails || {};
  const passkeys = state.ops?.myPasskeys || [];
  const canPasskeys = isInvestigator();
  const needsAdminSetup = isAdmin() && state.ops?.hasAdminAccount === false;
  const passkeyRows = passkeys.map((p) => `
    <div class="session-row">
      <div><strong>${esc(p.alg)}</strong><small>added ${esc(fmtTime(p.created_at))}${p.last_used_at ? ` · last used ${esc(fmtTime(p.last_used_at))}` : ' · never used'}</small></div>
      <button class="button button-small button-quiet" data-action="del-passkey" data-id="${esc(p.id)}">Remove</button>
    </div>`).join('');
  return `<div data-settings-modal>
    <p class="eyebrow">ACCOUNT</p><h2 id="modal-title">Settings</h2>
    <div class="settings-block">
      <h4 class="acct-subhead">Profile</h4>
      <div class="session-row"><div><strong>${esc(u.tag || '—')}</strong>
        <small>${esc(TIER_LABEL[u.tier] || String(u.tier || '').toUpperCase())} · signed in on this device</small></div></div>
    </div>
    <div class="settings-block">
      <h4 class="acct-subhead">Passkeys</h4>
      <p class="panel-note">Biometric or PIN sign-in (fingerprint, face, security key). The private key stays on your device — this site only stores public keys. On computers without a fingerprint or face reader, the browser may offer <strong>“use a phone or tablet”</strong> (scan a QR code) or a USB security key.</p>
      ${canPasskeys ? `
        ${needsAdminSetup
          ? `<button class="button button-secondary button-small" data-action="setup-admin-passkey">Enable admin passkey</button>`
          : `<button class="button button-secondary button-small" data-action="reg-passkey">Add passkey on this device</button>`}
        ${passkeys.length
          ? `<div class="session-list" style="margin-top:10px">${passkeyRows}</div>`
          : '<p class="panel-note" style="margin-top:8px">No passkeys registered yet.</p>'}`
      : `<p class="panel-note">Family access uses the shared family passphrase. Passkeys require an individual investigator account — ask the admin or an approved investigator for an enrollment code.</p>`}
    </div>
    ${state.ops?.myAccount ? `
    <div class="settings-block">
      <h4 class="acct-subhead">Passphrase</h4>
      <p class="panel-note">Your personal sign-in passphrase — used when a passkey isn't available. Changing it signs out your other sessions.</p>
      <div class="form-grid">
        <label>Current passphrase<input id="set-pass-current" type="password" maxlength="256" autocomplete="current-password" /></label>
        <label>New passphrase<input id="set-pass-new" type="password" minlength="8" maxlength="256" autocomplete="new-password" /><small>Minimum 8 characters.</small></label>
      </div>
      <button class="button button-secondary button-small" data-action="change-pass" style="margin-top:8px">Change passphrase</button>
      <div id="change-pass-out"></div>
    </div>` : ''}
    ${isAdmin() ? `
    <div class="settings-block">
      <h4 class="acct-subhead">Case details</h4>
      <p class="panel-note">Public site text — case name, branding, hero copy and footer. Saved changes appear on the public pages immediately; no redeploy needed.</p>
      <div class="form-grid">
        <label>Case name<input id="cd-name" maxlength="80" value="${esc(cd.name || '')}" /></label>
        <label>Brand (header &amp; footer)<input id="cd-brand" maxlength="80" value="${esc(cd.brand || '')}" /></label>
        <label>Missing person's name<input id="cd-person" maxlength="80" value="${esc(cd.personName || '')}" /></label>
        <label>Location<input id="cd-location" maxlength="120" value="${esc(cd.location || '')}" /></label>
        <label>Slug (backup filename prefix)<input id="cd-slug" maxlength="40" value="${esc(cd.slug || '')}" /></label>
        <label>Footer note<input id="cd-footer" maxlength="120" value="${esc(cd.footerNote || '')}" /></label>
        <label>Team hero line<textarea id="cd-hero" rows="2" maxlength="600">${esc(cd.heroLede || '')}</textarea></label>
        <label>Report page line<textarea id="cd-report" rows="2" maxlength="600">${esc(cd.reportLede || '')}</textarea></label>
      </div>
      <button class="button button-secondary button-small" data-action="save-case-details" style="margin-top:8px">Save case details</button>
      <div id="case-details-out"></div>
    </div>` : ''}
    <div class="modal-actions">
      <button class="button button-secondary" data-action="close-modal">Close</button>
      <button class="button button-secondary" data-action="signout">Sign out</button>
    </div>
  </div>`;
}

async function doAccountLogin(form) {
  const fd = new FormData(form);
  try {
    await api('/api/auth/account-login', {
      method: 'POST',
      body: {
        name: fd.get('name'), passphrase: fd.get('passphrase'),
        remember: fd.get('remember') === 'on'
      }
    });
    location.reload();
  } catch (err) {
    showToast(err.message || 'sign-in failed');
  }
}

async function doInvestigatorRequest(form) {
  const fd = new FormData(form);
  try {
    await api('/api/investigator/request', {
      method: 'POST',
      body: { name: fd.get('name'), passphrase: fd.get('passphrase'), note: fd.get('note') }
    });
    openModal(`<p class="eyebrow">ACCESS</p><h2 id="modal-title">Request received</h2>
      <p class="modal-intro">Your investigator access request is pending. An approved investigator or the admin will review it — you'll be able to sign in once approved.</p>
      <div class="modal-actions"><button class="button button-primary" data-action="close-modal">Done</button></div>`);
  } catch (err) {
    showToast(err.message || 'request failed');
  }
}

async function doEnroll(form) {
  const fd = new FormData(form);
  try {
    const data = await api('/api/investigator/enroll', {
      method: 'POST',
      body: { code: fd.get('code'), name: fd.get('name'), passphrase: fd.get('passphrase') }
    });
    location.reload();
  } catch (err) {
    showToast(err.message || 'enrollment failed');
  }
}

async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  location.reload();
}

function renderAuthChip() {
  const chip = $('#user-chip');
  const btn = $('#btn-unlock');
  if (isTeam()) {
    btn.classList.add('hidden');
    chip.classList.remove('hidden');
    $('#user-name').textContent = state.user.tag;
    $('#user-role').textContent = TIER_LABEL[state.user.tier] || state.user.tier.toUpperCase();
    $('#user-avatar').textContent = state.user.tag.slice(0, 2).toUpperCase();
    $('#btn-new-task').hidden = !isInvestigator();
    $('#review-panel').hidden = !isInvestigator();
    $('#announce-form').hidden = !isInvestigator();
    renderChanTabs();
    renderNavTabs();
    renderQuickActions();
    for (const id of ['btn-security', 'btn-audit']) {
      const b = document.getElementById(id);
      if (b) b.hidden = !isAdmin();
    }
    renderNotifyButton();
    // investigator-only admin contact card — hidden for family and admin
    const sc = $('#support-card');
    if (sc) sc.hidden = state.user.tier !== 'investigator';
  } else {
    btn.classList.remove('hidden');
    chip.classList.add('hidden');
    $('#btn-new-task').hidden = true;
    $('#review-panel').hidden = true;
    $('#announce-form').hidden = true;
    renderQuickActions();
    for (const id of ['btn-security', 'btn-audit']) {
      const b = document.getElementById(id);
      if (b) b.hidden = true;
    }
    const nb = $('#btn-notify');
    if (nb) nb.hidden = true;
    const sc = $('#support-card');
    if (sc) sc.hidden = true;
  }
  updateCommsGate();
  injectMapTools();
}

// Chat channel tabs — only show channels this tier can access.
function renderChanTabs() {
  $$('#chan-tabs .chan-tab').forEach((tab) => {
    const ch = tab.dataset.channel;
    const allowed = canChannel(ch);
    tab.hidden = !allowed;
    tab.classList.toggle('active', allowed && ch === state.activeChannel);
  });
  // fall back to ops if the active channel isn't allowed for this tier
  if (!canChannel(state.activeChannel)) state.activeChannel = 'ops';
  renderChat();
}

// Tier-appropriate quick actions under the workspace heading.
function renderQuickActions() {
  const wrap = $('#quick-actions');
  if (!wrap) return;
  const acts = [];
  const add = (label, action, view) => acts.push(
    `<button class="quick-action" data-action="${action}" ${view ? `data-view-jump="${view}"` : ''}>${label}</button>`);
  if (!isTeam()) {
    add('Report a sighting', 'report-sighting');
    add('Safety rules', 'open-safety');
  } else {
    // only real actions stay as pills — destinations live in the top nav
    add(state.ops?.myCheckin ? 'Stop location sharing' : 'Check in', 'checkin');
    add('Report a sighting', 'report-sighting');
  }
  wrap.innerHTML = acts.map((a) => a).join('');
}

// ---------- media sharing (investigator+) ----------

function renderPendingMedia() {
  const wrap = $('#chat-pending-media');
  if (!wrap) return;
  wrap.innerHTML = state.pendingMedia.map((m, i) =>
    `<span class="media-chip">${esc(m.name)}<button type="button" data-rm-media="${i}" title="Remove">×</button></span>`
  ).join('');
}

async function uploadMediaFile(file, sightingId = null) {
  const mime = file.type;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
    showToast('Only JPEG, PNG, or WebP photos can be shared');
    return null;
  }
  if (file.size > 8 * 1024 * 1024) {
    showToast('Photo is over 8 MB — please use a smaller image');
    return null;
  }
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  const b64 = String(dataUrl).split(',')[1];
  const out = await api('/api/ops/media', {
    method: 'POST',
    body: { mime, filename: file.name, data: b64, sightingId }
  });
  return out.id;
}

document.addEventListener('change', async (event) => {
  if (event.target.id === 'chat-file') {
    const files = [...event.target.files];
    event.target.value = '';
    for (const f of files.slice(0, 4 - state.pendingMedia.length)) {
      try {
        const id = await uploadMediaFile(f);
        if (id) {
          state.pendingMedia.push({ id, name: f.name });
          renderPendingMedia();
        }
      } catch (err) {
        showToast(err.message || 'upload failed');
      }
    }
  }
  if (event.target.dataset?.photoUpload) {
    const file = event.target.files?.[0];
    const audience = event.target.dataset.photoUpload;
    const assignSlot = event.target.dataset.assignSlot || null;
    event.target.value = '';
    if (file) uploadCasePhoto(file, audience, assignSlot);
    return;
  }
  if (event.target.id === 'review-file') {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !state.reviewTarget) return;
    try {
      await uploadMediaFile(file, state.reviewTarget);
      showToast('Photo attached to report');
      refetchOps();
    } catch (err) {
      showToast(err.message || 'upload failed');
    }
  }
  const laneName = event.target.closest?.('.board-lane-name');
  if (laneName && isInvestigator()) {
    const name = laneName.value.trim();
    if (name && name !== laneName.defaultValue) {
      api('/api/ops/board/lanes', { method: 'POST', body: { action: 'rename', id: laneName.dataset.laneId, name } })
        .then(() => refetchOps())
        .catch((e) => { showToast(e.message || 'rename failed'); renderBoard(); });
    }
  }
});

// ---------- board drag & drop ----------
let boardDragSid = null;
document.addEventListener('dragstart', (event) => {
  const card = event.target.closest?.('.board-card');
  if (!card || !isInvestigator()) return;
  boardDragSid = card.dataset.sid;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', boardDragSid);
});
document.addEventListener('dragover', (event) => {
  const zone = event.target.closest?.('[data-lane-drop], #board-pool');
  if (!zone || !boardDragSid) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  zone.classList.add('drag-over');
});
document.addEventListener('dragleave', (event) => {
  const zone = event.target.closest?.('[data-lane-drop], #board-pool');
  if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('drag-over');
});
document.addEventListener('drop', (event) => {
  const zone = event.target.closest?.('[data-lane-drop], #board-pool');
  if (!zone || !boardDragSid) return;
  event.preventDefault();
  zone.classList.remove('drag-over');
  const sid = boardDragSid;
  boardDragSid = null;
  const laneId = zone.dataset.laneDrop || null;
  // insertion point: card under cursor → nearest card center → keep slot
  // before the dragged card's next sibling (avoids jump-to-end on self-drops)
  let beforeSid = null;
  const under = event.target.closest?.('.board-card');
  if (under && under.dataset.sid !== sid) {
    beforeSid = under.dataset.sid;
  } else {
    let bestD = 90, bestC = null;
    for (const c of zone.querySelectorAll('.board-card')) {
      if (c.dataset.sid === sid) continue;
      const r = c.getBoundingClientRect();
      const d = Math.hypot(r.left + r.width / 2 - event.clientX, r.top + r.height / 2 - event.clientY);
      if (d < bestD) { bestD = d; bestC = c; }
    }
    if (bestC) beforeSid = bestC.dataset.sid;
    else {
      const dragEl = document.querySelector(`.board-card[data-sid="${CSS.escape(sid)}"]`);
      if (dragEl && zone.contains(dragEl)) {
        let n = dragEl.nextElementSibling;
        while (n && !n.classList.contains('board-card')) n = n.nextElementSibling;
        if (n) beforeSid = n.dataset.sid;
      }
    }
  }
  boardDropItem(sid, laneId, beforeSid).catch((e) => showToast(e.message || 'board update failed'));
});

document.addEventListener('click', (event) => {
  const rm = event.target.closest('[data-rm-media]');
  if (rm) {
    state.pendingMedia.splice(Number(rm.dataset.rmMedia), 1);
    renderPendingMedia();
    return;
  }
  if (event.target.id === 'chat-attach') $('#chat-file')?.click();
  if (event.target.id === 'btn-attach-evidence') $('#review-file')?.click();
});

function updateCommsGate() {
  const input = $('#chat-input');
  const send = $('#chat-send');
  const statePill = $('#ops-channel-state');
  const labels = { ops: 'Main chat', investigators: 'Investigators' };
  const attachBtn = $('#chat-attach');
  if (attachBtn) attachBtn.hidden = !isInvestigator();
  if (isTeam()) {
    input.disabled = false;
    send.disabled = false;
    input.placeholder = `Message ${labels[state.activeChannel] || 'the team'}…`;
    statePill.textContent = 'LIVE · ' + (TIER_LABEL[state.user.tier] || state.user.tier.toUpperCase());
    statePill.className = 'pill pill-green';
  } else {
    input.disabled = true;
    send.disabled = true;
    input.placeholder = 'Sign in to join the team chat…';
    statePill.textContent = 'UNLOCK REQUIRED';
    statePill.className = 'pill pill-amber';
  }
}

// ---------- SSE ----------

function connectEvents() {
  if (state.es) state.es.close();
  clearTimeout(state.esRetry);
  const es = new EventSource('/api/events');
  state.es = es;

  es.addEventListener('snapshot', (e) => {
    const snap = JSON.parse(e.data);
    if (snap.ops?.me) state.user = { tier: snap.ops.me.tier, tag: snap.ops.me.tag };
    applyPublic(snap.public);
    if (snap.ops) applyOps(snap.ops);
    $('#live-label').textContent = 'LIVE';
    $('#map-updated').textContent = 'Live';
  });

  es.addEventListener('changed', () => refetchOps());
  es.addEventListener('public.changed', () => refetchOps());
  es.addEventListener('message', (e) => appendChatMessage(JSON.parse(e.data)));
  es.addEventListener('checkin', () => { if (isTeam()) scheduleOpsRefresh(2500); });
  es.addEventListener('checkin.off', () => { if (isTeam()) scheduleOpsRefresh(2500); });
  es.addEventListener('task', () => { if (isTeam()) scheduleOpsRefresh(2500); });
  es.addEventListener('sighting.pending', () => scheduleOpsRefresh(1000));
  es.addEventListener('sighting.updated', () => scheduleOpsRefresh(800));
  es.addEventListener('sighting.verified', () => scheduleOpsRefresh(800));
  es.addEventListener('board.changed', () => { if (isInvestigator()) scheduleOpsRefresh(800); });
  es.addEventListener('users.changed', () => { if (isTeam()) scheduleOpsRefresh(800); });
  es.addEventListener('notify', (e) => showActivityNotification(JSON.parse(e.data)));

  es.onerror = () => {
    $('#live-label').textContent = 'RECONNECTING';
  };
}

let opsRefreshTimer = null;
function scheduleOpsRefresh(ms) {
  clearTimeout(opsRefreshTimer);
  opsRefreshTimer = setTimeout(refetchOps, ms);
}

async function refetchOps() {
  if (!isTeam()) return;
  try {
    applyOps(await api('/api/ops/state'));
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}

function applyOpsIfPresent() { refetchOps(); }

// ---------- rendering ----------

function applyPublic(pub) {
  // civilian/public state is intentionally minimal — nothing operational
  state.public = pub;
}

function applyOps(ops) {
  state.ops = ops;
  if (ops.me) state.user = { tier: ops.me.tier, tag: ops.me.tag };
  // synthesize the public-shaped state the renderers expect — all data
  // comes from the ops endpoint, which is already tier-filtered
  state.public = {
    now: ops.now,
    mapCenter: ops.mapCenter,
    sightings: ops.sightings || [],
    announcements: ops.messages?.announce || [],
    counts: ops.counts || {}
  };
  renderAuthChip();
  renderStats();
  renderTimeline();
  renderSightings();
  renderMyReports();
  renderReviewQueue();
  renderBoard();
  renderInvestMap();
  renderTasks();
  renderResponders();
  renderSessions();
  renderAccessPanel();
  renderPhotosPanel();
  renderChat();
  renderAnnounce();
  renderMapSightings();
  renderMapResponders();
  updateCheckinButton();
  $('#last-sync').textContent = 'Updated ' + new Date(ops.now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  renderViewBadges();
}

function updateCheckinButton() {
  const btn = document.querySelector('[data-action="checkin"]');
  if (btn) btn.textContent = state.ops?.myCheckin ? 'Stop sharing location' : 'Check in to search';
}

function renderStats() {
  const c = state.public?.counts || state.ops?.counts || {};
  $('#stat-sightings').textContent = c.verifiedSightings ?? '–';
  $('#stat-teams').textContent = c.activeTeams ?? '–';
  $('#stat-tasks').textContent = c.openTasks ?? '–';
  $('#team-count').textContent = `${c.activeTeams ?? 0} active`;
  const latest = state.public?.sightings?.[0];
  $('#case-last-update').textContent = latest
    ? `Last verified update · ${latest.when_text || fmtTime(latest.reviewed_at || latest.created_at)}`
    : 'No verified updates yet';
}

function renderTimeline() {
  const tl = $('#timeline');
  tl.innerHTML = '';
  const items = [];
  for (const s of (state.public?.sightings || []).slice(0, 4)) {
    items.push({
      cls: 'sighting', pill: 'pill-blue', pillText: 'VERIFIED',
      title: s.public_title || 'Verified sighting',
      body: s.public_note || (s.zone ? `Area: ${s.zone}` : 'Coordinator-verified report'),
      // show the reporter's own "when" wording — exact timestamps are
      // only meaningful for live reports, not retrospective entries
      time: s.when_text || fmtTime(s.reviewed_at || s.created_at), action: 'view-sighting'
    });
  }
  for (const m of (state.public?.announcements || []).slice(-3).reverse()) {
    items.push({
      cls: 'note', pill: 'pill-neutral', pillText: 'ANNOUNCE',
      title: m.body.length > 90 ? m.body.slice(0, 90) + '…' : m.body,
      body: `Posted by ${m.tag}`,
      time: fmtTime(m.createdAt), action: null
    });
  }
  if (isInvestigator()) {
    for (const p of (state.ops?.pendingSightings || []).slice(0, 2)) {
      items.push({
        cls: 'sighting', pill: 'pill-amber', pillText: 'NEEDS REVIEW',
        title: `New report${p.reporter_tag ? ` from ${p.reporter_tag}` : ''} awaiting review`,
        body: (p.area_text || 'Undisclosed area') + ' · ' + fmtTime(p.created_at),
        time: fmtTime(p.created_at), action: 'open-review', dataId: p.id
      });
    }
  }
  if (!items.length) {
    tl.innerHTML = '<p class="panel-note">No updates yet. Reports and announcements will appear here live.</p>';
    return;
  }
  for (const it of items.slice(0, 6)) {
    const el = document.createElement('article');
    el.className = 'timeline-item';
    el.innerHTML = `
      <div class="timeline-marker ${it.cls}"></div>
      <div>
        <div class="timeline-meta"><span class="pill ${it.pill}">${it.pillText}</span><time>${esc(it.time)}</time></div>
        <h4>${esc(it.title)}</h4>
        <p>${esc(it.body)}</p>
        ${it.action ? `<button class="text-link" data-action="${it.action}" ${it.dataId ? `data-id="${esc(it.dataId)}"` : ''}>View details <span>↗</span></button>` : ''}
      </div>`;
    tl.appendChild(el);
  }
}

const SIGHTING_FILTERS = [['', 'All'], ['match', 'Confirmed match'], ['other', 'Different person'], ['pending', 'Awaiting review'], ['followup', 'Needs follow-up']];

function renderSightingFilters() {
  const el = $('#sightings-filters');
  if (!el) return;
  // family/public sees a clean chronological list — filters, sort, and
  // distance/time analysis are investigator tooling
  if (!isInvestigator()) { el.hidden = true; el.innerHTML = ''; return; }
  const laneSet = state.sightingsLane
    ? new Set(boardItems().filter((i) => i.laneId === state.sightingsLane).map((i) => i.sightingId))
    : null;
  const feed = boardSightings().filter((x) => !x.hidden && (!laneSet || laneSet.has(x.id)));
  const laneName = state.sightingsLane ? (boardLanes().find((l) => l.id === state.sightingsLane)?.name || 'lane') : null;
  el.innerHTML = SIGHTING_FILTERS.map(([v, l]) => {
    const n = v ? feed.filter((x) => boardPassFilter(x, v)).length : feed.length;
    return `<button type="button" class="board-filter${(state.sightingsFilter || '') === v ? ' active' : ''}" data-action="sighting-filter" data-f="${v}">${l} · ${n}</button>`;
  }).join('')
    + `<button type="button" class="board-filter" data-action="sighting-sort">⇅ ${state.sightingsSort === 'desc' ? 'newest first' : 'oldest first'}</button>`
    + (laneName ? `<button type="button" class="board-filter active" data-action="sighting-lane-clear" title="Show all lanes">Lane: ${esc(laneName)} ×</button>` : '');
}

// vertical investigation flow — reports as nodes on a dated rail,
// grouped by day (collapsible), sort direction toggle, distance/time
// connectors between neighbors. Click a node for the full detail modal.
function renderSightings() {
  const list = $('#sighting-list');
  if (!list) return;
  list.innerHTML = '';
  list.classList.add('sighting-flow');
  renderSightingFilters();
  const laneSet = state.sightingsLane
    ? new Set(boardItems().filter((i) => i.laneId === state.sightingsLane).map((i) => i.sightingId))
    : null;
  const feed = boardSightings()
    .filter((x) => !x.hidden && (!laneSet || laneSet.has(x.id)) && boardPassFilter(x, state.sightingsFilter))
    .map((x) => ({ s: x, t: x.occurred_at || x.reviewed_at || x.created_at || 0 }))
    .sort((a, b) => state.sightingsSort === 'desc' ? b.t - a.t : a.t - b.t);
  if (!feed.length) {
    list.innerHTML = '<p class="panel-note">No sightings match this filter.</p>';
    return;
  }
  state.flowCollapsed = state.flowCollapsed || {};
  const frag = document.createDocumentFragment();
  let curDay = null, prev = null, dayCount = 0;
  const flushDay = () => {
    if (curDay == null) return;
    const collapsed = !!state.flowCollapsed[curDay.label];
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'flow-day' + (collapsed ? ' collapsed' : '');
    head.dataset.action = 'flow-day-toggle';
    head.dataset.day = curDay.label;
    head.innerHTML = `<span class="flow-caret">${collapsed ? '▸' : '▾'}</span> ${esc(curDay.label)} · ${dayCount} report${dayCount === 1 ? '' : 's'}`;
    frag.appendChild(head);
    curDay.nodes.forEach((n) => frag.appendChild(n));
  };
  for (const { s, t } of feed) {
    const day = t ? new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : 'Undated';
    if (!curDay || curDay.label !== day) {
      flushDay();
      curDay = { label: day, nodes: [] };
      dayCount = 0;
      prev = null;
    }
    dayCount++;
    if (state.flowCollapsed[day]) { prev = null; continue; }
    const [slabel, sclass] = STATUS_PILL[s.status] || [s.status, 'pill-neutral'];
    const [mlabel, mclass] = MATCH_TAG[s.match_state] || [];
    const thumb = (s.media || []).find((m) => (m.mime || '').startsWith('image/'));
    const el = document.createElement('article');
    el.className = `flow-node st-${esc(s.status)}${s.match_state === 'other' ? ' mc-other' : ''}`;
    el.dataset.sid = s.id;
    el.dataset.action = 'board-detail';
    el.innerHTML = `
      <div class="flow-card">
        <header><strong>${esc(s.public_title || s.area_text || 'Report')}</strong>
          <span class="flow-pills"><span class="pill ${sclass}">${slabel}</span>${s.follow_up ? '<span class="pill pill-amber">FOLLOW UP</span>' : ''}${s.publish_blocked ? '<span class="pill pill-red">RESTRICTED</span>' : ''}${mlabel ? `<span class="pill ${mclass}">${mlabel}</span>` : ''}</span></header>
        <p class="flow-sub">${esc(s.when_text || '—')}${s.area_text ? ' · ' + esc(s.area_text) : ''}${s.direction ? ' · ' + esc(s.direction) : ''}</p>
        <div class="flow-meta">
          ${thumb ? `<img class="flow-thumb" src="/api/ops/media/${esc(thumb.id)}" alt="" loading="lazy" />` : ''}
          <span>${esc(fmtTime(t))}${s.occurred_at ? ' · event time' : ''}</span>
        </div>
      </div>`;
    // connector to previous node: distance + elapsed time (investigator+ only)
    if (prev && isInvestigator()) {
      const pt = prev.occurred_at || prev.reviewed_at || prev.created_at || 0;
      const d = (prev.lat != null && prev.lng != null && s.lat != null && s.lng != null)
        ? haversineM(prev.lat, prev.lng, s.lat, s.lng) : null;
      const dt = t > pt ? fmtDur(t - pt) : (t < pt ? fmtDur(pt - t) : '');
      if (d != null || dt) {
        const link = document.createElement('div');
        link.className = 'flow-link';
        link.innerHTML = `<span>→ ${d != null ? esc(fmtDist(d)) : ''}${d != null && dt ? ' · ' : ''}${esc(dt)}</span>`;
        curDay.nodes.push(link);
      }
    }
    curDay.nodes.push(el);
    prev = s;
  }
  flushDay();
  list.appendChild(frag);
}

const MY_SIGHTING_STATUS = {
  pending: ['Awaiting review', 'pill-amber'],
  escalated: ['Under review', 'pill-amber'],
  verified: ['Verified', 'pill-green'],
  rejected: ['Not used', 'pill-neutral']
};

function renderMyReports() {
  const panel = $('#my-reports-panel');
  const listEl = $('#my-reports-list');
  if (!panel || !listEl) return;
  const mine = state.ops?.mySightings || [];
  if (!isTeam() || !mine.length) { panel.hidden = true; return; }
  panel.hidden = false;
  listEl.innerHTML = '';
  for (const r of mine) {
    const [label, cls] = MY_SIGHTING_STATUS[r.status] || [r.status, 'pill-neutral'];
    const el = document.createElement('article');
    el.className = 'sighting-row';
    el.innerHTML = `
      <i></i>
      <div>
        <h4>${esc(r.public_title || r.when_text || 'Sighting report')}</h4>
        <p>${esc(r.area_text || '')}</p>
      </div>
      <span class="pill ${cls}">${esc(label)}</span>
      <time>${esc(fmtTime(r.created_at))}</time>`;
    listEl.appendChild(el);
  }
}

function renderReviewQueue() {
  const panel = $('#review-panel');
  const listEl = $('#review-list');
  const countEl = $('#pending-count');
  if (!panel || !listEl || !isInvestigator()) return;
  const pending = state.ops?.pendingSightings || [];
  countEl.textContent = String(pending.length);
  listEl.innerHTML = '';
  if (!pending.length) {
    listEl.innerHTML = '<p class="panel-note">Queue is clear — no reports awaiting review.</p>';
    return;
  }
  for (const s of pending) {
    const el = document.createElement('article');
    el.className = 'sighting-row review-row';
    el.innerHTML = `
      <i class="status-${esc(s.status)}"></i>
      <div>
        <h4>${esc(s.public_title || (s.area_text || 'Public report'))}</h4>
        <p>${esc((s.detail || '').slice(0, 140))}${(s.detail || '').length > 140 ? '…' : ''}</p>
        <small>${esc(s.when_text || '')} · ${esc(s.area_text || 'area unknown')}${s.direction ? ' · ' + esc(s.direction) : ''} · confidence: ${esc(s.confidence || '—')}${s.observed_via ? ' · ' + esc(s.observed_via === 'self' ? 'direct' : s.observed_via === 'other' ? 'secondhand' : 'item') : ''}${s.reporter_tag ? ` · by ${esc(s.reporter_tag)}` : ''}${s.contact ? ' · contact provided' : ''}</small>
      </div>
      <div class="review-actions">
        <button class="button button-small button-primary" data-action="open-review" data-id="${esc(s.id)}">Review</button>
      </div>
      <time>${esc(fmtTime(s.created_at))}</time>`;
    listEl.appendChild(el);
  }
}

// ---------- investigation board ----------
// Investigator+ only: custom lanes, all sightings (every status), drag & drop,
// event times, distance/mode analysis. The chronological story lives in the
// Sightings tab flowchart — this board is the spatial arrangement layer.

function boardSightings() {
  if (isInvestigator() && state.ops?.board) return state.ops.board.sightings || [];
  // public feed is verified-only and coarse — normalize the fields cards expect
  return (state.public?.sightings || []).map((s) => ({ ...s, status: 'verified' }));
}
function boardItems() { return state.ops?.board?.items || []; }
function boardLanes() { return state.ops?.board?.lanes || []; }
function boardItemFor(sid) { return boardItems().find((i) => i.sightingId === sid) || null; }
function boardSightingById(id) {
  return boardSightings().find((s) => s.id === id)
    || (state.ops?.pendingSightings || []).find((s) => s.id === id)
    || (state.ops?.sightings || []).find((s) => s.id === id);
}

function haversineM(aLat, aLng, bLat, bLng) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function fmtDist(m) {
  if (m == null) return '';
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}
function fmtDur(ms) {
  const h = ms / 3600000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${(h / 24).toFixed(1)}d`;
}
const STATUS_PILL = {
  verified: ['Verified', 'pill-green'], pending: ['Pending', 'pill-amber'],
  escalated: ['Escalated', 'pill-amber'], rejected: ['Rejected', 'pill-neutral'],
  accidental: ['Accidental', 'pill-neutral']
};
const DISMISSED_STATUS = new Set(['rejected', 'accidental']);
const fmtDay = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const MATCH_TAG = {
  match: ['CONFIRMED', 'pill-green'],
  other: ['OTHER PERSON', 'pill-match-other']
};
const MATCH_LABEL = { unknown: 'Unclear', match: 'Missing person', other: 'Different person' };

// board filter chips — '' | 'match' | 'other' | 'pending'
function boardPassFilter(s, f) {
  const flt = f === undefined ? (state.boardFilter || '') : f;
  if (!flt) return true;
  if (flt === 'match') return s.match_state === 'match';
  if (flt === 'other') return s.match_state === 'other';
  if (flt === 'pending') return s.status === 'pending' || s.status === 'escalated';
  if (flt === 'followup') return !!s.follow_up;
  return true;
}



function boardCardHtml(s, distToNext) {
  const [slabel, sclass] = STATUS_PILL[s.status] || [s.status, 'pill-neutral'];
  const [mlabel, mclass] = MATCH_TAG[s.match_state] || [];
  const item = boardItemFor(s.id);
  const ev = s.occurred_at ? fmtTime(s.occurred_at) : '';
  const thumb = (s.media || []).find((m) => (m.mime || '').startsWith('image/'));
  return `
    <article class="board-card st-${esc(s.status)}${s.match_state === 'other' ? ' mc-other' : ''}" draggable="${isInvestigator() ? 'true' : 'false'}" data-sid="${esc(s.id)}" data-action="board-detail">
      ${thumb ? `<img class="board-card-img" src="/api/ops/media/${esc(thumb.id)}" alt="" loading="lazy" />` : ''}
      <header><strong>${esc(s.public_title || s.area_text || 'Report')}</strong><span class="pill ${sclass}">${slabel}</span></header>
      <small class="board-card-when">${esc(s.when_text || fmtTime(s.reviewed_at || s.created_at))}</small>
      <small class="board-card-area">${esc(s.area_text || s.zone || 'area unknown')}${s.direction ? ' · ' + esc(s.direction) : ''}</small>
      <div class="board-card-meta">
        ${s.follow_up ? '<span class="pill pill-amber">FOLLOW UP</span>' : ''}
        ${s.publish_blocked ? '<span class="pill pill-red">RESTRICTED</span>' : ''}
        ${mlabel ? `<span class="pill ${mclass}">${mlabel}</span>` : ''}
        ${s.confidence ? `<span class="pill pill-neutral">${esc(s.confidence)}</span>` : ''}
        ${ev ? `<span class="board-event">🕒 ${esc(ev)}</span>` : ''}
        ${distToNext != null ? `<span class="board-dist">⇄ ${esc(fmtDist(distToNext))}</span>` : ''}
      </div>
    </article>`;
}

// distance between this card and the next card in the same lane
function boardLaneChain(laneId, sightings) {
  const items = boardItems().filter((i) => (i.laneId || null) === (laneId || null))
    .sort((a, b) => (a.sort || 0) - (b.sort || 0));
  const cards = [];
  for (const it of items) {
    const s = sightings.find((x) => x.id === it.sightingId);
    if (s) cards.push({ s, item: it });
  }
  return cards;
}

function renderBoard() {
  const canvas = $('#board-canvas');
  if (!canvas || !isInvestigator()) return;
  const sightings = boardSightings();
  const visible = sightings.filter((s) => !s.hidden);
  const pill = $('#board-mode-pill');
  const hint = $('#board-hint');
  const toolbar = $('#board-toolbar');
  if (toolbar) toolbar.hidden = false;
  if (pill) pill.textContent = 'investigator board';
  if (hint) hint.textContent = 'Drag cards between lanes and reorder them. Click a card for full details — set identity, follow-up flags, and the approximate event time that drives the Sightings flowchart.';

  // ---- analysis strip ----
  const analysis = $('#board-analysis');
  if (analysis) {
    const chips = [`<span class="board-chip">${visible.length} reports</span>`];
    const byStatus = {};
    for (const s of visible) byStatus[s.status] = (byStatus[s.status] || 0) + 1;
    for (const [st, n] of Object.entries(byStatus)) chips.push(`<span class="board-chip">${n} ${esc(st)}</span>`);
    // frequent areas
    const areas = {};
    for (const s of visible) {
      const a = s.area_text || s.zone || s.public_title || 'unknown';
      areas[a] = (areas[a] || 0) + 1;
    }
    const top = Object.entries(areas).sort((a, b) => b[1] - a[1]).slice(0, 3);
    for (const [a, n] of top) if (n > 1) chips.push(`<span class="board-chip board-chip-hot">${n}× ${esc(a.slice(0, 40))}</span>`);
    analysis.innerHTML = chips.join('');
  }

  // ---- filter chips (investigator+) ----
  const filters = $('#board-filters');
  if (filters) {
    filters.hidden = false;
    const defs = [['', 'All'], ['match', 'Confirmed match'], ['other', 'Different person'], ['pending', 'Awaiting review'], ['followup', 'Needs follow-up']];
    filters.innerHTML = defs.map(([v, l]) => {
      const n = v ? visible.filter((s) => boardPassFilter(s, v)).length : visible.length;
      return `<button type="button" class="board-filter${(state.boardFilter || '') === v ? ' active' : ''}" data-action="board-filter" data-f="${v}">${l} · ${n}</button>`;
    }).join('');
  }

  canvas.innerHTML = '';

  // ---- investigator board: lanes + pool + hidden ----
  const lanes = boardLanes();
  // "placed" = has a board item assigned to a real lane; lane-less items
  // and sightings with no item row both live in the unplaced pool
  const placed = new Set(boardItems().filter((i) => i.laneId).map((i) => i.sightingId));
  const showDismissed = !!state.boardShowDismissed;
  const filtered = visible.filter((s) => boardPassFilter(s));
  const poolAll = filtered.filter((s) => !placed.has(s.id));
  const pool = poolAll.filter((s) => showDismissed || !DISMISSED_STATUS.has(s.status));
  const dismissedCount = poolAll.length - pool.length;

  const laneEl = (lane) => {
    const sec = document.createElement('section');
    sec.className = 'board-lane';
    sec.dataset.lane = lane.id;
    const chain = boardLaneChain(lane.id, filtered);
    const cardsHtml = chain.map(({ s }, i) => {
      const nxt = chain[i + 1]?.s;
      const d = (nxt && s.lat != null && s.lng != null && nxt.lat != null && nxt.lng != null)
        ? haversineM(s.lat, s.lng, nxt.lat, nxt.lng) : null;
      // speed/mode hint when both neighbors carry event times
      let mode = '';
      if (d != null && s.occurred_at && nxt.s.occurred_at && nxt.s.occurred_at > s.occurred_at) {
        const kmh = (d / 1000) / ((nxt.s.occurred_at - s.occurred_at) / 3600000);
        if (kmh > 1) mode = kmh > 25 ? ' · 🚗?' : kmh > 8 ? ' · bike?' : ' · on foot?';
      }
      return boardCardHtml(s, null).replace('</article>', '') +
        (d != null ? `<span class="board-link">${esc(fmtDist(d))}${mode}</span>` : '') + '</article>';
    }).join('');
    // lane rollup: report count, total path distance, event-time span
    let totalM = 0, tMin = null, tMax = null;
    for (let i = 0; i < chain.length; i++) {
      const s = chain[i].s;
      if (s.occurred_at) { tMin = tMin == null ? s.occurred_at : Math.min(tMin, s.occurred_at); tMax = tMax == null ? s.occurred_at : Math.max(tMax, s.occurred_at); }
      const nxt = chain[i + 1]?.s;
      if (nxt && s.lat != null && s.lng != null && nxt.lat != null && nxt.lng != null) totalM += haversineM(s.lat, s.lng, nxt.lat, nxt.lng);
    }
    const sub = [
      chain.length ? `${chain.length} report${chain.length === 1 ? '' : 's'}` : 'empty',
      totalM ? `${fmtDist(totalM)} path` : null,
      tMin != null ? `${fmtDay(tMin)} → ${fmtDay(tMax)}` : null
    ].filter(Boolean).join(' · ');
    sec.innerHTML = `
      <header class="board-lane-head">
        <input class="board-lane-name" value="${esc(lane.name)}" maxlength="60" data-lane-id="${esc(lane.id)}" />
        <span class="pill pill-neutral">${chain.length}</span>
        <button type="button" class="icon-button board-lane-feed" data-action="lane-feed" data-id="${esc(lane.id)}" title="Filter Sightings to this lane">☰</button>
        <button type="button" class="icon-button board-lane-del" data-action="lane-delete" data-id="${esc(lane.id)}" title="Delete lane">×</button>
      </header>
      <p class="board-lane-sub">${esc(sub)}</p>
      <div class="board-cards" data-lane-drop="${esc(lane.id)}">${cardsHtml || '<p class="panel-note board-empty">drop reports here</p>'}</div>`;
    return sec;
  };

  for (const lane of lanes) canvas.appendChild(laneEl(lane));

  // unplaced pool — dismissed statuses (rejected/accidental) hidden by default
  const poolWrap = $('#board-pool-wrap');
  if (poolWrap) {
    poolWrap.hidden = !pool.length && !dismissedCount;
    const dg = $('#board-show-dismissed');
    if (dg) {
      dg.checked = showDismissed;
      if (!dg.dataset.wired) {
        dg.dataset.wired = '1';
        dg.addEventListener('change', () => { state.boardShowDismissed = dg.checked; renderBoard(); });
      }
      const cnt = dg.parentElement?.querySelector('.board-dismissed-n');
      if (cnt) cnt.textContent = dismissedCount ? ` (${dismissedCount})` : '';
    }
    const poolEl = $('#board-pool');
    if (poolEl) poolEl.innerHTML = pool.map((s) => boardCardHtml(s, null)).join('')
      || '<p class="panel-note board-empty">nothing unplaced</p>';
  }

  // hidden reports — removed from the board entirely, restorable
  const hiddenWrap = $('#board-hidden-wrap');
  if (hiddenWrap) {
    const hidden = sightings.filter((s) => s.hidden);
    hiddenWrap.hidden = !hidden.length;
    const hiddenEl = $('#board-hidden');
    if (hiddenEl) hiddenEl.innerHTML = hidden.map((s) => {
      const [sl] = STATUS_PILL[s.status] || [s.status];
      return `<div class="session-row">
        <div><strong>${esc(s.public_title || s.area_text || 'Report')}</strong>
        <small>${esc(sl)} · ${esc(s.when_text || '—')} · ${esc(s.area_text || '—')}</small></div>
        <button class="button button-small button-secondary" data-action="board-unhide" data-sid="${esc(s.id)}">Restore</button>
      </div>`;
    }).join('');
  }

  const addBtn = $('#board-add-lane');
  if (addBtn && !addBtn.dataset.wired) {
    addBtn.dataset.wired = '1';
    addBtn.addEventListener('click', async () => {
      const name = prompt('Lane name (e.g. "Vehicle sightings", "Tuesday AM")');
      if (!name?.trim()) return;
      try { await api('/api/ops/board/lanes', { method: 'POST', body: { action: 'create', name: name.trim() } }); refetchOps(); }
      catch (e) { showToast(e.message || 'failed'); }
    });
  }
}

async function boardDropItem(sid, laneId, beforeSid) {
  // compute sort from the sorted item list in the target lane
  const items = boardItems().filter((i) => (i.laneId || null) === (laneId || null))
    .sort((a, b) => (a.sort || 0) - (b.sort || 0));
  let sort;
  if (beforeSid) {
    const idx = items.findIndex((i) => i.sightingId === beforeSid);
    const prevSort = idx > 0 ? items[idx - 1].sort : null;
    const nextSort = idx >= 0 ? items[idx].sort : null;
    sort = prevSort != null && nextSort != null ? (prevSort + nextSort) / 2
      : nextSort != null ? nextSort - 1000 : (prevSort ?? 0) + 1000;
  } else {
    sort = (items.length ? items[items.length - 1].sort : 0) + 1000;
  }
  const cur = boardItemFor(sid);
  try {
    await api('/api/ops/board/item', {
      method: 'POST',
      body: { sightingId: sid, laneId, sort, eventAt: cur?.eventAt ?? null }
    });
    refetchOps();
  } catch (e) { showToast(e.message || 'board update failed'); }
}

// touch-friendly reorder: swap sort order with the neighbor in the lane
async function boardNudge(sid, dir) {
  const items = boardItems().filter((i) => i.laneId).sort((a, b) => (a.sort || 0) - (b.sort || 0));
  const idx = items.findIndex((i) => i.sightingId === sid);
  const j = idx + dir;
  if (idx < 0 || j < 0 || j >= items.length) { showToast(dir < 0 ? 'Already first in lane' : 'Already last in lane'); return; }
  const a = items[idx], b = items[j];
  const sa = boardSightingById(a.sightingId), sb = boardSightingById(b.sightingId);
  const ea = sa?.occurred_at ?? a.eventAt ?? null, eb = sb?.occurred_at ?? b.eventAt ?? null;
  try {
    await api('/api/ops/board/item', { method: 'POST', body: { sightingId: a.sightingId, laneId: a.laneId, sort: b.sort, eventAt: ea } });
    await api('/api/ops/board/item', { method: 'POST', body: { sightingId: b.sightingId, laneId: b.laneId, sort: a.sort, eventAt: eb } });
    showToast(dir < 0 ? 'Moved earlier' : 'Moved later');
    refetchOps();
  } catch (e) { showToast(e.message || 'move failed'); }
}


// forensic submit metadata — investigator+ only, never in public payloads
function forensicHtml(s) {
  const rows = [
    ['Submit IP', s.submit_ip], ['Fingerprint', s.submitter_hash],
    ['User agent', s.submitter_ua], ['Language', s.submitter_lang],
    ['Country (CDN)', s.submitter_country], ['Referred from', s.submitter_referer]
  ].filter(([, v]) => v);
  if (!rows.length) return '';
  return `<details class="forensic-details"><summary>Forensic metadata — never published</summary><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl></details>`;
}

function boardCardModal(s) {
  const canEdit = isInvestigator();
  const item = boardItemFor(s.id);
  const [slabel, sclass] = STATUS_PILL[s.status] || [s.status, 'pill-neutral'];
  const evLocal = s.occurred_at ? new Date(s.occurred_at - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  return `
    <p class="eyebrow">BOARD · ${esc(slabel.toUpperCase())}</p>
    <h2 id="modal-title">${esc(s.public_title || 'Sighting report')}</h2>
    <div class="review-detail">
      <p><span class="pill ${sclass}">${slabel}</span> ${s.confidence ? ` · confidence: ${esc(s.confidence)}` : ''} ${s.observed_via ? ` · ${esc(s.observed_via === 'self' ? 'direct observation' : s.observed_via === 'other' ? 'secondhand' : 'found item')}` : ''}</p>
      ${s.public_note ? `<p><b>Summary:</b> ${esc(s.public_note)}</p>` : ''}
      <p><b>When:</b> ${esc(s.when_text || '—')} · <b>Area:</b> ${esc(s.area_text || '—')}${s.direction ? ` · <b>Direction:</b> ${esc(s.direction)}` : ''}</p>
      <p><b>Zone:</b> ${esc(s.zone || '—')} · <b>Radius:</b> ${s.radius_m ? esc(s.radius_m) + ' m' : '—'} · <b>Source:</b> ${esc(s.source || '—')}</p>
      ${s.lat != null && s.lng != null ? `<p><b>Coordinates:</b> ${esc(s.lat)}, ${esc(s.lng)}</p>` : ''}
      ${canEdit ? `
      <p><b>Full report:</b> ${esc(s.detail || '—')}</p>
      ${s.contact ? `<p><b>Contact (restricted):</b> ${esc(s.contact)}</p>` : ''}
      <p><b>Reporter:</b> ${esc(s.reporter_tag || 'anonymous')} · filed ${esc(fmtTime(s.created_at))} · reviewed ${esc(fmtTime(s.reviewed_at))}${s.reviewed_by_tag ? ' by ' + esc(s.reviewed_by_tag) : ''}${s.submit_ip ? ` · IP ${esc(s.submit_ip)}` : ''}${s.submitter_hash ? ` · fingerprint ${esc(s.submitter_hash.slice(0, 12))}` : ''}</p>${canEdit ? forensicHtml(s) : ''}` : ''}
      ${(s.media || []).length ? `<div class="board-modal-media">${s.media.map((m) => `<a href="/api/ops/media/${esc(m.id)}" target="_blank" rel="noopener"><img src="/api/ops/media/${esc(m.id)}" alt="report photo" loading="lazy" /></a>`).join('')}</div>` : ''}
    </div>
    ${canEdit ? `
    <div class="match-block">
      <p class="eyebrow">IDENTITY — is this the missing person?</p>
      <p class="panel-note" style="margin:0 0 8px">Current: <strong>${esc(MATCH_LABEL[s.match_state] || 'Unclear')}</strong>${s.match_state === 'other' ? ' — stays off the public feed, kept on the board for pattern analysis' : ''}</p>
      <div class="match-actions">
        <button type="button" class="button button-small ${s.match_state === 'match' ? 'button-primary' : 'button-secondary'}" data-action="sighting-match" data-sid="${esc(s.id)}" data-match="match">✓ Missing person</button>
        <button type="button" class="button button-small ${s.match_state === 'other' ? 'button-primary' : 'button-secondary'}" data-action="sighting-match" data-sid="${esc(s.id)}" data-match="other">✗ Different person</button>
        <button type="button" class="button button-small ${!s.match_state || s.match_state === 'unknown' ? 'button-primary' : 'button-secondary'}" data-action="sighting-match" data-sid="${esc(s.id)}" data-match="unknown">? Unclear</button>
      </div>
      <div class="publish-block-row">
        <button type="button" class="board-filter${s.publish_blocked ? ' active' : ''}" data-action="sighting-publish-block" data-sid="${esc(s.id)}" data-blocked="${s.publish_blocked ? '0' : '1'}">
          ${s.publish_blocked ? '⛔ Blocked — click to allow publishing' : 'Block from public feed (accusation / restricted)'}
        </button>
        ${s.publish_blocked ? '<span class="pill pill-red">NEVER PUBLISHES</span>' : ''}
      </div>
    </div>
    <div class="form-grid">
      <label>Approximate event time<input type="datetime-local" id="board-event-at" value="${esc(evLocal)}" /><small>Used for distance/speed analysis between neighbors. Leave empty if unknown.</small></label>
      <label>Lane<select id="board-lane-select">
        <option value="">Unplaced (pool)</option>
        ${boardLanes().map((l) => `<option value="${esc(l.id)}" ${item?.laneId === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
      </select></label>
    </div>
    <div class="modal-actions" style="justify-content:space-between">
      <span>
        ${s.status === 'pending' || s.status === 'escalated' ? `<button class="button button-secondary button-small" data-action="board-review" data-sid="${esc(s.id)}">Open in review queue</button>` : ''}
        ${item?.laneId ? `<button class="button button-secondary button-small" data-action="board-unplace" data-sid="${esc(s.id)}">Unplace</button>` : ''}
        ${item?.laneId ? `
        <button class="button button-secondary button-small" data-action="board-nudge" data-sid="${esc(s.id)}" data-dir="-1">← Earlier</button>
        <button class="button button-secondary button-small" data-action="board-nudge" data-sid="${esc(s.id)}" data-dir="1">Later →</button>` : ''}
        ${s.hidden
          ? `<button class="button button-secondary button-small" data-action="board-unhide" data-sid="${esc(s.id)}">Restore to board</button>`
          : `<button class="button button-danger button-small" data-action="board-hide" data-sid="${esc(s.id)}">Hide from board</button>`}
        <button type="button" class="button button-small ${s.follow_up ? 'button-primary' : 'button-secondary'}" data-action="sighting-followup" data-sid="${esc(s.id)}" data-on="${s.follow_up ? 0 : 1}">${s.follow_up ? '✓ Following up' : '+ Needs follow-up'}</button>
      </span>
      <span>
        <button class="button button-secondary" data-action="close-modal">Close</button>
        <button class="button button-primary" data-action="board-save" data-sid="${esc(s.id)}">Save</button>
      </span>
    </div>` : `
    <p class="panel-note">Verified public summary only — full report detail is shared with investigators privately.</p>
    <div class="modal-actions"><button class="button button-primary" data-action="close-modal">Close</button></div>`}`;
}

async function boardSaveCard(sid) {
  const cur = boardItemFor(sid) || {};
  const laneSel = $('#board-lane-select');
  const evInput = $('#board-event-at');
  let eventAt = null;
  if (evInput?.value) {
    const t = new Date(evInput.value);
    if (!isNaN(t)) eventAt = t.getTime();
  }
  const laneId = laneSel ? (laneSel.value || null) : (cur.laneId || null);
  let sort = cur.sort;
  if (sort == null) {
    const laneItems = boardItems().filter((i) => (i.laneId || null) === laneId);
    sort = laneItems.length ? Math.max(...laneItems.map((i) => i.sort || 0)) + 1000 : 1000;
  }
  try {
    await api('/api/ops/board/item', {
      method: 'POST',
      body: { sightingId: sid, laneId, eventAt, sort }
    });
    showToast('Board updated');
    closeModal();
    refetchOps();
  } catch (e) { showToast(e.message || 'save failed'); }
}

function renderTasks() {
  const list = $('#task-list');
  if (!list) return;
  list.innerHTML = '';
  const tasks = state.ops?.tasks || [];
  if (!tasks.length) {
    list.innerHTML = isTeam()
      ? '<p class="panel-note">No tasks yet. Investigators and the admin manage search tasks here.</p>'
      : '<p class="panel-note">Sign in to view the task board.</p>';
    return;
  }
  for (const t of tasks) {
    const el = document.createElement('article');
    el.className = `task-row status-${esc(t.status)}`;
    const mine = t.assigneeTag === state.user?.tag;
    const canAct = isTeam() && (isAdmin() || t.status === 'open' || mine);
    const helpers = t.helpers || [];
    const iAmHelper = helpers.some((h) => h.mine);
    const helperTags = helpers.map((h) => h.tag);
    const helperNote = helpers.length
      ? ` · helping: ${helperTags.map(esc).join(', ')}` : '';
    el.innerHTML = `
      <div class="task-body">
        <h4>${esc(t.title)}</h4>
        <p>${esc(t.notes || '')}${t.zone ? ` · ${esc(t.zone)}` : ''}</p>
        <small>${t.status === 'claimed' ? `Claimed by ${esc(mine ? 'you' : t.assigneeTag || 'team member')}${helperNote}` : t.status === 'done' ? `Completed${helperNote}` : 'Open'} · updated ${esc(fmtTime(t.updatedAt))}</small>
      </div>
      <div class="task-actions">
        ${canAct && t.status === 'open' ? `<button class="button button-small button-secondary" data-task="claim" data-id="${esc(t.id)}">Claim</button>` : ''}
        ${canAct && t.status === 'claimed' ? `<button class="button button-small button-secondary" data-task="done" data-id="${esc(t.id)}">Done</button>` : ''}
        ${isTeam() && t.status === 'claimed' && !mine && !iAmHelper ? `<button class="button button-small button-secondary" data-task="help" data-id="${esc(t.id)}">Help</button>` : ''}
        ${iAmHelper ? `<button class="button button-small button-quiet" data-task="leave" data-id="${esc(t.id)}">Leave</button>` : ''}
        ${canAct && t.status === 'done' ? `<button class="button button-small button-quiet" data-task="reopen" data-id="${esc(t.id)}">Reopen</button>` : ''}
        ${isAdmin() ? `<button class="button button-small button-danger" data-task="delete" data-id="${esc(t.id)}">Delete</button>` : ''}
      </div>`;
    list.appendChild(el);
  }
}

function renderResponders() {
  const list = $('#responder-list');
  if (!list) return;
  list.innerHTML = '';
  const responders = state.ops?.responders || [];
  if (!isTeam()) {
    list.innerHTML = '<p class="panel-note">Responder identities and live positions are restricted to unlocked accounts. Sign in to see who is searching.</p>';
    return;
  }
  if (!isInvestigator()) {
    list.innerHTML = '<p class="panel-note">Live responder positions are restricted to investigators and admin. Your check-in is shared with them while you search.</p>';
    return;
  }
  if (!responders.length) {
    list.innerHTML = '<p class="panel-note">No responders are currently checked in.</p>';
    return;
  }
  for (const r of responders) {
    const el = document.createElement('article');
    el.className = 'responder-row' + (state.ops?.myCheckin?.sessionKey === r.sessionKey ? ' is-me' : '');
    const acc = r.accuracy != null ? `±${Math.round(r.accuracy)}m` : '—';
    const near = r.nearestSighting ? `${(r.nearestSighting.distanceM / 1000).toFixed(1)} km from sighting ${r.nearestSighting.cardinal}` : '';
    el.innerHTML = `
      <span class="team-avatar team-orange">${esc((r.tag || '?').slice(0, 1).toUpperCase())}</span>
      <div>
        <strong>${esc(r.tag)}${r.tier && r.tier !== 'family' ? ' · ' + esc(TIER_LABEL[r.tier] || r.tier) : ''}</strong>
        <small>${esc(fmtCoord(r.lat))}, ${esc(fmtCoord(r.lng))} · ${esc(acc)} · updated ${esc(fmtTime(r.updatedAt))}${near ? '<br>' + esc(near) : ''}</small>
      </div>
      <span class="team-state ${r.scope === 'live' ? 'state-green' : 'state-amber'}">${r.scope === 'live' ? 'LIVE' : 'ONCE'}</span>`;
    list.appendChild(el);
  }
}

// ---------- investigator access management (investigator+admin) ----------

const ACCT_STATUS = { pending: 'pill-amber', approved: 'pill-green', rejected: 'pill-neutral', disabled: 'pill-neutral' };

function renderAccessPanel() {
  const wrap = $('#access-panel');
  if (!wrap || !isInvestigator()) { if (wrap) wrap.hidden = true; return; }
  wrap.hidden = false;
  const body = $('#access-panel-body');
  if (!body) return;
  const accounts = state.ops?.investigatorAccounts || [];
  const codes = state.ops?.enrollmentCodes || [];
  const myPasskeys = state.ops?.myPasskeys || [];
  const pending = accounts.filter((a) => a.status === 'pending');
  const decided = accounts.filter((a) => a.status !== 'pending');

  const acctRow = (a) => `
    <div class="session-row">
      <div><strong>${esc(a.name)}${a.is_founder ? ' ★' : ''}</strong>
        <small>${esc(a.note || 'no note')} · requested ${esc(fmtTime(a.created_at))}${a.decided_at ? ` · ${esc(a.status)} by ${esc(a.decided_by_tag || '?')} ${esc(fmtTime(a.decided_at))}` : ''}</small></div>
      <span class="pill ${ACCT_STATUS[a.status] || 'pill-neutral'}">${esc(a.status).toUpperCase()}</span>
      <span class="acct-actions">
        ${a.status === 'pending' ? `
          <button class="button button-small button-secondary" data-action="acct-decision" data-id="${esc(a.id)}" data-decision="approve">Approve</button>
          <button class="button button-small button-quiet" data-action="acct-decision" data-id="${esc(a.id)}" data-decision="reject">Reject</button>` : ''}
        ${isAdmin() && a.status === 'approved' ? `<button class="button button-small button-quiet" data-action="acct-decision" data-id="${esc(a.id)}" data-decision="disable">Disable</button>` : ''}
        ${isAdmin() && (a.status === 'disabled' || a.status === 'rejected') ? `<button class="button button-small button-quiet" data-action="acct-decision" data-id="${esc(a.id)}" data-decision="enable">Enable</button>` : ''}
        ${isAdmin() && a.status === 'approved' && a.tier !== 'admin' ? `<button class="button button-small button-quiet" data-action="acct-reset-pass" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Reset passphrase</button>` : ''}
      </span>
    </div>`;

  const codeRows = codes.map((c) => {
    const expired = !c.usedAt && c.expiresAt && c.expiresAt < Date.now();
    const status = c.usedAt ? 'USED' : expired ? 'EXPIRED' : 'ACTIVE';
    const pill = c.usedAt ? 'pill-neutral' : expired ? 'pill-amber' : 'pill-green';
    return `
    <div class="session-row">
      <div><strong>${esc(c.id.slice(0, 8))}</strong><small>created by ${esc(c.createdByTag || 'admin')} · expires ${esc(fmtTime(c.expiresAt))}${c.usedBy ? ` · used by ${esc(c.usedBy.slice(0, 8))}` : expired ? ' · expired unused' : ' · unused'}</small></div>
      <span class="pill ${pill}">${status}</span>
      ${status !== 'ACTIVE' ? `<button class="button button-small button-quiet" data-action="enroll-code-delete" data-id="${esc(c.id)}">Remove</button>` : ''}
    </div>`;
  }).join('');

  body.innerHTML = `
    <h4 class="acct-subhead">Your passkeys</h4>
    <p class="panel-note">Biometric sign-in (fingerprint / face / security key) for your account — private keys never leave your device; this site only stores public keys. Manage passkeys anytime in <strong>Settings (⚙)</strong>.</p>
    ${isAdmin() && state.ops?.hasAdminAccount === false
      ? `<button class="button button-secondary button-small" data-action="setup-admin-passkey">Enable admin passkey</button>`
      : `<button class="button button-secondary button-small" data-action="reg-passkey">Register passkey on this device</button>`}
    ${myPasskeys.length ? `<div class="session-list" style="margin-top:10px">${myPasskeys.map((p) => `
      <div class="session-row"><div><strong>${esc(p.alg)}</strong><small>added ${esc(fmtTime(p.created_at))}${p.last_used_at ? ` · last used ${esc(fmtTime(p.last_used_at))}` : ' · never used'}</small></div></div>`).join('')}</div>` : '<p class="panel-note" style="margin-top:8px">No passkeys registered yet.</p>'}
    ${pending.length ? `<h4 class="acct-subhead">Pending requests (${pending.length})</h4>${pending.map(acctRow).join('')}` : ''}
    <h4 class="acct-subhead">Accounts (${decided.length})</h4>
    ${decided.length ? decided.map(acctRow).join('') : '<p class="panel-note">No investigator accounts yet.</p>'}
    ${isAdmin() ? `
      <h4 class="acct-subhead">Enrollment codes</h4>
      <p class="panel-note">One-time codes create an approved investigator account instantly — the secure way to onboard someone without a pending request.</p>
      <button class="button button-secondary button-small" data-action="gen-enroll-code">Generate enrollment code</button>
      <div id="enroll-code-out"></div>
      <div class="session-list" style="margin-top:10px">${codeRows || '<p class="panel-note">No codes issued yet.</p>'}</div>` : ''}`;
}

// ---------- case photos (investigator+ image library) ----------

const CASE_PHOTO_SLOTS = [
  ['card', 'Report card', 'the photo on the main report card'],
  ['banner', 'Banner', 'thumbnail in the top banner'],
  ['lightbox', 'Full-size view', 'shown when someone taps a photo to enlarge it'],
  ['share', 'Share image', 'the image in the share / QR preview']
];

function photoSlotsMap() {
  // slot -> assigned photo_id (null = site default)
  return state.ops?.casePhotoSlots || {};
}

function isSitePhoto(photoId) {
  // one site photo fills every display slot
  return !!photoId && photoSlotsMap().card === photoId;
}

function renderPhotosPanel() {
  const wrap = $('#photos-panel');
  if (!wrap || !isInvestigator()) { if (wrap) wrap.hidden = true; return; }
  wrap.hidden = false;
  const body = $('#photos-panel-body');
  if (!body) return;
  const photos = state.ops?.casePhotos || [];
  const slots = photoSlotsMap();
  const publicPhotos = state.public?.casePhotos || {};
  const photoById = Object.fromEntries(photos.map((p) => [p.id, p]));

  const sitePid = slots.card;
  const sitePhoto = sitePid ? photoById[sitePid] : null;
  const siteSrc = sitePhoto ? sitePhoto.url : (publicPhotos.card || '');
  const siteRow = `<div class="photo-live-row">
      <img src="${esc(siteSrc)}" alt="" loading="lazy" />
      <div class="photo-live-meta"><strong>Site photo</strong>
        <small>Shows on the report card, banner, full-size view, and share preview — currently: ${sitePhoto ? esc(sitePhoto.caption || 'library photo') : 'site default'}</small></div>
      <button class="button button-small button-secondary" data-action="photo-pick">Change</button>
    </div>`;

  const libCard = (p) => {
    return `<div class="case-photo-lib" data-action="photo-view" data-id="${esc(p.id)}" role="button" tabindex="0">
      <img src="${esc(p.url)}" alt="" loading="lazy" />
      <div class="case-photo-lib-meta">
        <span class="pill ${p.audience === 'team' ? 'pill-amber' : 'pill-green'}">${p.audience === 'team' ? 'TEAM' : 'PUBLIC'}</span>
        ${isSitePhoto(p.id) ? '<span class="pill pill-blue">SITE PHOTO</span>' : ''}
        <small>${esc(p.caption || 'untitled')} · ${esc(p.uploadedBy || '?')} · ${esc(fmtTime(p.createdAt))}</small>
      </div>
    </div>`;
  };

  body.innerHTML = `
    <h4 class="acct-subhead">Live on the site</h4>
    <p class="panel-note">One photo everywhere — the report card, banner, full-size view, and share preview all use it. <strong>Change</strong> opens a picker: choose a library photo, upload a new one, or revert to the site default.</p>
    <div class="photo-live-list">${siteRow}</div>
    <h4 class="acct-subhead">Photo library (${photos.length})</h4>
    <p class="panel-note">Every uploaded image lives here. <strong>Public</strong> photos can fill display slots; <strong>team</strong> photos are investigators-only — fresh sighting pics, documents, references.</p>
    <div class="case-photo-upload-row">
      <label class="button button-secondary button-small">Add public photo
        <input type="file" accept="image/jpeg,image/png,image/webp" hidden data-photo-upload="public" /></label>
      <label class="button button-secondary button-small">Add team-only photo
        <input type="file" accept="image/jpeg,image/png,image/webp" hidden data-photo-upload="team" /></label>
    </div>
    ${photos.length ? `<div class="case-photo-lib-grid">${photos.map(libCard).join('')}</div>` : '<p class="panel-note" style="margin-top:10px">Library is empty — add the first photo above.</p>'}`;
}

function photoDetailModal(p) {
  const slots = photoSlotsMap();
  const site = slots.card === p.id;
  const canAssign = p.audience === 'public';
  return `
    <p class="eyebrow">LIBRARY PHOTO</p>
    <h2 id="modal-title">${esc(p.caption || 'Untitled photo')}</h2>
    <img src="${esc(p.url)}" alt="" class="photo-detail-img" />
    <p class="panel-note">${esc(p.audience === 'team' ? 'Team-only — investigators can see this; the public cannot.' : 'Public — can be assigned to any display slot.')}
      Uploaded by ${esc(p.uploadedBy || '?')} (${esc(p.uploadedByTier || '?')}) · ${esc(fmtTime(p.createdAt))}${site ? ' · current site photo' : ''}</p>
    ${canAssign ? `<div class="case-photo-assign-row">
      <button class="button button-small ${site ? 'button-primary' : 'button-secondary'}" data-action="photo-assign" data-id="${esc(p.id)}" data-slot="all">${site ? '✓ Current site photo' : 'Set as site photo'}</button>
    </div>` : ''}
    <div class="modal-actions" style="justify-content:space-between">
      <span>
        ${site ? `<button class="button button-quiet" data-action="photo-unassign" data-id="${esc(p.id)}">Remove from site</button>` : ''}
        ${p.audience === 'public'
          ? `<button class="button button-quiet" data-action="photo-audience" data-id="${esc(p.id)}" data-audience="team">Make team-only</button>`
          : `<button class="button button-quiet" data-action="photo-audience" data-id="${esc(p.id)}" data-audience="public">Make public</button>`}
      </span>
      <span>
        <button class="button button-danger" data-action="del-case-photo" data-id="${esc(p.id)}">Delete</button>
        <button class="button button-primary" data-action="close-modal">Done</button>
      </span>
    </div>`;
}

function photoPickerModal() {
  const slots = photoSlotsMap();
  const current = slots.card;
  const photos = (state.ops?.casePhotos || []).filter((p) => p.audience === 'public');
  return `
    <p class="eyebrow">SITE PHOTO</p>
    <h2 id="modal-title">Choose the site photo</h2>
    <p class="modal-intro">One photo everywhere — report card, banner, full-size view, and share preview all use it. Team-only photos can't be picked here.</p>
    ${photos.length ? `<div class="case-photo-pick-grid">${photos.map((p) => `
      <button type="button" class="case-photo-pick ${current === p.id ? 'pick-current' : ''}" data-action="photo-assign" data-id="${esc(p.id)}" data-slot="all">
        <img src="${esc(p.url)}" alt="" loading="lazy" />
        <small>${esc(p.caption || p.id.slice(0, 8))}${current === p.id ? ' · current' : ''}</small>
      </button>`).join('')}</div>` : '<p class="panel-note">No public photos in the library yet.</p>'}
    <div class="modal-actions" style="justify-content:space-between">
      <span>
        <label class="button button-secondary button-small">Upload new
          <input type="file" accept="image/jpeg,image/png,image/webp" hidden data-photo-upload="public" data-assign-slot="all" /></label>
        ${!current ? `<button class="button button-quiet" data-action="photo-import" data-slot="card">Add current image to library</button>` : ''}
        <button class="button button-quiet" data-action="photo-assign-default" data-slot="all">Use site default</button>
      </span>
      <button class="button button-primary" data-action="close-modal">Done</button>
    </div>`;
}

async function importSlotDefault(slot) {
  const url = state.public?.casePhotos?.[slot];
  const label = CASE_PHOTO_SLOTS.find(([s]) => s === slot)?.[1] || slot;
  if (!url) { showToast('No image configured for this spot'); return; }
  try {
    showToast('Importing current image…');
    const blob = await (await fetch(url)).blob();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type)) {
      showToast("This image format can't be imported — re-upload it as JPG, PNG, or WebP");
      return;
    }
    if (blob.size > 8 * 1024 * 1024) { showToast('Image is over 8 MB — too large to import'); return; }
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = rej;
      r.readAsDataURL(blob);
    });
    const b64 = String(dataUrl).split(',')[1];
    await api('/api/ops/case-photo', { method: 'POST', body: { mime: blob.type, data: b64, caption: `${label} (original)`, audience: 'public' } });
    showToast('Added to library — pick it above to make it live');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'import failed');
  }
}

async function uploadCasePhoto(file, audience, assignSlot = null) {
  const mime = file.type;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
    showToast('Only JPEG, PNG, or WebP photos can be uploaded');
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    showToast('Photo is over 8 MB — please use a smaller image');
    return;
  }
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  const b64 = String(dataUrl).split(',')[1];
  const caption = file.name.replace(/\.[^.]+$/, '').slice(0, 200) || null;
  try {
    const out = await api('/api/ops/case-photo', { method: 'POST', body: { mime, data: b64, caption, audience } });
    if (assignSlot) await api(`/api/ops/case-photo/${out.id}/assign`, { method: 'POST', body: { slot: assignSlot } });
    showToast(audience === 'team' ? 'Team photo added' : assignSlot ? 'Site photo updated' : 'Photo added to library');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'upload failed');
  }
}

async function assignCasePhoto(photoId, slot) {
  try {
    await api(`/api/ops/case-photo/${encodeURIComponent(photoId)}/assign`, { method: 'POST', body: { slot } });
    showToast(photoId === 'default' ? 'Site photo reset to default' : 'Site photo updated');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'assign failed');
  }
}

async function unassignCasePhoto(id) {
  if (!isSitePhoto(id)) { closeModal(); return; }
  try {
    await api(`/api/ops/case-photo/default/assign`, { method: 'POST', body: { slot: 'all' } });
    showToast('Site photo reset to default');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'update failed');
  }
}

async function setPhotoAudience(id, audience) {
  try {
    await api(`/api/ops/case-photo/${encodeURIComponent(id)}/audience`, { method: 'POST', body: { audience } });
    showToast(audience === 'team' ? 'Photo is now team-only' : 'Photo is now public');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'update failed');
  }
}

async function deleteCasePhoto(id) {
  if (!confirm('Delete this photo? It will be removed from any slot it fills.')) return;
  try {
    await api(`/api/ops/case-photo/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast('Photo deleted');
    closeModal();
    renderPhotosPanel();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'delete failed');
  }
}

async function genRecoveryCodes() {
  try {
    const data = await api('/api/admin/recovery-codes', { method: 'POST', body: { count: 8 } });
    const out = $('#recovery-codes-out');
    if (out) out.innerHTML = `<div class="code-once"><code>${data.codes.map((c) => esc(c)).join('<br>')}</code><small>Each code works once — store offline, never share. Shown only now.</small></div>`;
    refetchOps();
  } catch (err) {
    showToast(err.message || 'failed to generate codes');
  }
}

async function revokeRecoveryCodes() {
  if (!confirm('Revoke ALL recovery codes? Any unused codes stop working immediately.')) return;
  try {
    await api('/api/admin/recovery-codes', { method: 'DELETE' });
    showToast('All recovery codes revoked');
    refetchOps();
  } catch (err) {
    showToast(err.message || 'revoke failed');
  }
}

async function doRecovery(form) {
  const fd = new FormData(form);
  try {
    await api('/api/auth/recovery', { method: 'POST', body: { code: fd.get('code') } });
    location.reload();
  } catch (err) {
    showToast(err.message || 'invalid code');
  }
}

async function doAccountDecision(id, decision) {
  const labels = { approve: 'approve', reject: 'reject', disable: 'disable', enable: 'enable' };
  if ((decision === 'reject' || decision === 'disable') && !confirm(`Are you sure you want to ${labels[decision]} this account? Their sessions will be signed out.`)) return;
  try {
    await api('/api/investigator/accounts/decision', { method: 'POST', body: { accountId: id, decision } });
    showToast({ approve: 'Account approved', reject: 'Account rejected', disable: 'Account disabled', enable: 'Account enabled' }[decision] || 'Account updated');
    refetchOps();
  } catch (err) {
    showToast(err.message || 'decision failed');
  }
}

async function genEnrollCode() {
  try {
    const data = await api('/api/admin/enrollment-codes', { method: 'POST', body: {} });
    const out = $('#enroll-code-out');
    if (out) out.innerHTML = `<div class="code-once"><code>${esc(data.code)}</code><small>Single use · expires ${esc(fmtTime(data.expiresAt))} · shown once — share privately</small></div>`;
    refetchOps();
  } catch (err) {
    showToast(err.message || 'could not generate code');
  }
}

// ---------- account passphrase management ----------

function acctResetPass(id, name) {
  openModal(`<p class="eyebrow">ADMIN</p><h2 id="modal-title">Reset passphrase</h2>
    <p class="modal-intro">Set a new passphrase for <strong>${esc(name)}</strong>, or leave the field empty to generate a random one. All of their sessions are signed out. Share the result privately.</p>
    <div class="form-grid">
      <label>Custom passphrase (optional)<input id="reset-pass-input" type="text" maxlength="256" placeholder="leave empty to generate" autocomplete="off" /></label>
    </div>
    <div class="modal-actions">
      <button class="button button-secondary" data-action="close-modal">Cancel</button>
      <button class="button button-secondary" data-action="reset-pass-gen" data-id="${esc(id)}">Generate random</button>
      <button class="button button-primary" data-action="reset-pass-set" data-id="${esc(id)}">Set passphrase</button>
    </div>
    <div id="reset-pass-out"></div>`);
}

async function doResetAccountPass(id, custom) {
  const body = custom ? { passphrase: custom } : {};
  try {
    const data = await api(`/api/admin/accounts/${id}/passphrase`, { method: 'POST', body });
    const out = $('#reset-pass-out');
    if (out) {
      out.innerHTML = data.passphrase
        ? `<div class="code-once"><code>${esc(data.passphrase)}</code><small>Shown once — share privately with ${esc(state.ops?.investigatorAccounts?.find(a => a.id === id)?.name || 'the investigator')}</small></div>`
        : `<div class="code-once"><p><b>Passphrase updated.</b></p><small>${data.revokedSessions} session(s) revoked.</small></div>`;
    }
    showToast('Passphrase updated');
    refetchOps();
  } catch (err) {
    showToast(err.message || 'reset failed');
  }
}

async function saveCaseDetails() {
  const out = $('#case-details-out');
  const body = {
    name: $('#cd-name')?.value, brand: $('#cd-brand')?.value,
    personName: $('#cd-person')?.value, location: $('#cd-location')?.value,
    slug: $('#cd-slug')?.value, footerNote: $('#cd-footer')?.value,
    heroLede: $('#cd-hero')?.value, reportLede: $('#cd-report')?.value
  };
  try {
    const r = await api('/api/admin/case-details', { method: 'POST', body });
    showToast('Case details saved');
    if (out) out.innerHTML = `<p class="panel-note" style="margin-top:8px">Saved. Public pages update on next load.</p>`;
    try { applyOps(await api('/api/ops/state')); } catch {}
  } catch (err) {
    if (out) out.innerHTML = `<p class="panel-note" style="margin-top:8px;color:var(--danger,#b3261e)">${esc(err.message || 'save failed')}</p>`;
  }
}

async function changeOwnPassphrase() {
  const current = $('#set-pass-current')?.value || '';
  const next = ($('#set-pass-new')?.value || '').trim();
  const out = $('#change-pass-out');
  if (next.length < 8) { showToast('New passphrase must be at least 8 characters'); return; }
  try {
    const data = await api('/api/account/passphrase', { method: 'POST', body: { current, next } });
    if (out) out.innerHTML = `<p class="panel-note" style="margin-top:8px">Passphrase changed — ${data.revokedSessions} other session(s) signed out.</p>`;
    const cur = $('#set-pass-current'); if (cur) cur.value = '';
    const nw = $('#set-pass-new'); if (nw) nw.value = '';
    showToast('Passphrase changed');
    refetchOps();
  } catch (err) {
    if (out) out.innerHTML = `<p class="panel-note" style="margin-top:8px;color:var(--danger,#c0392b)">${esc(err.message || 'change failed')}</p>`;
    showToast(err.message || 'change failed');
  }
}

async function revokeAllSessions() {
  if (!confirm('Sign out EVERY session on the site except this one? Everyone will need to sign in again.')) return;
  try {
    const data = await api('/api/admin/sessions/revoke-all', { method: 'POST', body: {} });
    showToast(`${data.revoked} session(s) revoked`);
    refetchOps();
    openModal(securityModal());
  } catch (err) {
    showToast(err.message || 'revoke failed');
  }
}

function renderSessions() {
  const wrap = $('#sessions-panel');
  if (!wrap || !isAdmin()) { if (wrap) wrap.hidden = true; return; }
  wrap.hidden = false;
  const listEl = $('#session-list');
  if (!listEl) return;
  const sessions = (state.ops?.sessions || []).filter((s) => s.id !== state.ops?.me?.sessionKey);
  listEl.innerHTML = '';
  if (!sessions.length) {
    listEl.innerHTML = '<p class="panel-note">No other active sessions.</p>';
    return;
  }
  for (const s of sessions) {
    const el = document.createElement('div');
    el.className = 'session-row';
    el.innerHTML = `
      <div><strong>${esc(s.tag)}</strong><small>${esc(s.tier)} · ${esc(s.ip || 'unknown ip')} · seen ${esc(fmtTime(s.lastSeen))}</small></div>
      <button class="button button-small button-quiet" data-revoke="${esc(s.id)}">Revoke</button>`;
    listEl.appendChild(el);
  }
}

function appendChatMessage(msg) {
  // keep the ops message buckets in sync so nav badges count live messages
  // even before the next full state refresh (deduped by id)
  const bucket = state.ops?.messages?.[msg.channel];
  if (Array.isArray(bucket) && !bucket.some((m) => m.id === msg.id)) {
    bucket.push(msg);
    if (bucket.length > 60) bucket.shift();
    renderViewBadges();
  }
  // route by channel: announcements have their own window; restricted
  // channels only render when their tab is active (server already filters)
  if (msg.channel === 'announce') {
    const aw = $('#announce-window');
    if (!aw || aw.querySelector(`[data-msg="${msg.id}"]`)) return;
    const el = document.createElement('div');
    el.className = 'chat-message other';
    el.dataset.msg = msg.id;
    el.innerHTML = `
      <span class="chat-avatar">${esc((msg.tag || '?').slice(0, 1).toUpperCase())}</span>
      <div><b>${esc(msg.tag)}${msg.tier === 'admin' ? ' · admin' : ''}</b><p>${esc(msg.body)}</p><time>${esc(fmtTime(msg.createdAt))}</time></div>`;
    aw.appendChild(el);
    aw.scrollTop = aw.scrollHeight;
    return;
  }
  if (msg.channel !== state.activeChannel) return;
  const win = $('#chat-window');
  if (!win) return;
  if (win.querySelector(`[data-msg="${msg.id}"]`)) return;
  const mine = isTeam() && msg.tag === state.user?.tag && msg.tier === state.user?.tier;
  const mediaHtml = isInvestigator()
    ? (msg.media || []).map((m) =>
      `<a href="/api/ops/media/${esc(m.id)}" target="_blank" rel="noopener"><img class="chat-thumb" src="/api/ops/media/${esc(m.id)}" alt="${esc(m.filename || 'shared photo')}" loading="lazy" /></a>`
    ).join('')
    : (msg.media || []).length ? '<p class="panel-note">📎 photo shared — visible to investigators only</p>' : '';
  const el = document.createElement('div');
  el.className = `chat-message ${mine ? 'me' : 'other'}`;
  el.dataset.msg = msg.id;
  el.innerHTML = `
    ${!mine ? `<span class="chat-avatar">${esc((msg.tag || '?').slice(0, 1).toUpperCase())}</span>` : ''}
    <div>
      <b>${esc(msg.tag)}${msg.tier !== 'family' ? ' · ' + esc(TIER_LABEL[msg.tier] || msg.tier) : ''}</b>
      ${msg.body ? `<p>${esc(msg.body)}</p>` : ''}
      ${mediaHtml ? `<div class="chat-media">${mediaHtml}</div>` : ''}
      <time>${esc(fmtTime(msg.createdAt))}</time>
    </div>`;
  win.appendChild(el);
  win.scrollTop = win.scrollHeight;
}

function renderChat() {
  const win = $('#chat-window');
  if (!win) return;
  win.innerHTML = '';
  const ch = state.activeChannel;
  const msgs = (state.ops?.messages?.[ch] || []);
  if (!msgs.length) {
    const hints = {
      ops: 'No messages yet. This is the main chat — everyone signed in can see it.',
      investigators: 'No investigator messages yet. Case-sensitive discussion stays in this chat — family cannot see it.'
    };
    win.innerHTML = `<p class="panel-note">${hints[ch] || ''} Never post exact responder locations or private addresses.</p>`;
    return;
  }
  for (const m of msgs) appendChatMessage(m);
}

function renderAnnounce() {
  const win = $('#announce-window');
  if (!win) return;
  win.innerHTML = '';
  const msgs = state.public?.announcements || [];
  if (!msgs.length) {
    win.innerHTML = '<p class="panel-note">No public announcements yet.</p>';
    return;
  }
  for (const m of msgs.slice(-30)) {
    const el = document.createElement('div');
    el.className = 'chat-message other';
    el.innerHTML = `<span class="chat-avatar">${esc((m.tag || '?').slice(0, 1).toUpperCase())}</span>
      <div><b>${esc(m.tag)}${m.tier === 'admin' ? ' · admin' : ''}</b><p>${esc(m.body)}</p><time>${esc(fmtTime(m.createdAt))}</time></div>`;
    win.appendChild(el);
  }
  win.scrollTop = win.scrollHeight;
}

// ---------- report pin picker (public + signed-in sighting forms) ----------
function reportPinCenter() {
  const c = state.public?.mapCenter;
  return c && c.lat != null ? [c.lat, c.lng] : [44.2312, -76.486];
}

function initReportPinMap(mapId, latId, lngId, statusId) {
  const el = document.getElementById(mapId);
  if (!el || el._reportPinMap || typeof L === 'undefined') return;
  const map = L.map(el, {
    zoomControl: false, attributionControl: false,
    scrollWheelZoom: false, doubleClickZoom: false
  }).setView(reportPinCenter(), Math.min(state.public?.mapCenter?.zoom || 12, 14));
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
  let marker = null;
  map.on('click', (e) => {
    if (marker) marker.setLatLng(e.latlng);
    else marker = L.marker(e.latlng).addTo(map);
    document.getElementById(latId).value = e.latlng.lat.toFixed(6);
    document.getElementById(lngId).value = e.latlng.lng.toFixed(6);
    const st = document.getElementById(statusId);
    if (st) st.textContent = `Pin dropped near ${fmtCoord(e.latlng.lat)}, ${fmtCoord(e.latlng.lng)}`;
  });
  el._reportPinMap = map;
  setTimeout(() => map.invalidateSize(), 60);
}

// ---------- investigation map (investigator+) ----------
// Full analysis surface: every non-hidden report at precise coords,
// layer toggles by status/identity, time windows, measure tool, named
// search zones, live responder positions + trails, density overlay,
// streets/satellite base layers.

const INVEST_PIN = {
  match: '#2e9e5b', other: '#64748b',
  pending: '#e8a13c', escalated: '#e8a13c',
  verified: '#3d82e6', rejected: '#9aa3ad', accidental: '#9aa3ad'
};
const INVEST_GROUPS = [
  ['match', 'Confirmed', (s) => s.match_state === 'match'],
  ['other', 'Different person', (s) => s.match_state === 'other'],
  ['pending', 'Awaiting review', (s) => s.status === 'pending' || s.status === 'escalated'],
  ['unclear', 'Verified · unclear', (s) => s.status === 'verified' && s.match_state !== 'match' && s.match_state !== 'other'],
  ['dismissed', 'Rejected', (s) => s.status === 'rejected' || s.status === 'accidental']
];
const ZONE_COLORS = ['#7c5cff', '#2e9e5b', '#e8a13c', '#3d82e6', '#e05d5d', '#49a77e', '#b565d8', '#5bb8d6'];
const investPrefsLoad = () => { try { return JSON.parse(localStorage.getItem('mpa_investmap_v1') || '{}') || {}; } catch { return {}; } };
function investPrefs() { state.investPrefs = state.investPrefs || investPrefsLoad(); return state.investPrefs; }
function saveInvestPrefs() { try { localStorage.setItem('mpa_investmap_v1', JSON.stringify(state.investPrefs || {})); } catch {} }
function searchZones() { return state.ops?.board?.zones || []; }
function sightingTime(s) { return s.occurred_at || s.reviewed_at || s.created_at || 0; }

function investGroups() {
  const p = investPrefs();
  if (!Array.isArray(p.groups)) p.groups = INVEST_GROUPS.map(([k]) => k);
  return new Set(p.groups);
}
function investTimeRange() {
  const p = investPrefs();
  if (p.timeFrom || p.timeTo) {
    return { min: p.timeFrom ? Date.parse(p.timeFrom) : null, max: p.timeTo ? Date.parse(p.timeTo) : null };
  }
  const sel = $('#invest-time')?.value || p.timePreset || 'all';
  if (sel === 'all' || sel === 'custom') return { min: null, max: null };
  const ms = Number(sel);
  return Number.isFinite(ms) && ms > 0 ? { min: Date.now() - ms, max: null } : { min: null, max: null };
}
function investSightingVisible(s, groups, range) {
  if (s.hidden || s.lat == null || s.lng == null) return false;
  if (!INVEST_GROUPS.some(([k, , fn]) => groups.has(k) && fn(s))) return false;
  const t = sightingTime(s);
  if (range.min != null && t < range.min) return false;
  if (range.max != null && t > range.max) return false;
  return true;
}
function investPinColor(s) {
  if (s.match_state === 'match') return INVEST_PIN.match;
  if (s.match_state === 'other') return INVEST_PIN.other;
  return INVEST_PIN[s.status] || '#9aa3ad';
}

function initInvestMap() {
  const el = $('#invest-map');
  if (!el || state.investMap || typeof L === 'undefined') return;
  state.investMap = L.map(el, { zoomControl: true, attributionControl: true });
  state.investStreets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(state.investMap);
  state.investSat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Esri, Maxar, Earthstar Geographics'
  });
  state.investSightLayer = L.layerGroup().addTo(state.investMap);
  state.investZoneLayer = L.layerGroup().addTo(state.investMap);
  state.investRespLayer = L.layerGroup().addTo(state.investMap);
  state.investTrailLayer = L.layerGroup().addTo(state.investMap);
  state.investDensityLayer = L.layerGroup().addTo(state.investMap);
  state.investMeasureLayer = L.layerGroup().addTo(state.investMap);
  state.investTmpLayer = L.layerGroup().addTo(state.investMap);
  state.investTool = {};
  state.investMeasure = [];
  const c = state.public?.mapCenter;
  state.investMap.setView(c && c.lat != null ? [c.lat, c.lng] : [44.2312, -76.486], c?.zoom || 12);
  state.investMap.on('click', (e) => {
    if (state.investTool?.drawZone) { investDrawZoneClick(e.latlng); return; }
    if (state.investTool?.measure) investMeasureClick(e.latlng);
  });
  setTimeout(() => state.investMap.invalidateSize(), 60);
}

function wireInvestControls() {
  const p = investPrefs();
  const timeSel = $('#invest-time');
  if (timeSel && !timeSel.dataset.wired) {
    timeSel.dataset.wired = '1';
    if (p.timePreset) timeSel.value = p.timePreset;
    timeSel.addEventListener('change', () => {
      p.timePreset = timeSel.value;
      if (timeSel.value !== 'custom') { p.timeFrom = p.timeTo = null; }
      saveInvestPrefs();
      syncInvestControlVisibility();
      renderInvestMap();
    });
  }
  for (const [id, key] of [['invest-from', 'timeFrom'], ['invest-to', 'timeTo']]) {
    const el = document.getElementById(id);
    if (!el || el.dataset.wired) continue;
    el.dataset.wired = '1';
    if (p[key]) el.value = p[key];
    el.addEventListener('change', () => { p[key] = el.value || null; saveInvestPrefs(); renderInvestMap(); });
  }
  for (const [id, key, dflt] of [
    ['invest-responders', 'showResponders', false],
    ['invest-trails', 'showTrails', false],
    ['invest-zones', 'showZones', true],
    ['invest-density', 'showDensity', false]
  ]) {
    const el = document.getElementById(id);
    if (!el || el.dataset.wired) continue;
    el.dataset.wired = '1';
    el.checked = p[key] !== undefined ? !!p[key] : dflt;
    el.addEventListener('change', () => { p[key] = el.checked; saveInvestPrefs(); renderInvestMap(); });
  }
  syncInvestControlVisibility();
  const base = p.base === 'sat' ? 'sat' : 'street';
  document.querySelectorAll('[data-action="invest-base"]').forEach((b) => b.classList.toggle('active', b.dataset.base === base));
}
function syncInvestControlVisibility() {
  const cr = $('#invest-custom-range');
  if (cr) cr.hidden = ($('#invest-time')?.value !== 'custom');
}

function renderInvestChips(all) {
  const el = $('#invest-layer-chips');
  if (!el) return;
  const groups = investGroups();
  el.innerHTML = INVEST_GROUPS.map(([k, label, fn]) => {
    const n = all.filter((s) => !s.hidden && fn(s)).length;
    return `<button type="button" class="board-filter${groups.has(k) ? ' active' : ''}" data-action="invest-group" data-g="${k}">${label} · ${n}</button>`;
  }).join('');
}

function renderInvestZones() {
  const el = $('#invest-zones-list');
  if (!el) return;
  const zones = searchZones();
  el.innerHTML = zones.length ? `<p class="eyebrow invest-zones-head">SEARCH ZONES</p>` + zones.map((z) => `
    <div class="session-row">
      <div><strong><i class="lg-dot" style="background:${esc(z.color)}"></i> ${esc(z.name)}</strong>
      <small>${esc(fmtDist(z.radiusM))} radius · ${esc(fmtTime(z.createdAt))} · ${esc(z.createdBy || 'team')}</small></div>
      <button class="button button-small button-secondary" data-action="zone-delete" data-id="${esc(z.id)}">Remove</button>
    </div>`).join('') : '';
}

let investTrailTimer = null;
function renderInvestResponders() {
  const p = investPrefs();
  const showR = !!p.showResponders, showT = !!p.showTrails;
  if (state.investRespLayer) state.investRespLayer.clearLayers();
  if (state.investTrailLayer) state.investTrailLayer.clearLayers();
  if (!showR && !showT) return;
  const responders = state.ops?.responders || [];
  for (const r of responders) {
    const pos = [r.lat, r.lng];
    if (showR) {
      const mine = state.ops?.myCheckin?.sessionKey === r.sessionKey;
      const icon = L.divIcon({
        className: 'responder-marker',
        html: `<div class="responder-pin ${mine ? 'pin-me' : 'pin-team'}"><span>${esc((r.tag || '?').slice(0, 2).toUpperCase())}</span></div>`,
        iconSize: [34, 34], iconAnchor: [17, 17]
      });
      const color = mine ? '#eb8d4d' : '#49a77e';
      L.marker(pos, { icon, zIndexOffset: mine ? 1000 : 0 }).addTo(state.investRespLayer)
        .bindTooltip(`${esc(r.tag)}${r.scope === 'live' ? ' · LIVE' : ''}<br><small>${esc(fmtTime(r.updatedAt))}</small>`, { sticky: true });
      if (r.accuracy != null && r.accuracy < 500) {
        L.circle(pos, { radius: r.accuracy, color, weight: 1, fillOpacity: 0.08 }).addTo(state.investRespLayer);
      }
    }
  }
  if (showT) {
    clearTimeout(investTrailTimer);
    investTrailTimer = setTimeout(async () => {
      for (const r of responders) {
        try {
          const data = await api(`/api/checkin/trail?checkinId=${encodeURIComponent(r.checkinId)}`);
          if (data.points && data.points.length > 1 && state.investTrailLayer) {
            L.polyline(data.points.map((pt) => [pt.lat, pt.lng]),
              { color: '#49a77e', weight: 3, opacity: 0.55, dashArray: '2 6' }).addTo(state.investTrailLayer);
          }
        } catch { /* trail optional */ }
      }
    }, 1200);
  }
}

function renderInvestMap() {
  if (!isInvestigator()) return;
  initInvestMap();
  if (!state.investMap || !state.investSightLayer) return;
  wireInvestControls();
  const groups = investGroups();
  const range = investTimeRange();
  const all = boardSightings();
  const vis = all.filter((s) => investSightingVisible(s, groups, range));
  renderInvestChips(all);
  renderInvestZones();

  state.investSightLayer.clearLayers();
  const bounds = [];
  for (const s of vis) {
    const col = investPinColor(s);
    if (s.radius_m > 0) {
      L.circle([s.lat, s.lng], {
        radius: s.radius_m, color: col, weight: 1.5,
        dashArray: '4 4', fillColor: col, fillOpacity: 0.07
      }).addTo(state.investSightLayer);
    }
    L.circleMarker([s.lat, s.lng], {
      radius: 9, color: '#ffffff', weight: 2.5,
      fillColor: col, fillOpacity: 0.95
    }).addTo(state.investSightLayer)
      .bindTooltip(`<b>${esc(s.public_title || s.area_text || 'Report')}</b><br>${esc(s.when_text || '')}`, { sticky: true })
      .on('click', () => {
        state.boardModalSid = s.id;
        openModal(boardCardModal(s));
      });
    bounds.push([s.lat, s.lng]);
  }

  // density overlay — sighting clusters as heat bubbles
  state.investDensityLayer.clearLayers();
  if (investPrefs().showDensity) {
    const cells = {};
    for (const s of vis) {
      const k = `${Math.round(s.lat / 0.008)}:${Math.round(s.lng / 0.008)}`;
      const c = cells[k] || (cells[k] = { lat: 0, lng: 0, n: 0 });
      c.lat += s.lat; c.lng += s.lng; c.n++;
    }
    for (const c of Object.values(cells)) {
      L.circleMarker([c.lat / c.n, c.lng / c.n], {
        radius: 16 + Math.min(c.n, 12) * 5, color: 'transparent', weight: 0,
        fillColor: '#e8a13c', fillOpacity: 0.14
      }).addTo(state.investDensityLayer)
        .bindTooltip(`${c.n} report${c.n === 1 ? '' : 's'} in this area`, { sticky: true });
    }
  }

  // search zones
  state.investZoneLayer.clearLayers();
  if (investPrefs().showZones !== false) {
    for (const z of searchZones()) {
      L.circle([z.lat, z.lng], {
        radius: z.radiusM, color: z.color, weight: 2,
        dashArray: '8 6', fillColor: z.color, fillOpacity: 0.08
      }).addTo(state.investZoneLayer)
        .bindTooltip(`<b>${esc(z.name)}</b><br>${esc(fmtDist(z.radiusM))} radius · ${esc(fmtTime(z.createdAt))} · ${esc(z.createdBy || 'team')}`, { sticky: true });
    }
  }

  renderInvestResponders();

  const statusEl = $('#invest-map-status');
  if (statusEl && !state.investTool?.measure) {
    const total = all.filter((s) => !s.hidden).length;
    const noLoc = all.filter((s) => !s.hidden && (s.lat == null || s.lng == null)).length;
    statusEl.textContent = `${vis.length} of ${total} reports shown${noLoc ? ` · ${noLoc} have no location` : ''}`;
  }

  state._investBounds = bounds;
  const el = $('#invest-map');
  if (bounds.length && !state._investFitDone && el && el.offsetWidth) {
    state._investFitDone = true;
    state.investMap.fitBounds(bounds, { padding: [50, 50], maxZoom: 14 });
  }
}

// ---- measure tool ----
function investMeasureClick(ll) {
  state.investMeasure.push({ lat: ll.lat, lng: ll.lng });
  renderInvestMeasure();
}
function renderInvestMeasure() {
  const layer = state.investMeasureLayer;
  if (!layer) return;
  layer.clearLayers();
  const pts = state.investMeasure || [];
  pts.forEach((p) => L.circleMarker([p.lat, p.lng], {
    radius: 6, color: '#ffffff', weight: 2, fillColor: '#eb8d4d', fillOpacity: 1
  }).addTo(layer));
  const statusEl = $('#invest-map-status');
  if (pts.length < 2) {
    if (statusEl) statusEl.textContent = `Measure — ${pts.length} point${pts.length === 1 ? '' : 's'} placed · click more points or Clear`;
    return;
  }
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = haversineM(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    total += d;
    const mid = [(pts[i - 1].lat + pts[i].lat) / 2, (pts[i - 1].lng + pts[i].lng) / 2];
    L.marker(mid, {
      icon: L.divIcon({ className: 'measure-label', html: `<span>${esc(fmtDist(d))}</span>`, iconSize: [0, 0] }),
      interactive: false
    }).addTo(layer);
  }
  L.polyline(pts.map((p) => [p.lat, p.lng]), { color: '#eb8d4d', weight: 3, dashArray: '6 6' }).addTo(layer);
  // implied travel times for the whole route
  const modes = [['on foot', 5], ['by bike', 15], ['by car', 45]]
    .map(([m, kmh]) => `${m} ~${fmtDur((total / 1000 / kmh) * 3600000)}`).join(' · ');
  if (statusEl) statusEl.textContent = `Measure — ${pts.length} points · ${esc(fmtDist(total))} total · ${modes} · click more or Clear`;
}
function investClearMeasure() {
  state.investMeasure = [];
  if (state.investMeasureLayer) state.investMeasureLayer.clearLayers();
  if (state.investTool) state.investTool.measure = false;
  const btn = $('#invest-measure-btn');
  if (btn) btn.classList.remove('active');
  const clr = $('#invest-clear-measure');
  if (clr) clr.hidden = true;
  renderInvestMap();
}

// ---- search zone drawing ----
function investDrawZoneClick(ll) {
  if (state.investTool) state.investTool.drawZone = false;
  const dzBtn = document.querySelector('[data-action="invest-draw-zone"]');
  if (dzBtn) dzBtn.classList.remove('active');
  // preview marker while prompting
  state.investTmpLayer?.clearLayers();
  const tmp = L.circleMarker([ll.lat, ll.lng], { radius: 8, color: '#7c5cff', weight: 3, fillOpacity: 0.4 }).addTo(state.investTmpLayer);
  const radiusM = Number(prompt('Search zone radius in meters (e.g. 500):'));
  if (!Number.isFinite(radiusM) || radiusM <= 0 || radiusM > 100000) {
    state.investTmpLayer?.removeLayer(tmp);
    return;
  }
  const name = (prompt('Zone name:', 'Search zone') || 'Search zone').trim() || 'Search zone';
  const color = ZONE_COLORS[searchZones().length % ZONE_COLORS.length];
  api('/api/ops/board/zone', {
    method: 'POST',
    body: { action: 'create', name, lat: ll.lat, lng: ll.lng, radiusM: Math.round(radiusM), color }
  }).then(() => {
    state.investTmpLayer?.removeLayer(tmp);
    showToast(`Zone "${name}" added`);
    refetchOps();
  }).catch((e) => { state.investTmpLayer?.removeLayer(tmp); showToast(e.message || 'failed'); });
}

// ---------- map ----------

function initMap() {
  const el = $('#map');
  if (!el || state.map) return;
  state.map = L.map(el, { zoomControl: true, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(state.map);
  state.sightingLayer = L.layerGroup().addTo(state.map);
  state.responderLayer = L.layerGroup().addTo(state.map);

  state.map.on('click', (e) => {
    if (state.pendingPinPick && state.reviewTarget) { setReviewPin(e.latlng); return; }
    if (state.centerPickMode) { setSearchCenter(e.latlng); }
  });

  const center = state.public?.mapCenter;
  if (center && center.lat != null) {
    state.map.setView([center.lat, center.lng], center.zoom || 12);
  } else {
    state.map.setView([44.2312, -76.486], 12);
  }
  renderMapSightings();
}

function setSearchCenter(latlng) {
  state.centerPickMode = false;
  $('#map-mode-label').textContent = isAdmin() ? 'ADMIN MAP' : isInvestigator() ? 'INVESTIGATOR MAP' : isTeam() ? 'FAMILY MAP' : 'REPORT VIEW';
  api('/api/ops/settings/map', {
    method: 'POST',
    body: { lat: latlng.lat, lng: latlng.lng, zoom: state.map.getZoom() }
  }).then(() => {
    showToast('Search center updated for everyone');
    refetchOps();
  }).catch((err) => showToast(err.message));
}

function renderMapSightings() {
  if (!state.map || !state.sightingLayer) return;
  state.sightingLayer.clearLayers();
  const bounds = [];
  for (const s of (state.public?.sightings || [])) {
    if (s.lat == null || s.lng == null) continue;
    const radius = Math.max(s.radius_m || 500, 400);
    L.circle([s.lat, s.lng], {
      radius, color: '#3d82e6', weight: 2, dashArray: '6 6',
      fillColor: '#3d82e6', fillOpacity: 0.12
    }).addTo(state.sightingLayer)
      .bindTooltip(`<b>${esc(s.public_title || 'Verified sighting')}</b><br>${esc(s.public_note || '')}`, { sticky: true });
    bounds.push([s.lat, s.lng]);
  }
  if (bounds.length && !state.public?.mapCenter && !state._fitDone) {
    state._fitDone = true;
    state.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 13 });
  }
}

function renderMapResponders() {
  if (!state.map || !state.responderLayer || !isTeam()) return;
  state.responderLayer.clearLayers();
  const responders = state.ops?.responders || [];
  for (const r of responders) {
    const pos = [r.lat, r.lng];
    const mine = state.ops?.myCheckin?.sessionKey === r.sessionKey;
    const icon = L.divIcon({
      className: 'responder-marker',
      html: `<div class="responder-pin ${mine ? 'pin-me' : 'pin-team'}"><span>${esc((r.tag || '?').slice(0, 2).toUpperCase())}</span></div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17]
    });
    const color = mine ? '#eb8d4d' : '#49a77e';
    L.marker(pos, { icon, zIndexOffset: mine ? 1000 : 0 }).addTo(state.responderLayer)
      .bindTooltip(`${esc(r.tag)}${r.scope === 'live' ? ' · LIVE' : ''}<br><small>${esc(fmtTime(r.updatedAt))}</small>`, { sticky: true });
    if (r.accuracy != null && r.accuracy < 500) {
      L.circle(pos, { radius: r.accuracy, color, weight: 1, fillOpacity: 0.08 }).addTo(state.responderLayer);
    }
  }
  loadTrails();
}

let trailTimer = null;
function loadTrails() {
  clearTimeout(trailTimer);
  trailTimer = setTimeout(async () => {
    if (!isTeam() || !state.responderLayer) return;
    for (const r of (state.ops?.responders || [])) {
      try {
        const data = await api(`/api/checkin/trail?checkinId=${encodeURIComponent(r.checkinId)}`);
        if (!data.points || data.points.length < 2) continue;
        L.polyline(data.points.map((p) => [p.lat, p.lng]),
          { color: '#49a77e', weight: 3, opacity: 0.55, dashArray: '2 6' }).addTo(state.responderLayer);
      } catch { /* trail optional */ }
    }
  }, 1500);
}

// ---------- check-in ----------

function checkinModal() {
  return `
    <p class="eyebrow">TEAM CHECK-IN</p>
    <h2 id="modal-title">Share your position privately</h2>
    <p class="modal-intro">Your exact location is visible only to unlocked team members — never to the public. It expires automatically.</p>
    <form class="form-grid" id="checkin-form">
      <label>Call sign<input name="callsign" required maxlength="40" value="${esc(state.user?.tag || '')}" /></label>
      <fieldset class="scope-fieldset">
        <legend>Sharing mode</legend>
        <label class="scope-option"><input type="radio" name="scope" value="once" checked /> <span><b>One-time check-in</b><small>Share current position once · expires in 2 hours</small></span></label>
        <label class="scope-option"><input type="radio" name="scope" value="live" /> <span><b>Live location</b><small>Update every ~10s while this page is open · expires after 30 min without updates</small></span></label>
      </fieldset>
      <label class="consent-row"><input type="checkbox" name="consent" required /> <span>I understand my position is shared privately with the search team and will expire automatically.</span></label>
      <div class="modal-actions">
        <button type="button" class="button button-secondary" data-action="close-modal">Cancel</button>
        <button class="button button-primary" type="submit">Start sharing</button>
      </div>
    </form>`;
}

function startCheckin(form) {
  const fd = new FormData(form);
  state.checkinScope = fd.get('scope') === 'live' ? 'live' : 'once';
  const callsign = String(fd.get('callsign') || '').trim() || state.user.tag;
  closeModal();

  if (!navigator.geolocation) {
    showToast('Geolocation is not available in this browser');
    return;
  }
  const opts = { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 };

  if (state.checkinScope === 'once') {
    navigator.geolocation.getCurrentPosition(
      (pos) => postCheckin(pos, callsign, 'once'),
      (err) => showToast('Location unavailable: ' + (err.message || 'permission denied')),
      opts
    );
  } else {
    if (state.geoWatchId != null) navigator.geolocation.clearWatch(state.geoWatchId);
    state.geoWatchId = navigator.geolocation.watchPosition(
      (pos) => postCheckin(pos, callsign, 'live'),
      (err) => showToast('Location error: ' + (err.message || 'unavailable')),
      opts
    );
    showToast('Live sharing started — keep this page open');
  }
}

async function postCheckin(pos, callsign, scope) {
  const ts = Date.now();
  if (scope === 'live' && ts - state.lastCheckinPost < 10000) return;
  state.lastCheckinPost = ts;
  try {
    await api('/api/checkin', {
      method: 'POST',
      body: {
        callsign, scope, consent: true,
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy, heading: pos.coords.heading, speed: pos.coords.speed
      }
    });
    if (scope === 'once') showToast('Checked in — position shared privately');
  } catch (err) {
    showToast(err.message || 'check-in failed');
  }
}

async function stopCheckin() {
  if (state.geoWatchId != null) {
    navigator.geolocation.clearWatch(state.geoWatchId);
    state.geoWatchId = null;
  }
  try {
    await api('/api/checkin', { method: 'DELETE' });
    showToast('Location sharing stopped');
    refetchOps();
  } catch (err) {
    showToast(err.message);
  }
}

// ---------- admin activity notifications ----------

function renderNotifyButton() {
  const btn = $('#btn-notify');
  if (!btn) return;
  btn.hidden = !isInvestigator();
  if (!isInvestigator()) return;
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  btn.classList.toggle('notify-on', perm === 'granted');
  btn.title = perm === 'granted' ? 'Activity alerts on' : perm === 'denied' ? 'Notifications blocked — check browser settings' : 'Enable activity alerts';
}

async function enableNotifications() {
  if (!('Notification' in window)) { showToast('This browser does not support notifications'); return; }
  const perm = await Notification.requestPermission();
  renderNotifyButton();
  showToast(perm === 'granted' ? 'Activity alerts enabled' : perm === 'denied' ? 'Notifications blocked' : 'Alerts not enabled');
}

function showActivityNotification(n) {
  const allowed = isAdmin() || (isInvestigator() && n.type === 'access-request');
  if (!allowed || !('Notification' in window) || Notification.permission !== 'granted') return;
  const who = n.tag || (n.tier ? `${n.tier} user` : 'Someone');
  let title = `${(state.public?.caseDetails?.brand || state.public?.case?.brand || 'SEARCH COORDINATION')?.toUpperCase()} — activity`;
  let body;
  if (n.type === 'access-request') {
    title = 'New access request';
    body = `${n.name} requested investigator access`;
  } else if (n.type === 'checkin') {
    title = 'Team checked in';
    body = `${who} checked in${n.scope === 'live' ? ' (live location)' : ''}`;
  } else {
    body = `${who} ${n.label || 'did something'}`;
    if (n.ip && n.label === 'failed passphrase attempt') body += ` — ${n.ip}`;
  }
  try {
    const note = new Notification(title, { body, tag: `jm-${n.type}-${n.ts || Date.now()}` });
    note.onclick = () => { window.focus(); note.close(); };
  } catch { /* some browsers throw if too many pending */ }
}

// ---------- sighting submit ----------

function sightingForm() {
  return `
    <p class="eyebrow">EVIDENCE INTAKE</p>
    <h2 id="modal-title">Report a sighting</h2>
    <p class="modal-intro">Share only what you directly observed. Reports go straight to the search team for review — investigators are notified the moment one is filed. This is not an emergency channel.</p>
    <form class="form-grid" id="sighting-form">
      <label>What did you observe?<textarea name="detail" required minlength="10" maxlength="800" placeholder="Describe the person, direction of travel, clothing, or vehicle without speculation."></textarea><small>Do not include another person's name, phone number, or home address.</small></label>
      <label>When did this happen?<input name="whenText" required maxlength="80" placeholder="e.g. Today, around 10:15 AM" /></label>
      <label>Broad area (optional)<input name="areaText" maxlength="120" placeholder="e.g. North of the rail bridge" /></label>
      <label>Direction of travel (optional)<input name="direction" maxlength="80" placeholder="e.g. heading east on the rail trail" /></label>
      <div class="field-row">
        <label>Confidence<select name="confidence"><option value="">—</option><option value="certain">Certain</option><option value="likely">Likely</option><option value="unsure">Unsure</option></select></label>
        <label>Observed via<select name="observedVia"><option value="">—</option><option value="self">Directly seen</option><option value="other">Heard from someone</option><option value="item">Found item / sign</option></select></label>
      </div>
      <label>Safe contact method (optional)<input name="contact" maxlength="120" placeholder="e.g. initials + phone last-4 — coordinators only" /></label>
      <div class="field">
        <span class="field-label">Pin the spot on the map (optional)</span>
        <div id="sighting-pin-map" class="report-pin-map"></div>
        <input type="hidden" name="lat" id="sighting-pin-lat" />
        <input type="hidden" name="lng" id="sighting-pin-lng" />
        <span class="pin-hint" id="sighting-pin-status">Tap the map to drop a pin — it helps investigators pinpoint the area.</span>
      </div>
      <div class="hp-field" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off" /></label></div>
      <div class="modal-actions">
        <button type="button" class="button button-secondary" data-action="close-modal">Cancel</button>
        <button class="button button-primary" type="submit">Submit for review</button>
      </div>
    </form>`;
}

// ---------- admin: review ----------

function findPending(id) {
  return (state.ops?.pendingSightings || []).find((s) => s.id === id) ||
         (state.ops?.sightings || []).find((s) => s.id === id);
}

function reviewModal(sighting) {
  state.reviewTarget = sighting.id;
  state.pendingPinPick = false;
  clearReviewPin();
  const saved = state.reviewPinCoords?.id === sighting.id ? state.reviewPinCoords : null;
  const pinLat = saved?.lat ?? sighting.lat;
  const pinLng = saved?.lng ?? sighting.lng;
  const hasPin = pinLat != null && pinLng != null;
  return `
    <p class="eyebrow">TEAM REVIEW · ${esc(sighting.status.toUpperCase())}</p>
    <h2 id="modal-title">Review report</h2>
    <div class="review-detail">
      <p><b>Submitted:</b> ${esc(fmtTime(sighting.created_at))} · source: ${esc(sighting.source)}${sighting.reporter_tag ? ` · by ${esc(sighting.reporter_tag)}` : ''}${sighting.submit_ip ? ` · IP ${esc(sighting.submit_ip)}` : ''}${sighting.submitter_hash ? ` · fingerprint ${esc(sighting.submitter_hash.slice(0, 12))}` : ''}</p>
      <p><b>Observation:</b> ${esc(sighting.detail || '—')}</p>
      <p><b>When:</b> ${esc(sighting.when_text || '—')} · <b>Area:</b> ${esc(sighting.area_text || '—')}${sighting.direction ? ` · <b>Direction:</b> ${esc(sighting.direction)}` : ''}</p>
      <p><b>Confidence:</b> ${esc(sighting.confidence || '—')} · <b>Source:</b> ${esc(sighting.observed_via === 'self' ? 'direct observation' : sighting.observed_via === 'other' ? 'secondhand' : sighting.observed_via === 'item' ? 'found item' : '—')}</p>
      ${sighting.contact ? `<p><b>Contact (restricted):</b> ${esc(sighting.contact)}</p>` : ''}
      ${forensicHtml(sighting)}
      ${(sighting.media || []).length ? `<div class="evidence-grid">${sighting.media.map((m) => `<a href="/api/ops/media/${esc(m.id)}" target="_blank" rel="noopener"><img class="evidence-thumb" src="/api/ops/media/${esc(m.id)}" alt="${esc(m.filename || 'evidence photo')}" loading="lazy" /><small>${esc(m.filename || 'photo')} · ${esc(m.uploader_tag)}</small></a>`).join('')}</div>` : ''}
    </div>
    <form class="form-grid" id="review-form">
      <label>Public title<input name="publicTitle" required maxlength="120" value="${esc(sighting.public_title || '')}" placeholder="e.g. Possible sighting near Northwood trailhead" /></label>
      <label>Public note<textarea name="publicNote" maxlength="300" placeholder="Approved summary for the public feed.">${esc(sighting.public_note || '')}</textarea></label>
      <div class="review-edit-block">
        <p class="eyebrow">REPORT DETAILS — correct before publishing</p>
        <label>When it happened<input name="whenText" maxlength="80" value="${esc(sighting.when_text || '')}" placeholder="e.g. 4 days ago, morning" /></label>
        <label>Broad area<input name="areaText" maxlength="120" value="${esc(sighting.area_text || '')}" placeholder="e.g. North of the rail bridge" /></label>
        <label>Direction of travel<input name="direction" maxlength="80" value="${esc(sighting.direction || '')}" placeholder="e.g. heading east on foot" /></label>
        <label>Subject identity<select name="matchState">
          <option value="unknown" ${sighting.match_state !== 'match' && sighting.match_state !== 'other' ? 'selected' : ''}>Unclear — needs more info</option>
          <option value="match" ${sighting.match_state === 'match' ? 'selected' : ''}>Confirmed — the missing person</option>
          <option value="other" ${sighting.match_state === 'other' ? 'selected' : ''}>Different person — lookalike / someone else</option>
        </select><small>"Different person" keeps the report on the board but off the public feed.</small></label>
        <label>Approximate date &amp; time it happened<input type="datetime-local" name="occurredAt" value="${sighting.occurred_at ? new Date(sighting.occurred_at - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}" /><small>Drives timeline ordering — worth setting even when "when" is vague.</small></label>
      </div>
      <label>Zone label<input name="zone" maxlength="40" value="${esc(sighting.zone || '')}" placeholder="e.g. Zone B" /></label>
      <div class="pin-picker">
        <button type="button" class="button button-secondary" id="btn-pick-pin">${hasPin ? 'Move map pin' : 'Pick location on map'}</button>
        <button type="button" class="button button-secondary" id="btn-attach-evidence">Attach photo</button>
        <span id="pin-status">${hasPin ? `Pin set: ${fmtCoord(pinLat)}, ${fmtCoord(pinLng)}` : 'No public pin — sighting appears as text only'}</span>
      </div>
      <input type="file" id="review-file" accept="image/jpeg,image/png,image/webp" hidden />
      <label>Public radius (meters)<input name="radiusM" type="range" min="400" max="5000" step="100" value="${sighting.radius_m || 800}" /><output id="radius-out">${sighting.radius_m || 800} m</output></label>
      <input type="hidden" name="lat" id="review-lat" value="${pinLat ?? ''}" />
      <input type="hidden" name="lng" id="review-lng" value="${pinLng ?? ''}" />
      <label class="publish-block-check"><input type="checkbox" name="publishBlocked" ${sighting.publish_blocked ? 'checked' : ''} /> <b>Never publish publicly</b> — accusation, restricted info, or unsafe to share. Stays internal regardless of review status.</label>
      <div class="modal-actions review-actions-row">
        <button type="button" class="button button-secondary" data-action="close-modal">Cancel</button>
        <button type="button" class="button button-secondary" data-review="escalate">Escalate</button>
        <button type="button" class="button button-quiet" data-review="accidental">Accidental</button>
        <button type="button" class="button button-danger" data-review="reject">Reject</button>
        <button type="button" class="button button-primary" data-review="verify">Verify &amp; publish</button>
      </div>
      <p class="modal-fineprint">Verified sightings appear on the team map with quantized (~110 m) coordinates and a minimum 400 m radius. The original report stays restricted to the review team.</p>
    </form>`;
}

function setReviewPin(latlng) {
  if (!state.map || !state.reviewTarget) return;
  clearReviewPin();
  state.reviewPin = L.marker([latlng.lat, latlng.lng], {
    icon: L.divIcon({ className: 'review-pin', html: '<div class="review-pin-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] })
  }).addTo(state.map);
  state.pendingPinPick = false;
  state.reviewPinCoords = { id: state.reviewTarget, lat: latlng.lat, lng: latlng.lng };
  $('#map-mode-label').textContent = isAdmin() ? 'ADMIN MAP' : 'INVESTIGATOR MAP';
  const latInput = $('#review-lat');
  const lngInput = $('#review-lng');
  if (latInput) latInput.value = String(latlng.lat);
  if (lngInput) lngInput.value = String(latlng.lng);
  const status = $('#pin-status');
  if (status) status.textContent = `Pin set: ${fmtCoord(latlng.lat)}, ${fmtCoord(latlng.lng)}`;
  const btn = $('#btn-pick-pin');
  if (btn) btn.textContent = 'Move map pin';
}

async function submitReview(action) {
  const form = $('#review-form');
  if (!form || !state.reviewTarget) return;
  const fd = new FormData(form);
  const body = {
    action,
    publicTitle: fd.get('publicTitle'),
    publicNote: fd.get('publicNote'),
    zone: fd.get('zone'),
    lat: fd.get('lat') === '' ? null : Number(fd.get('lat')),
    lng: fd.get('lng') === '' ? null : Number(fd.get('lng')),
    radiusM: Number(fd.get('radiusM')),
    whenText: fd.get('whenText'),
    areaText: fd.get('areaText'),
    direction: fd.get('direction'),
    matchState: fd.get('matchState') || 'unknown',
    occurredAt: fd.get('occurredAt') ? new Date(fd.get('occurredAt')).getTime() : null,
    // only send when it changes something — unchecked on a never-blocked
    // report must not silently write publish_blocked=0
    publishBlocked: fd.get('publishBlocked') ? true : (boardSightingById(state.reviewTarget)?.publish_blocked ? false : undefined)
  };
  try {
    await api(`/api/ops/sightings/${state.reviewTarget}/review`, { method: 'POST', body });
    showToast(action === 'verify' ? 'Sighting verified and published (coarse)'
      : action === 'accidental' ? 'Marked accidental — kept in the record, no further review'
      : `Report ${action}d`);
    closeModal();
    refetchOps();
  } catch (err) {
    showToast(err.message || 'review failed');
  }
}

// ---------- admin: task / security modals ----------

function taskForm() {
  const zones = ['Zone A', 'Zone B', 'Zone C', 'Rally point', 'Other'];
  return `
    <p class="eyebrow">TASK BOARD</p>
    <h2 id="modal-title">New search task</h2>
    <form class="form-grid" id="task-form">
      <label>Task title<input name="title" required minlength="3" maxlength="120" placeholder="e.g. Sweep north treeline" /></label>
      <label>Zone<select name="zone">${zones.map((z) => `<option>${z}</option>`).join('')}</select></label>
      <label>Notes<textarea name="notes" maxlength="500" placeholder="Instructions, boundaries, check-in expectations…"></textarea></label>
      <div class="modal-actions">
        <button type="button" class="button button-secondary" data-action="close-modal">Cancel</button>
        <button class="button button-primary" type="submit">Create task</button>
      </div>
    </form>`;
}

function securityModal() {
  const sessions = (state.ops?.sessions || []).filter((s) => s.id !== state.ops?.me?.sessionKey);
  const sessionRows = sessions.map((s) => `
    <div class="session-row">
      <div><strong>${esc(s.tag)}</strong><small>${esc(s.tier)} · ${esc(s.ip || 'unknown ip')} · seen ${esc(fmtTime(s.lastSeen))} · expires ${esc(fmtTime(s.expiresAt))}</small></div>
      <button class="button button-small button-quiet" data-revoke="${esc(s.id)}">Revoke</button>
    </div>`).join('');
  return `
    <p class="eyebrow">ADMIN SECURITY</p>
    <h2 id="modal-title">Access control</h2>
    <div class="admin-section">
      <h3>Family passphrase</h3>
      <p class="panel-note">Set a passphrase the family will recognize — it's case-insensitive. Changing it signs out every family session immediately.</p>
      <div class="passphrase-set-row">
        <input id="family-pass-input" type="text" maxlength="256" placeholder="e.g. river-stone-42" autocomplete="off" />
        <button class="button button-small button-primary" data-action="set-family-pass">Set passphrase</button>
        <button class="button button-small button-secondary" data-rotate="family">Generate random</button>
      </div>
      <div id="new-pass-family"></div>
    </div>
    <div class="admin-section">
      <h3>Investigator accounts</h3>
      <p class="panel-note">Investigators sign in with individual accounts — requests, approvals, and enrollment codes are managed in the Team tab → <strong>Access &amp; accounts</strong> panel. The shared investigator passphrase has been retired.</p>
    </div>
    <div class="admin-section">
      <h3>Active sessions (${sessions.length + 1})</h3>
      <div class="session-list">
        <div class="session-row"><div><strong>${esc(state.user?.tag || 'admin')} (you)</strong><small>this session</small></div></div>
        ${sessionRows || '<p class="panel-note">No other active sessions.</p>'}
      </div>
    </div>
    <div class="admin-section">
      <h3>Account recovery</h3>
      <p class="panel-note">One-time codes that sign in as admin without a passkey — your break-glass if every passkey device is lost. Each code works once. Generate a fresh set, store them offline (printed or password manager), and never share them.</p>
      <div class="passphrase-set-row">
        <button class="button button-small button-secondary" data-action="gen-recovery-codes">Generate recovery codes</button>
        <button class="button button-small button-quiet" data-action="revoke-recovery-codes">Revoke all</button>
      </div>
      <div id="recovery-codes-out"></div>
      ${(() => {
        const codes = state.ops?.recoveryCodes || [];
        const unused = codes.filter((c) => !c.used_at).length;
        return codes.length ? `<p class="panel-note" style="margin-top:8px">${unused} unused · ${codes.length - unused} used${codes.length ? ` · latest generated ${esc(fmtTime(codes[0].created_at))}` : ''}</p>` : '<p class="panel-note" style="margin-top:8px">No recovery codes generated yet.</p>';
      })()}
    </div>
    <div class="admin-section">
      <h3>Case backup</h3>
      <p class="panel-note">Downloads a complete snapshot — database plus all uploaded evidence — as a single archive. Use it to hand the full record to investigators or authorities at a moment's notice. Nightly encrypted backups also run on the server automatically.</p>
      <button class="button button-secondary" data-action="download-backup">Download backup now</button>
    </div>
    <div class="admin-section">
      <h3>Emergency</h3>
      <p class="panel-note">If a device or credential may be compromised, sign out everyone at once. Passkeys and passphrases still work — only active sessions are revoked.</p>
      <button class="button button-secondary" data-action="revoke-all-sessions">Sign out all sessions</button>
    </div>
    <div class="modal-actions"><button class="button button-primary" data-action="close-modal">Done</button></div>`;
}

const AUDIT_LABELS = {
  'auth.unlock': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.unlock.fail': 'Failed passphrase sign-in',
  'auth.unlock.admin-passkey-required': 'Admin sign-in blocked — passkey required',
  'auth.account-login': 'Investigator signed in',
  'auth.account-login.fail': 'Failed investigator sign-in',
  'auth.passkey-login': 'Signed in with passkey',
  'auth.passkey-login.fail': 'Failed passkey sign-in',
  'auth.passkey.register': 'Passkey added',
  'auth.passkey.register.fail': 'Passkey registration failed',
  'auth.passkey.delete': 'Passkey removed',
  'admin.passkey-account': 'Admin passkey enabled',
  'investigator.enroll': 'Investigator enrolled',
  'investigator.enroll.fail': 'Enrollment failed',
  'investigator.request': 'Access requested',
  'investigator.enrollment-code': 'Enrollment code generated',
  'investigator.approve': 'Access approved',
  'investigator.reject': 'Access rejected',
  'investigator.disable': 'Account disabled',
  'investigator.enable': 'Account re-enabled',
  'investigator.passphrase-reset': 'Passphrase reset',
  'account.passphrase-change': 'Passphrase changed',
  'account.passphrase-change.fail': 'Passphrase change failed',
  'task.delete': 'Task deleted',
  'session.revoke-all': 'All sessions revoked',
  'checkin.upsert': 'Location check-in',
  'checkin.stop': 'Location check-out',
  'message.post': 'Message posted',
  'task.create': 'Task created',
  'task.claim': 'Task claimed',
  'task.unclaim': 'Task released',
  'task.done': 'Task completed',
  'task.reopen': 'Task reopened',
  'task.help': 'Joined task as helper',
  'task.leave': 'Left task',
  'media.upload': 'File uploaded',
  'casephoto.upload': 'Photo added to library',
  'casephoto.assign': 'Photo assigned to slot',
  'casephoto.delete': 'Library photo deleted',
  'casephoto.audience': 'Photo visibility changed',
  'recovery.codes': 'Recovery codes managed',
  'auth.recovery': 'Signed in with recovery code',
  'auth.recovery.fail': 'Failed recovery-code sign-in',
  'sighting.submit': 'Sighting reported',
  'sighting.create': 'Sighting added',
  'sighting.verify': 'Sighting verified',
  'sighting.reject': 'Sighting rejected',
  'sighting.escalate': 'Sighting escalated',
  'sighting.pending': 'Sighting returned to pending',
  'sighting.accidental': 'Sighting marked accidental',
  'admin.backup': 'Backup downloaded',
  'session.revoke': 'Session revoked',
  'settings.map_center': 'Map center saved',
};

function auditLabel(action) {
  if (AUDIT_LABELS[action]) return AUDIT_LABELS[action];
  if (action.startsWith('auth.rotate-')) return 'Passphrase rotated';
  if (action.startsWith('sighting.')) return `Sighting ${action.split('.')[1]}`;
  if (action.startsWith('task.')) return `Task ${action.split('.')[1]}`;
  return action.replace(/[._-]+/g, ' ');
}

async function loadAudit() {
  try {
    const data = await api('/api/ops/audit');
    const win = $('#audit-window');
    if (!win) return;
    win.innerHTML = '';
    for (const e of (data.events || []).slice(0, 60)) {
      const el = document.createElement('div');
      el.className = 'audit-row';
      let meta = {};
      try { meta = JSON.parse(e.meta || '{}'); } catch { /* ignore */ }
      const parts = [];
      if (meta.reason) parts.push(meta.reason);
      if (meta.attempted) parts.push(`tried: ${meta.attempted}`);
      if (meta.account) parts.push(meta.account);
      if (!parts.length && String(e.action || '').endsWith('.fail') && e.ip) parts.push(e.ip);
      const actor = e.actor_tag
        ? `${e.actor_tag}${e.actor_tier ? '/' + e.actor_tier : ''}`
        : 'anonymous';
      el.innerHTML = `<time>${esc(fmtTime(e.ts))}</time><span class="audit-actor">${esc(actor)}</span><span>${esc(auditLabel(e.action))}${parts.length ? ' — ' + esc(parts.join(' · ')) : ''}</span>`;
      win.appendChild(el);
    }
    if (!win.children.length) win.innerHTML = '<p class="panel-note">No case log entries yet.</p>';
  } catch (err) {
    showToast(err.message);
  }
}

function auditModal() {
  return `
    <p class="eyebrow">ADMIN</p>
    <h2 id="modal-title">Case log</h2>
    <p class="panel-note">Recent security-relevant actions. Newest first.</p>
    <div id="audit-window" class="audit-window"><p class="panel-note">Loading…</p></div>
    <div class="modal-actions"><button class="button button-primary" data-action="close-modal">Close</button></div>`;
}

function shareModal() {
  const c = state.public?.case || {};
  const photo = c.photos?.share || 'person.svg';
  const person = c.personName || 'the missing person';
  return `
    <p class="eyebrow">SHARE</p>
    <h2 id="modal-title">Share this page</h2>
    <p class="modal-intro">Anyone who scans this code reaches the report page — team access still requires a passphrase.</p>
    <img src="/${esc(photo)}" alt="Photo of ${esc(person)}" class="share-photo enlargeable" data-action="enlarge-photo" title="Tap to enlarge" />
    <div class="qr-wrap" id="qr-wrap"><p class="panel-note">Generating…</p></div>
    <p class="qr-url" id="qr-url"></p>
    <div class="modal-actions">
      <button class="button button-secondary" data-action="copy-link">Copy link</button>
      <button class="button button-primary" data-action="close-modal">Done</button>
    </div>`;
}

function renderQr() {
  const wrap = $('#qr-wrap');
  const urlEl = $('#qr-url');
  if (!wrap) return;
  const url = location.origin + '/';
  if (urlEl) urlEl.textContent = url;
  try {
    if (typeof qrcode !== 'function') throw new Error('qr lib missing');
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    wrap.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true, alt: `QR code linking to ${url}` });
    const svg = wrap.querySelector('svg');
    if (svg) svg.setAttribute('class', 'qr-svg');
  } catch {
    wrap.innerHTML = '<p class="panel-note">QR unavailable — share the link below instead.</p>';
  }
}

function safetyContent() {
  return `
    <p class="eyebrow">SAFETY &amp; PRIVACY POLICY</p>
    <h2 id="modal-title">Search safely — for everyone involved.</h2>
    <p class="modal-intro">This space exists for one reason: to help bring the missing person home. It is run by the people searching — investigators and family — and every rule below exists to protect the person we're looking for, the people searching, and the information itself. To protect everyone's privacy, no names appear in this policy or anywhere public on this site.</p>

    <h3 class="policy-h">If someone is in danger</h3>
    <ul class="rule-list">
      <li><b>!</b><span><strong>This is not an emergency service.</strong><br />For anything that can wait — including urgent sightings — report here or in team chat and investigators are notified immediately. Call 911 only if someone is in immediate danger.</span></li>
      <li><b>!</b><span><strong>Medical emergencies are 911, not this app.</strong><br />Never use chat or reports to coordinate emergency medical help.</span></li>
    </ul>

    <h3 class="policy-h">Reporting sightings</h3>
    <ul class="rule-list">
      <li><b>1</b><span><strong>Report what you saw — not what you think it means.</strong><br />Stick to facts: what, when, where broadly, and how sure you are. The team verifies before anything is acted on.</span></li>
      <li><b>2</b><span><strong>Never approach, follow, or confront anyone.</strong><br />Do not try to detain, question, or track a person yourself. Report it to the team immediately — investigators are notified first and decide next steps.</span></li>
      <li><b>3</b><span><strong>Never post identities or personal details.</strong><br />No names, addresses, plate numbers tied to private individuals, or photos of bystanders — in reports, chat, or anywhere public.</span></li>
      <li><b>4</b><span><strong>False reports hurt everyone.</strong><br />Deliberately false or careless information wastes search effort and may have legal consequences.</span></li>
    </ul>

    <h3 class="policy-h">For the search team</h3>
    <ul class="rule-list">
      <li><b>5</b><span><strong>Protect each other.</strong><br />Check in before heading out and check out when you leave. Tell the team if conditions change — weather, injury, fatigue, anything.</span></li>
      <li><b>6</b><span><strong>Location sharing is consent, not surveillance.</strong><br />Sharing your position is voluntary, expires automatically, and stops the moment you stop it or sign out. Use it so the team knows you're safe — not to watch each other.</span></li>
      <li><b>7</b><span><strong>Keep credentials private.</strong><br />Family uses a shared passphrase; investigators each have a personal account. Never post or share passphrases, enrollment codes, or account names outside the team. If a credential leaks, tell the admin immediately — family passphrases rotate in seconds, investigator accounts can be disabled instantly.</span></li>
      <li><b>8</b><span><strong>Choose a tag, not your name.</strong><br />Your tag identifies you to the team — pick anything you're comfortable with. You don't have to use your real name anywhere.</span></li>
      <li><b>9</b><span><strong>Lock up when you're done.</strong><br />Sign out when you leave the dashboard, especially on shared or public devices.</span></li>
    </ul>

    <h3 class="policy-h">Privacy — who sees what</h3>
    <ul class="rule-list">
      <li><b>10</b><span><strong>The public sees nothing operational.</strong><br />The public form collects reports only. No map, no sightings, no team data reaches public visitors.</span></li>
      <li><b>11</b><span><strong>Family sees verified information.</strong><br />Verified sightings, team chats, and the task board — but not live responder positions or unverified reports.</span></li>
      <li><b>12</b><span><strong>Investigators see the full picture.</strong><br />Review queue, reporter contact details, evidence photos, and live responder locations — needed to coordinate the search.</span></li>
      <li><b>13</b><span><strong>Exact locations stay inside the team.</strong><br />Responder positions are never shown to the public, and family accounts never receive them. Public map pins are deliberately approximate.</span></li>
    </ul>

    <h3 class="policy-h">Your data</h3>
    <ul class="rule-list">
      <li><b>14</b><span><strong>Everything is recorded on purpose.</strong><br />Reports, messages, check-ins, and actions are logged with your tag and timestamp — not to surveil you, but so the team can account for what happened during the search.</span></li>
      <li><b>15</b><span><strong>Location history is short-lived.</strong><br />Trail points are deleted after 12 hours; ended check-ins are purged after 7 days. Reports, messages, and the case log are kept as the case record.</span></li>
      <li><b>16</b><span><strong>Access is enforced on the server.</strong><br />What you can see is decided by your access tier — hiding buttons is not the protection, the server itself refuses unauthorized requests.</span></li>
      <li><b>17</b><span><strong>Canadian privacy law applies.</strong><br />This service is operated in Canada and follows the Personal Information Protection and Electronic Documents Act (PIPEDA). Questions about your information can be raised with the search coordinator.</span></li>
      <li><b>18</b><span><strong>We don't sell or share your data.</strong><br />Information collected here is used only to coordinate this search. It is never sold, rented, or shared with advertisers, data brokers, or unrelated third parties.</span></li>
    </ul>

    <h3 class="policy-h">Chat channels</h3>
    <ul class="rule-list">
      <li><b>#</b><span><strong>Main chat</strong> — everyone signed in sees this tab: sightings talk and coordination. Family, friends, and the search team all share it.</span></li>
      <li><b>#</b><span><strong>Investigators</strong> — investigators and admin only. The family never sees this tab — case-sensitive discussion stays here.</span></li>
      <li><b>!</b><span><strong>Announcements</strong> — the notices panel above the chat: everyone reads it, only admin posts.</span></li>
      <li><b>+</b><span><strong>Photos in chat</strong> — attaching images is investigators-only. The public never sees chat at all.</span></li>
    </ul>

    <h3 class="policy-h">Quick tips</h3>
    <ul class="rule-list">
      <li><b>i</b><span><strong>The 🔔 bell</strong> (top right, once signed in) turns on browser alerts — tap it once to allow, then new access requests and activity reach you even when you're not watching the tab.</span></li>
      ${isInvestigator() ? `<li><b>i</b><span><strong>Photos &amp; images</strong> (Photos page) — upload once, then Set as site photo. One photo fills the report card, banner, and share preview. Team-only photos never reach the public.</span></li>
      <li><b>i</b><span><strong>Access requests</strong> land in Team → Access &amp; accounts → Pending requests — approve or reject there; the new person can sign in immediately with the passphrase they chose.</span></li>` : ''}
      ${isAdmin() ? `<li><b>i</b><span><strong>Break-glass</strong> — Security panel → recovery codes give one-time admin sign-in if every passkey device is lost.</span></li>` : ''}
      ${!isInvestigator() ? `<li><b>i</b><span><strong>Main chat is shared</strong> — everything you post there is visible to the search team. Keep it factual; never post exact locations or private details.</span></li>` : ''}
    </ul>

    <div class="modal-actions"><button class="button button-primary" data-action="close-modal">I understand</button></div>`;
}

function reportingContent() {
  return `
    <p class="eyebrow">REPORTING CHECKLIST</p>
    <h2 id="modal-title">Make every report count.</h2>
    <p class="modal-intro">The team reviews every report before it's used. A clear, honest report helps them compare information quickly — a vague or exaggerated one slows everyone down.</p>
    <ul class="rule-list">
      <li><b>✓</b><span><strong>What you saw, not what you think it means.</strong> Describe the observation itself — clothing, direction, vehicle — and let the team draw conclusions.</span></li>
      <li><b>✓</b><span><strong>When and where, broadly.</strong> "Around 9 this morning, near the north trail" beats an exact address you shouldn't share anyway.</span></li>
      <li><b>✓</b><span><strong>Be honest about confidence.</strong> "I think it was the missing person" and "I'm certain" are very different — say which.</span></li>
      <li><b>✓</b><span><strong>Saw it secondhand?</strong> Say so. Hearsay gets weighed differently than something you saw yourself.</span></li>
      <li><b>✓</b><span><strong>Keep it clean.</strong> No names, addresses, or identifying details about private individuals — in the report or anywhere else.</span></li>
      <li><b>✓</b><span><strong>Never go looking yourself.</strong> Don't approach, follow, or post about anyone you think might be involved. Report it and let the team handle it.</span></li>
      <li><b>✓</b><span><strong>Tell the team first.</strong> Investigators are notified the moment a report is filed — they decide the response. Call 911 only if someone is in immediate danger.</span></li>
    </ul>
    <div class="modal-actions"><button class="button button-primary" data-action="close-modal">Done</button></div>`;
}

// ---------- events ----------

document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action],[data-task],[data-review],[data-revoke],[data-view-jump]');
  if (!el) return;
  const action = el.dataset.action || el.dataset.task || el.dataset.review;

  if (el.dataset.viewJump) { openView(el.dataset.viewJump); return; }
  if (el.dataset.task) { taskAction(el.dataset.task, el.dataset.id); return; }
  if (el.dataset.review) { submitReview(el.dataset.review); return; }
  if (el.dataset.revoke) { revokeSession(el.dataset.revoke); return; }

  switch (action) {
    case 'open-safety': openModal(safetyContent()); break;
    case 'open-reporting': openModal(reportingContent()); break;
    case 'close-modal': closeModal(); break;
    case 'signin': case 'unlock': openModal(unlockModal()); break;
    case 'signout': doLogout(); break;
    case 'report-sighting':
      openModal(sightingForm());
      initReportPinMap('sighting-pin-map', 'sighting-pin-lat', 'sighting-pin-lng', 'sighting-pin-status');
      break;
    case 'checkin':
      if (state.ops?.myCheckin) {
        if (confirm('Stop sharing your location with the team?')) stopCheckin();
      } else if (!isTeam()) {
        openModal(unlockModal()); showToast('Sign in first');
      } else {
        openModal(checkinModal());
      }
      break;
    case 'open-comms': openView('comms'); break;
    case 'chan-investigators': {
      const ch = 'investigators';
      if (canChannel(ch)) {
        state.activeChannel = ch;
        openView('comms');
        renderChanTabs();
        updateCommsGate();
      }
      break;
    }
    case 'contact-admin': {
      // investigators get the private line; everyone else lands in main chat
      state.activeChannel = canChannel('investigators') ? 'investigators' : 'ops';
      openView('comms');
      renderChanTabs();
      updateCommsGate();
      break;
    }
    case 'open-review-queue': openView('sightings'); break;
    case 'set-family-pass': setFamilyPassphrase(); break;
    case 'acct-reset-pass': acctResetPass(el.dataset.id, el.dataset.name); break;
    case 'reset-pass-set': {
      const custom = ($('#reset-pass-input')?.value || '').trim();
      if (!custom) { showToast('Enter a passphrase, or use Generate random'); break; }
      doResetAccountPass(el.dataset.id, custom);
      break;
    }
    case 'reset-pass-gen': doResetAccountPass(el.dataset.id, null); break;
    case 'change-pass': changeOwnPassphrase(); break;
    case 'save-case-details': saveCaseDetails(); break;
    case 'revoke-all-sessions': revokeAllSessions(); break;
    case 'gen-recovery-codes': genRecoveryCodes(); break;
    case 'revoke-recovery-codes': revokeRecoveryCodes(); break;
    case 'download-backup': window.open('/api/admin/backup', '_blank'); break;
    case 'new-task': if (isInvestigator()) openModal(taskForm()); break;
    case 'announce-focus': openView('comms'); setTimeout(() => $('#announce-input')?.focus(), 80); break;
    case 'open-all-updates': openView('sightings'); break;
    case 'view-sighting': openView('sightings'); break;
    case 'open-review': {
      const s = findPending(el.dataset.id);
      if (s) openModal(reviewModal(s));
      else showToast('Report no longer in queue');
      break;
    }
    case 'board-detail': {
      const s = boardSightingById(el.dataset.sid);
      if (s) { state.boardModalSid = s.id; openModal(boardCardModal(s)); }
      break;
    }
    case 'board-save': boardSaveCard(el.dataset.sid || state.boardModalSid); break;
    case 'board-unplace': {
      const sid = el.dataset.sid || state.boardModalSid;
      if (!sid) break;
      api('/api/ops/board/item', { method: 'POST', body: { sightingId: sid, remove: true } })
        .then(() => { showToast('Moved to unplaced pool'); closeModal(); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'board-hide': {
      const sid = el.dataset.sid || state.boardModalSid;
      if (!sid) break;
      api('/api/ops/board/item', { method: 'POST', body: { sightingId: sid, hide: true } })
        .then(() => { showToast('Hidden from board'); closeModal(); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'board-unhide': {
      const sid = el.dataset.sid || state.boardModalSid;
      if (!sid) break;
      api('/api/ops/board/item', { method: 'POST', body: { sightingId: sid, unhide: true } })
        .then(() => { showToast('Restored to board'); closeModal(); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'sighting-followup': {
      const sid = el.dataset.sid || state.boardModalSid;
      if (!sid) break;
      api('/api/ops/sightings/followup', { method: 'POST', body: { id: sid, on: el.dataset.on === '1' } })
        .then(() => { showToast(el.dataset.on === '1' ? 'Flagged for follow-up' : 'Follow-up cleared'); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'invest-map-fit': {
      if (state.investMap && state._investBounds?.length) {
        state.investMap.fitBounds(state._investBounds, { padding: [50, 50], maxZoom: 14 });
      }
      break;
    }
    case 'invest-group': {
      const g = el.dataset.g;
      const groups = investGroups();
      if (groups.has(g)) groups.delete(g); else groups.add(g);
      investPrefs().groups = INVEST_GROUPS.map(([k]) => k).filter((k) => groups.has(k));
      saveInvestPrefs();
      renderInvestMap();
      break;
    }
    case 'invest-base': {
      const p = investPrefs();
      p.base = el.dataset.base === 'sat' ? 'sat' : 'street';
      saveInvestPrefs();
      if (state.investMap && state.investStreets && state.investSat) {
        if (p.base === 'sat') { state.investSat.addTo(state.investMap); state.investStreets.remove(); }
        else { state.investStreets.addTo(state.investMap); state.investSat.remove(); }
      }
      document.querySelectorAll('[data-action="invest-base"]').forEach((b) => b.classList.toggle('active', b.dataset.base === p.base));
      break;
    }
    case 'invest-measure': {
      if (!state.investTool) state.investTool = {};
      state.investTool.measure = !state.investTool.measure;
      const on = !!state.investTool.measure;
      el.classList.toggle('active', on);
      const clr = $('#invest-clear-measure');
      if (clr) clr.hidden = !on && !(state.investMeasure || []).length;
      const st = $('#invest-map-status');
      if (st && on) st.textContent = 'Measure mode — click points on the map';
      else if (st && !on) renderInvestMap();
      break;
    }
    case 'invest-clear-measure': investClearMeasure(); break;
    case 'invest-draw-zone': {
      if (!state.investTool) state.investTool = {};
      state.investTool.drawZone = !state.investTool.drawZone;
      el.classList.toggle('active', !!state.investTool.drawZone);
      const st = $('#invest-map-status');
      if (st) st.textContent = state.investTool.drawZone ? 'Draw zone — click the map to place the center' : '';
      break;
    }
    case 'zone-delete': {
      api('/api/ops/board/zone', { method: 'POST', body: { action: 'delete', id: el.dataset.id } })
        .then(() => { showToast('Zone removed'); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }

    case 'sighting-sort': {
      state.sightingsSort = state.sightingsSort === 'desc' ? 'asc' : 'desc';
      renderSightings();
      break;
    }
    case 'flow-day-toggle': {
      state.flowCollapsed = state.flowCollapsed || {};
      const d = el.dataset.day;
      if (state.flowCollapsed[d]) delete state.flowCollapsed[d]; else state.flowCollapsed[d] = true;
      renderSightings();
      break;
    }
    case 'lane-feed': {
      state.sightingsLane = el.dataset.id || '';
      state.sightingsFilter = '';
      openView('sightings');
      renderSightings();
      break;
    }
    case 'sighting-lane-clear': {
      state.sightingsLane = '';
      renderSightings();
      break;
    }
    case 'sighting-filter': {
      state.sightingsFilter = el.dataset.f || '';
      renderSightings();
      break;
    }
    case 'board-nudge': boardNudge(el.dataset.sid || state.boardModalSid, Number(el.dataset.dir) || 1); break;
    case 'sighting-publish-block': {
      const blocked = el.dataset.blocked === '1';
      api('/api/ops/sightings/publish-block', { method: 'POST', body: { id: el.dataset.sid, blocked } })
        .then(() => {
          showToast(blocked ? 'Blocked — will never reach the public feed' : 'Publishing allowed again');
          const s2 = boardSightingById(el.dataset.sid);
          if (s2 && state.boardModalSid === s2.id) openModal(boardCardModal(s2));
          refetchOps();
        })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'sighting-match': {
      const sid = el.dataset.sid || state.boardModalSid;
      const match = el.dataset.match;
      if (!sid || !match) break;
      api('/api/ops/sightings/match', { method: 'POST', body: { id: sid, match } })
        .then(() => { showToast(`Marked: ${MATCH_LABEL[match] || match}`); closeModal(); refetchOps(); })
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'board-filter': {
      state.boardFilter = el.dataset.f || '';
      renderBoard();
      break;
    }
    case 'enroll-code-delete': {
      if (!confirm('Delete this enrollment code?')) break;
      api('/api/admin/enrollment-codes', { method: 'POST', body: { action: 'delete', id: el.dataset.id } })
        .then(() => refetchOps())
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'board-review': {
      const sid = el.dataset.sid || state.boardModalSid;
      closeModal();
      const s = findPending(sid);
      if (s) { state.boardModalSid = null; openModal(reviewModal(s)); }
      break;
    }
    case 'lane-delete': {
      if (!confirm('Delete this lane? Reports in it move back to the unplaced pool.')) break;
      api('/api/ops/board/lanes', { method: 'POST', body: { action: 'delete', id: el.dataset.id } })
        .then(() => refetchOps())
        .catch((e) => showToast(e.message || 'failed'));
      break;
    }
    case 'open-security': openModal(securityModal()); break;
    case 'open-settings': openModal(settingsModal()); break;
    case 'del-passkey': deletePasskey(el.dataset.id); break;
    case 'open-audit': openModal(auditModal()); loadAudit(); break;
    case 'export-casefile': window.location.href = '/api/admin/casefile'; break;
    case 'print-casefile': window.open('/api/admin/casefile/print', '_blank'); break;
    case 'enable-notify': enableNotifications(); break;
    case 'share': openModal(shareModal()); renderQr(); break;
    case 'enlarge-photo': $('#photo-lightbox').classList.remove('hidden'); break;
    case 'close-lightbox': $('#photo-lightbox').classList.add('hidden'); break;
    case 'auth-mode': setAuthMode(el.dataset.mode || 'main'); break;
    case 'del-case-photo': deleteCasePhoto(el.dataset.id); break;
    case 'photo-view': {
      const p = (state.ops?.casePhotos || []).find((x) => x.id === el.dataset.id);
      if (p) openModal(photoDetailModal(p));
      break;
    }
    case 'photo-pick': openModal(photoPickerModal()); break;
    case 'photo-assign': assignCasePhoto(el.dataset.id, el.dataset.slot); break;
    case 'photo-unassign': unassignCasePhoto(el.dataset.id); break;
    case 'photo-import': importSlotDefault(el.dataset.slot); break;
    case 'photo-assign-default': assignCasePhoto('default', el.dataset.slot); break;
    case 'photo-audience': setPhotoAudience(el.dataset.id, el.dataset.audience); break;
    case 'acct-decision': doAccountDecision(el.dataset.id, el.dataset.decision); break;
    case 'gen-enroll-code': genEnrollCode(); break;
    case 'passkey-login': passkeyLogin(); break;
    case 'reg-passkey': registerPasskey(); break;
    case 'setup-admin-passkey': setupAdminPasskey(); break;
    case 'copy-link':
      navigator.clipboard?.writeText(location.origin + '/')
        .then(() => showToast('Link copied'))
        .catch(() => showToast('Copy failed — long-press the link'));
      break;
    case 'refresh': refetchOps(); showToast('Refreshed'); break;
    case 'center-map': {
      const c = state.ops?.myCheckin;
      if (c && state.map) state.map.setView([c.lat, c.lng], 14);
      else if (state.public?.sightings?.[0]?.lat != null && state.map) {
        state.map.setView([state.public.sightings[0].lat, state.public.sightings[0].lng], 13);
      } else showToast('No location to center on yet');
      break;
    }
  }
});

async function taskAction(action, id) {
  if (action === 'delete' && !confirm('Delete this task permanently? This cannot be undone.')) return;
  try {
    await api(`/api/ops/tasks/${id}`, { method: 'POST', body: { action } });
    refetchOps();
  } catch (err) {
    showToast(err.message || 'task update failed');
  }
}

async function revokeSession(id) {
  try {
    await api(`/api/admin/sessions/${id}/revoke`, { method: 'POST', body: {} });
    showToast('Session revoked');
    refetchOps();
    openModal(securityModal());
  } catch (err) {
    showToast(err.message || 'revoke failed');
  }
}

// pick-pin button inside review modal
document.addEventListener('click', (event) => {
  if (event.target.id === 'btn-pick-pin') {
    state.pendingPinPick = true;
    $('#map-mode-label').textContent = 'CLICK MAP TO PLACE PIN';
    showToast('Click the map where the sighting should appear publicly');
    $('#modal-backdrop').hidden = true;
    document.body.style.overflow = '';
  }
  if (event.target.dataset?.rotate) {
    rotatePassphrase(event.target.dataset.rotate);
  }
});

async function setFamilyPassphrase() {
  const input = $('#family-pass-input');
  const passphrase = (input?.value || '').trim();
  if (passphrase.length < 8) { showToast('Passphrase must be at least 8 characters'); return; }
  if (!confirm('Set this as the family passphrase? Everyone on the family tier will be signed out immediately.')) return;
  try {
    const data = await api('/api/admin/passphrase/family', { method: 'POST', body: { passphrase } });
    if (input) input.value = '';
    const out = $('#new-pass-family');
    if (out) {
      out.innerHTML = `<div class="new-pass-box"><p><b>Family passphrase updated.</b></p><p class="panel-note">${data.revokedSessions} session(s) revoked. The old passphrase no longer works.</p></div>`;
    }
    showToast('Family passphrase updated');
    refetchOps();
  } catch (err) {
    showToast(err.message || 'update failed');
  }
}

async function rotatePassphrase(kind) {
  const label = kind === 'family' ? 'family' : 'investigator';
  if (!confirm(`Generate a new random ${label} passphrase? Everyone on that tier will be signed out and must re-unlock with the new passphrase.`)) return;
  try {
    const data = await api(`/api/admin/passphrase/${kind}`, { method: 'POST', body: {} });
    const out = $(`#new-pass-${kind}`);
    if (out) {
      out.innerHTML = `
        <div class="new-pass-box">
          <p><b>New ${label} passphrase — shown once, share privately:</b></p>
          <code>${esc(data.passphrase)}</code>
          <p class="panel-note">${data.revokedSessions} session(s) revoked. Old passphrase no longer works.</p>
        </div>`;
    }
    showToast(`${label[0].toUpperCase() + label.slice(1)} passphrase rotated`);
    refetchOps();
  } catch (err) {
    showToast(err.message || 'rotation failed');
  }
}

// radius slider live output
document.addEventListener('input', (event) => {
  if (event.target.name === 'radiusM') {
    const out = $('#radius-out');
    if (out) out.textContent = `${event.target.value} m`;
  }
});

$('#btn-report-another')?.addEventListener('click', () => {
  $('#report-done').classList.add('hidden');
  $('#civilian-report-form').classList.remove('hidden');
});

$('#btn-new-task')?.addEventListener('click', () => {
  if (isInvestigator()) openModal(taskForm());
});

// chat channel tab switching
document.addEventListener('click', (event) => {
  const tab = event.target.closest('.chan-tab');
  if (!tab || tab.hidden) return;
  state.activeChannel = tab.dataset.channel;
  renderChanTabs();
  updateCommsGate();
});

function injectMapTools() {
  const toolbar = $('.map-toolbar');
  if (!toolbar || $('#btn-set-center')) return;
  if (!isAdmin()) return;
  const btn = document.createElement('button');
  btn.className = 'button button-small button-quiet';
  btn.id = 'btn-set-center';
  btn.textContent = 'Set search center';
  btn.title = 'Click the map to move the default search area for everyone';
  btn.addEventListener('click', () => {
    state.centerPickMode = !state.centerPickMode;
    $('#map-mode-label').textContent = state.centerPickMode ? 'CLICK MAP TO SET CENTER' : 'ADMIN MAP';
    showToast(state.centerPickMode ? 'Click the map where the search is focused' : 'Center-pick cancelled');
  });
  toolbar.appendChild(btn);
}

// ---------- forms ----------

document.addEventListener('submit', async (event) => {
  const form = event.target;
  event.preventDefault();

  if (form.id === 'unlock-form') return doUnlock(form);
  if (form.id === 'account-login-form') return doAccountLogin(form);
  if (form.id === 'investigator-request-form') return doInvestigatorRequest(form);
  if (form.id === 'enroll-form') return doEnroll(form);
  if (form.id === 'recovery-form') return doRecovery(form);

  if (form.id === 'civilian-report-form') {
    const fd = new FormData(form);
    try {
      await api('/api/sightings', {
        method: 'POST',
        body: {
          detail: fd.get('detail'), whenText: fd.get('whenText'),
          areaText: fd.get('areaText'), direction: fd.get('direction'),
          confidence: fd.get('confidence'), observedVia: fd.get('observedVia'),
          contact: fd.get('contact'), website: fd.get('website'),
          lat: fd.get('lat') || null, lng: fd.get('lng') || null
        }
      });
      $('#civilian-report-form').classList.add('hidden');
      $('#report-done').classList.remove('hidden');
      form.reset();
    } catch (err) {
      showToast(err.message || 'submission failed — please try again');
    }
    return;
  }

  if (form.id === 'sighting-form') {
    const fd = new FormData(form);
    try {
      await api('/api/sightings', {
        method: 'POST',
        body: {
          detail: fd.get('detail'), whenText: fd.get('whenText'),
          areaText: fd.get('areaText'), direction: fd.get('direction'),
          confidence: fd.get('confidence'), observedVia: fd.get('observedVia'),
          contact: fd.get('contact'), website: fd.get('website'),
          lat: fd.get('lat') || null, lng: fd.get('lng') || null
        }
      });
      closeModal();
      showToast('Report submitted — awaiting review');
      refetchOps();
    } catch (err) {
      showToast(err.message || 'submission failed');
    }
    return;
  }

  if (form.id === 'checkin-form') { startCheckin(form); return; }

  if (form.id === 'chat-form') {
    const input = $('#chat-input');
    const value = input.value.trim();
    if (!value && !state.pendingMedia.length) return;
    try {
      const mediaIds = state.pendingMedia.map((m) => m.id);
      await api('/api/ops/messages', {
        method: 'POST',
        body: { channel: state.activeChannel, body: value || '', mediaIds: mediaIds.length ? mediaIds : undefined }
      });
      input.value = '';
      state.pendingMedia = [];
      renderPendingMedia();
    } catch (err) {
      showToast(err.message || 'message failed');
    }
    return;
  }

  if (form.id === 'announce-form') {
    const input = $('#announce-input');
    const value = input.value.trim();
    if (!value) return;
    try {
      await api('/api/ops/messages', { method: 'POST', body: { channel: 'announce', body: value } });
      input.value = '';
      showToast('Announcement posted publicly');
    } catch (err) {
      showToast(err.message || 'post failed');
    }
    return;
  }

  if (form.id === 'task-form') {
    const fd = new FormData(form);
    try {
      await api('/api/ops/tasks', {
        method: 'POST',
        body: { title: fd.get('title'), zone: fd.get('zone'), notes: fd.get('notes') }
      });
      closeModal();
      refetchOps();
    } catch (err) {
      showToast(err.message || 'task creation failed');
    }
    return;
  }
});

$('#modal-backdrop').addEventListener('click', (event) => {
  if (event.target.id === 'modal-backdrop') closeModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('#photo-lightbox').hidden) $('#photo-lightbox').classList.add('hidden');
  if (!$('#modal-backdrop').hidden) closeModal();
});

// ---------- boot ----------

async function boot() {
  try {
    const me = await api('/api/auth/me');
    if (me.tier && me.tier !== 'civilian') state.user = { tier: me.tier, tag: me.tag };
  } catch { state.user = null; }
  renderAuthChip();

  if (isTeam()) {
    // ops application view
    $('#civilian-view').hidden = true;
    $('#ops-view').hidden = false;
    renderNavTabs();
    showView(location.hash.replace(/^#\/?/, '') || 'overview');
    initMap();
    connectEvents();
    refetchOps();
  } else {
    // civilian report-intake view — no map, no live data, no SSE
    $('#civilian-view').hidden = false;
    $('#ops-view').hidden = true;
    // optional pin picker on the public report form
    initReportPinMap('civilian-pin-map', 'civilian-pin-lat', 'civilian-pin-lng', 'civilian-pin-status');
  }

  const ensureAdminButtons = () => {
    if (!isAdmin()) return;
    const authArea = $('#topbar-auth');
    if (!$('#btn-security')) {
      const b = document.createElement('button');
      b.className = 'button button-secondary button-small';
      b.id = 'btn-security';
      b.textContent = 'Security';
      b.setAttribute('data-action', 'open-security');
      authArea.insertBefore(b, $('#user-chip'));
    }
    if (!$('#btn-audit')) {
      const b = document.createElement('button');
      b.className = 'button button-secondary button-small';
      b.id = 'btn-audit';
      b.textContent = 'Case log';
      b.setAttribute('data-action', 'open-audit');
      authArea.insertBefore(b, $('#user-chip'));
    }
  };
  ensureAdminButtons();
  const _applyOps = applyOps;
  applyOps = function (ops) {
    _applyOps(ops);
    ensureAdminButtons();
  };
  setTimeout(() => { if (isTeam()) refetchOps(); }, 300);
}

boot();
