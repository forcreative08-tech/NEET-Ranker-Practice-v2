/**
 * ============================================================================
 * NEET RANKER v2 — Profile Settings, Name-Only Students, Exclusive Rankings,
 *                  Read-Only Student Timeline Cloner, Study-Time Bar Graph
 *                  & Private Admin Profile Manager (Full Wipeout)
 * ============================================================================
 * Security & Isolation Guarantees:
 * - Zero innerHTML / outerHTML / insertAdjacentHTML / eval.
 * - Zero device storage (all student inspection, chart & admin data stays in RAM).
 * - Strict Read-Only Student Modal: zero write controls exist in the DOM and
 *   all mutations are rejected server-side by Apps Script ownership checks.
 * - Admin Profile Manager renders ONLY for server-verified Admin sessions and
 *   requires exact typed profile-name confirmation before permanent wipeout.
 * ============================================================================
 */

import { CONFIG } from './config.js';
import {
  byId,
  clearChildren,
  setHidden,
  el,
  showToast,
  formatYmdHuman,
  formatYmdShort,
  formatMinutesHuman,
  isoToLocalDatetimeInput,
  localDatetimeInputToIso,
  getInitials
} from './dom.js';
import {
  getState,
  subscribe,
  setUser,
  setAdminProfiles,
  updateUi,
  classifyDayTasks,
  getServerTodayYmd
} from './state.js';
import {
  updateProfileSettings,
  addStudent,
  getStudentTimeline,
  cloneStudentTimeline,
  adminListProfiles,
  adminWipeProfile
} from './api.js';
import {
  renderContributionGrid,
  hideDatePopover
} from './heatmap.js';

/* ============================================================================
 * MODULE-LOCAL RUNTIME STATE (PURE RAM)
 * ============================================================================ */

let isInitialized = false;
let callbacks = {
  onRefreshDashboard: null,
  onOpenStudentSession: null,
  onNavigateWorkspace: null,
  onNavigateProfile: null
};

// Active Read-Only Student Timeline Modal Data
let inspectedStudentData = null; // { student, tasks, stats, tasksByDateMap, selectedYmd }

// Interactive Bar Graph Hitboxes
let graphBarRects = [];
let lastProfileFormSyncKey = '';

// Admin Wipe Modal Runtime State
let pendingWipeTargetName = '';
let isLoadingAdminProfiles = false;

/* ============================================================================
 * 1. INITIALIZATION & PUBLIC API
 * ============================================================================ */

export function initProfile(opts = {}) {
  callbacks = {
    onRefreshDashboard: typeof opts.onRefreshDashboard === 'function' ? opts.onRefreshDashboard : null,
    onOpenStudentSession: typeof opts.onOpenStudentSession === 'function' ? opts.onOpenStudentSession : null,
    onNavigateWorkspace: typeof opts.onNavigateWorkspace === 'function' ? opts.onNavigateWorkspace : null,
    onNavigateProfile: typeof opts.onNavigateProfile === 'function' ? opts.onNavigateProfile : null
  };

  if (isInitialized) {
    renderAllProfileSections();
    return;
  }
  isInitialized = true;

  bindProfileFormEvents_();
  bindStudentModalEvents_();
  bindStudyGraphEvents_();
  bindAdminPanelEvents_();

  subscribe((topic) => {
    if (
      topic === 'all' ||
      topic === 'auth' ||
      topic === 'dashboard' ||
      topic === 'tasks' ||
      topic === 'live_students' ||
      topic === 'admin' ||
      topic === 'ui'
    ) {
      renderAllProfileSections();
    }
  });

  renderAllProfileSections();
}

export function renderAllProfileSections() {
  const state = getState();
  if (!state.user) return;

  renderProfileHeaderAndForm_(state);
  renderStudentsList_(state);
  renderProfileLeaderboardTable_(state);
  renderAdminPanel_(state);

  if (state.ui.activeView === 'profile') {
    renderStudyComparisonGraph_(state);
  }
}

export async function refreshAdminProfiles(silent = true) {
  const state = getState();
  if (!state.admin.isAdmin || !state.admin.token || isLoadingAdminProfiles) return;
  isLoadingAdminProfiles = true;

  try {
    const res = await adminListProfiles(state.admin.token);
    setAdminProfiles(res.profiles || []);
  } catch (err) {
    if (!silent) {
      showToast(err.message || 'Could not load Admin profiles list.', 'error');
    }
  } finally {
    isLoadingAdminProfiles = false;
  }
}

