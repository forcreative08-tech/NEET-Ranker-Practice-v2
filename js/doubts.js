/**
 * ============================================================================
 * NEET RANKER v2 — End-to-End Encrypted (E2EE), Zero-Storage,
 *                  Screen-Triggered Disappearing Doubt Engine
 * ============================================================================
 * Security & Privacy Guarantees:
 * - Zero innerHTML / outerHTML / insertAdjacentHTML / eval.
 * - Zero persistent storage (no Sheets writes, no localStorage/cookies/IndexedDB).
 * - True Web Crypto E2EE (ECDH P-256 + HKDF-SHA-256 + AES-256-GCM).
 * - Strictly anonymized asker UI: replies appear ONLY under "AI Assistant".
 * - Screen-triggered disappearance: 30s (<=4 lines) / 60s (>4 lines) starting
 *   ONLY when the answered doubt actually appears on screen.
 * - Controls: [✓ Retain in RAM]  [□ Default Timer (middle)]  [✕ Wipe All].
 * ============================================================================
 */

import { CONFIG } from './config.js';
import {
  byId,
  clearChildren,
  setHidden,
  el,
  showToast
} from './dom.js';
import {
  getState,
  subscribe,
  updateUi,
  setLastWipeNonce
} from './state.js';
import {
  publishE2eeKey,
  sendE2eePacket,
  ackE2eePackets,
  wipeE2eeSession
} from './api.js';
import {
  isWebCryptoAvailable,
  ensureSessionKeyPair,
  getLocalE2eeKeyId,
  encryptE2eeMessage,
  decryptE2eeMessage,
  generateSecureId,
  wipeE2eeKeyMaterial
} from './crypto.js';

/* ============================================================================
 * MODULE-LOCAL VOLATILE RAM STATE (WIPED ON ✕, SESSION DELETE, OR SWITCH)
 * ============================================================================ */

let isInitialized = false;
let callbacks = {
  onImmediatePoll: null
};

// Ephemeral Conversation Arrays (RAM-only — NEVER saved anywhere)
let aiThread = [];            // [{ doubtId, pdfPageRef, questionText, answerText, status, createdAtMs, answeredAtMs, deliveredToKeyIds: Set, expiresAtMs, ttlMs, lineCount }]
let peerQueue = [];           // [{ doubtId, pdfPageRef, questionText, answerText, status, replyToProfile, createdAtMs, answeredAtMs, expiresAtMs }]

// E2EE Runtime State
let activeKeySessionId = '';
let isPublishingKey = false;
const peerKeyRegistry = new Map();     // keyId -> { profileName, pubJwk }
const processedPacketIds = new Set();  // Deduplicates overlapping 1.8s polls
const pendingAckIds = new Set();       // Packet IDs confirmed decrypted & queued for server purge

// UI State
let attachedPageNumber = null;
let attachedPdfName = '';
let lastAiRenderSig = '';
let lastQueueRenderSig = '';
const peerDrafts = new Map();          // doubtId -> in-progress reply text (RAM only)
const submittingPeerIds = new Set();

// Disappearing Countdown Engine
let expiryTickerId = null;
let bubbleObserver = null;

/* ============================================================================
 * 1. INITIALIZATION & PUBLIC LIFECYCLE API
 * ============================================================================ */

