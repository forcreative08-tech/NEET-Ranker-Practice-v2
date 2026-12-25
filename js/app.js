/**
 * ============================================================================
 * NEET RANKER v2 — Main Application Orchestrator & High-Speed Sync Engine
 * ============================================================================
 * Coordinates:
 * - Tabbed Sign In / Create Profile entry gate + Private Admin Passkey flow
 * - Clickable Top-Right Profile Avatar Circle + 2-Row Workspace Navigation
 * - Monotonic server-synced real-time clock (desktop) & live exam countdown
 * - 1.8s RAM-speed Study Session polling + 5s global Live Activity presence
 * - IntersectionObserver-driven Smart Study Timer (Lecture & Notes only)
 * - Complete RAM wipe on Switch Profile / Logout
 * ============================================================================
 */

import { CONFIG } from './config.js';
import {
  byId,
  setHidden,
  showToast,
  formatClockTime,
  formatClockDate,
  formatTargetDateTimeReadable,
  computeCountdownParts,
  isoToLocalDatetimeInput,
  localDatetimeInputToIso,
  getInitials
} from './dom.js';
import {
  getState,
  subscribe,
  setUser,
  setAdminSession,
  hydrateDashboard,
  applyGlobalLiveStudents,
  applySessionPoll,
  incrementTodayStudyMinutesLocal,
  updateUi,
  wipeAllState,
  getSyncedNowMs,
  getServerTodayYmd,
  getStudentNamesList
} from './state.js';
import {
  pingServerTime,
  authProfile,
  updateProfileSettings,
  getDashboard,
  pingGlobalPresence,
  pollStudySession,
  logStudyTime
} from './api.js';
import { initHeatmap } from './heatmap.js';
import {
  initSession,
  evaluateSmartStudyTimer,
  getLiveSessionMetrics,
  openDirectStudentSession,
  handleRemoteSessionDeleted,
  resetSessionRuntime,
  renderStudyTimerStrip_
} from './session.js';
import {
  initDoubts,
  onStudySessionActivated,
  onStudySessionDeleted,
  handleSessionPollDoubtSync,
  getPendingAckPacketIds,
  attachPdfPageToDoubt,
  resetDoubtsSession
} from './doubts.js';
import {
  initProfile,
  renderAllProfileSections,
  refreshAdminProfiles,
  focusAddStudentInput,
  resetProfileSession
} from './profile.js';

/* ============================================================================
 * ORCHESTRATOR TIMERS & CONCURRENCY GUARDS
 * ============================================================================ */

let authMode = 'login'; // 'login' | 'create'

let clockTickIntervalId = null;
let clockResyncIntervalId = null;
let sessionPollTimeoutId = null;
let presencePollTimeoutId = null;
let dashboardPollIntervalId = null;
let delayedRefreshTimerId = null;

let isSessionPollInFlight = false;
let isPresencePingInFlight = false;
let isDashboardRefreshInFlight = false;
let pendingStudySeconds = 0;

/* ============================================================================
 * 1. BOOTSTRAP ON DOM READY
 * ============================================================================ */

document.addEventListener('DOMContentLoaded', () => {
  bootstrapApp_();
});

