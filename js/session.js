/**
 * ============================================================================
 * NEET RANKER v2 — Live Study Sessions, Lecture Player, Searchable Drive PDF
 *                  Library & IntersectionObserver Smart Study Timer
 * ============================================================================
 * Security & Isolation Guarantees:
 * - Zero innerHTML / outerHTML / insertAdjacentHTML / eval.
 * - Zero device storage (streamed PDF bytes stay strictly in browser RAM).
 * - Self-hosted PDF.js runs with isEvalSupported: false & useSystemFonts: false.
 * - Independent controls: video playback & PDF page scrolling remain local to
 *   each student while live status updates every ~1.8s.
 * - Smart Study Timer counts ONLY while watching a lecture, viewing the
 *   Lecture Frame (partially/fully/fullscreen), or viewing the Notes Desk.
 * ============================================================================
 */

import { CONFIG } from './config.js';
import {
  byId,
  clearChildren,
  setHidden,
  el,
  showToast,
  extractLectureVideoId,
  formatDurationSec,
  formatBytes,
  formatMinutesHuman
} from './dom.js';
import {
  getState,
  subscribe,
  setActiveSession,
  removeSessionFromList,
  setDrivePdfs,
  updateUi,
  cachePdfBytesInRam,
  getCachedPdfBytes,
  getTodayStudyMinutes
} from './state.js';
import {
  startStudySession,
  openStudySession,
  deleteStudySession,
  setSessionVideo,
  clearSessionVideo,
  selectSessionPdf,
  clearSessionPdf,
  listDrivePdfs,
  uploadDrivePdf,
  downloadDrivePdf
} from './api.js';

/* ============================================================================
 * MODULE-LOCAL RUNTIME STATE (PURE RAM, ZERO STORAGE)
 * ============================================================================ */

let isInitialized = false;
let callbacks = {
  onSessionActivated: null,
  onSessionDeleted: null,
  onExplainPage: null,
  onOpenAddStudent: null,
  onToggleStudyTimer: null,
  onImmediatePoll: null
};

// Lecture Player Runtime
let playerApiPromise = null;
let videoPlayer = null;
let loadedVideoId = '';
let lastSyncedSessionVideoId = '';
let isVideoPlaying = false;
let lastKnownVideoSec = 0;
let videoTimeTickerId = null;

// PDF.js & Searchable Library Runtime
let pdfjsLibPromise = null;
let activePdfDoc = null;
let activePdfDriveId = '';
let activePdfFilename = '';
let lastSyncedSessionPdfId = '';
let currentRenderTask = null;
let pendingRenderPage = null;
let pdfCurrentPage = 1;
let pdfTotalPages = 0;
let pdfZoom = 1.0;
let activeTransferController = null;
let isTransferringPdf = false;

// Smart Study Timer Visibility Sensors
let isLectureVisible = false;
let isNotesVisible = false;
let visibilityObserver = null;

/* ============================================================================
 * 1. INITIALIZATION & PUBLIC LIFECYCLE API
 * ============================================================================ */

export function initSession(opts = {}) {
  callbacks = {
    onSessionActivated: typeof opts.onSessionActivated === 'function' ? opts.onSessionActivated : null,
    onSessionDeleted: typeof opts.onSessionDeleted === 'function' ? opts.onSessionDeleted : null,
    onExplainPage: typeof opts.onExplainPage === 'function' ? opts.onExplainPage : null,
    onOpenAddStudent: typeof opts.onOpenAddStudent === 'function' ? opts.onOpenAddStudent : null,
    onToggleStudyTimer: typeof opts.onToggleStudyTimer === 'function' ? opts.onToggleStudyTimer : null,
    onImmediatePoll: typeof opts.onImmediatePoll === 'function' ? opts.onImmediatePoll : null
  };

  if (isInitialized) {
    renderSessionUi_();
    renderPdfDropdownList_();
    return;
  }
  isInitialized = true;

  bindSessionControls_();
  bindLectureControls_();
  bindPdfControls_();
  bindPdfSearchDropdown_();
  setupSmartTimerObservers_();
  startVideoTimeTicker_();

  subscribe((topic) => {
    if (
      topic === 'all' ||
      topic === 'auth' ||
      topic === 'dashboard' ||
      topic === 'session' ||
      topic === 'presence' ||
      topic === 'live_students'
    ) {
      renderSessionUi_();
      syncRemoteSessionMedia_();
    }
    if (topic === 'all' || topic === 'dashboard' || topic === 'pdfs' || topic === 'session') {
      renderPdfDropdownList_();
    }
    if (topic === 'all' || topic === 'ui' || topic === 'timer' || topic === 'dashboard') {
      renderStudyTimerStrip_();
    }
  });

  renderSessionUi_();
  renderPdfDropdownList_();
}

/**
 * Evaluates whether the Smart Study Timer should count right now.
 * Counts ONLY when:
 * 1. Tab is visible & user is on Workspace view & timer is not manually paused, AND
 * 2. Video is playing, OR Lecture Frame is partially/fully visible or fullscreen,
 *    OR Notes Revision Desk viewport is partially/fully visible.
 */
export function evaluateSmartStudyTimer() {
  const state = getState();
  if (!state.user) {
    return { shouldCount: false, activityMode: 'idle', label: 'Paused · Open Lecture or Notes' };
  }

  if (state.ui.studyTimerPaused) {
    return { shouldCount: false, activityMode: 'idle', label: 'Paused Manually' };
  }

  if (document.hidden || state.ui.activeView !== 'workspace') {
    return { shouldCount: false, activityMode: 'idle', label: 'Paused · Open Lecture or Notes' };
  }

  const stage = byId('lecture-stage');
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  const isFullscreenLecture = Boolean(fsEl && stage && (fsEl === stage || stage.contains(fsEl)));

  if (isFullscreenLecture) {
    return { shouldCount: true, activityMode: 'watching', label: 'Counting · Fullscreen Lecture' };
  }

  if (isVideoPlaying) {
    return { shouldCount: true, activityMode: 'watching', label: 'Counting · Watching Lecture' };
  }

  if (isLectureVisible && loadedVideoId) {
    return { shouldCount: true, activityMode: 'watching', label: 'Counting · Lecture Frame' };
  }

  if (isNotesVisible && activePdfDoc) {
    return { shouldCount: true, activityMode: 'revising', label: 'Counting · Revising Notes' };
  }

  if (isNotesVisible) {
    return { shouldCount: true, activityMode: 'revising', label: 'Counting · Notes Desk' };
  }

  if (isLectureVisible) {
    return { shouldCount: true, activityMode: 'watching', label: 'Counting · Lecture Area' };
  }

  return { shouldCount: false, activityMode: 'idle', label: 'Paused · Open Lecture or Notes' };
}