export function initDoubts(opts = {}) {
  callbacks = {
    onImmediatePoll: typeof opts.onImmediatePoll === 'function' ? opts.onImmediatePoll : null
  };

  if (isInitialized) {
    syncControlButtons_();
    renderAiThread_(true);
    renderPeerBadge_();
    return;
  }
  isInitialized = true;

  bindDoubtFormEvents_();
  bindEphemeralModeControls_();
  bindDoubtDrawerEvents_();
  setupBubbleVisibilityObserver_();
  startExpiryTicker_();

  subscribe((topic) => {
    if (topic === 'all' || topic === 'auth' || topic === 'session') {
      updateE2eeStatusBadges_();
      syncControlButtons_();
      const drawer = byId('drawer-doubt-queue');
      if (drawer && !drawer.classList.contains('is-hidden')) {
        renderPeerQueue_(true);
      }
    }
    if (topic === 'ui') {
      syncControlButtons_();
      if (getState().ui.activeView === 'workspace') {
        checkVisibleBubblesAndTickExpiries_();
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkVisibleBubblesAndTickExpiries_();
    }
  });

  syncControlButtons_();
  updateE2eeStatusBadges_();
  renderAiThread_(true);
  renderPeerBadge_();
}

/**
 * Called by app.js/session.js immediately when a Study Session becomes active.
 * Generates fresh ephemeral ECDH P-256 keys in RAM and publishes the public JWK.
 */
export async function onStudySessionActivated(sessionObj) {
  const state = getState();
  if (!state.user || !sessionObj || !sessionObj.session_id) return;

  const sessionId = sessionObj.session_id;

  // Switching to a different Study Session resets all prior ephemeral threads & keys
  if (activeKeySessionId && activeKeySessionId !== sessionId) {
    clearLocalConversationMemory_(false);
  }

  activeKeySessionId = sessionId;
  await ensureAndPublishLocalKey_(sessionId);
  updateE2eeStatusBadges_();
}

/**
 * Called when the active Study Session is deleted locally or remotely.
 */
export function onStudySessionDeleted() {
  activeKeySessionId = '';
  wipeE2eeKeyMaterial();
  clearLocalConversationMemory_(true);
  updateE2eeStatusBadges_();
}

/**
 * Processes incoming E2EE public keys, encrypted packets, and remote wipe signals
 * returned by every 1.8s Study Session poll.
 */
export async function handleSessionPollDoubtSync(pollData) {
  const state = getState();
  const sess = state.activeSession;
  if (!state.user || !sess || !sess.session_id || !pollData) return;

  const sessionId = sess.session_id;

  // 1. Honor instant remote wipe if partner tapped ✕
  const incomingNonce = String(pollData.e2ee_wipe_nonce || '');
  if (incomingNonce && incomingNonce !== state.lastWipeNonce) {
    const hadExisting = state.lastWipeNonce !== '' || aiThread.length > 0 || peerQueue.length > 0;
    setLastWipeNonce(incomingNonce);
    if (hadExisting) {
      clearLocalConversationMemory_(false);
      showToast('Doubt conversation was wiped.', 'info', 2400);
    }
  }

  // 2. Ensure our local keypair is initialized & published for this session
  if (!getLocalE2eeKeyId() || activeKeySessionId !== sessionId) {
    activeKeySessionId = sessionId;
    await ensureAndPublishLocalKey_(sessionId);
  }

  // 3. Register all published peer public keys in RAM
  const keys = Array.isArray(pollData.e2ee_keys) ? pollData.e2ee_keys : [];
  let myKeyPresentOnServer = false;
  const myKeyId = getLocalE2eeKeyId();

  for (const k of keys) {
    if (k.is_self && k.key_id === myKeyId) {
      myKeyPresentOnServer = true;
    } else if (!k.is_self && k.key_id && k.pub_jwk) {
      peerKeyRegistry.set(String(k.key_id), {
        profileName: String(k.profile_name),
        pubJwk: k.pub_jwk
      });
    }
  }

  // Re-publish public key automatically if volatile CacheService rotated/evicted it
  if (!myKeyPresentOnServer && myKeyId && !isPublishingKey) {
    ensureAndPublishLocalKey_(sessionId);
  }

  // 4. Prune pendingAckIds for packets the server has already deleted
  const packets = Array.isArray(pollData.e2ee_packets) ? pollData.e2ee_packets : [];
  const serverPacketSet = new Set(packets.map((p) => String(p.packet_id)));
  for (const id of [...pendingAckIds]) {
    if (!serverPacketSet.has(id)) {
      pendingAckIds.delete(id);
    }
  }

  // 5. Decrypt any newly arrived E2EE ciphertext packets
  const newlyDecryptedAckIds = [];
  let aiChanged = false;
  let queueChanged = false;
  let newAnswersCount = 0;
  let newIncomingDoubtsCount = 0;

  for (const pkt of packets) {
    const pktId = String(pkt.packet_id || '');
    if (!pktId || processedPacketIds.has(pktId)) {
      if (pktId) pendingAckIds.add(pktId);
      continue;
    }

    const senderEntry = peerKeyRegistry.get(String(pkt.sender_key_id || ''));
    if (!senderEntry || !senderEntry.pubJwk) {
      // Wait for sender's public key on next poll before acking
      continue;
    }

    try {
      const decrypted = await decryptE2eeMessage({
        sessionId,
        senderKeyId: String(pkt.sender_key_id),
        senderPubJwk: senderEntry.pubJwk,
        kind: pkt.kind === 'answer' ? 'answer' : 'doubt',
        packetId: pktId,
        ivB64: pkt.iv_b64,
        ciphertextB64: pkt.ciphertext_b64
      });

      processedPacketIds.add(pktId);
      pendingAckIds.add(pktId);
      newlyDecryptedAckIds.push(pktId);

      if (pkt.kind === 'doubt') {
        const added = ingestDecryptedPeerDoubt_(decrypted, senderEntry.profileName);
        if (added) {
          queueChanged = true;
          newIncomingDoubtsCount += 1;
        }
      } else if (pkt.kind === 'answer') {
        const applied = ingestDecryptedAiAnswer_(decrypted);
        if (applied) {
          aiChanged = true;
          newAnswersCount += 1;
        }
      }
    } catch {
      // Packet encrypted for an expired RAM key — mark processed & ack so relay stays clean
      processedPacketIds.add(pktId);
      pendingAckIds.add(pktId);
      newlyDecryptedAckIds.push(pktId);
    }
  }

  // Immediately tell backend to purge delivered ciphertext from volatile CacheService
  if (newlyDecryptedAckIds.length > 0) {
    ackE2eePackets(state.user.profile_name, sessionId, newlyDecryptedAckIds).catch(() => {
      // Will also piggyback automatically on next session_poll
    });
  }

  // 6. Flush any queued outgoing doubts if a peer's public key just became available
  await flushPendingOutgoingDoubts_(sessionId);

  // 7. Update UI & fire discreet notifications
  updateE2eeStatusBadges_();

  if (aiChanged) {
    renderAiThread_(true);
    checkVisibleBubblesAndTickExpiries_();
    if (newAnswersCount > 0) {
      showToast('AI Assistant answered your doubt below.', 'success', 3400);
    }
  }

  if (queueChanged) {
    renderPeerBadge_();
    const drawer = byId('drawer-doubt-queue');
    if (drawer && !drawer.classList.contains('is-hidden')) {
      renderPeerQueue_(true);
    }
    if (newIncomingDoubtsCount > 0) {
      showToast(
        newIncomingDoubtsCount === 1
          ? '1 new encrypted doubt in Session Doubt Queue.'
          : `${newIncomingDoubtsCount} new encrypted doubts in Session Doubt Queue.`,
        'info',
        3400
      );
    }
  }
}

export function getPendingAckPacketIds() {
  return Array.from(pendingAckIds);
}

/**
 * Called by session.js when a student taps "Explain This Page" on a PDF slide.
 */
export function attachPdfPageToDoubt(pageNumber, filename = '') {
  const num = Math.max(1, Math.floor(Number(pageNumber) || 1));
  attachedPageNumber = num;
  attachedPdfName = String(filename || '').trim();
  updateUi({ attachedPdfPage: num });
  renderAttachedPageChip_();

  const input = byId('ai-doubt-input');
  if (input) {
    if (!input.value.trim()) {
      input.value = `Explain Page ${num}: `;
    }
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }, 220);
  }
}