function bootstrapApp_() {
  bindAuthGateEvents_();
  bindTopbarAndNavigationEvents_();
  bindQuickCountdownModalEvents_();

  initHeatmap({
    onDataMutated: () => {
      scheduleBackgroundDashboardRefresh_(1200);
    }
  });

  initSession({
    onSessionActivated: (sessionObj) => {
      onStudySessionActivated(sessionObj);
      stopIdlePresenceLoop_();
      startSessionPollingLoop_();
    },
    onSessionDeleted: () => {
      onStudySessionDeleted();
      stopSessionPollingLoop_();
      startIdlePresenceLoop_();
      scheduleBackgroundDashboardRefresh_(800);
    },
    onExplainPage: (pageNumber, filename) => {
      attachPdfPageToDoubt(pageNumber, filename);
    },
    onOpenAddStudent: () => {
      focusAddStudentInput();
    },
    onToggleStudyTimer: () => {
      const nextPaused = !getState().ui.studyTimerPaused;
      updateUi({ studyTimerPaused: nextPaused });
      renderStudyTimerStrip_();
      showToast(nextPaused ? 'Study timer paused.' : 'Study timer resumed.', 'info', 2000);
    },
    onImmediatePoll: () => {
      if (getState().activeSession) {
        triggerImmediateSessionPoll_();
      } else {
        triggerImmediatePresencePing_();
      }
    }
  });

  initDoubts({
    onImmediatePoll: () => {
      if (getState().activeSession) {
        triggerImmediateSessionPoll_();
      }
    }
  });

  initProfile({
    onRefreshDashboard: (silent) => refreshDashboard_(silent),
    onOpenStudentSession: (studentName) => openDirectStudentSession(studentName),
    onNavigateWorkspace: () => switchView_('workspace'),
    onNavigateProfile: () => switchView_('profile')
  });

  subscribe((topic, state) => {
    if (topic === 'all' || topic === 'auth' || topic === 'dashboard' || topic === 'admin') {
      renderTopbarUserAndExam_(state);
    }
    if (topic === 'all' || topic === 'auth' || topic === 'clock') {
      renderClockAndCountdown_();
    }
    if (topic === 'ui') {
      applyActiveViewVisibility_(state.ui.activeView);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && getState().user) {
      syncClockNow_();
      if (getState().activeSession) {
        triggerImmediateSessionPoll_();
      } else {
        triggerImmediatePresencePing_();
      }
      refreshDashboard_(true);
      renderStudyTimerStrip_();
    }
  });

  startClockEngines_();
  syncClockNow_();

  setAuthMode_('login');
  byId('auth-name-input')?.focus();
}

/* ============================================================================
 * 2. TABBED ENTRY GATE (SIGN IN / CREATE PROFILE + PRIVATE ADMIN PASSKEY)
 * ============================================================================ */

function bindAuthGateEvents_() {
  const tabLogin = byId('auth-tab-login');
  const tabCreate = byId('auth-tab-create');
  const form = byId('auth-form');
  const nameInput = byId('auth-name-input');

  if (tabLogin) {
    tabLogin.addEventListener('click', () => setAuthMode_('login'));
  }

  if (tabCreate) {
    tabCreate.addEventListener('click', () => setAuthMode_('create'));
  }

  if (nameInput) {
    nameInput.addEventListener('input', () => {
      // If user edits name, hide any prior Admin passkey prompt until needed
      const passWrap = byId('auth-admin-passkey-wrap');
      if (passWrap && !passWrap.classList.contains('is-hidden')) {
        setHidden(passWrap, true);
        const passInput = byId('auth-admin-passkey');
        if (passInput) passInput.value = '';
        updateAuthSubmitButtonLabel_();
      }
    });
  }

  if (form) {
    form.addEventListener('submit', handleAuthSubmit_);
  }
}

function setAuthMode_(nextMode) {
  authMode = nextMode === 'create' ? 'create' : 'login';
  const isCreate = authMode === 'create';

  const tabLogin = byId('auth-tab-login');
  const tabCreate = byId('auth-tab-create');
  const hint = byId('auth-mode-hint');
  const passWrap = byId('auth-admin-passkey-wrap');
  const passInput = byId('auth-admin-passkey');

  if (tabLogin) {
    tabLogin.classList.toggle('is-active', !isCreate);
    tabLogin.setAttribute('aria-selected', String(!isCreate));
  }
  if (tabCreate) {
    tabCreate.classList.toggle('is-active', isCreate);
    tabCreate.setAttribute('aria-selected', String(isCreate));
  }

  setHidden('auth-create-fields', !isCreate);
  if (passWrap) setHidden(passWrap, true);
  if (passInput) passInput.value = '';

  if (hint) {
    hint.textContent = isCreate
      ? 'Choose a unique profile name to create your permanent NEET Ranker workspace.'
      : 'Type your saved profile name to restore all tasks, progress, and study logs.';
  }

  hideAuthError_();
  updateAuthSubmitButtonLabel_();
  byId('auth-name-input')?.focus();
}

