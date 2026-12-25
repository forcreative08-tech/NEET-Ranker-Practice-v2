/**
 * ============================================================================
 * NEET RANKER v2 — Pure RAM-Isolated Reactive State Store
 * ============================================================================
 * Strict Isolation Contract:
 * - Zero localStorage, sessionStorage, cookies, IndexedDB, or disk caches.
 * - All user data, Admin tokens, streamed PDFs, and ephemeral doubts exist
 *   strictly in volatile browser RAM and vanish cleanly on switch or tab close.
 * ============================================================================
 */

import { CONFIG } from './config.js';
import { countDaysInclusive, formatMsToYmd } from './dom.js';

function createInitialStore() {
  return {
    user: null,
    admin: {
      isAdmin: false,
      token: '',
      profiles: []
    },

    tasks: [],               // Active + archived tasks (never hard-deleted by students)
    students: [],            // [{ profile_name, exam_name, is_online, live_status }]
    leaderboard: [],         // Ranked self + added students (Profile view only)
    studyComparison: {
      dates: [],
      series: []
    },
    sessions: [],            // Active Study Sessions this student belongs to
    drivePdfs: [],           // Alphabetical (A -> Z) Drive PDF library

    // Active Live Study Session State
    activeSession: null,     // { session_id, host_name, members, video_id, video_title, pdf_drive_id, pdf_filename, pdf_size_bytes }
    presence: [],            // Fast RAM-cached live members in active Study Session
    e2eeKeys: [],            // Active public keys of Study Session members
    lastWipeNonce: '',

    // Ephemeral UI & Session Runtime State
    ui: {
      activeView: 'workspace',     // 'workspace' | 'profile'
      selectedDateYmd: '',
      filterYear: 'ALL',
      filterMonth: 'ALL',
      graphUnit: 'minutes',        // 'minutes' | 'hours'
      doubtMode: 'default',        // 'default' (square, middle) | 'retain' (tick)
      attachedPdfPage: null,
      studyTimerPaused: false,
      timerCounting: false,
      timerSourceLabel: 'Paused · Open Lecture or Notes',
      openDoubtQueueCount: 0
    },

    // Network-Synced Monotonic Clock Anchor
    clock: {
      synced: false,
      serverBaseMs: Date.now(),
      perfBaseMs: performance.now(),
      lastSyncPerfMs: 0,
      rttMs: 0
    },

    // RAM-only PDF binary cache (driveFileId -> Uint8Array), wiped on logout
    pdfMemoryCache: new Map()
  };
}

let store = createInitialStore();
const listeners = new Set();

/* ============================================================================
 * SUBSCRIPTION & CORE ACCESSORS
 * ============================================================================ */

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emit(topic = 'all') {
  for (const listener of listeners) {
    try {
      listener(topic, store);
    } catch (err) {
      console.error('[NEET Ranker State Error]', err);
    }
  }
}

export function getState() {
  return store;
}

export function wipeAllState() {
  store.pdfMemoryCache.clear();
  const prevClock = { ...store.clock };
  store = createInitialStore();
  // Retain verified network clock sync (contains zero user data)
  store.clock = prevClock;
  emit('all');
}

/* ============================================================================
 * MONOTONIC SERVER CLOCK SYNC
 * ============================================================================ */

export function syncServerClock(serverNowMs, requestStartPerfMs, requestEndPerfMs) {
  const srv = Number(serverNowMs);
  if (!Number.isFinite(srv) || srv <= 0) return;

  const rttMs = Math.max(0, requestEndPerfMs - requestStartPerfMs);
  const estimatedNowAtArrival = srv + Math.round(rttMs / 2);

  store.clock = {
    synced: true,
    serverBaseMs: estimatedNowAtArrival,
    perfBaseMs: requestEndPerfMs,
    lastSyncPerfMs: requestEndPerfMs,
    rttMs: Math.round(rttMs)
  };
  emit('clock');
}

export function getSyncedNowMs() {
  const elapsed = performance.now() - store.clock.perfBaseMs;
  return Math.round(store.clock.serverBaseMs + elapsed);
}

export function getServerTodayYmd() {
  return formatMsToYmd(getSyncedNowMs(), CONFIG.TIMEZONE);
}

/* ============================================================================
 * MUTATORS
 * ============================================================================ */

export function setUser(userObj) {
  store.user = userObj ? { ...userObj } : null;
  if (store.user && !store.ui.selectedDateYmd) {
    store.ui.selectedDateYmd = pickDefaultSelectedDate_(store.user);
  }
  emit('auth');
}

export function setAdminSession(isAdmin, token = '') {
  store.admin = {
    ...store.admin,
    isAdmin: Boolean(isAdmin && token),
    token: isAdmin ? String(token || '') : ''
  };
  emit('admin');
}