export function clearAttachedPdfPage() {
  attachedPageNumber = null;
  attachedPdfName = '';
  updateUi({ attachedPdfPage: null });
  renderAttachedPageChip_();
}

export function openDoubtQueueDrawer() {
  const drawer = byId('drawer-doubt-queue');
  if (!drawer) return;
  setHidden(drawer, false);
  renderPeerQueue_(true);
}

export function closeDoubtQueueDrawer() {
  setHidden('drawer-doubt-queue', true);
}

/**
 * Complete RAM wipe called on Switch Profile / Logout.
 */
export function resetDoubtsSession() {
  activeKeySessionId = '';
  isPublishingKey = false;
  wipeE2eeKeyMaterial();
  clearLocalConversationMemory_(true);
  closeDoubtQueueDrawer();

  const input = byId('ai-doubt-input');
  if (input) input.value = '';
  clearAttachedPdfPage();
}

/* ============================================================================
 * 2. EVENT BINDINGS — FORM, [✓] [□] [✕] CONTROLS & DRAWER
 * ============================================================================ */

function bindDoubtFormEvents_() {
  const form = byId('ai-doubt-form');
  const clearChipBtn = byId('btn-clear-page-chip');

  if (form) form.addEventListener('submit', handleAskDoubtSubmit_);
  if (clearChipBtn) clearChipBtn.addEventListener('click', clearAttachedPdfPage);
}

function bindEphemeralModeControls_() {
  const btnRetain = byId('btn-doubt-retain');
  const btnDefault = byId('btn-doubt-default');
  const btnWipe = byId('btn-doubt-wipe');

  if (btnRetain) {
    btnRetain.addEventListener('click', () => {
      setDoubtMode_('retain');
    });
  }

  if (btnDefault) {
    btnDefault.addEventListener('click', () => {
      setDoubtMode_('default');
    });
  }

  if (btnWipe) {
    btnWipe.addEventListener('click', handleInstantWipeAll_);
  }
}

function bindDoubtDrawerEvents_() {
  const openBtn = byId('nav-doubt-queue-btn');
  const closeBtn = byId('btn-close-doubt-drawer');
  const backdrop = byId('drawer-doubt-queue');

  if (openBtn) {
    openBtn.addEventListener('click', () => {
      const sess = getState().activeSession;
      if (!sess || !sess.session_id) {
        showToast('Start or open a Study Session first to view the Session Doubt Queue.', 'info', 3200);
      }
      openDoubtQueueDrawer();
    });
  }

  if (closeBtn) closeBtn.addEventListener('click', closeDoubtQueueDrawer);

  if (backdrop) {
    backdrop.addEventListener('click', (evt) => {
      if (evt.target === backdrop) closeDoubtQueueDrawer();
    });
  }

  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape') {
      const drawer = byId('drawer-doubt-queue');
      if (drawer && !drawer.classList.contains('is-hidden')) {
        closeDoubtQueueDrawer();
      }
    }
  });
}

/* ============================================================================
 * 3. [✓ RETAIN] / [□ DEFAULT] / [✕ WIPE ALL] LOGIC
 * ============================================================================ */

function setDoubtMode_(nextMode) {
  const mode = nextMode === 'retain' ? 'retain' : 'default';
  updateUi({ doubtMode: mode });

  if (mode === 'retain') {
    // Pause all active auto-disappear timers while retaining strictly in browser RAM
    for (const item of aiThread) {
      item.expiresAtMs = null;
      item.ttlMs = 0;
    }
    for (const q of peerQueue) {
      q.expiresAtMs = null;
    }
    showToast('Retain mode ON — messages stay in browser memory until cleared (never saved on server).', 'info', 3000);
  } else {
    showToast('Default disappearing mode ON — 30s (≤4 lines) / 1m (>4 lines) after appearing on screen.', 'info', 3000);
  }

  syncControlButtons_();
  renderAiThread_(true);
  if (mode === 'default') {
    checkVisibleBubblesAndTickExpiries_();
  }
}