/**
 * Supplies live session & presence metrics to app.js polling loops.
 */
export function getLiveSessionMetrics() {
  let videoSec = lastKnownVideoSec;
  if (videoPlayer && typeof videoPlayer.getCurrentTime === 'function') {
    try {
      const t = Number(videoPlayer.getCurrentTime());
      if (Number.isFinite(t) && t >= 0) {
        videoSec = Math.floor(t);
        lastKnownVideoSec = videoSec;
      }
    } catch {
      // Ignore transient player state
    }
  }

  const timerEval = evaluateSmartStudyTimer();
  let mode = timerEval.activityMode;
  if (mode === 'idle') {
    if (activePdfDoc) mode = 'revising';
    else if (loadedVideoId) mode = 'watching';
  }

  return {
    activityMode: mode,
    videoTimeSec: videoSec,
    pdfPage: pdfCurrentPage,
    pdfTotalPages: pdfTotalPages,
    isVideoPlaying
  };
}

/**
 * Opens or starts a direct shared Study Session with a specific student.
 */
export async function openDirectStudentSession(studentName) {
  const state = getState();
  if (!state.user || !studentName) return;

  try {
    showToast(`Opening Study Session with ${studentName}...`, 'info', 1800);
    const res = await startStudySession(state.user.profile_name, studentName);
    if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
    activateSession_(res.session);
    showToast(`Study Session ${res.session.session_id} active with ${studentName}.`, 'success', 2800);

    if (getState().ui.activeView !== 'workspace') {
      updateUi({ activeView: 'workspace' });
    }
  } catch (err) {
    showToast(err.message || 'Could not open Study Session.', 'error');
  }
}

/**
 * Invoked by app.js if another member deletes the active Study Session remotely.
 */
export function handleRemoteSessionDeleted(sessionId) {
  removeSessionFromList(sessionId);
  clearWorkspaceMediaLocal_();
  if (callbacks.onSessionDeleted) {
    callbacks.onSessionDeleted(sessionId);
  }
  showToast(`Study Session ${sessionId} was deleted. Saved PDFs remain in the search bar.`, 'info', 4000);
}

/**
 * Wipes all RAM players, PDFs, canvas buffers, and transfers on profile switch.
 */
export function resetSessionRuntime() {
  if (activeTransferController) {
    activeTransferController.abort();
    activeTransferController = null;
  }
  isTransferringPdf = false;
  setHidden('pdf-transfer-wrap', true);

  clearWorkspaceMediaLocal_();

  const urlInput = byId('lecture-url-input');
  if (urlInput) urlInput.value = '';

  const openInput = byId('open-session-input');
  if (openInput) openInput.value = '';

  const searchInput = byId('pdf-search-input');
  if (searchInput) searchInput.value = '';

  closePdfDropdown_();
}

/* ============================================================================
 * 2. SMART TIMER INTERSECTION OBSERVERS
 * ============================================================================ */

function setupSmartTimerObservers_() {
  if (typeof IntersectionObserver !== 'function') {
    isLectureVisible = true;
    isNotesVisible = true;
    return;
  }

  const lectureStage = byId('lecture-stage');
  const pdfViewport = byId('pdf-viewport');

  if (visibilityObserver) {
    visibilityObserver.disconnect();
  }

  visibilityObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.target === lectureStage) {
          isLectureVisible = entry.isIntersecting;
        } else if (entry.target === pdfViewport) {
          isNotesVisible = entry.isIntersecting;
        }
      }
      renderStudyTimerStrip_();
    },
    { threshold: [0, 0.05] } // Triggers even when partially visible on screen
  );

  if (lectureStage) visibilityObserver.observe(lectureStage);
  if (pdfViewport) visibilityObserver.observe(pdfViewport);
}

/* ============================================================================
 * 3. EVENT BINDINGS — STUDY SESSION, LECTURE, PDF & SEARCHABLE DROPDOWN
 * ============================================================================ */

function bindSessionControls_() {
  const btnStart = byId('btn-start-session');
  const btnDelete = byId('btn-delete-session');
  const openForm = byId('open-session-form');
  const topbarBtn = byId('topbar-session-btn');
  const btnAddStudent = byId('btn-rail-add-student');
  const btnToggleTimer = byId('btn-toggle-study-timer');
  const btnShareCode = byId('btn-share-session-code');

  if (btnStart) btnStart.addEventListener('click', handleStartSessionClick_);
  if (btnDelete) btnDelete.addEventListener('click', handleDeleteSessionClick_);
  if (openForm) openForm.addEventListener('submit', handleOpenSessionByCode_);

  if (topbarBtn) {
    topbarBtn.addEventListener('click', () => {
      const sess = getState().activeSession;
      if (sess && sess.session_id) {
        copySessionCode_(sess.session_id);
      } else {
        const heading = byId('session-panel-heading');
        if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const input = byId('open-session-input');
        if (input) input.focus({ preventScroll: true });
      }
    });
  }

  if (btnShareCode) {
    btnShareCode.addEventListener('click', handleShareSessionCodeClick_);
  }

  if (btnAddStudent) {
    btnAddStudent.addEventListener('click', () => {
      if (callbacks.onOpenAddStudent) callbacks.onOpenAddStudent();
    });
  }

  if (btnToggleTimer) {
    btnToggleTimer.addEventListener('click', () => {
      if (callbacks.onToggleStudyTimer) callbacks.onToggleStudyTimer();
    });
  }
}

function bindLectureControls_() {
  const form = byId('lecture-url-form');
  const btnRemove = byId('btn-remove-lecture');
  const btnFullscreen = byId('btn-lecture-fullscreen');

  if (form) form.addEventListener('submit', handleLoadLectureSubmit_);
  if (btnRemove) btnRemove.addEventListener('click', handleRemoveLectureClick_);
  if (btnFullscreen) btnFullscreen.addEventListener('click', handleToggleFullscreen_);

  document.addEventListener('fullscreenchange', () => {
    updateFullscreenButtonLabel_();
    renderStudyTimerStrip_();
  });
  document.addEventListener('webkitfullscreenchange', () => {
    updateFullscreenButtonLabel_();
    renderStudyTimerStrip_();
  });
}