export function setAdminProfiles(profiles) {
  store.admin = {
    ...store.admin,
    profiles: Array.isArray(profiles) ? profiles.map((p) => ({ ...p })) : []
  };
  emit('admin');
}

export function hydrateDashboard(data) {
  if (data.user) {
    store.user = { ...data.user };
  }
  if (Array.isArray(data.tasks)) {
    store.tasks = data.tasks.map((t) => ({ ...t }));
  }
  if (Array.isArray(data.students)) {
    store.students = data.students.map((s) => ({ ...s }));
  }
  if (Array.isArray(data.leaderboard)) {
    store.leaderboard = data.leaderboard.map((row) => ({ ...row }));
  }
  if (data.study_comparison) {
    store.studyComparison = {
      dates: Array.isArray(data.study_comparison.dates) ? [...data.study_comparison.dates] : [],
      series: Array.isArray(data.study_comparison.series) ? data.study_comparison.series.map((s) => ({ ...s })) : []
    };
  }
  if (Array.isArray(data.sessions)) {
    store.sessions = data.sessions.map((s) => ({ ...s }));
  }
  if (Array.isArray(data.drive_pdfs)) {
    store.drivePdfs = sortDrivePdfs_(data.drive_pdfs);
  }

  if (store.user && !store.ui.selectedDateYmd) {
    store.ui.selectedDateYmd = pickDefaultSelectedDate_(store.user);
  }

  emit('dashboard');
}

export function setDrivePdfs(pdfs) {
  if (!Array.isArray(pdfs)) return;
  store.drivePdfs = sortDrivePdfs_(pdfs);
  emit('pdfs');
}

export function applyGlobalLiveStudents(liveMap) {
  if (!liveMap || typeof liveMap !== 'object') return;
  store.students = store.students.map((st) => {
    const key = st.profile_name.toLowerCase();
    const live = liveMap[key] || null;
    return {
      ...st,
      is_online: Boolean(live),
      live_status: live
    };
  });
  emit('live_students');
}

export function upsertTask(taskObj) {
  const idx = store.tasks.findIndex((t) => t.task_id === taskObj.task_id);
  if (idx >= 0) {
    store.tasks[idx] = { ...store.tasks[idx], ...taskObj };
  } else {
    store.tasks.push({ ...taskObj });
  }
  emit('tasks');
}

export function patchTask(taskId, patch) {
  const idx = store.tasks.findIndex((t) => t.task_id === taskId);
  if (idx >= 0) {
    store.tasks[idx] = { ...store.tasks[idx], ...patch };
    emit('tasks');
  }
}

export function setActiveSession(sessionObj) {
  store.activeSession = sessionObj ? { ...sessionObj } : null;
  if (!sessionObj) {
    store.presence = [];
    store.e2eeKeys = [];
    store.lastWipeNonce = '';
  } else {
    const idx = store.sessions.findIndex((s) => s.session_id === sessionObj.session_id);
    if (idx >= 0) {
      store.sessions[idx] = { ...sessionObj };
    } else {
      store.sessions.unshift({ ...sessionObj });
    }
  }
  emit('session');
}

export function removeSessionFromList(sessionId) {
  store.sessions = store.sessions.filter((s) => s.session_id !== sessionId);
  if (store.activeSession && store.activeSession.session_id === sessionId) {
    store.activeSession = null;
    store.presence = [];
    store.e2eeKeys = [];
    store.lastWipeNonce = '';
  }
  emit('session');
}

export function applySessionPoll(data) {
  if (data.session) {
    store.activeSession = { ...data.session };
  }
  if (Array.isArray(data.presence)) {
    store.presence = data.presence.map((p) => ({ ...p }));
  }
  if (Array.isArray(data.e2ee_keys)) {
    store.e2eeKeys = data.e2ee_keys.map((k) => ({ ...k }));
  }
  if (data.live_students && typeof data.live_students === 'object') {
    store.students = store.students.map((st) => {
      const key = st.profile_name.toLowerCase();
      const live = data.live_students[key] || null;
      return {
        ...st,
        is_online: Boolean(live),
        live_status: live
      };
    });
  }
  emit('presence');
  emit('live_students');
}

export function setLastWipeNonce(nonce) {
  store.lastWipeNonce = String(nonce || '');
}

export function incrementTodayStudyMinutesLocal(deltaMins) {
  const mins = Number(deltaMins) || 0;
  if (mins <= 0) return;

  const today = getServerTodayYmd();
  const idx = store.studyComparison.dates.indexOf(today);
  if (idx < 0) return;

  const selfSeries = store.studyComparison.series.find((s) => s.is_self);
  if (!selfSeries || !Array.isArray(selfSeries.daily_minutes)) return;

  selfSeries.daily_minutes[idx] = Math.round(((Number(selfSeries.daily_minutes[idx]) || 0) + mins) * 100) / 100;
  selfSeries.total_14d_minutes = Math.round(((Number(selfSeries.total_14d_minutes) || 0) + mins) * 100) / 100;
  emit('timer');
}