async function handleInstantWipeAll_() {
  const state = getState();
  const sess = state.activeSession;

  // 1. Wipe local DOM & browser RAM instantaneously (zero wait)
  clearLocalConversationMemory_(false);
  showToast('Entire doubt conversation wiped from screen and memory.', 'success', 2600);

  // 2. Purge volatile relay inbox on server & signal partner to wipe immediately
  if (state.user && sess && sess.session_id) {
    try {
      const res = await wipeE2eeSession(state.user.profile_name, sess.session_id);
      if (res && res.e2ee_wipe_nonce) {
        setLastWipeNonce(res.e2ee_wipe_nonce);
      }
    } catch {
      // Local memory is already 100% wiped
    }
  }
}

function clearLocalConversationMemory_(clearKeys = false) {
  aiThread = [];
  peerQueue = [];
  peerDrafts.clear();
  submittingPeerIds.clear();
  processedPacketIds.clear();
  pendingAckIds.clear();
  lastAiRenderSig = '';
  lastQueueRenderSig = '';

  if (clearKeys) {
    peerKeyRegistry.clear();
  }

  renderAiThread_(true);
  renderPeerBadge_();
  renderPeerQueue_(true);
}

function syncControlButtons_() {
  const mode = getState().ui.doubtMode === 'retain' ? 'retain' : 'default';
  const btnRetain = byId('btn-doubt-retain');
  const btnDefault = byId('btn-doubt-default');
  const hintEl = byId('ai-mode-hint');

  if (btnRetain) {
    btnRetain.classList.toggle('is-active', mode === 'retain');
    btnRetain.setAttribute('aria-pressed', mode === 'retain' ? 'true' : 'false');
  }
  if (btnDefault) {
    btnDefault.classList.toggle('is-active', mode === 'default');
    btnDefault.setAttribute('aria-pressed', mode === 'default' ? 'true' : 'false');
  }
  if (hintEl) {
    hintEl.textContent = mode === 'retain'
      ? 'Retain mode active (kept in browser RAM only · never saved on server)'
      : 'Default auto-disappear: 30s (≤4 lines) · 1m (>4 lines) after viewing';
  }
}

/* ============================================================================
 * 4. E2EE KEY PUBLISHING, ENCRYPTED DOUBT SENDING & ANONYMIZED ANSWERING
 * ============================================================================ */

async function ensureAndPublishLocalKey_(sessionId) {
  const state = getState();
  if (!state.user || !sessionId || isPublishingKey) return;

  if (!isWebCryptoAvailable()) {
    updateE2eeStatusBadges_();
    return;
  }

  isPublishingKey = true;
  try {
    const identity = await ensureSessionKeyPair(sessionId);
    await publishE2eeKey(
      state.user.profile_name,
      sessionId,
      identity.keyId,
      identity.publicJwk
    );
  } catch (err) {
    console.warn('[NEET Ranker E2EE Key Init]', err);
  } finally {
    isPublishingKey = false;
    updateE2eeStatusBadges_();
  }
}

function getActivePeerKeys_() {
  const keys = getState().e2eeKeys || [];
  return keys.filter((k) => !k.is_self && k.key_id && k.pub_jwk);
}

async function handleAskDoubtSubmit_(evt) {
  evt.preventDefault();
  const state = getState();
  const input = byId('ai-doubt-input');
  const sendBtn = byId('btn-send-doubt');

  if (!state.user || !input) return;

  const questionText = input.value.trim();
  if (!questionText) {
    showToast('Please enter your doubt first.', 'error');
    input.focus();
    return;
  }

  if (!isWebCryptoAvailable()) {
    showToast('End-to-End Encryption requires HTTPS (GitHub Pages or localhost).', 'error', 4200);
    return;
  }

  const sess = state.activeSession;
  if (!sess || !sess.session_id) {
    showToast('Start or open a Study Session first so your encrypted doubt can be answered.', 'info', 3800);
    return;
  }

  if (sendBtn) sendBtn.disabled = true;
  input.disabled = true;

  try {
    if (!getLocalE2eeKeyId() || activeKeySessionId !== sess.session_id) {
      activeKeySessionId = sess.session_id;
      await ensureAndPublishLocalKey_(sess.session_id);
    }

    const doubtId = generateSecureId('DBT');
    const pageRef = attachedPageNumber;
    const nowMs = Date.now();

    const doubtRecord = {
      doubtId,
      pdfPageRef: pageRef || null,
      questionText,
      answerText: '',
      status: 'OPEN',
      createdAtMs: nowMs,
      answeredAtMs: 0,
      deliveredToKeyIds: new Set(),
      expiresAtMs: null,
      ttlMs: 0,
      lineCount: 0
    };

    aiThread.push(doubtRecord);
    input.value = '';
    clearAttachedPdfPage();
    renderAiThread_(true);

    // Encrypt & dispatch immediately to all Study Session partners who have published E2EE keys
    const sentCount = await encryptAndSendDoubtToPeers_(sess.session_id, doubtRecord);
    if (sentCount === 0) {
      showToast('Encrypted doubt queued in RAM — will transmit automatically once another student opens this Study Session.', 'info', 3800);
    }

    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not encrypt and send doubt.', 'error');
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    input.disabled = false;
    input.focus();
  }
}