function updateAuthSubmitButtonLabel_() {
  const btn = byId('auth-submit-btn');
  const passWrap = byId('auth-admin-passkey-wrap');
  if (!btn) return;

  if (passWrap && !passWrap.classList.contains('is-hidden')) {
    btn.textContent = 'Verify Admin & Sign In';
  } else {
    btn.textContent = authMode === 'create' ? 'Create Profile' : 'Sign In';
  }
}

async function handleAuthSubmit_(evt) {
  evt.preventDefault();

  const nameInput = byId('auth-name-input');
  const passWrap = byId('auth-admin-passkey-wrap');
  const passInput = byId('auth-admin-passkey');
  const examInput = byId('auth-exam-input');
  const dtInput = byId('auth-target-datetime');
  const submitBtn = byId('auth-submit-btn');

  hideAuthError_();

  const profileName = String(nameInput?.value || '').replace(/\s+/g, ' ').trim();
  const adminPasskey = String(passInput?.value || '');
  const examName = String(examInput?.value || '').trim() || CONFIG.DEFAULT_EXAM_NAME;
  const examTargetIso = localDatetimeInputToIso(dtInput?.value || '');

  if (profileName.length < 2 || profileName.length > 40) {
    showAuthError_('Profile name must be between 2 and 40 characters.');
    nameInput?.focus();
    return;
  }

  if (!/^[A-Za-z0-9 _.-]+$/.test(profileName)) {
    showAuthError_('Use only letters, numbers, spaces, dots, hyphens, or underscores.');
    nameInput?.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = authMode === 'create' ? 'Creating Profile...' : 'Signing In...';
  }

  try {
    const authRes = await authProfile({
      mode: authMode,
      profileName,
      adminPasskey,
      examName,
      examTargetIso,
      timelineStart: CONFIG.DEFAULT_TIMELINE_START,
      timelineEnd: CONFIG.DEFAULT_TIMELINE_END
    });

    // Server signals Admin passkey is required before proceeding
    if (authRes.requires_admin_passkey) {
      setHidden(passWrap, false);
      if (passInput) {
        passInput.value = '';
        passInput.focus();
      }
      updateAuthSubmitButtonLabel_();
      showToast('Enter your private Admin passkey to continue.', 'info', 3000);
      return;
    }

    // Clear passkey input from DOM memory immediately after verification
    if (passInput) passInput.value = '';
    setHidden(passWrap, true);

    setUser(authRes.user);
    setAdminSession(Boolean(authRes.is_admin), authRes.admin_token || '');

    // Hydrate complete dashboard + alphabetical Drive PDF library
    const dashRes = await getDashboard(authRes.user.profile_name);
    hydrateDashboard(dashRes);

    setHidden('auth-gate', true);
    setHidden('app-shell', false);
    switchView_('workspace');

    // Start fast 5s Live Activity presence pings + 30s background dashboard refresh
    startIdlePresenceLoop_();
    triggerImmediatePresencePing_();
    startDashboardPolling_();

    if (authRes.is_admin && authRes.admin_token) {
      refreshAdminProfiles(true);
    }

    showToast(
      authRes.is_new
        ? `Welcome to ${CONFIG.APP_NAME}, ${authRes.user.profile_name}!`
        : authRes.is_admin
          ? `Signed in as Admin (${authRes.user.profile_name}).`
          : `Welcome back, ${authRes.user.profile_name}!`,
      'success',
      3000
    );
  } catch (err) {
    showAuthError_(err.message || 'Unable to connect to backend. Check js/config.js and internet.');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      updateAuthSubmitButtonLabel_();
    }
  }
}

function handleSwitchProfile_() {
  stopAllPollingTimers_();
  pendingStudySeconds = 0;

  resetSessionRuntime();
  resetDoubtsSession();
  resetProfileSession();
  wipeAllState();

  setHidden('app-shell', true);
  setHidden('auth-gate', false);
  setAuthMode_('login');

  const nameInput = byId('auth-name-input');
  if (nameInput) {
    nameInput.value = '';
    nameInput.focus();
  }

  showToast('Session wiped from browser memory. Zero data remains on this device.', 'info', 3200);
}