export function updateUi(partial) {
  store.ui = { ...store.ui, ...partial };
  emit('ui');
}

export function cachePdfBytesInRam(driveFileId, uint8Array) {
  if (!driveFileId || !(uint8Array instanceof Uint8Array)) return;
  if (store.pdfMemoryCache.size >= 3 && !store.pdfMemoryCache.has(driveFileId)) {
    const oldestKey = store.pdfMemoryCache.keys().next().value;
    store.pdfMemoryCache.delete(oldestKey);
  }
  store.pdfMemoryCache.set(driveFileId, uint8Array);
}

export function getCachedPdfBytes(driveFileId) {
  return store.pdfMemoryCache.get(driveFileId) || null;
}

/* ============================================================================
 * DERIVED SELECTORS
 * ============================================================================ */

export function getActiveTasks() {
  return store.tasks.filter((t) => !t.is_archived);
}

export function getTasksByDateMap(includeArchived = false) {
  const map = new Map();
  for (const t of store.tasks) {
    if (!includeArchived && t.is_archived) continue;
    if (!map.has(t.date_ymd)) map.set(t.date_ymd, []);
    map.get(t.date_ymd).push(t);
  }
  return map;
}

export function getTasksForDate(ymd) {
  return store.tasks.filter((t) => t.date_ymd === ymd && !t.is_archived);
}

export function getArchivedTasksForDate(ymd) {
  return store.tasks.filter((t) => t.date_ymd === ymd && t.is_archived);
}

export function classifyDayTasks(dayTasks) {
  const total = dayTasks.length;
  const done = dayTasks.filter((t) => t.is_done).length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  let tier = 'blank';
  let label = 'Nothing Done';
  if (total > 0 && done === total) {
    tier = 'high';
    label = 'Very Productive';
  } else if (done > 0) {
    tier = 'medium';
    label = 'Medium';
  }

  return { total, done, pct, tier, label };
}

export function getTimelineStats() {
  const start = store.user?.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
  const end = store.user?.timeline_end || CONFIG.DEFAULT_TIMELINE_END;
  const active = getActiveTasks();

  const byDate = new Map();
  let totalTasks = 0;
  let completedTasks = 0;

  for (const t of active) {
    if (t.date_ymd >= start && t.date_ymd <= end) {
      if (!byDate.has(t.date_ymd)) byDate.set(t.date_ymd, { total: 0, done: 0 });
      const entry = byDate.get(t.date_ymd);
      entry.total += 1;
      totalTasks += 1;
      if (t.is_done) {
        entry.done += 1;
        completedTasks += 1;
      }
    }
  }

  const totalDays = countDaysInclusive(start, end);
  let mediumDays = 0;
  let veryProductiveDays = 0;

  for (const entry of byDate.values()) {
    if (entry.total > 0 && entry.done === entry.total) {
      veryProductiveDays += 1;
    } else if (entry.done > 0) {
      mediumDays += 1;
    }
  }

  const blankDays = Math.max(0, totalDays - mediumDays - veryProductiveDays);
  const taskCompletionPct = totalTasks > 0
    ? Math.round((completedTasks / totalTasks) * 1000) / 10
    : 0;
  const dayScorePct = totalDays > 0
    ? Math.round(((mediumDays * 0.5 + veryProductiveDays * 1.0) / totalDays) * 1000) / 10
    : 0;

  return {
    start,
    end,
    totalDays,
    totalTasks,
    completedTasks,
    blankDays,
    mediumDays,
    veryProductiveDays,
    taskCompletionPct,
    dayScorePct
  };
}

export function getTodayStudyMinutes() {
  const today = getServerTodayYmd();
  const idx = store.studyComparison.dates.indexOf(today);
  if (idx < 0) return 0;
  const selfSeries = store.studyComparison.series.find((s) => s.is_self);
  if (!selfSeries || !Array.isArray(selfSeries.daily_minutes)) return 0;
  return Number(selfSeries.daily_minutes[idx]) || 0;
}

export function getStudentNamesList() {
  return store.students.map((s) => s.profile_name);
}

function sortDrivePdfs_(list) {
  return list
    .map((f) => ({ ...f }))
    .sort((a, b) => String(a.filename || '').toLowerCase().localeCompare(String(b.filename || '').toLowerCase()));
}

function pickDefaultSelectedDate_(user) {
  const today = getServerTodayYmd();
  const start = user.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
  const end = user.timeline_end || CONFIG.DEFAULT_TIMELINE_END;
  if (today >= start && today <= end) return today;
  return start;
}