async function encryptAndSendDoubtToPeers_(sessionId, doubtRecord) {
  const state = getState();
  const peers = getActivePeerKeys_();
  let sent = 0;

  for (const peer of peers) {
    if (doubtRecord.deliveredToKeyIds.has(peer.key_id)) continue;

    const packetId = generateSecureId('PKD');
    const encrypted = await encryptE2eeMessage({
      sessionId,
      peerKeyId: peer.key_id,
      peerPubJwk: peer.pub_jwk,
      kind: 'doubt',
      packetId,
      payloadObj: {
        doubtId: doubtRecord.doubtId,
        pdfPageRef: doubtRecord.pdfPageRef,
        questionText: doubtRecord.questionText,
        createdAtMs: doubtRecord.createdAtMs,
        replyToProfile: state.user.profile_name // Encrypted inside E2EE payload; never shown in UI
      }
    });

    await sendE2eePacket({
      profileName: state.user.profile_name,
      sessionId,
      toProfile: peer.profile_name,
      kind: 'doubt',
      packetId,
      senderKeyId: encrypted.senderKeyId,
      ivB64: encrypted.ivB64,
      ciphertextB64: encrypted.ciphertextB64
    });

    doubtRecord.deliveredToKeyIds.add(peer.key_id);
    sent += 1;
  }

  return sent;
}

async function flushPendingOutgoingDoubts_(sessionId) {
  const peers = getActivePeerKeys_();
  if (peers.length === 0) return;

  for (const item of aiThread) {
    if (item.status !== 'OPEN') continue;
    const needsDelivery = peers.some((p) => !item.deliveredToKeyIds.has(p.key_id));
    if (needsDelivery) {
      try {
        await encryptAndSendDoubtToPeers_(sessionId, item);
      } catch {
        // Retry automatically on next poll
      }
    }
  }
}

async function handleAnswerPeerDoubt_(queueItem, textareaEl, submitBtn) {
  const state = getState();
  const sess = state.activeSession;
  if (!state.user || !sess || !sess.session_id || !queueItem) return;

  const answerText = String(textareaEl?.value || '').trim();
  if (!answerText) {
    showToast('Please write an explanation before sending.', 'error');
    if (textareaEl) textareaEl.focus();
    return;
  }

  // Locate target student's latest E2EE public key
  const targetKey = getActivePeerKeys_().find(
    (k) => k.profile_name.toLowerCase() === String(queueItem.replyToProfile || '').toLowerCase()
  );

  if (!targetKey) {
    showToast('Student\'s encrypted session key is currently offline. Wait a moment for them to reconnect.', 'error', 4000);
    return;
  }

  submittingPeerIds.add(queueItem.doubtId);
  if (submitBtn) submitBtn.disabled = true;
  if (textareaEl) textareaEl.disabled = true;

  try {
    const packetId = generateSecureId('PKA');
    const answeredAtMs = Date.now();

    // Strict anonymity: responder identity is NEVER included inside the encrypted answer payload
    const encrypted = await encryptE2eeMessage({
      sessionId: sess.session_id,
      peerKeyId: targetKey.key_id,
      peerPubJwk: targetKey.pub_jwk,
      kind: 'answer',
      packetId,
      payloadObj: {
        doubtId: queueItem.doubtId,
        answerText,
        answeredAtMs
      }
    });

    await sendE2eePacket({
      profileName: state.user.profile_name,
      sessionId: sess.session_id,
      toProfile: targetKey.profile_name,
      kind: 'answer',
      packetId,
      senderKeyId: encrypted.senderKeyId,
      ivB64: encrypted.ivB64,
      ciphertextB64: encrypted.ciphertextB64
    });

    queueItem.status = 'ANSWERED';
    queueItem.answerText = answerText;
    queueItem.answeredAtMs = answeredAtMs;

    // In default mode, clear answered card from responder's RAM automatically after 30s
    if (getState().ui.doubtMode !== 'retain') {
      queueItem.expiresAtMs = Date.now() + CONFIG.DOUBT_SHORT_TTL_MS;
    }

    peerDrafts.delete(queueItem.doubtId);
    renderPeerBadge_();
    renderPeerQueue_(true);
    showToast('Encrypted explanation delivered as AI Assistant.', 'success', 2600);

    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not encrypt and send explanation.', 'error');
    if (submitBtn) submitBtn.disabled = false;
    if (textareaEl) textareaEl.disabled = false;
  } finally {
    submittingPeerIds.delete(queueItem.doubtId);
  }
}

function ingestDecryptedPeerDoubt_(payload, senderProfileName) {
  if (!payload || !payload.doubtId || !payload.questionText) return false;
  if (peerQueue.some((q) => q.doubtId === payload.doubtId)) return false;

  peerQueue.push({
    doubtId: String(payload.doubtId),
    pdfPageRef: payload.pdfPageRef ? Number(payload.pdfPageRef) : null,
    questionText: String(payload.questionText),
    answerText: '',
    status: 'OPEN',
    replyToProfile: String(payload.replyToProfile || senderProfileName || ''),
    createdAtMs: Number(payload.createdAtMs) || Date.now(),
    answeredAtMs: 0,
    expiresAtMs: null
  });
  return true;
}

function ingestDecryptedAiAnswer_(payload) {
  if (!payload || !payload.doubtId || !payload.answerText) return false;
  const target = aiThread.find((d) => d.doubtId === payload.doubtId);
  if (!target) return false;

  target.status = 'ANSWERED';
  target.answerText = String(payload.answerText);
  target.answeredAtMs = Number(payload.answeredAtMs) || Date.now();
  // IMPORTANT: expiresAtMs stays null until the bubble actually appears on screen!
  target.expiresAtMs = null;
  target.ttlMs = 0;
  return true;
}