function bindPdfControls_() {
  const btnUpload = byId('btn-upload-pdf');
  const fileInput = byId('pdf-file-input');
  const btnRemove = byId('btn-remove-pdf');
  const btnPrev = byId('btn-pdf-prev');
  const btnNext = byId('btn-pdf-next');
  const pageInput = byId('pdf-page-input');
  const btnZoomOut = byId('btn-pdf-zoom-out');
  const btnZoomIn = byId('btn-pdf-zoom-in');
  const btnExplain = byId('btn-explain-page');

  if (btnUpload && fileInput) {
    btnUpload.addEventListener('click', () => {
      if (isTransferringPdf) {
        showToast('A PDF transfer is already running. Please wait.', 'info');
        return;
      }
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (file) handlePdfFileSelected_(file);
    });
  }

  if (btnRemove) btnRemove.addEventListener('click', handleRemovePdfClick_);
  if (btnPrev) btnPrev.addEventListener('click', () => goToPdfPage_(pdfCurrentPage - 1));
  if (btnNext) btnNext.addEventListener('click', () => goToPdfPage_(pdfCurrentPage + 1));

  if (pageInput) {
    pageInput.addEventListener('change', () => {
      const req = parseInt(pageInput.value, 10);
      if (Number.isFinite(req)) goToPdfPage_(req);
      else pageInput.value = String(pdfCurrentPage);
    });
    pageInput.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter') {
        evt.preventDefault();
        const req = parseInt(pageInput.value, 10);
        if (Number.isFinite(req)) goToPdfPage_(req);
      }
    });
  }

  if (btnZoomOut) btnZoomOut.addEventListener('click', () => setPdfZoom_(pdfZoom - 0.15));
  if (btnZoomIn) btnZoomIn.addEventListener('click', () => setPdfZoom_(pdfZoom + 0.15));

  if (btnExplain) {
    btnExplain.addEventListener('click', () => {
      if (!activePdfDoc || pdfTotalPages <= 0) {
        showToast('Open a notes PDF first to attach a page.', 'info');
        return;
      }
      if (callbacks.onExplainPage) {
        callbacks.onExplainPage(pdfCurrentPage, activePdfFilename || 'Notes PDF');
      }
    });
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!activePdfDoc) return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => queuePdfPageRender_(pdfCurrentPage), 220);
  });
}

function bindPdfSearchDropdown_() {
  const picker = byId('pdf-library-picker');
  const searchInput = byId('pdf-search-input');
  const btnRefresh = byId('btn-refresh-pdf-library');

  if (searchInput) {
    searchInput.addEventListener('focus', () => {
      openPdfDropdown_();
      renderPdfDropdownList_();
    });

    searchInput.addEventListener('input', () => {
      openPdfDropdown_();
      renderPdfDropdownList_();
    });

    searchInput.addEventListener('keydown', (evt) => {
      if (evt.key === 'Escape') {
        closePdfDropdown_();
        searchInput.blur();
      }
    });
  }

  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      const state = getState();
      if (!state.user) return;
      btnRefresh.disabled = true;
      try {
        const res = await listDrivePdfs(state.user.profile_name, true);
        setDrivePdfs(res.drive_pdfs || []);
        openPdfDropdown_();
        showToast(`PDF library refreshed (${(res.drive_pdfs || []).length} files).`, 'success', 2000);
      } catch (err) {
        showToast(err.message || 'Could not refresh PDF library.', 'error');
      } finally {
        btnRefresh.disabled = false;
      }
    });
  }

  document.addEventListener('click', (evt) => {
    if (picker && !picker.contains(evt.target)) {
      closePdfDropdown_();
    }
  });
}

/* ============================================================================
 * 4. STUDY SESSION LIFECYCLE (START, OPEN, DELETE, SHARE)
 * ============================================================================ */

function activateSession_(sessionObj) {
  lastSyncedSessionVideoId = '';
  lastSyncedSessionPdfId = '';
  setActiveSession(sessionObj);

  if (callbacks.onSessionActivated) {
    callbacks.onSessionActivated(sessionObj);
  }
  syncRemoteSessionMedia_();
  if (callbacks.onImmediatePoll) {
    callbacks.onImmediatePoll();
  }
}

async function handleStartSessionClick_() {
  const state = getState();
  const btn = byId('btn-start-session');
  if (!state.user) return;

  if (btn) btn.disabled = true;
  try {
    const res = await startStudySession(state.user.profile_name, '');
    if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
    activateSession_(res.session);
    showToast(`Study Session ${res.session.session_id} started! Share this code with a student.`, 'success', 3600);
  } catch (err) {
    showToast(err.message || 'Could not start Study Session.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleOpenSessionByCode_(evt) {
  evt.preventDefault();
  const state = getState();
  const input = byId('open-session-input');
  const btn = byId('btn-open-session-code');
  if (!state.user || !input) return;

  const code = input.value.trim().toUpperCase();
  if (!code) {
    showToast('Enter a Study Session code (for example, SS-A1B2C3).', 'error');
    return;
  }

  input.disabled = true;
  if (btn) btn.disabled = true;

  try {
    const res = await openStudySession(state.user.profile_name, code);
    if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
    input.value = '';
    activateSession_(res.session);
    showToast(`Opened Study Session ${res.session.session_id}.`, 'success', 2600);
  } catch (err) {
    showToast(err.message || 'Could not open that Study Session.', 'error');
  } finally {
    input.disabled = false;
    if (btn) btn.disabled = false;
  }
}

async function handleDeleteSessionClick_() {
  const state = getState();
  const sess = state.activeSession;
  const btn = byId('btn-delete-session');
  if (!state.user || !sess || !sess.session_id) return;

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Deleting...';
  }

  const deletedId = sess.session_id;
  try {
    const res = await deleteStudySession(state.user.profile_name, deletedId);
    if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);

    removeSessionFromList(deletedId);
    clearWorkspaceMediaLocal_();

    if (callbacks.onSessionDeleted) {
      callbacks.onSessionDeleted(deletedId);
    }

    showToast(`Study Session ${deletedId} deleted. Uploaded PDFs remain searchable in the Notes dropdown.`, 'success', 4000);
  } catch (err) {
    showToast(err.message || 'Could not delete Study Session.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Delete Study Session';
    }
  }
}