function showAuthError_(msg) {
  const errEl = byId('auth-error');
  if (!errEl) return;
  errEl.textContent = msg;
  setHidden(errEl, false);
}

function hideAuthError_() {
  setHidden('auth-error', true);
}

/* ============================================================================
 * 3. TOPBAR, CLICKABLE PROFILE AVATAR & QUICK COUNTDOWN MODAL
 * ============================================================================ */

function bindTopbarAndNavigationEvents_() {
  const brandLink = byId('brand-home-link');
  const navWorkspace = byId('nav-workspace-btn');
  const navProfileAvatar = byId('nav-profile-avatar-btn');
  const logoutBtn = byId('topbar-logout-btn');

  if (brandLink) {
    brandLink.addEventListener('click', (evt) => {
      evt.preventDefault();
      switchView_('workspace');
    });
  }

  if (navWorkspace) {
    navWorkspace.addEventListener('click', () => switchView_('workspace'));
  }

  // Clickable top-right Profile Avatar Circle directly opens Profile & Rankings
  if (navProfileAvatar) {
    navProfileAvatar.addEventListener('click', () => {
      const next = getState().ui.activeView === 'profile' ? 'workspace' : 'profile';
      switchView_(next);
    });
  }

  if (logoutBtn) {
    logoutBtn.addEventListener('click', handleSwitchProfile_);
  }
}

function switchView_(viewName) {
  const target = viewName === 'profile' ? 'profile' : 'workspace';
  updateUi({ activeView: target });
  applyActiveViewVisibility_(target);
  renderStudyTimerStrip_();
  window.scrollTo({ top: 0, behavior: 'smooth' });

  if (target === 'profile') {
    window.requestAnimationFrame(() => {
      renderAllProfileSections();
    });
    refreshDashboard_(true);
    if (getState().admin.isAdmin) {
      refreshAdminProfiles(true);
    }
  }
}

function applyActiveViewVisibility_(activeView) {
  const isProfile = activeView === 'profile';
  setHidden('view-workspace', isProfile);
  setHidden('view-profile', !isProfile);

  const navW = byId('nav-workspace-btn');
  const navAvatar = byId('nav-profile-avatar-btn');
  if (navW) navW.classList.toggle('is-active', !isProfile);
  if (navAvatar) navAvatar.classList.toggle('is-active', isProfile);
}

function renderTopbarUserAndExam_(state) {
  const user = state.user;
  if (!user) return;

  const avatar = byId('topbar-user-avatar');
  const nameEl = byId('topbar-user-name');
  const examPill = byId('topbar-exam-pill');
  const adminBadge = byId('topbar-admin-badge');
  const cdExamLabel = byId('countdown-exam-label');

  if (avatar) avatar.textContent = getInitials(user.profile_name);
  if (nameEl) nameEl.textContent = user.profile_name;
  if (examPill) examPill.textContent = user.exam_name || CONFIG.DEFAULT_EXAM_NAME;
  if (cdExamLabel) cdExamLabel.textContent = user.exam_name || CONFIG.DEFAULT_EXAM_NAME;
  setHidden(adminBadge, !state.admin.isAdmin);
}