export function focusAddStudentInput() {
  if (callbacks.onNavigateProfile) {
    callbacks.onNavigateProfile();
  }
  window.setTimeout(() => {
    const input = byId('add-student-input');
    if (input) {
      input.scrollIntoView({ behavior: 'smooth', block: 'center' });
      input.focus();
    }
  }, 120);
}

export function resetProfileSession() {
  inspectedStudentData = null;
  graphBarRects = [];
  lastProfileFormSyncKey = '';
  pendingWipeTargetName = '';
  isLoadingAdminProfiles = false;

  const searchInput = byId('admin-search-input');
  if (searchInput) searchInput.value = '';

  closeStudentModal_();
  closeAdminWipeModal_();
  hideGraphTooltip_();
}

/* ============================================================================
 * 2. EVENT BINDINGS
 * ============================================================================ */

function bindProfileFormEvents_() {
  const btnBack = byId('btn-back-to-workspace');
  const settingsForm = byId('profile-settings-form');
  const addStudentForm = byId('add-student-form');

  if (btnBack) {
    btnBack.addEventListener('click', () => {
      if (callbacks.onNavigateWorkspace) callbacks.onNavigateWorkspace();
    });
  }

  if (settingsForm) {
    settingsForm.addEventListener('submit', handleSaveProfileSettings_);
  }

  if (addStudentForm) {
    addStudentForm.addEventListener('submit', handleAddStudentSubmit_);
  }
}

function bindStudentModalEvents_() {
  const modal = byId('modal-student-timeline');
  const btnClose = byId('btn-close-student-modal');
  const btnClone = byId('btn-clone-timeline');

  if (btnClose) btnClose.addEventListener('click', closeStudentModal_);

  if (modal) {
    modal.addEventListener('click', (evt) => {
      if (evt.target === modal) closeStudentModal_();
    });
  }

  if (btnClone) btnClone.addEventListener('click', handleCloneStudentTimeline_);

  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape') {
      const m = byId('modal-student-timeline');
      if (m && !m.classList.contains('is-hidden')) {
        closeStudentModal_();
      }
    }
  });
}

function bindStudyGraphEvents_() {
  const btnMins = byId('btn-graph-mins');
  const btnHours = byId('btn-graph-hours');
  const canvas = byId('study-graph-canvas');

  if (btnMins) {
    btnMins.addEventListener('click', () => updateUi({ graphUnit: 'minutes' }));
  }

  if (btnHours) {
    btnHours.addEventListener('click', () => updateUi({ graphUnit: 'hours' }));
  }

  if (canvas) {
    canvas.addEventListener('mousemove', handleGraphPointerMove_);
    canvas.addEventListener('mouseleave', hideGraphTooltip_);
    canvas.addEventListener('click', handleGraphPointerMove_);
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (getState().ui.activeView !== 'profile') return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => renderStudyComparisonGraph_(getState()), 160);
  });
}

function bindAdminPanelEvents_() {
  const searchInput = byId('admin-search-input');
  const btnRefresh = byId('btn-admin-refresh');
  const wipeModal = byId('modal-admin-wipe');
  const btnCloseWipe = byId('btn-close-admin-wipe');
  const btnCancelWipe = byId('btn-cancel-admin-wipe');
  const confirmInput = byId('admin-wipe-confirm-input');
  const btnConfirmWipe = byId('btn-confirm-admin-wipe');

  if (searchInput) {
    searchInput.addEventListener('input', () => renderAdminPanel_(getState()));
  }

  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      btnRefresh.disabled = true;
      await refreshAdminProfiles(false);
      btnRefresh.disabled = false;
      showToast('Admin profile list refreshed.', 'info', 1800);
    });
  }

  if (btnCloseWipe) btnCloseWipe.addEventListener('click', closeAdminWipeModal_);
  if (btnCancelWipe) btnCancelWipe.addEventListener('click', closeAdminWipeModal_);
  if (wipeModal) {
    wipeModal.addEventListener('click', (evt) => {
      if (evt.target === wipeModal) closeAdminWipeModal_();
    });
  }

  if (confirmInput && btnConfirmWipe) {
    confirmInput.addEventListener('input', () => {
      const typed = confirmInput.value.trim();
      btnConfirmWipe.disabled = !pendingWipeTargetName || typed !== pendingWipeTargetName;
    });
  }

  if (btnConfirmWipe) {
    btnConfirmWipe.addEventListener('click', handleExecuteAdminWipe_);
  }

  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape') {
      const m = byId('modal-admin-wipe');
      if (m && !m.classList.contains('is-hidden')) {
        closeAdminWipeModal_();
      }
    }
  });
}