/* ============================================================================
 * 5. SCREEN-TRIGGERED DISAPPEARING ENGINE (30s <=4 LINES | 60s >4 LINES)
 * ============================================================================ */

function setupBubbleVisibilityObserver_() {
  if (typeof IntersectionObserver !== 'function') return;

  bubbleObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const doubtId = entry.target.dataset.doubtId;
          if (doubtId) {
            maybeStartDisappearTimerForBubble_(doubtId, entry.target);
          }
        }
      }
    },
    { threshold: 0.25 }
  );
}

function startExpiryTicker_() {
  if (expiryTickerId) return;
  expiryTickerId = window.setInterval(checkVisibleBubblesAndTickExpiries_, 1000);
}

function checkVisibleBubblesAndTickExpiries_() {
  const state = getState();
  const mode = state.ui.doubtMode === 'retain' ? 'retain' : 'default';
  const now = Date.now();

  let aiExpiredAny = false;
  let queueExpiredAny = false;

  if (mode === 'default') {
    // 1. Check answered AI bubbles currently visible on screen -> arm 30s/60s timer once
    const threadEl = byId('ai-doubt-thread');
    if (threadEl && !document.hidden && state.ui.activeView === 'workspace') {
      const bubbleNodes = threadEl.querySelectorAll('[data-doubt-id]');
      for (const node of bubbleNodes) {
        const id = node.dataset.doubtId;
        const record = aiThread.find((d) => d.doubtId === id);
        if (record && record.status === 'ANSWERED' && !record.expiresAtMs) {
          if (isBubbleVisibleOnScreen_(node, threadEl)) {
            armExpiryTimer_(record, node);
          }
        }
      }
    }

    // 2. Remove expired AI doubts & update live countdown badges without rebuilding DOM
    const nextAi = [];
    for (const item of aiThread) {
      if (item.expiresAtMs && now >= item.expiresAtMs) {
        aiExpiredAny = true;
      } else {
        nextAi.push(item);
        if (item.expiresAtMs) {
          updateCountdownPillText_(item.doubtId, Math.max(1, Math.ceil((item.expiresAtMs - now) / 1000)));
        }
      }
    }
    if (aiExpiredAny) {
      aiThread = nextAi;
    }

    // 3. Remove expired answered cards from responder's queue RAM
    const nextQueue = [];
    for (const q of peerQueue) {
      if (q.expiresAtMs && now >= q.expiresAtMs) {
        queueExpiredAny = true;
      } else {
        nextQueue.push(q);
      }
    }
    if (queueExpiredAny) {
      peerQueue = nextQueue;
    }
  }

  if (aiExpiredAny) {
    renderAiThread_(true);
  }
  if (queueExpiredAny) {
    renderPeerBadge_();
    const drawer = byId('drawer-doubt-queue');
    if (drawer && !drawer.classList.contains('is-hidden')) {
      renderPeerQueue_(true);
    }
  }
}

function maybeStartDisappearTimerForBubble_(doubtId, bubbleNode) {
  const state = getState();
  if (state.ui.doubtMode === 'retain') return;
  if (document.hidden || state.ui.activeView !== 'workspace') return;

  const record = aiThread.find((d) => d.doubtId === doubtId);
  if (!record || record.status !== 'ANSWERED' || record.expiresAtMs) return;

  const threadEl = byId('ai-doubt-thread');
  if (!isBubbleVisibleOnScreen_(bubbleNode, threadEl)) return;

  armExpiryTimer_(record, bubbleNode);
}

function armExpiryTimer_(record, bubbleNode) {
  const answerTextEl = bubbleNode.querySelector('.ai-answer-text');
  const lines = measureRenderedLines_(answerTextEl, record.answerText);
  const ttlMs = lines > CONFIG.DOUBT_LINE_THRESHOLD
    ? CONFIG.DOUBT_LONG_TTL_MS   // 60 seconds (1 min) for > 4 lines
    : CONFIG.DOUBT_SHORT_TTL_MS; // 30 seconds for <= 4 lines

  record.lineCount = lines;
  record.ttlMs = ttlMs;
  record.expiresAtMs = Date.now() + ttlMs;

  updateCountdownPillText_(record.doubtId, Math.ceil(ttlMs / 1000));
}

function isBubbleVisibleOnScreen_(bubbleEl, threadEl) {
  if (!bubbleEl || !bubbleEl.isConnected) return false;
  const rect = bubbleEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;

  const inViewport = rect.bottom > 10 && rect.top < (window.innerHeight - 10);
  if (!inViewport) return false;

  if (threadEl) {
    const tRect = threadEl.getBoundingClientRect();
    const inScrollBox = rect.bottom > (tRect.top + 4) && rect.top < (tRect.bottom - 4);
    if (!inScrollBox) return false;
  }

  return true;
}

function measureRenderedLines_(answerEl, rawText) {
  const explicitLines = String(rawText || '').split(/\r?\n/).length;
  if (!answerEl) return explicitLines;

  const style = window.getComputedStyle(answerEl);
  let lineHeight = parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    const fontSize = parseFloat(style.fontSize) || 13.6;
    lineHeight = fontSize * 1.5;
  }

  const height = answerEl.getBoundingClientRect().height;
  const visualLines = height > 0 ? Math.max(1, Math.round(height / lineHeight)) : 1;
  return Math.max(visualLines, explicitLines);
}