function bindQuickCountdownModalEvents_() {
  const btnOpen = byId('btn-open-countdown-modal');
  const btnClose = byId('btn-close-countdown-modal');
  const btnCancel = byId('btn-cancel-countdown-modal');
  const modal = byId('modal-countdown');
  const form = byId('quick-countdown-form');

  const closeModal = () => setHidden(modal, true);

  if (btnOpen) {
    btnOpen.addEventListener('click', () => {
      const user = getState().user;
      if (!user) return;
      const examInput = byId('quick-exam-input');
      const dtInput = byId('quick-target-datetime');
      if (examInput) examInput.value = user.exam_name || CONFIG.DEFAULT_EXAM_NAME;
      if (dtInput) dtInput.value = isoToLocalDatetimeInput(user.exam_target_iso);
      setHidden(modal, false);
      dtInput?.focus();
    });
  }

  if (btnClose) btnClose.addEventListener('click', closeModal);
  if (btnCancel) btnCancel.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('click', (evt) => {
      if (evt.target === modal) closeModal();
    });
  }

  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape' && modal && !modal.classList.contains('is-hidden')) {
      closeModal();
    }
  });

  if (form) {
    form.addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const state = getState();
      if (!state.user) return;

      const examName = String(byId('quick-exam-input')?.value || '').trim() || CONFIG.DEFAULT_EXAM_NAME;
      const targetIso = localDatetimeInputToIso(byId('quick-target-datetime')?.value || '');
      const submitBtn = form.querySelector('button[type="submit"]');

      if (!targetIso) {
        showToast('Please select a valid countdown end date and time.', 'error');
        return;
      }

      if (submitBtn) submitBtn.disabled = true;

      try {
        const res = await updateProfileSettings({
          profileName: state.user.profile_name,
          examName,
          examTargetIso: targetIso,
          timelineStart: state.user.timeline_start,
          timelineEnd: state.user.timeline_end
        });

        setUser(res.user);
        renderClockAndCountdown_();
        closeModal();
        showToast(`Live countdown set for ${res.user.exam_name}.`, 'success', 2600);
      } catch (err) {
        showToast(err.message || 'Could not update countdown target.', 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }
}

/* ============================================================================
 * 4. SERVER-SYNCED REAL-TIME CLOCK, COUNTDOWN & SMART STUDY TIMER
 * ============================================================================ */

function startClockEngines_() {
  if (!clockTickIntervalId) {
    clockTickIntervalId = window.setInterval(() => {
      renderClockAndCountdown_();
      tickSmartStudyTimer_();
    }, 1000);
  }

  if (!clockResyncIntervalId) {
    clockResyncIntervalId = window.setInterval(() => {
      if (!document.hidden) syncClockNow_();
    }, CONFIG.CLOCK_RESYNC_MS);
  }
}

async function syncClockNow_() {
  try {
    await pingServerTime();
    renderClockAndCountdown_();
  } catch {
    updateClockSyncIndicator_(false);
  }
}

function updateClockSyncIndicator_(isSynced) {
  const dot = byId('clock-sync-dot');
  const statusEl = byId('clock-sync-status');
  if (dot) {
    dot.className = isSynced ? 'status-dot status-dot--synced' : 'status-dot status-dot--offline';
  }
  if (statusEl) {
    statusEl.textContent = isSynced ? 'Network Time Synced (IST)' : 'Syncing Network Time...';
  }
}

function renderClockAndCountdown_() {
  const state = getState();
  const nowMs = getSyncedNowMs();

  updateClockSyncIndicator_(state.clock.synced);

  const timeEl = byId('live-clock-time');
  const dateEl = byId('live-clock-date');
  if (timeEl) timeEl.textContent = formatClockTime(nowMs, CONFIG.TIMEZONE);
  if (dateEl) dateEl.textContent = formatClockDate(nowMs, CONFIG.TIMEZONE);

  const targetIso = state.user?.exam_target_iso || '';
  const cd = computeCountdownParts(targetIso, nowMs);

  const dEl = byId('cd-days');
  const hEl = byId('cd-hours');
  const mEl = byId('cd-mins');
  const sEl = byId('cd-secs');
  const captionEl = byId('countdown-target-caption');

  if (dEl) dEl.textContent = cd.days;
  if (hEl) hEl.textContent = cd.hours;
  if (mEl) mEl.textContent = cd.mins;
  if (sEl) sEl.textContent = cd.secs;

  if (captionEl) {
    if (!cd.configured) {
      captionEl.textContent = 'Tap "Set Date & Time" to pick your exact countdown target.';
    } else if (cd.expired) {
      captionEl.textContent = `Target reached (${formatTargetDateTimeReadable(targetIso)}). Best of luck!`;
    } else {
      captionEl.textContent = `Counting down live to ${formatTargetDateTimeReadable(targetIso)} IST`;
    }
  }
}

/**
 * Counts ONLY when Smart Study Timer rules are satisfied (watching lecture,
 * Lecture Frame partially/fully/fullscreen visible, or Notes Desk visible).
 */
function tickSmartStudyTimer_() {
  const state = getState();
  if (!state.user) return;

  const evalState = evaluateSmartStudyTimer();
  if (!evalState.shouldCount) return;

  pendingStudySeconds += 1;

  // Flush solo study seconds cleanly every 30s when not inside an active Study Session
  if (!state.activeSession && pendingStudySeconds >= CONFIG.STUDY_FLUSH_INTERVAL_SEC) {
    flushSoloStudyTime_();
  }
}

async function flushSoloStudyTime_() {
  const state = getState();
  if (!state.user || pendingStudySeconds <= 0) return;

  const delta = pendingStudySeconds;
  pendingStudySeconds = 0;

  try {
    await logStudyTime(state.user.profile_name, delta, getServerTodayYmd());
    incrementTodayStudyMinutesLocal(delta / 60);
  } catch {
    pendingStudySeconds = Math.min(120, pendingStudySeconds + delta);
  }
}

/* ============================================================================
 * 5. HIGH-SPEED POLLING ENGINES (1.8s STUDY SESSION | 5s LIVE ACTIVITY | 30s DB)
 * ============================================================================ */

function startDashboardPolling_() {
  if (dashboardPollIntervalId) window.clearInterval(dashboardPollIntervalId);
  dashboardPollIntervalId = window.setInterval(() => {
    if (!document.hidden && getState().user) {
      refreshDashboard_(true);
    }
  }, CONFIG.POLL_DASHBOARD_MS);
}

function scheduleBackgroundDashboardRefresh_(delayMs) {
  window.clearTimeout(delayedRefreshTimerId);
  delayedRefreshTimerId = window.setTimeout(() => refreshDashboard_(true), delayMs);
}

async function refreshDashboard_(silent = true) {
  const state = getState();
  if (!state.user || isDashboardRefreshInFlight) return;
  isDashboardRefreshInFlight = true;

  try {
    const res = await getDashboard(state.user.profile_name);
    hydrateDashboard(res);
  } catch (err) {
    if (!silent) {
      showToast(err.message || 'Could not refresh dashboard.', 'error');
    }
  } finally {
    isDashboardRefreshInFlight = false;
  }
}

/* --- Idle Fast Live Activity Presence Loop (5s, RAM-speed CacheService) --- */

function startIdlePresenceLoop_() {
  stopIdlePresenceLoop_();
  if (!getState().user || getState().activeSession) return;
  scheduleNextPresencePing_(CONFIG.POLL_PRESENCE_MS);
}

function stopIdlePresenceLoop_() {
  if (presencePollTimeoutId) {
    window.clearTimeout(presencePollTimeoutId);
    presencePollTimeoutId = null;
  }
}

function scheduleNextPresencePing_(delayMs) {
  stopIdlePresenceLoop_();
  if (!getState().user || getState().activeSession) return;

  presencePollTimeoutId = window.setTimeout(async () => {
    await runIdlePresencePing_();
    if (getState().user && !getState().activeSession) {
      const nextDelay = document.hidden ? CONFIG.POLL_DASHBOARD_MS : CONFIG.POLL_PRESENCE_MS;
      scheduleNextPresencePing_(nextDelay);
    }
  }, delayMs);
}

function triggerImmediatePresencePing_() {
  if (!getState().user || getState().activeSession) return;
  stopIdlePresenceLoop_();
  runIdlePresencePing_().finally(() => {
    if (getState().user && !getState().activeSession) {
      scheduleNextPresencePing_(CONFIG.POLL_PRESENCE_MS);
    }
  });
}

async function runIdlePresencePing_() {
  const state = getState();
  if (!state.user || state.activeSession || isPresencePingInFlight) return;
  isPresencePingInFlight = true;

  const metrics = getLiveSessionMetrics();
  try {
    const res = await pingGlobalPresence({
      profileName: state.user.profile_name,
      sessionId: '',
      activityMode: metrics.activityMode,
      videoTimeSec: metrics.videoTimeSec,
      pdfPage: metrics.pdfPage,
      pdfTotalPages: metrics.pdfTotalPages,
      studentNames: getStudentNamesList()
    });
    if (res && res.live_students) {
      applyGlobalLiveStudents(res.live_students);
    }
  } catch {
    // Transient ping failure; retries cleanly on next cycle
  } finally {
    isPresencePingInFlight = false;
  }
}

/* --- Ultra-Fast Active Study Session Poll Loop (1.8s, CacheService) --- */

function startSessionPollingLoop_() {
  stopSessionPollingLoop_();
  if (!getState().user || !getState().activeSession) return;
  scheduleNextSessionPoll_(CONFIG.POLL_SESSION_MS);
}

function stopSessionPollingLoop_() {
  if (sessionPollTimeoutId) {
    window.clearTimeout(sessionPollTimeoutId);
    sessionPollTimeoutId = null;
  }
}

function scheduleNextSessionPoll_(delayMs) {
  stopSessionPollingLoop_();
  if (!getState().user || !getState().activeSession) return;

  sessionPollTimeoutId = window.setTimeout(async () => {
    await runSessionPoll_();
    if (getState().user && getState().activeSession) {
      const nextDelay = document.hidden ? CONFIG.POLL_PRESENCE_MS : CONFIG.POLL_SESSION_MS;
      scheduleNextSessionPoll_(nextDelay);
    }
  }, delayMs);
}

function triggerImmediateSessionPoll_() {
  if (!getState().user || !getState().activeSession) return;
  stopSessionPollingLoop_();
  runSessionPoll_().finally(() => {
    if (getState().user && getState().activeSession) {
      scheduleNextSessionPoll_(CONFIG.POLL_SESSION_MS);
    }
  });
}

async function runSessionPoll_() {
  const state = getState();
  if (!state.user || !state.activeSession || isSessionPollInFlight) return;
  isSessionPollInFlight = true;

  const sessionId = state.activeSession.session_id;
  const metrics = getLiveSessionMetrics();

  // Only flush study seconds once >= 30s accumulated so 1.8s polls never stall on Sheet locks
  let deltaToFlush = 0;
  if (pendingStudySeconds >= CONFIG.STUDY_FLUSH_INTERVAL_SEC) {
    deltaToFlush = pendingStudySeconds;
    pendingStudySeconds = 0;
  }

  try {
    const res = await pollStudySession({
      profileName: state.user.profile_name,
      sessionId,
      activityMode: metrics.activityMode,
      videoTimeSec: metrics.videoTimeSec,
      pdfPage: metrics.pdfPage,
      pdfTotalPages: metrics.pdfTotalPages,
      ackPacketIds: getPendingAckPacketIds(),
      studentNames: getStudentNamesList(),
      studyDeltaSec: deltaToFlush,
      dateYmd: getServerTodayYmd()
    });

    if (deltaToFlush > 0) {
      incrementTodayStudyMinutesLocal(deltaToFlush / 60);
    }

    if (res.session_deleted) {
      stopSessionPollingLoop_();
      handleRemoteSessionDeleted(sessionId);
      startIdlePresenceLoop_();
      return;
    }

    applySessionPoll(res);
    await handleSessionPollDoubtSync(res);
  } catch {
    if (deltaToFlush > 0) {
      pendingStudySeconds = Math.min(120, pendingStudySeconds + deltaToFlush);
    }
  } finally {
    isSessionPollInFlight = false;
  }
}

function stopAllPollingTimers_() {
  stopSessionPollingLoop_();
  stopIdlePresenceLoop_();
  if (dashboardPollIntervalId) {
    window.clearInterval(dashboardPollIntervalId);
    dashboardPollIntervalId = null;
  }
  if (delayedRefreshTimerId) {
    window.clearTimeout(delayedRefreshTimerId);
    delayedRefreshTimerId = null;
  }
}