/* ============================================================================
 * 3. PROFILE SETTINGS & INSTANT NAME-ONLY STUDENT ADDING
 * ============================================================================ */

function renderProfileHeaderAndForm_(state) {
  const user = state.user;
  if (!user) return;

  const heading = byId('prof-name-heading');
  if (heading) {
    heading.textContent = `${user.profile_name} · Profile & Rankings`;
  }

  const syncKey = [
    user.profile_name,
    user.exam_name,
    user.exam_target_iso,
    user.timeline_start,
    user.timeline_end
  ].join('|');

  if (syncKey === lastProfileFormSyncKey) return;
  lastProfileFormSyncKey = syncKey;

  const examInput = byId('prof-exam-input');
  const dtInput = byId('prof-target-datetime');
  const startInput = byId('prof-range-start');
  const endInput = byId('prof-range-end');

  if (examInput) examInput.value = user.exam_name || CONFIG.DEFAULT_EXAM_NAME;
  if (dtInput) dtInput.value = isoToLocalDatetimeInput(user.exam_target_iso);
  if (startInput) startInput.value = user.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
  if (endInput) endInput.value = user.timeline_end || CONFIG.DEFAULT_TIMELINE_END;
}

async function handleSaveProfileSettings_(evt) {
  evt.preventDefault();
  const state = getState();
  if (!state.user) return;

  const examName = String(byId('prof-exam-input')?.value || '').trim();
  const targetIso = localDatetimeInputToIso(byId('prof-target-datetime')?.value || '');
  const tStart = String(byId('prof-range-start')?.value || '').trim();
  const tEnd = String(byId('prof-range-end')?.value || '').trim();
  const saveBtn = byId('btn-save-profile');

  if (!examName) {
    showToast('Please enter the exam name you are preparing for.', 'error');
    return;
  }
  if (!tStart || !tEnd || tStart > tEnd) {
    showToast('Tracker start date must be on or before the end date.', 'error');
    return;
  }

  if (saveBtn) saveBtn.disabled = true;

  try {
    const res = await updateProfileSettings({
      profileName: state.user.profile_name,
      examName,
      examTargetIso: targetIso,
      timelineStart: tStart,
      timelineEnd: tEnd
    });

    lastProfileFormSyncKey = '';
    setUser(res.user);
    showToast('Exam & timeline settings saved.', 'success', 2400);

    if (callbacks.onRefreshDashboard) {
      await callbacks.onRefreshDashboard(true);
    }
  } catch (err) {
    showToast(err.message || 'Could not save settings.', 'error');
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function handleAddStudentSubmit_(evt) {
  evt.preventDefault();
  const state = getState();
  const input = byId('add-student-input');
  const btn = byId('btn-add-student');
  if (!state.user || !input) return;

  const studentName = input.value.trim();
  if (studentName.length < 2) {
    showToast('Enter the student\'s profile name (at least 2 characters).', 'error');
    input.focus();
    return;
  }

  if (btn) btn.disabled = true;
  input.disabled = true;

  try {
    const res = await addStudent(state.user.profile_name, studentName);
    input.value = '';

    if (res.already_added) {
      showToast(`${res.student_name} is already in your Students list.`, 'info', 2600);
    } else {
      showToast(`${res.student_name} added! You can inspect their timeline, rankings, and study graph.`, 'success', 3400);
    }

    if (callbacks.onRefreshDashboard) {
      await callbacks.onRefreshDashboard(true);
    }
  } catch (err) {
    showToast(err.message || 'Could not add student.', 'error', 4000);
  } finally {
    if (btn) btn.disabled = false;
    input.disabled = false;
    input.focus();
  }
}

/* ============================================================================
 * 4. STUDENTS LIST & EXCLUSIVE RANKINGS LEADERBOARD TABLE
 * ============================================================================ */

function renderStudentsList_(state) {
  const listEl = byId('profile-students-list');
  const countEl = byId('prof-students-count');
  if (!listEl) return;

  const students = state.students || [];
  if (countEl) {
    countEl.textContent = students.length === 1 ? '1 Student' : `${students.length} Students`;
  }

  clearChildren(listEl);

  if (students.length === 0) {
    listEl.appendChild(
      el('li', {
        className: 'task-empty-msg',
        text: 'No students added yet. Type a student\'s exact profile name above to connect.'
      })
    );
    return;
  }

  for (const st of students) {
    let statusText = 'Offline';
    if (st.is_online && st.live_status) {
      statusText = st.live_status.session_id
        ? `LIVE · Session ${st.live_status.session_id}`
        : 'LIVE · Active now';
    }

    const card = el(
      'li',
      { className: 'student-list-card' },
      el(
        'div',
        { className: 'student-list-meta' },
        el('span', { className: 'avatar-circle', text: getInitials(st.profile_name), attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          {},
          el(
            'div',
            { className: 'card-title-group' },
            el('strong', { text: st.profile_name }),
            el('span', {
              className: `status-dot ${st.is_online ? 'status-dot--live' : 'status-dot--offline'}`,
              attrs: { title: statusText }
            })
          ),
          el('div', { className: 'field-hint', text: `${st.exam_name || CONFIG.DEFAULT_EXAM_NAME} · ${statusText}` })
        )
      ),
      el(
        'div',
        { className: 'card-actions' },
        el('button', {
          className: 'btn btn--subtle btn--xs',
          props: { type: 'button' },
          text: 'View Timeline',
          events: { click: () => openStudentTimelineModal(st.profile_name) }
        }),
        el('button', {
          className: 'btn btn--primary btn--xs',
          props: { type: 'button' },
          text: 'Study Session',
          events: {
            click: () => {
              if (callbacks.onOpenStudentSession) {
                callbacks.onOpenStudentSession(st.profile_name);
              }
            }
          }
        })
      )
    );

    listEl.appendChild(card);
  }
}

function renderProfileLeaderboardTable_(state) {
  const tbody = byId('profile-leaderboard-tbody');
  if (!tbody) return;
  clearChildren(tbody);

  const board = state.leaderboard || [];
  if (board.length === 0) {
    tbody.appendChild(
      el(
        'tr',
        {},
        el('td', {
          attrs: { colspan: '8' },
          className: 'field-hint',
          text: 'No progress records yet.'
        })
      )
    );
    return;
  }

  board.forEach((row, idx) => {
    const actionCell = row.is_self
      ? el('span', { className: 'pill pill--green', text: 'Your Profile' })
      : el(
          'div',
          { className: 'card-actions' },
          el('button', {
            className: 'btn btn--subtle btn--xs',
            props: { type: 'button' },
            text: 'View Timeline',
            events: { click: () => openStudentTimelineModal(row.profile_name) }
          }),
          el('button', {
            className: 'btn btn--ghost btn--xs',
            props: { type: 'button' },
            text: 'Session',
            events: {
              click: () => {
                if (callbacks.onOpenStudentSession) {
                  callbacks.onOpenStudentSession(row.profile_name);
                }
              }
            }
          })
        );

    tbody.appendChild(
      el(
        'tr',
        { className: row.is_self ? 'is-self' : '' },
        el('td', { text: `#${idx + 1}` }),
        el('td', { text: row.is_self ? `${row.profile_name} (You)` : row.profile_name }),
        el('td', { text: row.exam_name || CONFIG.DEFAULT_EXAM_NAME }),
        el('td', {}, el('strong', { text: `${row.task_completion_pct}%` })),
        el('td', { text: `${row.completed_tasks} / ${row.total_tasks}` }),
        el('td', { text: `${row.very_productive_days} high · ${row.medium_days} med` }),
        el('td', { text: formatMinutesHuman(row.total_study_minutes) }),
        el('td', {}, actionCell)
      )
    );
  });
}

/* ============================================================================
 * 5. READ-ONLY STUDENT TIMELINE MODAL & ONE-CLICK TIMELINE CLONER
 * ============================================================================ */

export async function openStudentTimelineModal(studentName) {
  const state = getState();
  if (!state.user || !studentName) return;

  const modal = byId('modal-student-timeline');
  const titleEl = byId('student-modal-title');
  const heatmapRoot = byId('student-heatmap-root');
  const dayTitleEl = byId('student-selected-date-title');
  const dayListEl = byId('student-day-task-list');
  const cloneBtn = byId('btn-clone-timeline');

  if (titleEl) titleEl.textContent = `${studentName}'s Preparation Timeline`;
  if (heatmapRoot) {
    clearChildren(heatmapRoot);
    heatmapRoot.appendChild(el('div', { className: 'task-empty-msg', text: `Loading ${studentName}'s timeline...` }));
  }
  if (dayTitleEl) dayTitleEl.textContent = 'Loading allotted tasks...';
  if (dayListEl) clearChildren(dayListEl);
  if (cloneBtn) cloneBtn.disabled = true;

  setHidden(modal, false);

  try {
    const res = await getStudentTimeline(state.user.profile_name, studentName);
    const tasksByDateMap = new Map();

    for (const t of res.tasks || []) {
      if (!tasksByDateMap.has(t.date_ymd)) tasksByDateMap.set(t.date_ymd, []);
      tasksByDateMap.get(t.date_ymd).push(t);
    }

    const today = getServerTodayYmd();
    let initialSelected = today;
    if (today < res.student.timeline_start || today > res.student.timeline_end) {
      initialSelected = res.student.timeline_start;
    }

    inspectedStudentData = {
      student: res.student,
      tasks: res.tasks || [],
      stats: res.stats,
      tasksByDateMap,
      selectedYmd: initialSelected
    };

    renderStudentModalContents_();
    if (cloneBtn) cloneBtn.disabled = false;
  } catch (err) {
    showToast(err.message || 'Could not load student timeline.', 'error');
    closeStudentModal_();
  }
}

function renderStudentModalContents_() {
  if (!inspectedStudentData) return;

  const { student, stats, tasksByDateMap, selectedYmd } = inspectedStudentData;
  const examEl = byId('student-modal-exam');
  const pctEl = byId('student-modal-pct');
  const countEl = byId('student-modal-tasks-count');
  const heatmapRoot = byId('student-heatmap-root');

  if (examEl) examEl.textContent = student.exam_name || CONFIG.DEFAULT_EXAM_NAME;
  if (pctEl) pctEl.textContent = `${stats.task_completion_pct}% Complete`;
  if (countEl) countEl.textContent = `${stats.completed_tasks} / ${stats.total_tasks} tasks done`;

  renderContributionGrid(heatmapRoot, {
    startYmd: student.timeline_start,
    endYmd: student.timeline_end,
    tasksByDateMap,
    selectedYmd,
    todayYmd: getServerTodayYmd(),
    filterYear: 'ALL',
    filterMonth: 'ALL',
    readOnly: true,
    onSelectDate: (ymd) => {
      inspectedStudentData.selectedYmd = ymd;
      renderStudentModalContents_();
    }
  });

  renderStudentSelectedDayTasks_(selectedYmd, tasksByDateMap.get(selectedYmd) || []);
}

function renderStudentSelectedDayTasks_(ymd, dayTasks) {
  const titleEl = byId('student-selected-date-title');
  const listEl = byId('student-day-task-list');
  if (!titleEl || !listEl) return;

  const stats = classifyDayTasks(dayTasks);
  titleEl.textContent = `${formatYmdHuman(ymd, true)} · ${stats.done}/${stats.total} completed (${stats.label})`;
  clearChildren(listEl);

  if (dayTasks.length === 0) {
    listEl.appendChild(
      el('li', { className: 'task-empty-msg', text: 'No tasks allotted on this date.' })
    );
    return;
  }

  for (const t of dayTasks) {
    listEl.appendChild(
      el(
        'li',
        { className: `task-item ${t.is_done ? 'is-done' : ''}`.trim() },
        el(
          'div',
          { className: 'task-item-left' },
          el('span', { text: t.is_done ? '✓' : '○', attrs: { 'aria-hidden': 'true' } }),
          el('span', { className: 'task-title', text: t.title })
        ),
        el('span', {
          className: t.is_done ? 'pill pill--green' : 'pill pill--subtle',
          text: t.is_done ? 'Done' : 'Planned'
        })
      )
    );
  }
}

async function handleCloneStudentTimeline_() {
  const state = getState();
  if (!state.user || !inspectedStudentData) return;

  const btn = byId('btn-clone-timeline');
  const syncDates = Boolean(byId('chk-clone-sync-dates')?.checked);
  const studentName = inspectedStudentData.student.profile_name;

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Copying Timeline...';
  }

  try {
    const res = await cloneStudentTimeline(state.user.profile_name, studentName, syncDates);
    if (res.cloned_count > 0) {
      showToast(
        `Copied ${res.cloned_count} tasks from ${studentName}! You can customize any day freely.`,
        'success',
        4000
      );
    } else {
      showToast(`Your timeline already includes all tasks from ${studentName}.`, 'info', 3000);
    }

    closeStudentModal_();
    if (callbacks.onRefreshDashboard) await callbacks.onRefreshDashboard(true);
    if (callbacks.onNavigateWorkspace) callbacks.onNavigateWorkspace();
  } catch (err) {
    showToast(err.message || 'Could not copy timeline.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Use This Timeline';
    }
  }
}

function closeStudentModal_() {
  hideDatePopover();
  setHidden('modal-student-timeline', true);
  inspectedStudentData = null;
}

/* ============================================================================
 * 6. ADMIN PROFILE MANAGER (VIEW ALL PROFILES + FULL DATA WIPEOUT)
 * ============================================================================ */

function renderAdminPanel_(state) {
  const card = byId('admin-panel-card');
  const tbody = byId('admin-profiles-tbody');
  if (!card || !tbody) return;

  if (!state.admin.isAdmin || !state.admin.token) {
    setHidden(card, true);
    clearChildren(tbody);
    return;
  }

  setHidden(card, false);
  clearChildren(tbody);

  const query = String(byId('admin-search-input')?.value || '').trim().toLowerCase();
  const allProfiles = state.admin.profiles || [];
  const filtered = query
    ? allProfiles.filter((p) => p.profile_name.toLowerCase().includes(query))
    : allProfiles;

  if (allProfiles.length === 0) {
    tbody.appendChild(
      el(
        'tr',
        {},
        el('td', {
          attrs: { colspan: '6' },
          className: 'field-hint',
          text: isLoadingAdminProfiles ? 'Loading registered profiles...' : 'No profiles found.'
        })
      )
    );
    return;
  }

  if (filtered.length === 0) {
    tbody.appendChild(
      el(
        'tr',
        {},
        el('td', {
          attrs: { colspan: '6' },
          className: 'field-hint',
          text: `No profiles match "${byId('admin-search-input').value.trim()}".`
        })
      )
    );
    return;
  }

  for (const prof of filtered) {
    const actionCell = prof.is_admin
      ? el('span', { className: 'pill pill--admin', text: 'Admin Account' })
      : el('button', {
          className: 'btn btn--danger-subtle btn--xs',
          props: { type: 'button' },
          text: 'Delete & Wipe All',
          events: {
            click: () => openAdminWipeModal_(prof.profile_name)
          }
        });

    tbody.appendChild(
      el(
        'tr',
        { className: prof.is_admin ? 'is-self' : '' },
        el('td', { text: prof.profile_name }),
        el('td', { text: prof.exam_name || CONFIG.DEFAULT_EXAM_NAME }),
        el('td', { text: String(prof.task_count || 0) }),
        el('td', { text: formatMinutesHuman(prof.total_study_minutes || 0) }),
        el('td', { text: String(prof.session_count || 0) }),
        el('td', {}, actionCell)
      )
    );
  }
}

function openAdminWipeModal_(targetProfileName) {
  pendingWipeTargetName = String(targetProfileName || '');
  if (!pendingWipeTargetName) return;

  const nameEl = byId('admin-wipe-target-name');
  const inputEl = byId('admin-wipe-confirm-input');
  const confirmBtn = byId('btn-confirm-admin-wipe');

  if (nameEl) nameEl.textContent = pendingWipeTargetName;
  if (inputEl) inputEl.value = '';
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Delete Profile Permanently';
  }

  setHidden('modal-admin-wipe', false);
  inputEl?.focus();
}

function closeAdminWipeModal_() {
  pendingWipeTargetName = '';
  const inputEl = byId('admin-wipe-confirm-input');
  if (inputEl) inputEl.value = '';
  setHidden('modal-admin-wipe', true);
}

async function handleExecuteAdminWipe_() {
  const state = getState();
  const confirmBtn = byId('btn-confirm-admin-wipe');
  const target = pendingWipeTargetName;

  if (!state.admin.isAdmin || !state.admin.token || !target) return;

  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Wiping All Data...';
  }

  try {
    const res = await adminWipeProfile(state.admin.token, target);
    const s = res.summary || {};
    closeAdminWipeModal_();

    showToast(
      `Profile "${res.wiped_profile}" permanently wiped (${s.tasks_removed || 0} tasks, ${s.study_logs_removed || 0} logs, ${s.sessions_cleaned || 0} sessions cleaned).`,
      'success',
      5200
    );

    await refreshAdminProfiles(true);
    if (callbacks.onRefreshDashboard) {
      await callbacks.onRefreshDashboard(true);
    }
  } catch (err) {
    showToast(err.message || 'Could not wipe profile.', 'error', 4500);
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Delete Profile Permanently';
    }
  }
}