function updateCountdownPillText_(doubtId, secondsRemaining) {
  const pill = document.querySelector(`[data-expiry-for="${doubtId}"]`);
  if (!pill) return;
  pill.textContent = `${secondsRemaining}s`;
  setHidden(pill, false);
}

/* ============================================================================
 * 6. SAFE DOM RENDERERS (ZERO INNERHTML, ZERO STUDENT NAME LEAKS)
 * ============================================================================ */

function updateE2eeStatusBadges_() {
  const aiPill = byId('ai-e2ee-pill');
  const drawerPill = byId('doubt-queue-e2ee-pill');
  const sess = getState().activeSession;

  let text = '🔒 E2EE Ready';
  if (!isWebCryptoAvailable()) {
    text = 'E2EE Needs HTTPS';
  } else if (!sess || !sess.session_id) {
    text = '🔒 E2EE · Start Session';
  } else if (getActivePeerKeys_().length > 0) {
    text = '🔒 E2EE Active';
  } else {
    text = '🔒 E2EE · Waiting';
  }

  if (aiPill) aiPill.textContent = text;
  if (drawerPill) drawerPill.textContent = text;
}

function renderAttachedPageChip_() {
  const wrap = byId('ai-page-chip-wrap');
  const textEl = byId('ai-page-chip-text');
  if (!wrap || !textEl) return;

  if (!attachedPageNumber) {
    setHidden(wrap, true);
    return;
  }

  textEl.textContent = attachedPdfName
    ? `Attached: Page ${attachedPageNumber} · ${attachedPdfName}`
    : `Attached: Page ${attachedPageNumber}`;
  setHidden(wrap, false);
}

function renderAiThread_(forceRebuild) {
  const container = byId('ai-doubt-thread');
  if (!container) return;

  const mode = getState().ui.doubtMode === 'retain' ? 'retain' : 'default';
  const sig = `${mode}::` + aiThread
    .map((d) => `${d.doubtId}:${d.status}:${d.answerText.length}:${d.expiresAtMs ? 1 : 0}`)
    .join('|');

  if (!forceRebuild && sig === lastAiRenderSig) return;
  lastAiRenderSig = sig;

  if (bubbleObserver) bubbleObserver.disconnect();
  clearChildren(container);

  // Welcome bubble (strictly AI Assistant persona)
  container.appendChild(
    el(
      'div',
      { className: 'ai-welcome-bubble' },
      el('span', { className: 'ai-bot-avatar', attrs: { 'aria-hidden': 'true' }, text: '🤖' }),
      el(
        'div',
        { className: 'ai-bubble-body' },
        el('span', { className: 'ai-sender-tag', text: 'AI Assistant' }),
        el(
          'p',
          {},
          'Ask any Physics, Chemistry, or Biology doubt below — or tap ',
          el('strong', { text: 'Explain This Page' }),
          ' while revising notes. Messages are end-to-end encrypted and never saved.'
        )
      )
    )
  );

  const now = Date.now();

  for (const item of aiThread) {
    // 1. User's doubt bubble
    const userChildren = [];
    if (item.pdfPageRef) {
      userChildren.push(
        el('div', { className: 'ai-user-page-tag', text: `Notes Slide · Page ${item.pdfPageRef}` })
      );
    }
    userChildren.push(buildMultilineTextNode_('div', item.questionText));
    container.appendChild(el('div', { className: 'ai-user-bubble' }, ...userChildren));

    // 2. Strictly anonymized AI Assistant reply bubble (ZERO student names ever shown)
    const isAnswered = item.status === 'ANSWERED' && Boolean(item.answerText);
    const timeSuffix = item.answeredAtMs ? ` · ${formatShortClock_(item.answeredAtMs)}` : '';

    const expiryPill = el('span', {
      className: `ai-expiry-pill ${item.expiresAtMs && mode === 'default' ? '' : 'is-hidden'}`.trim(),
      dataset: { expiryFor: item.doubtId },
      text: item.expiresAtMs ? `${Math.max(1, Math.ceil((item.expiresAtMs - now) / 1000))}s` : ''
    });

    const headerRow = el(
      'div',
      { className: 'ai-bubble-header' },
      el('span', { className: 'ai-sender-tag', text: `AI Assistant${timeSuffix}` }),
      mode === 'retain' && isAnswered
        ? el('span', { className: 'pill pill--subtle', text: 'Retained' })
        : expiryPill
    );

    const bodyChildren = [headerRow];
    if (isAnswered) {
      bodyChildren.push(buildMultilineTextNode_('div', item.answerText, 'ai-answer-text'));
    } else {
      bodyChildren.push(
        el('p', {
          className: 'ai-pending-note',
          text: 'AI Assistant is preparing a step-by-step explanation...'
        })
      );
    }

    const replyBubble = el(
      'div',
      {
        className: 'ai-reply-bubble',
        dataset: { doubtId: item.doubtId }
      },
      el('span', { className: 'ai-bot-avatar', attrs: { 'aria-hidden': 'true' }, text: '🤖' }),
      el('div', { className: 'ai-bubble-body' }, ...bodyChildren)
    );

    container.appendChild(replyBubble);

    if (isAnswered && mode === 'default' && !item.expiresAtMs && bubbleObserver) {
      bubbleObserver.observe(replyBubble);
    }
  }

  container.scrollTop = container.scrollHeight;
}