async function handleShareSessionCodeClick_() {
  const state = getState();
  if (!state.user) return;

  try {
    let sess = state.activeSession;
    if (!sess || !sess.session_id) {
      const res = await startStudySession(state.user.profile_name, '');
      if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
      activateSession_(res.session);
      sess = res.session;
    }
    await copySessionCode_(sess.session_id);
  } catch (err) {
    showToast(err.message || 'Could not share Study Session code.', 'error');
  }
}

async function copySessionCode_(sessionId) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(sessionId);
      showToast(`Study Session code ${sessionId} copied!`, 'success', 3200);
      return;
    }
  } catch {
    // Fallback below
  }
  showToast(`Study Session Code: ${sessionId}`, 'info', 4500);
}

/* ============================================================================
 * 5. LIVE LECTURE FRAME (LOAD, INDEPENDENT PLAYBACK, MANUAL REMOVE, FULLSCREEN)
 * ============================================================================ */

async function handleLoadLectureSubmit_(evt) {
  evt.preventDefault();
  const state = getState();
  const input = byId('lecture-url-input');
  const btn = byId('btn-load-lecture');
  if (!state.user || !input) return;

  const parsed = extractLectureVideoId(input.value);
  if (!parsed.valid) {
    showToast(parsed.error, 'error');
    input.focus();
    return;
  }

  if (btn) btn.disabled = true;
  input.disabled = true;

  try {
    const sess = state.activeSession;
    if (sess && sess.session_id) {
      const res = await setSessionVideo(state.user.profile_name, sess.session_id, parsed.videoId, '');
      lastSyncedSessionVideoId = parsed.videoId;
      setActiveSession(res.session);
    }

    await mountOrCueLectureVideo_(parsed.videoId);
    input.value = '';
    showToast(
      sess && sess.session_id
        ? `Lecture loaded into Study Session ${sess.session_id}.`
        : 'Lecture loaded in workspace.',
      'success',
      2400
    );

    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not load lecture link.', 'error');
  } finally {
    if (btn) btn.disabled = false;
    input.disabled = false;
  }
}

async function handleRemoveLectureClick_() {
  const state = getState();
  const btn = byId('btn-remove-lecture');
  if (!state.user) return;

  if (btn) btn.disabled = true;

  try {
    destroyVideoPlayer_();
    loadedVideoId = '';
    lastSyncedSessionVideoId = '';
    lastKnownVideoSec = 0;
    isVideoPlaying = false;

    const sess = state.activeSession;
    if (sess && sess.session_id && sess.video_id) {
      const res = await clearSessionVideo(state.user.profile_name, sess.session_id);
      setActiveSession(res.session);
    }

    renderStudyTimerStrip_();
    showToast('Lecture video removed from workspace.', 'info', 2200);
    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not remove lecture video.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function ensureVideoPlayerApi_() {
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (playerApiPromise) return playerApiPromise;

  playerApiPromise = new Promise((resolve, reject) => {
    const previousReady = window.onYouTubeIframeAPIReady;
    const timeout = window.setTimeout(() => {
      reject(new Error('Lecture player engine timed out.'));
    }, 15000);

    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      if (typeof previousReady === 'function') {
        try { previousReady(); } catch { /* ignore */ }
      }
      resolve(window.YT);
    };

    const existing = document.querySelector('script[data-lecture-api="true"]');
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.dataset.lectureApi = 'true';
      script.addEventListener('error', () => {
        window.clearTimeout(timeout);
        playerApiPromise = null;
        reject(new Error('Could not load lecture player script.'));
      });
      document.head.appendChild(script);
    }
  });

  return playerApiPromise;
}