/* ============================================================================
 * 7. DAILY STUDY-TIME COMPARISON BAR GRAPH (PURE HTML5 CANVAS)
 * ============================================================================ */

function renderStudyComparisonGraph_(state) {
  const canvas = byId('study-graph-canvas');
  const wrap = byId('study-graph-wrap');
  const legendEl = byId('graph-legend');
  const btnMins = byId('btn-graph-mins');
  const btnHours = byId('btn-graph-hours');

  if (!canvas || !wrap) return;

  const unit = state.ui.graphUnit === 'hours' ? 'hours' : 'minutes';
  if (btnMins) btnMins.classList.toggle('is-active', unit === 'minutes');
  if (btnHours) btnHours.classList.toggle('is-active', unit === 'hours');

  const dates = state.studyComparison?.dates || [];
  const series = state.studyComparison?.series || [];

  if (legendEl) {
    clearChildren(legendEl);
    series.forEach((s, idx) => {
      const color = CONFIG.GRAPH_PALETTE[idx % CONFIG.GRAPH_PALETTE.length];
      const swatch = el('span', { className: 'graph-legend-swatch' });
      swatch.style.backgroundColor = color;

      legendEl.appendChild(
        el(
          'span',
          { className: 'graph-legend-item' },
          swatch,
          el('span', {
            text: `${s.is_self ? `${s.profile_name} (You)` : s.profile_name} · ${formatMinutesHuman(s.total_14d_minutes || 0)}`
          })
        )
      );
    });
  }

  const rect = wrap.getBoundingClientRect();
  const cssW = Math.max(280, Math.floor(rect.width - 20));
  const cssH = Math.max(210, Math.floor(rect.height - 20));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  canvas.width = Math.floor(cssW * dpr);
  canvas.height = Math.floor(cssH * dpr);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  graphBarRects = [];

  if (dates.length === 0 || series.length === 0) {
    ctx.fillStyle = '#606060';
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Study time graph will appear once lecture or notes sessions are logged.', cssW / 2, cssH / 2);
    return;
  }

  const convertedSeries = series.map((s) =>
    (s.daily_minutes || []).map((m) => {
      const mins = Number(m) || 0;
      return unit === 'hours' ? Math.round((mins / 60) * 100) / 100 : Math.round(mins);
    })
  );

  let rawMax = 0;
  for (const arr of convertedSeries) {
    for (const v of arr) {
      if (v > rawMax) rawMax = v;
    }
  }

  const maxVal = computeNiceCeiling_(Math.max(rawMax, unit === 'hours' ? 2 : 60), unit);

  const padLeft = 48;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 34;
  const chartW = Math.max(100, cssW - padLeft - padRight);
  const chartH = Math.max(80, cssH - padTop - padBottom);

  const ticks = 4;
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  for (let i = 0; i <= ticks; i++) {
    const ratio = i / ticks;
    const y = Math.round(padTop + chartH - ratio * chartH) + 0.5;
    const val = maxVal * ratio;

    ctx.strokeStyle = i === 0 ? '#CCCCCC' : '#EEEEEE';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + chartW, y);
    ctx.stroke();

    ctx.fillStyle = '#606060';
    const label = unit === 'hours' ? `${Number(val.toFixed(1))}h` : `${Math.round(val)}m`;
    ctx.fillText(label, padLeft - 8, y);
  }

  const groupCount = dates.length;
  const seriesCount = series.length;
  const groupSlotW = chartW / groupCount;
  const innerGroupW = Math.max(8, groupSlotW * 0.74);
  const barGap = seriesCount > 1 ? 2 : 0;
  const barW = Math.max(3, (innerGroupW - barGap * (seriesCount - 1)) / seriesCount);
  const labelStride = cssW < 520 ? 3 : cssW < 780 ? 2 : 1;

  for (let dIdx = 0; dIdx < groupCount; dIdx++) {
    const groupCenterX = padLeft + groupSlotW * dIdx + groupSlotW / 2;
    const groupStartX = groupCenterX - (barW * seriesCount + barGap * (seriesCount - 1)) / 2;

    for (let sIdx = 0; sIdx < seriesCount; sIdx++) {
      const value = convertedSeries[sIdx][dIdx] || 0;
      const rawMins = Number(series[sIdx].daily_minutes[dIdx]) || 0;
      const color = CONFIG.GRAPH_PALETTE[sIdx % CONFIG.GRAPH_PALETTE.length];

      const barH = maxVal > 0 ? Math.max(value > 0 ? 2 : 0, (value / maxVal) * chartH) : 0;
      const x = groupStartX + sIdx * (barW + barGap);
      const y = padTop + chartH - barH;

      if (barH > 0) {
        ctx.fillStyle = color;
        drawRoundedTopBar_(ctx, x, y, barW, barH, Math.min(3, barW / 2));
      }

      graphBarRects.push({
        x,
        y: padTop,
        w: barW + barGap,
        h: chartH,
        dateYmd: dates[dIdx],
        profileName: series[sIdx].is_self ? `${series[sIdx].profile_name} (You)` : series[sIdx].profile_name,
        rawMins,
        displayVal: value,
        unit,
        color
      });
    }

    if (dIdx % labelStride === 0 || dIdx === groupCount - 1) {
      ctx.fillStyle = '#606060';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText(formatYmdShort(dates[dIdx]), groupCenterX, padTop + chartH + 8);
    }
  }
}