function renderPeerBadge_() {
  const openCount = peerQueue.filter((q) => q.status === 'OPEN').length;
  updateUi({ openDoubtQueueCount: openCount });

  const badge = byId('doubt-queue-badge');
  if (!badge) return;
  if (openCount > 0) {
    badge.textContent = openCount > 99 ? '99+' : String(openCount);
    setHidden(badge, false);
  } else {
    badge.textContent = '0';
    setHidden(badge, true);
  }
}

function renderPeerQueue_(forceRebuild) {
  const listEl = byId('doubt-queue-list');
  if (!listEl) return;

  const sess = getState().activeSession;
  const sig = `${sess?.session_id || 'NONE'}::` + peerQueue
    .map((q) => `${q.doubtId}:${q.status}:${q.answerText.length}`)
    .join('|');

  if (!forceRebuild && sig === lastQueueRenderSig) return;
  lastQueueRenderSig = sig;

  clearChildren(listEl);

  if (!sess || !sess.session_id) {
    listEl.appendChild(
      el('div', {
        className: 'task-empty-msg',
        text: 'Start or open a Study Session with another student. Incoming encrypted doubts will appear here.'
      })
    );
    return;
  }

  if (peerQueue.length === 0) {
    listEl.appendChild(
      el('div', {
        className: 'task-empty-msg',
        text: `No incoming doubts in Study Session ${sess.session_id}. Everything here is end-to-end encrypted and vanishes automatically.`
      })
    );
    return;
  }

  const openItems = peerQueue
    .filter((q) => q.status !== 'ANSWERED')
    .sort((a, b) => b.createdAtMs - a.createdAtMs);

  const answeredItems = peerQueue
    .filter((q) => q.status === 'ANSWERED')
    .sort((a, b) => (b.answeredAtMs || b.createdAtMs) - (a.answeredAtMs || a.createdAtMs));

  for (const item of openItems) {
    listEl.appendChild(buildPeerDoubtCard_(item, false));
  }

  if (answeredItems.length > 0) {
    listEl.appendChild(
      el('div', { className: 'mini-label', text: `Recently Answered (${answeredItems.length})` })
    );
    for (const item of answeredItems) {
      listEl.appendChild(buildPeerDoubtCard_(item, true));
    }
  }
}

function buildPeerDoubtCard_(item, isAnswered) {
  const headerChildren = [
    el('span', {
      className: isAnswered ? 'pill pill--green' : 'pill pill--ai',
      text: isAnswered ? 'Sent as AI' : 'Waiting for Reply'
    })
  ];

  if (item.pdfPageRef) {
    headerChildren.push(
      el('span', { className: 'pill pill--subtle', text: `PDF Slide · Page ${item.pdfPageRef}` })
    );
  }

  if (item.createdAtMs) {
    headerChildren.push(
      el('span', { className: 'field-hint', text: formatShortClock_(item.createdAtMs) })
    );
  }

  const cardChildren = [
    el('div', { className: 'card-title-group' }, ...headerChildren),
    buildMultilineTextNode_('div', item.questionText, 'peer-doubt-question')
  ];

  if (isAnswered) {
    cardChildren.push(
      el(
        'div',
        { className: 'ai-bubble-body' },
        el('span', { className: 'ai-sender-tag', text: 'Encrypted & Sent as 🤖 AI Assistant' }),
        buildMultilineTextNode_('div', item.answerText)
      )
    );
  } else {
    const isBusy = submittingPeerIds.has(item.doubtId);
    const savedDraft = peerDrafts.get(item.doubtId) || '';

    const textarea = el('textarea', {
      className: 'peer-answer-textarea',
      props: {
        placeholder: 'Write explanation... (Encrypted E2EE & displayed strictly as AI Assistant)',
        value: savedDraft,
        maxLength: 2500,
        disabled: isBusy
      },
      events: {
        input: (evt) => peerDrafts.set(item.doubtId, evt.target.value),
        keydown: (evt) => {
          if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter') {
            evt.preventDefault();
            handleAnswerPeerDoubt_(item, textarea, submitBtn);
          }
        }
      }
    });

    const submitBtn = el('button', {
      className: 'btn btn--primary btn--sm',
      props: { type: 'button', disabled: isBusy },
      text: isBusy ? 'Encrypting...' : 'Send as AI Assistant',
      events: {
        click: () => handleAnswerPeerDoubt_(item, textarea, submitBtn)
      }
    });

    cardChildren.push(
      textarea,
      el('div', { className: 'card-footnote' }, el('span', { text: 'Ctrl+Enter to send' }), submitBtn)
    );
  }

  return el('article', { className: 'peer-doubt-card' }, ...cardChildren);
}

/* ============================================================================
 * 7. SAFE TEXT & CLOCK FORMATTERS
 * ============================================================================ */

function buildMultilineTextNode_(tagName, rawText, className = '') {
  const lines = String(rawText || '').split(/\r?\n/);
  const children = [];
  lines.forEach((line, idx) => {
    if (idx > 0) children.push(el('br'));
    children.push(document.createTextNode(line));
  });
  return el(tagName, className ? { className } : {}, ...children);
}

function formatShortClock_(ms) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: CONFIG.TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(new Date(ms));
  } catch {
    return '';
  }
}