async function mountOrCueLectureVideo_(videoId) {
  if (!videoId) return;
  if (videoId === loadedVideoId && videoPlayer) {
    setHidden('btn-remove-lecture', false);
    return;
  }

  const mount = byId('lecture-player-mount');
  const emptyState = byId('lecture-empty-state');
  if (!mount) return;

  setHidden(emptyState, true);
  setHidden(mount, false);
  setHidden('btn-remove-lecture', false);

  try {
    const YT = await ensureVideoPlayerApi_();

    if (videoPlayer && typeof videoPlayer.cueVideoById === 'function') {
      loadedVideoId = videoId;
      lastKnownVideoSec = 0;
      isVideoPlaying = false;
      videoPlayer.cueVideoById(videoId);
      renderStudyTimerStrip_();
      return;
    }

    clearChildren(mount);
    const targetDiv = el('div', { id: 'lecture-iframe-target' });
    mount.appendChild(targetDiv);

    const playerVars = {
      rel: 0,
      modestbranding: 1,
      playsinline: 1,
      fs: 1,
      enablejsapi: 1
    };
    if (window.location.origin && window.location.origin.startsWith('http')) {
      playerVars.origin = window.location.origin;
    }

    loadedVideoId = videoId;
    lastKnownVideoSec = 0;

    videoPlayer = new YT.Player(targetDiv, {
      host: 'https://www.youtube-nocookie.com',
      videoId,
      width: '100%',
      height: '100%',
      playerVars,
      events: {
        onStateChange: (evt) => {
          isVideoPlaying = evt.data === 1;
          updateLocalVideoTimeDisplay_();
          renderStudyTimerStrip_();
        },
        onError: () => {
          showToast('This lecture link cannot be embedded or is invalid.', 'error', 4200);
        }
      }
    });
  } catch {
    clearChildren(mount);
    mount.appendChild(
      el('iframe', {
        attrs: {
          src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?rel=0&playsinline=1`,
          title: 'Live Lecture Player',
          allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen',
          allowfullscreen: true,
          referrerpolicy: 'strict-origin-when-cross-origin'
        }
      })
    );
    loadedVideoId = videoId;
  }

  renderStudyTimerStrip_();
}

function destroyVideoPlayer_() {
  if (videoPlayer && typeof videoPlayer.destroy === 'function') {
    try { videoPlayer.destroy(); } catch { /* ignore */ }
  }
  videoPlayer = null;
  isVideoPlaying = false;
  lastKnownVideoSec = 0;

  const mount = byId('lecture-player-mount');
  if (mount) {
    clearChildren(mount);
    setHidden(mount, true);
  }
  setHidden('lecture-empty-state', false);
  setHidden('lecture-stage-overlay', true);
  setHidden('btn-remove-lecture', true);

  const timeEl = byId('lecture-my-time');
  if (timeEl) timeEl.textContent = '00:00';
}

function startVideoTimeTicker_() {
  if (videoTimeTickerId) return;
  videoTimeTickerId = window.setInterval(updateLocalVideoTimeDisplay_, 1000);
}

function updateLocalVideoTimeDisplay_() {
  if (!videoPlayer || typeof videoPlayer.getCurrentTime !== 'function') return;
  try {
    const raw = Number(videoPlayer.getCurrentTime());
    if (Number.isFinite(raw) && raw >= 0) {
      lastKnownVideoSec = Math.floor(raw);
      const label = byId('lecture-my-time');
      if (label) label.textContent = formatDurationSec(lastKnownVideoSec);
    }
  } catch {
    // Player still initializing
  }
}

async function handleToggleFullscreen_() {
  const stage = byId('lecture-stage');
  if (!stage) return;

  try {
    const isFull = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    if (!isFull) {
      if (stage.requestFullscreen) await stage.requestFullscreen();
      else if (stage.webkitRequestFullscreen) stage.webkitRequestFullscreen();
      else showToast('Fullscreen is not supported on this browser.', 'info');
    } else {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    }
  } catch {
    showToast('Tap the fullscreen icon inside the video controls if blocked.', 'info');
  }
}

function updateFullscreenButtonLabel_() {
  const btn = byId('btn-lecture-fullscreen');
  const span = btn ? btn.querySelector('span') : null;
  if (!span) return;
  const isFull = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  span.textContent = isFull ? 'Exit Fullscreen' : 'Fullscreen';
}

/* ============================================================================
 * 6. NOTES REVISION DESK (NO-CAP UPLOAD, SEARCHABLE A->Z LIBRARY, REMOVE PDF)
 * ============================================================================ */

async function loadPdfJsLib_() {
  if (pdfjsLibPromise) return pdfjsLibPromise;

  pdfjsLibPromise = import(CONFIG.PDFJS_MODULE_URL)
    .then((mod) => {
      const lib = mod.default || mod;
      if (lib && lib.GlobalWorkerOptions) {
        lib.GlobalWorkerOptions.workerSrc = CONFIG.PDFJS_WORKER_URL;
      }
      return lib;
    })
    .catch(() => {
      pdfjsLibPromise = null;
      throw new Error('PDF viewer engine could not load. Check vendor/pdfjs/pdf.mjs and vendor/pdfjs/pdf.worker.mjs.');
    });

  return pdfjsLibPromise;
}

function openPdfDropdown_() {
  setHidden('pdf-dropdown-menu', false);
  const input = byId('pdf-search-input');
  if (input) input.setAttribute('aria-expanded', 'true');
}

function closePdfDropdown_() {
  setHidden('pdf-dropdown-menu', true);
  const input = byId('pdf-search-input');
  if (input) input.setAttribute('aria-expanded', 'false');
}

function renderPdfDropdownList_() {
  const listEl = byId('pdf-dropdown-list');
  const searchInput = byId('pdf-search-input');
  if (!listEl) return;

  const query = String(searchInput?.value || '').trim().toLowerCase();
  const pdfs = getState().drivePdfs || [];

  // Already sorted A -> Z in state.js; filter cleanly by search query
  const matches = query
    ? pdfs.filter((f) => String(f.filename || '').toLowerCase().includes(query))
    : pdfs;

  clearChildren(listEl);

  if (pdfs.length === 0) {
    listEl.appendChild(
      el('li', { className: 'task-empty-msg', text: 'No PDFs uploaded yet. Click "Upload PDF" to add notes.' })
    );
    return;
  }

  if (matches.length === 0) {
    listEl.appendChild(
      el('li', { className: 'task-empty-msg', text: `No uploaded PDFs matching "${searchInput.value.trim()}".` })
    );
    return;
  }

  for (const file of matches) {
    const isCurrent = file.drive_file_id === activePdfDriveId;
    const itemBtn = el(
      'button',
      {
        className: `pdf-dropdown-item ${isCurrent ? 'is-active' : ''}`.trim(),
        props: { type: 'button', title: file.filename },
        attrs: { role: 'option', 'aria-selected': isCurrent ? 'true' : 'false' },
        events: {
          click: () => handleSelectLibraryPdf_(file)
        }
      },
      el('span', { className: 'pdf-dropdown-name', text: file.filename }),
      el('span', { className: 'pdf-dropdown-size', text: formatBytes(file.size_bytes) })
    );

    listEl.appendChild(el('li', {}, itemBtn));
  }
}

async function handleSelectLibraryPdf_(fileRec) {
  const state = getState();
  if (!state.user || !fileRec) return;

  closePdfDropdown_();

  if (isTransferringPdf) {
    showToast('Please wait for the current PDF transfer to finish.', 'info');
    return;
  }

  try {
    const sess = state.activeSession;
    if (sess && sess.session_id) {
      const res = await selectSessionPdf(state.user.profile_name, sess.session_id, fileRec.drive_file_id);
      lastSyncedSessionPdfId = fileRec.drive_file_id;
      if (res.session) setActiveSession(res.session);
    }

    await loadPdfByDriveId_(fileRec.drive_file_id, fileRec.filename, fileRec.size_bytes);
    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not open selected PDF.', 'error');
  }
}

async function handlePdfFileSelected_(file) {
  const state = getState();
  if (!state.user) return;

  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Please choose a valid .pdf file.', 'error');
    return;
  }

  if (activeTransferController) activeTransferController.abort();
  activeTransferController = new AbortController();
  isTransferringPdf = true;

  const btnUpload = byId('btn-upload-pdf');
  if (btnUpload) btnUpload.disabled = true;

  showTransferProgress_(`Uploading "${file.name}" (${formatBytes(file.size)})...`, 0);

  try {
    const localBytes = new Uint8Array(await file.arrayBuffer());
    const activeSessionId = state.activeSession?.session_id || '';

    const res = await uploadDrivePdf(
      state.user.profile_name,
      activeSessionId,
      file,
      (prog) => {
        showTransferProgress_(
          `Uploading "${file.name}" (${formatBytes(prog.loaded)} / ${formatBytes(prog.total)})...`,
          prog.percent
        );
      },
      activeTransferController.signal
    );

    cachePdfBytesInRam(res.pdf_drive_id, localBytes);
    if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
    if (res.session) {
      lastSyncedSessionPdfId = res.pdf_drive_id;
      setActiveSession(res.session);
    }

    await openPdfBytesInCanvas_(res.pdf_drive_id, localBytes, res.pdf_filename);
    showToast(`"${res.pdf_filename}" uploaded and added to PDF library.`, 'success', 3200);

    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    if (err.code !== 'ABORTED') {
      showToast(err.message || 'PDF upload failed. Please retry.', 'error', 4600);
    }
  } finally {
    isTransferringPdf = false;
    activeTransferController = null;
    setHidden('pdf-transfer-wrap', true);
    if (btnUpload) btnUpload.disabled = false;
  }
}

async function handleRemovePdfClick_() {
  const state = getState();
  const btn = byId('btn-remove-pdf');
  if (!state.user) return;

  if (activeTransferController) {
    activeTransferController.abort();
    activeTransferController = null;
    isTransferringPdf = false;
    setHidden('pdf-transfer-wrap', true);
  }

  if (btn) btn.disabled = true;

  try {
    destroyPdfDocument_();
    lastSyncedSessionPdfId = '';

    const sess = state.activeSession;
    if (sess && sess.session_id && sess.pdf_drive_id) {
      const res = await clearSessionPdf(state.user.profile_name, sess.session_id);
      if (res.session) setActiveSession(res.session);
      if (Array.isArray(res.drive_pdfs)) setDrivePdfs(res.drive_pdfs);
    }

    renderPdfDropdownList_();
    renderStudyTimerStrip_();
    showToast('PDF removed from workspace. Re-open anytime from the A–Z search bar.', 'info', 2800);
    if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
  } catch (err) {
    showToast(err.message || 'Could not remove PDF.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadPdfByDriveId_(driveFileId, filename, sizeBytes) {
  const state = getState();
  if (!driveFileId || !state.user) return;
  if (driveFileId === activePdfDriveId && activePdfDoc) return;
  if (isTransferringPdf) return;

  const cached = getCachedPdfBytes(driveFileId);
  if (cached) {
    await openPdfBytesInCanvas_(driveFileId, cached, filename);
    return;
  }

  if (activeTransferController) activeTransferController.abort();
  activeTransferController = new AbortController();
  isTransferringPdf = true;

  showTransferProgress_(
    `Streaming "${filename || 'Notes.pdf'}"${sizeBytes ? ` (${formatBytes(sizeBytes)})` : ''}...`,
    0
  );

  try {
    const bytes = await downloadDrivePdf(
      state.user.profile_name,
      driveFileId,
      sizeBytes,
      (prog) => {
        showTransferProgress_(
          `Streaming "${filename || 'Notes.pdf'}" (${formatBytes(prog.loaded)}${prog.total ? ` / ${formatBytes(prog.total)}` : ''})...`,
          prog.percent
        );
      },
      activeTransferController.signal
    );

    cachePdfBytesInRam(driveFileId, bytes);
    await openPdfBytesInCanvas_(driveFileId, bytes, filename);
  } catch (err) {
    if (err.code !== 'ABORTED') {
      showToast(err.message || 'Could not load PDF.', 'error', 4200);
    }
  } finally {
    isTransferringPdf = false;
    activeTransferController = null;
    setHidden('pdf-transfer-wrap', true);
  }
}

async function openPdfBytesInCanvas_(driveFileId, uint8Bytes, filename) {
  const pdfjsLib = await loadPdfJsLib_();
  destroyPdfDocument_();

  const loadingTask = pdfjsLib.getDocument({
    data: uint8Bytes.slice(0),
    isEvalSupported: false,
    useSystemFonts: false
  });

  const doc = await loadingTask.promise;
  activePdfDoc = doc;
  activePdfDriveId = driveFileId;
  activePdfFilename = String(filename || 'Notes.pdf');
  pdfCurrentPage = 1;
  pdfTotalPages = doc.numPages;
  pdfZoom = 1.0;

  setHidden('pdf-empty-state', true);
  setHidden('pdf-canvas', false);
  setHidden('btn-remove-pdf', false);

  syncPdfControlsState_();
  renderPdfDropdownList_();
  renderStudyTimerStrip_();

  await queuePdfPageRender_(1);
}

function goToPdfPage_(targetPage) {
  if (!activePdfDoc || pdfTotalPages <= 0) return;
  const clamped = Math.max(1, Math.min(pdfTotalPages, Math.floor(targetPage)));
  if (clamped === pdfCurrentPage) {
    syncPdfControlsState_();
    return;
  }

  pdfCurrentPage = clamped;
  syncPdfControlsState_();
  queuePdfPageRender_(clamped);

  const viewport = byId('pdf-viewport');
  if (viewport) viewport.scrollTop = 0;

  if (callbacks.onImmediatePoll) callbacks.onImmediatePoll();
}

function setPdfZoom_(nextZoom) {
  if (!activePdfDoc) return;
  pdfZoom = Math.max(0.6, Math.min(2.4, Math.round(nextZoom * 100) / 100));
  syncPdfControlsState_();
  queuePdfPageRender_(pdfCurrentPage);
}

async function queuePdfPageRender_(pageNumber) {
  if (!activePdfDoc) return;

  if (currentRenderTask) {
    pendingRenderPage = pageNumber;
    try { currentRenderTask.cancel(); } catch { /* ignore */ }
    return;
  }

  await renderPdfPageToCanvas_(pageNumber);
}

async function renderPdfPageToCanvas_(pageNumber) {
  const canvas = byId('pdf-canvas');
  const viewportEl = byId('pdf-viewport');
  if (!activePdfDoc || !canvas || !viewportEl) return;

  try {
    const page = await activePdfDoc.getPage(pageNumber);
    const unscaled = page.getViewport({ scale: 1 });
    const availW = Math.max(260, viewportEl.clientWidth - 28);
    const cssScale = Math.max(0.4, (availW / unscaled.width) * pdfZoom);
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    const displayVp = page.getViewport({ scale: cssScale });
    const outputVp = page.getViewport({ scale: cssScale * dpr });

    canvas.width = Math.floor(outputVp.width);
    canvas.height = Math.floor(outputVp.height);
    canvas.style.width = `${Math.floor(displayVp.width)}px`;
    canvas.style.height = `${Math.floor(displayVp.height)}px`;

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const task = page.render({ canvasContext: ctx, viewport: outputVp });
    currentRenderTask = task;

    await task.promise;
    currentRenderTask = null;

    canvas.setAttribute('aria-label', `${activePdfFilename} — Page ${pageNumber} of ${pdfTotalPages}`);

    if (pendingRenderPage !== null && pendingRenderPage !== pageNumber) {
      const next = pendingRenderPage;
      pendingRenderPage = null;
      await renderPdfPageToCanvas_(next);
    } else {
      pendingRenderPage = null;
    }
  } catch (err) {
    currentRenderTask = null;
    if (err && err.name === 'RenderingCancelledException') {
      if (pendingRenderPage !== null) {
        const next = pendingRenderPage;
        pendingRenderPage = null;
        await renderPdfPageToCanvas_(next);
      }
      return;
    }
    showToast('Could not render PDF page cleanly.', 'error');
  }
}

function destroyPdfDocument_() {
  if (currentRenderTask) {
    try { currentRenderTask.cancel(); } catch { /* ignore */ }
    currentRenderTask = null;
  }
  pendingRenderPage = null;

  if (activePdfDoc && typeof activePdfDoc.destroy === 'function') {
    try { activePdfDoc.destroy(); } catch { /* ignore */ }
  }
  activePdfDoc = null;
  activePdfDriveId = '';
  activePdfFilename = '';
  pdfCurrentPage = 1;
  pdfTotalPages = 0;
  pdfZoom = 1.0;

  const canvas = byId('pdf-canvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
    setHidden(canvas, true);
  }
  setHidden('pdf-empty-state', false);
  setHidden('btn-remove-pdf', true);
  syncPdfControlsState_();
}

function syncPdfControlsState_() {
  const hasDoc = Boolean(activePdfDoc && pdfTotalPages > 0);
  const btnPrev = byId('btn-pdf-prev');
  const btnNext = byId('btn-pdf-next');
  const pageInput = byId('pdf-page-input');
  const pageTotalEl = byId('pdf-page-total');
  const btnZoomOut = byId('btn-pdf-zoom-out');
  const btnZoomIn = byId('btn-pdf-zoom-in');
  const zoomLabel = byId('pdf-zoom-label');
  const btnExplain = byId('btn-explain-page');

  if (btnPrev) btnPrev.disabled = !hasDoc || pdfCurrentPage <= 1;
  if (btnNext) btnNext.disabled = !hasDoc || pdfCurrentPage >= pdfTotalPages;
  if (pageInput) {
    pageInput.disabled = !hasDoc;
    pageInput.max = String(Math.max(1, pdfTotalPages));
    pageInput.value = String(hasDoc ? pdfCurrentPage : 1);
  }
  if (pageTotalEl) pageTotalEl.textContent = String(pdfTotalPages);
  if (btnZoomOut) btnZoomOut.disabled = !hasDoc || pdfZoom <= 0.6;
  if (btnZoomIn) btnZoomIn.disabled = !hasDoc || pdfZoom >= 2.4;
  if (zoomLabel) zoomLabel.textContent = `${Math.round(pdfZoom * 100)}%`;
  if (btnExplain) btnExplain.disabled = !hasDoc;
}

function showTransferProgress_(labelText, percent) {
  setHidden('pdf-transfer-wrap', false);
  const label = byId('pdf-transfer-label');
  const pct = byId('pdf-transfer-pct');
  const bar = byId('pdf-transfer-bar');

  if (label) label.textContent = labelText;
  if (pct) pct.textContent = `${percent}%`;
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

function clearWorkspaceMediaLocal_() {
  destroyVideoPlayer_();
  destroyPdfDocument_();
  loadedVideoId = '';
  lastSyncedSessionVideoId = '';
  lastSyncedSessionPdfId = '';
  renderPdfDropdownList_();
  renderStudyTimerStrip_();
}

/* ============================================================================
 * 7. REMOTE SESSION MEDIA SYNC & LIVE UI RENDERERS
 * ============================================================================ */

function syncRemoteSessionMedia_() {
  const sess = getState().activeSession;
  if (!sess || !sess.session_id) return;

  // Video changed remotely (or cleared remotely by partner)
  const remoteVideo = String(sess.video_id || '');
  if (remoteVideo !== lastSyncedSessionVideoId) {
    lastSyncedSessionVideoId = remoteVideo;
    if (remoteVideo && remoteVideo !== loadedVideoId) {
      mountOrCueLectureVideo_(remoteVideo);
    } else if (!remoteVideo && loadedVideoId) {
      destroyVideoPlayer_();
      loadedVideoId = '';
      renderStudyTimerStrip_();
    }
  }

  // PDF changed remotely (or cleared remotely by partner)
  const remotePdf = String(sess.pdf_drive_id || '');
  if (remotePdf !== lastSyncedSessionPdfId) {
    lastSyncedSessionPdfId = remotePdf;
    if (remotePdf && remotePdf !== activePdfDriveId && !isTransferringPdf) {
      loadPdfByDriveId_(remotePdf, sess.pdf_filename, sess.pdf_size_bytes);
    } else if (!remotePdf && activePdfDriveId && !isTransferringPdf) {
      destroyPdfDocument_();
      renderPdfDropdownList_();
      renderStudyTimerStrip_();
    }
  }
}

function renderSessionUi_() {
  const state = getState();
  const sess = state.activeSession;
  const peersOnline = state.presence.filter((p) => !p.is_self && p.is_online);

  renderTopbarSessionPill_(sess, peersOnline);
  renderRailSessionPanel_(state, sess);
  renderLecturePresence_(sess, peersOnline);
  renderPdfPresence_(sess, peersOnline);
  renderStudyTimerStrip_();
}

function renderTopbarSessionPill_(sess, peersOnline) {
  const dot = byId('topbar-session-dot');
  const label = byId('topbar-session-label');
  if (!dot || !label) return;

  if (!sess || !sess.session_id) {
    dot.className = 'status-dot status-dot--offline';
    label.textContent = 'Study Session · Inactive';
    return;
  }

  if (peersOnline.length > 0) {
    dot.className = 'status-dot status-dot--live';
    const names = peersOnline.map((p) => p.profile_name).join(', ');
    label.textContent = `Study Session ${sess.session_id} · ${names} LIVE`;
  } else {
    dot.className = 'status-dot status-dot--synced';
    label.textContent = `Study Session · ${sess.session_id} (Tap to copy)`;
  }
}

function renderLecturePresence_(sess, peersOnline) {
  const pill = byId('lecture-live-pill');
  const textEl = byId('lecture-live-text');
  const overlay = byId('lecture-stage-overlay');
  const overlayText = byId('lecture-overlay-text');

  if (!pill || !textEl) return;

  if (!sess || !sess.session_id) {
    pill.classList.add('is-idle');
    textEl.textContent = 'No active Study Session';
    setHidden(overlay, true);
    return;
  }

  if (peersOnline.length === 0) {
    pill.classList.add('is-idle');
    textEl.textContent = `${sess.session_id} · Waiting for student`;
    setHidden(overlay, true);
    return;
  }

  pill.classList.remove('is-idle');
  const summary = peersOnline.map((p) => {
    const timeStr = formatDurationSec(p.video_time_sec);
    if (p.activity_mode === 'watching') return `${p.profile_name} · ${timeStr}`;
    if (p.activity_mode === 'revising') return `${p.profile_name} · Notes p.${p.pdf_page} (${timeStr})`;
    return `${p.profile_name} · Live (${timeStr})`;
  }).join('  |  ');

  textEl.textContent = summary;

  if (overlay && overlayText) {
    overlayText.textContent = summary;
    setHidden(overlay, !loadedVideoId);
  }
}

function renderPdfPresence_(sess, peersOnline) {
  const pill = byId('pdf-live-pill');
  const textEl = byId('pdf-live-text');
  if (!pill || !textEl) return;

  if (!sess || !sess.session_id) {
    pill.classList.add('is-idle');
    textEl.textContent = 'Student page status';
    return;
  }

  if (peersOnline.length === 0) {
    pill.classList.add('is-idle');
    textEl.textContent = `${sess.session_id} · Waiting for student`;
    return;
  }

  pill.classList.remove('is-idle');
  textEl.textContent = peersOnline.map((p) => {
    const totalStr = p.pdf_total_pages > 0 ? ` / ${p.pdf_total_pages}` : '';
    return `${p.profile_name} · Page ${p.pdf_page}${totalStr}`;
  }).join('  |  ');
}

function renderRailSessionPanel_(state, sess) {
  const badge = byId('rail-session-code-badge');
  const btnDelete = byId('btn-delete-session');
  const listEl = byId('rail-live-activity-list');

  const hasActiveSession = Boolean(sess && sess.session_id);
  if (badge) badge.textContent = hasActiveSession ? sess.session_id : 'Inactive';
  setHidden(btnDelete, !hasActiveSession);

  if (!listEl) return;
  clearChildren(listEl);

  const students = state.students || [];
  if (students.length === 0) {
    listEl.appendChild(
      el('li', {
        className: 'field-hint',
        text: 'No students added yet. Tap "+ Add Student" to connect by name.'
      })
    );
    return;
  }

  const sessionPresMap = new Map();
  for (const p of state.presence) {
    if (!p.is_self) {
      sessionPresMap.set(p.profile_name.toLowerCase(), p);
    }
  }

  // Sort LIVE students to the top for instant visibility
  const sortedStudents = [...students].sort((a, b) => {
    const aLive = Boolean(sessionPresMap.get(a.profile_name.toLowerCase())?.is_online || a.is_online);
    const bLive = Boolean(sessionPresMap.get(b.profile_name.toLowerCase())?.is_online || b.is_online);
    if (aLive !== bLive) return aLive ? -1 : 1;
    return a.profile_name.toLowerCase().localeCompare(b.profile_name.toLowerCase());
  });

  for (const st of sortedStudents) {
    const sPres = sessionPresMap.get(st.profile_name.toLowerCase());
    const globalLive = st.live_status || null;
    const isOnline = Boolean((sPres && sPres.is_online) || st.is_online);

    let subText = 'Offline';
    if (sPres && sPres.is_online) {
      subText = sPres.activity_mode === 'watching'
        ? `LIVE · Lecture ${formatDurationSec(sPres.video_time_sec)}`
        : sPres.activity_mode === 'revising'
          ? `LIVE · Notes p.${sPres.pdf_page}`
          : 'LIVE · In this Study Session';
    } else if (st.is_online && globalLive) {
      if (globalLive.session_id) {
        subText = `LIVE · Session ${globalLive.session_id}`;
      } else if (globalLive.activity_mode === 'watching') {
        subText = `LIVE · Watching (${formatDurationSec(globalLive.video_time_sec)})`;
      } else if (globalLive.activity_mode === 'revising') {
        subText = `LIVE · Revising Notes`;
      } else {
        subText = 'LIVE · Active now';
      }
    }

    const row = el(
      'li',
      { className: 'rail-student-item' },
      el(
        'div',
        { className: 'rail-student-info' },
        el('span', {
          className: `status-dot ${isOnline ? 'status-dot--live' : 'status-dot--offline'}`,
          attrs: { 'aria-hidden': 'true' }
        }),
        el(
          'div',
          {},
          el('div', { className: 'rail-student-name', text: st.profile_name }),
          el('div', { className: 'field-hint', text: subText })
        )
      ),
      el('button', {
        className: 'btn btn--subtle btn--xs',
        props: { type: 'button' },
        text: 'Session',
        events: {
          click: () => openDirectStudentSession(st.profile_name)
        }
      })
    );

    listEl.appendChild(row);
  }
}

export function renderStudyTimerStrip_() {
  const minsEl = byId('rail-today-study-mins');
  const statePill = byId('rail-timer-state-pill');
  const toggleBtn = byId('btn-toggle-study-timer');
  const state = getState();
  const evalState = evaluateSmartStudyTimer();

  if (minsEl) {
    minsEl.textContent = formatMinutesHuman(getTodayStudyMinutes());
  }
  if (statePill) {
    statePill.textContent = evalState.label;
    statePill.classList.toggle('is-counting', evalState.shouldCount);
  }
  if (toggleBtn) {
    toggleBtn.textContent = state.ui.studyTimerPaused ? 'Resume' : 'Pause';
  }
}