function drawRoundedTopBar_(ctx, x, y, w, h, r) {
  const radius = Math.min(r, h);
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
  ctx.fill();
}

function computeNiceCeiling_(val, unit) {
  if (unit === 'hours') {
    if (val <= 2) return 2;
    if (val <= 4) return 4;
    if (val <= 8) return 8;
    return Math.ceil(val / 2) * 2;
  }
  if (val <= 60) return 60;
  if (val <= 120) return 120;
  if (val <= 240) return 240;
  return Math.ceil(val / 60) * 60;
}

function handleGraphPointerMove_(evt) {
  const canvas = byId('study-graph-canvas');
  const tooltip = byId('graph-tooltip');
  if (!canvas || !tooltip || graphBarRects.length === 0) return;

  const rect = canvas.getBoundingClientRect();
  const mx = evt.clientX - rect.left;
  const my = evt.clientY - rect.top;

  const hit = graphBarRects.find((b) => mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h);
  if (!hit) {
    hideGraphTooltip_();
    return;
  }

  const sameDayBars = graphBarRects.filter((b) => b.dateYmd === hit.dateYmd);

  clearChildren(tooltip);
  tooltip.appendChild(
    el('div', { className: 'popover-title' }, el('span', { text: formatYmdHuman(hit.dateYmd, true) }))
  );

  const list = el('ul', { className: 'popover-task-list' });
  for (const row of sameDayBars) {
    const dot = el('span', { className: 'graph-legend-swatch' });
    dot.style.backgroundColor = row.color;
    dot.style.marginTop = '3px';
    dot.style.flexShrink = '0';

    const valText = row.unit === 'hours'
      ? `${row.displayVal} hrs (${formatMinutesHuman(row.rawMins)})`
      : formatMinutesHuman(row.rawMins);

    list.appendChild(
      el(
        'li',
        { className: 'popover-task-item' },
        dot,
        el('span', { text: `${row.profileName}: ${valText}` })
      )
    );
  }
  tooltip.appendChild(list);

  setHidden(tooltip, false);
  const tipRect = tooltip.getBoundingClientRect();
  const margin = 10;

  let left = evt.clientX + 14;
  if (left + tipRect.width > window.innerWidth - margin) {
    left = evt.clientX - tipRect.width - 14;
  }
  left = Math.max(margin, left);

  let top = evt.clientY - tipRect.height / 2;
  top = Math.max(margin, Math.min(top, window.innerHeight - tipRect.height - margin));

  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function hideGraphTooltip_() {
  setHidden('graph-tooltip', true);
}