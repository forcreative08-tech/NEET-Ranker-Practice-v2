/**
 * ============================================================================
 * NEET RANKER v2 — Preparation Tracker, Merged Progress & Daily Task Planner
 * ============================================================================
 * Security & Permanence Guarantees:
 * - Zero innerHTML / outerHTML / insertAdjacentHTML / eval.
 * - Zero device storage (all state lives strictly in volatile RAM).
 * - Zero hard deletions for students: archiving preserves history permanently
 *   and allows 1-click restoration.
 * - Exports reusable renderContributionGrid() for read-only Student inspection.
 * ============================================================================
 */

import { CONFIG } from './config.js';
import {
  byId,
  clearChildren,
  setHidden,
  el,
  showToast,
  enumerateYmdRange,
  parseYmdToUtcDate,
  formatYmdHuman,
  formatRangeLabel
} from './dom.js';
import {
  getState,
  subscribe,
  updateUi,
  setUser,
  upsertTask,
  patchTask,
  getTasksByDateMap,
  getTasksForDate,
  getArchivedTasksForDate,
  classifyDayTasks,
  getTimelineStats,
  getServerTodayYmd
} from './state.js';
import {
  addTask,
  toggleTask,
  editTask,
  archiveTask,
  restoreTask,
  updateProfileSettings
} from './api.js';

const MONTH_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

const WEEKDAY_LABELS = ['', 'Mon', '', 'Wed', '', 'Fri', ''];

let isInitialized = false;
let editingTaskId = null;
let archivedDrawerOpen = false;
let onDataMutatedCallback = null;
let lastYearRangeKey = '';

/* ============================================================================
 * 1. INITIALIZATION & EVENT BINDINGS
 * ============================================================================ */

export function initHeatmap(options = {}) {
  onDataMutatedCallback = typeof options.onDataMutated === 'function' ? options.onDataMutated : null;

  if (isInitialized) {
    renderAllHeatmapSections();
    return;
  }
  isInitialized = true;

  const yearSelect = byId('heatmap-year-select');
  const monthSelect = byId('heatmap-month-select');

  if (yearSelect) {
    yearSelect.addEventListener('change', () => {
      updateUi({ filterYear: yearSelect.value || 'ALL' });
    });
  }

  if (monthSelect) {
    monthSelect.addEventListener('change', () => {
      updateUi({ filterMonth: monthSelect.value || 'ALL' });
    });
  }

  const btnToggleRange = byId('btn-toggle-range-editor');
  const rangeForm = byId('range-editor-form');
  const btnCancelRange = byId('btn-cancel-range');

  if (btnToggleRange && rangeForm) {
    btnToggleRange.addEventListener('click', () => {
      const opening = rangeForm.classList.contains('is-hidden');
      if (opening) {
        const user = getState().user;
        const startInput = byId('range-start-input');
        const endInput = byId('range-end-input');
        if (startInput) startInput.value = user?.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
        if (endInput) endInput.value = user?.timeline_end || CONFIG.DEFAULT_TIMELINE_END;
      }
      setHidden(rangeForm, !opening);
    });
  }

  if (btnCancelRange && rangeForm) {
    btnCancelRange.addEventListener('click', () => setHidden(rangeForm, true));
  }

  if (rangeForm) {
    rangeForm.addEventListener('submit', handleSaveCustomRange_);
  }

  const addTaskForm = byId('add-task-form');
  if (addTaskForm) {
    addTaskForm.addEventListener('submit', handleAddTaskSubmit_);
  }

  const btnToggleArchived = byId('btn-toggle-archived');
  if (btnToggleArchived) {
    btnToggleArchived.addEventListener('click', () => {
      archivedDrawerOpen = !archivedDrawerOpen;
      setHidden('editor-archived-list', !archivedDrawerOpen);
    });
  }

  const scrollWrap = byId('heatmap-scroll-wrap');
  if (scrollWrap) {
    scrollWrap.addEventListener('scroll', hideDatePopover, { passive: true });
  }
  window.addEventListener('scroll', hideDatePopover, { passive: true });
  window.addEventListener('resize', hideDatePopover, { passive: true });

  subscribe((topic) => {
    if (topic === 'all' || topic === 'auth' || topic === 'dashboard' || topic === 'tasks' || topic === 'ui') {
      renderAllHeatmapSections();
    }
  });

  renderAllHeatmapSections();
}

export function renderAllHeatmapSections() {
  const state = getState();
  if (!state.user) return;

  syncFilterControls_(state);
  renderMergedProgressStrip_();
  renderMainHeatmap_(state);
  renderDayEditor_(state);
}

/* ============================================================================
 * 2. REUSABLE CONTRIBUTION GRID RENDERER (WORKSPACE + READ-ONLY STUDENT MODAL)
 * ============================================================================ */

export function renderContributionGrid(container, opts) {
  if (!container) return;
  clearChildren(container);

  const {
    startYmd,
    endYmd,
    tasksByDateMap,
    selectedYmd = '',
    todayYmd = '',
    filterYear = 'ALL',
    filterMonth = 'ALL',
    readOnly = false,
    onSelectDate = null,
    onResetFilters = null
  } = opts;

  const allDates = enumerateYmdRange(startYmd, endYmd);
  const filteredDates = allDates.filter((ymd) => {
    if (filterYear !== 'ALL' && !ymd.startsWith(`${filterYear}-`)) return false;
    if (filterMonth !== 'ALL' && ymd.slice(5, 7) !== filterMonth) return false;
    return true;
  });

  if (filteredDates.length === 0) {
    container.appendChild(
      el(
        'div',
        { className: 'task-empty-msg' },
        el('span', { text: 'No dates match the selected year/month in your timeline range. ' }),
        onResetFilters
          ? el('button', {
              className: 'text-link-btn',
              props: { type: 'button' },
              text: 'Show Full Range',
              events: { click: onResetFilters }
            })
          : null
      )
    );
    return;
  }

  const weeks = buildWeekColumns_(filteredDates);

  // Month labels row aligned directly above week columns
  const monthsRow = el('div', { className: 'heatmap-months-row', attrs: { 'aria-hidden': 'true' } });
  let lastMonthKey = '';
  let lastLabeledCol = -99;

  weeks.forEach((col, colIndex) => {
    const firstValidYmd = col.find((d) => d !== null);
    let labelText = '';

    if (firstValidYmd) {
      const monthKey = firstValidYmd.slice(0, 7);
      const monthIdx = Number(firstValidYmd.slice(5, 7)) - 1;
      const yearShort = firstValidYmd.slice(2, 4);

      if (monthKey !== lastMonthKey) {
        if (colIndex - lastLabeledCol >= 2) {
          labelText = monthIdx === 0 || colIndex === 0
            ? `${MONTH_SHORT[monthIdx]} '${yearShort}`
            : MONTH_SHORT[monthIdx];
          lastLabeledCol = colIndex;
        }
        lastMonthKey = monthKey;
      }
    }

    monthsRow.appendChild(el('span', { className: 'heatmap-month-label', text: labelText }));
  });

  const weekdaysCol = el('div', { className: 'heatmap-weekdays', attrs: { 'aria-hidden': 'true' } });
  for (const label of WEEKDAY_LABELS) {
    weekdaysCol.appendChild(el('span', { text: label }));
  }

  const weeksWrap = el('div', { className: 'heatmap-weeks' });

  for (const col of weeks) {
    const colEl = el('div', { className: 'heatmap-week-col' });

    for (const ymd of col) {
      if (!ymd) {
        colEl.appendChild(el('span', { className: 'heat-cell heat-cell--pad', attrs: { 'aria-hidden': 'true' } }));
        continue;
      }

      const dayTasks = tasksByDateMap.get(ymd) || [];
      const stats = classifyDayTasks(dayTasks);
      const tierClass =
        stats.tier === 'high' ? 'heat-cell--high' :
        stats.tier === 'medium' ? 'heat-cell--medium' :
        'heat-cell--blank';

      const classes = ['heat-cell', tierClass];
      if (ymd === selectedYmd) classes.push('is-selected');
      if (ymd === todayYmd) classes.push('is-today');

      const readableDate = formatYmdHuman(ymd, true);
      const ariaSummary = stats.total > 0
        ? `${readableDate}: ${stats.done} of ${stats.total} tasks completed (${stats.label})`
        : `${readableDate}: 0 tasks (${stats.label})`;

      const cellBtn = el('button', {
        className: classes.join(' '),
        props: { type: 'button' },
        dataset: { ymd },
        attrs: {
          'aria-label': ariaSummary,
          'aria-pressed': ymd === selectedYmd ? 'true' : 'false'
        },
        events: {
          mouseenter: (evt) => showDatePopover(evt.currentTarget, ymd, dayTasks, readOnly),
          mouseleave: hideDatePopover,
          focus: (evt) => showDatePopover(evt.currentTarget, ymd, dayTasks, readOnly),
          blur: hideDatePopover,
          click: () => {
            hideDatePopover();
            if (typeof onSelectDate === 'function') {
              onSelectDate(ymd);
            }
          }
        }
      });

      colEl.appendChild(cellBtn);
    }

    weeksWrap.appendChild(colEl);
  }

  container.appendChild(monthsRow);
  container.appendChild(el('div', { className: 'heatmap-body-row' }, weekdaysCol, weeksWrap));
}

function buildWeekColumns_(sortedDates) {
  const weeks = [];
  let currentCol = new Array(7).fill(null);

  for (let i = 0; i < sortedDates.length; i++) {
    const ymd = sortedDates[i];
    const utcDate = parseYmdToUtcDate(ymd);
    const dow = utcDate.getUTCDay();

    if (i > 0) {
      const prevDate = parseYmdToUtcDate(sortedDates[i - 1]);
      const diffDays = Math.round((utcDate.getTime() - prevDate.getTime()) / 86400000);
      if (dow === 0 || diffDays > 1) {
        if (currentCol.some((v) => v !== null)) {
          weeks.push(currentCol);
          currentCol = new Array(7).fill(null);
        }
      }
    }

    currentCol[dow] = ymd;

    if (dow === 6) {
      weeks.push(currentCol);
      currentCol = new Array(7).fill(null);
    }
  }

  if (currentCol.some((v) => v !== null)) {
    weeks.push(currentCol);
  }
  return weeks;
}

/* ============================================================================
 * 3. FLOATING HOVER TASK PREVIEW POPOVER
 * ============================================================================ */

export function showDatePopover(anchorEl, ymd, dayTasks, readOnly = false) {
  const popover = byId('heatmap-hover-popover');
  if (!popover || !anchorEl) return;

  clearChildren(popover);
  const stats = classifyDayTasks(dayTasks);

  popover.appendChild(
    el(
      'div',
      { className: 'popover-title' },
      el('span', { text: formatYmdHuman(ymd, true) }),
      el('span', { text: `${stats.pct}%` })
    )
  );

  popover.appendChild(
    el('div', {
      className: 'field-hint',
      text: stats.total > 0
        ? `${stats.done}/${stats.total} completed · ${stats.label}`
        : readOnly
          ? 'No tasks allotted on this date'
          : '0 tasks · Tap to add'
    })
  );

  if (dayTasks.length > 0) {
    const list = el('ul', { className: 'popover-task-list' });
    const maxPreview = 7;

    dayTasks.slice(0, maxPreview).forEach((task) => {
      list.appendChild(
        el(
          'li',
          { className: `popover-task-item ${task.is_done ? 'is-done' : ''}`.trim() },
          el('span', { text: task.is_done ? '✓' : '○', attrs: { 'aria-hidden': 'true' } }),
          el('span', { text: task.title })
        )
      );
    });

    if (dayTasks.length > maxPreview) {
      list.appendChild(
        el('li', {
          className: 'field-hint',
          text: `+ ${dayTasks.length - maxPreview} more tasks...`
        })
      );
    }
    popover.appendChild(list);
  }

  setHidden(popover, false);
  const anchorRect = anchorEl.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const margin = 10;

  let left = anchorRect.left + anchorRect.width / 2 - popRect.width / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - popRect.width - margin));

  let top = anchorRect.bottom + 8;
  if (top + popRect.height > window.innerHeight - margin) {
    top = anchorRect.top - popRect.height - 8;
  }
  top = Math.max(margin, top);

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

export function hideDatePopover() {
  setHidden('heatmap-hover-popover', true);
}

/* ============================================================================
 * 4. FILTER CONTROLS, MERGED TIMELINE PROGRESS & MAIN GRID
 * ============================================================================ */

function syncFilterControls_(state) {
  const startYmd = state.user.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
  const endYmd = state.user.timeline_end || CONFIG.DEFAULT_TIMELINE_END;

  const badge = byId('heatmap-range-badge');
  if (badge) {
    badge.textContent = formatRangeLabel(startYmd, endYmd);
  }

  const rangeKey = `${startYmd}|${endYmd}`;
  const yearSelect = byId('heatmap-year-select');
  if (yearSelect && rangeKey !== lastYearRangeKey) {
    lastYearRangeKey = rangeKey;
    const startYear = Number(startYmd.slice(0, 4)) || 2026;
    const endYear = Number(endYmd.slice(0, 4)) || 2027;

    clearChildren(yearSelect);
    yearSelect.appendChild(el('option', { props: { value: 'ALL' }, text: 'All Yrs' }));
    for (let y = startYear; y <= endYear; y++) {
      yearSelect.appendChild(el('option', { props: { value: String(y) }, text: String(y) }));
    }

    const curYear = state.ui.filterYear;
    if (curYear !== 'ALL' && (Number(curYear) < startYear || Number(curYear) > endYear)) {
      yearSelect.value = 'ALL';
      state.ui.filterYear = 'ALL';
    } else {
      yearSelect.value = curYear;
    }
  } else if (yearSelect) {
    yearSelect.value = state.ui.filterYear || 'ALL';
  }

  const monthSelect = byId('heatmap-month-select');
  if (monthSelect) {
    monthSelect.value = state.ui.filterMonth || 'ALL';
  }
}

function renderMergedProgressStrip_() {
  const stats = getTimelineStats();

  const pctEl = byId('overall-progress-pct');
  const ariaEl = byId('overall-progress-aria');
  const barEl = byId('overall-progress-bar');
  const subtextEl = byId('overall-progress-subtext');

  const blankEl = byId('stat-blank-days');
  const mediumEl = byId('stat-medium-days');
  const prodEl = byId('stat-productive-days');

  const dayScorePctEl = byId('day-score-pct');
  const dayScoreBarEl = byId('day-score-bar');

  if (pctEl) pctEl.textContent = `${stats.taskCompletionPct}%`;
  if (ariaEl) ariaEl.setAttribute('aria-valuenow', String(Math.round(stats.taskCompletionPct)));
  if (barEl) barEl.style.width = `${Math.min(100, stats.taskCompletionPct)}%`;

  if (subtextEl) {
    subtextEl.textContent = `${stats.completedTasks} of ${stats.totalTasks} tasks completed`;
  }

  if (blankEl) blankEl.textContent = String(stats.blankDays);
  if (mediumEl) mediumEl.textContent = String(stats.mediumDays);
  if (prodEl) prodEl.textContent = String(stats.veryProductiveDays);

  if (dayScorePctEl) dayScorePctEl.textContent = `${stats.dayScorePct}%`;
  if (dayScoreBarEl) dayScoreBarEl.style.width = `${Math.min(100, stats.dayScorePct)}%`;
}

function renderMainHeatmap_(state) {
  const root = byId('heatmap-grid-root');
  if (!root || !state.user) return;

  const startYmd = state.user.timeline_start || CONFIG.DEFAULT_TIMELINE_START;
  const endYmd = state.user.timeline_end || CONFIG.DEFAULT_TIMELINE_END;
  const tasksByDateMap = getTasksByDateMap(false);
  const todayYmd = getServerTodayYmd();

  renderContributionGrid(root, {
    startYmd,
    endYmd,
    tasksByDateMap,
    selectedYmd: state.ui.selectedDateYmd,
    todayYmd,
    filterYear: state.ui.filterYear || 'ALL',
    filterMonth: state.ui.filterMonth || 'ALL',
    readOnly: false,
    onSelectDate: (ymd) => {
      editingTaskId = null;
      archivedDrawerOpen = false;
      updateUi({ selectedDateYmd: ymd });
      const input = byId('new-task-input');
      if (input && window.innerWidth >= 900) {
        input.focus({ preventScroll: true });
      }
    },
    onResetFilters: () => {
      updateUi({ filterYear: 'ALL', filterMonth: 'ALL' });
    }
  });
}

/* ============================================================================
 * 5. INLINE SELECTED-DAY TASK EDITOR (CONSOLIDATED EMPTY STATE, ZERO DELETION)
 * ============================================================================ */

function renderDayEditor_(state) {
  const ymd = state.ui.selectedDateYmd;
  const titleEl = byId('editor-date-title');
  const metaEl = byId('editor-date-meta');
  const tierEl = byId('editor-day-tier');
  const pctEl = byId('editor-day-pct');
  const barEl = byId('editor-day-bar');
  const listEl = byId('editor-task-list');
  const archivedSection = byId('editor-archived-section');
  const archivedCountLabel = byId('archived-count-label');
  const archivedListEl = byId('editor-archived-list');

  if (!ymd || !listEl) return;

  const activeTasks = getTasksForDate(ymd);
  const archivedTasks = getArchivedTasksForDate(ymd);
  const stats = classifyDayTasks(activeTasks);
  const isToday = ymd === getServerTodayYmd();

  if (titleEl) {
    titleEl.textContent = isToday
      ? `${formatYmdHuman(ymd, true)} (Today)`
      : formatYmdHuman(ymd, true);
  }

  // Concise counter only — never duplicates the empty-list message below
  if (metaEl) {
    if (stats.total === 0) {
      metaEl.textContent = '0 tasks';
    } else if (stats.done === stats.total) {
      metaEl.textContent = `${stats.done}/${stats.total} completed · Very Productive`;
    } else {
      metaEl.textContent = `${stats.done}/${stats.total} completed (${stats.total - stats.done} left)`;
    }
  }

  if (tierEl) {
    tierEl.textContent = stats.label;
    tierEl.className = `tier-badge tier-badge--${stats.tier}`;
  }

  if (pctEl) pctEl.textContent = `${stats.pct}%`;

  if (barEl) {
    barEl.style.width = `${stats.pct}%`;
    barEl.className = stats.tier === 'high'
      ? 'micro-progress-fill micro-progress-fill--green'
      : 'micro-progress-fill';
  }

  clearChildren(listEl);

  if (activeTasks.length === 0) {
    listEl.appendChild(
      el('li', {
        className: 'task-empty-msg',
        text: 'No tasks allotted for this date yet.'
      })
    );
  } else {
    for (const task of activeTasks) {
      listEl.appendChild(buildTaskRow_(task));
    }
  }

  if (archivedSection && archivedListEl && archivedCountLabel) {
    if (archivedTasks.length === 0) {
      setHidden(archivedSection, true);
      clearChildren(archivedListEl);
    } else {
      setHidden(archivedSection, false);
      archivedCountLabel.textContent = `Archived History (${archivedTasks.length})`;
      setHidden(archivedListEl, !archivedDrawerOpen);
      clearChildren(archivedListEl);

      for (const archTask of archivedTasks) {
        archivedListEl.appendChild(buildArchivedTaskRow_(archTask));
      }
    }
  }
}

function buildTaskRow_(task) {
  if (editingTaskId === task.task_id) {
    const editInput = el('input', {
      className: 'text-input text-input--sm',
      props: { type: 'text', value: task.title, maxLength: 300, required: true }
    });

    const saveBtn = el('button', {
      className: 'btn btn--primary btn--xs',
      props: { type: 'submit' },
      text: 'Save'
    });

    const cancelBtn = el('button', {
      className: 'btn btn--ghost btn--xs',
      props: { type: 'button' },
      text: 'Cancel',
      events: {
        click: () => {
          editingTaskId = null;
          renderDayEditor_(getState());
        }
      }
    });

    const editForm = el(
      'form',
      {
        className: 'task-item-left',
        events: {
          submit: async (evt) => {
            evt.preventDefault();
            await handleEditTaskSave_(task, editInput.value, saveBtn);
          }
        }
      },
      editInput,
      saveBtn,
      cancelBtn
    );

    window.setTimeout(() => editInput.focus(), 0);
    return el('li', { className: 'task-item' }, editForm);
  }

  const checkbox = el('input', {
    className: 'task-checkbox',
    props: { type: 'checkbox', checked: Boolean(task.is_done) },
    attrs: { 'aria-label': `Mark "${task.title}" as ${task.is_done ? 'incomplete' : 'completed'}` },
    events: {
      change: () => handleToggleTask_(task, checkbox.checked, checkbox)
    }
  });

  const titleSpan = el('span', { className: 'task-title', text: task.title });
  const cloneBadge = task.source_clone_from
    ? el('span', { className: 'task-clone-tag', text: `from ${task.source_clone_from}` })
    : null;

  const leftSide = el('label', { className: 'task-item-left' }, checkbox, titleSpan, cloneBadge);

  const editBtn = el('button', {
    className: 'btn btn--ghost btn--xs',
    props: { type: 'button', title: 'Edit task title' },
    text: 'Edit',
    events: {
      click: () => {
        editingTaskId = task.task_id;
        renderDayEditor_(getState());
      }
    }
  });

  const archiveBtn = el('button', {
    className: 'btn btn--ghost btn--xs',
    props: { type: 'button', title: 'Move to Archived History' },
    text: 'Archive',
    events: {
      click: () => handleArchiveTask_(task, archiveBtn)
    }
  });

  return el(
    'li',
    { className: `task-item ${task.is_done ? 'is-done' : ''}`.trim() },
    leftSide,
    el('div', { className: 'task-actions' }, editBtn, archiveBtn)
  );
}

function buildArchivedTaskRow_(task) {
  const restoreBtn = el('button', {
    className: 'btn btn--subtle btn--xs',
    props: { type: 'button' },
    text: 'Restore',
    events: {
      click: () => handleRestoreTask_(task, restoreBtn)
    }
  });

  return el(
    'li',
    { className: `task-item ${task.is_done ? 'is-done' : ''}`.trim() },
    el(
      'div',
      { className: 'task-item-left' },
      el('span', { text: task.is_done ? '✓' : '○', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'task-title', text: task.title })
    ),
    el('div', { className: 'task-actions' }, restoreBtn)
  );
}

/* ============================================================================
 * 6. ASYNC TASK & TIMELINE MUTATION HANDLERS
 * ============================================================================ */

async function handleAddTaskSubmit_(evt) {
  evt.preventDefault();
  const state = getState();
  const input = byId('new-task-input');
  const btn = byId('btn-add-task');

  if (!state.user || !state.ui.selectedDateYmd || !input) return;

  const title = input.value.trim();
  if (!title) {
    showToast('Please enter a task first.', 'error');
    input.focus();
    return;
  }

  if (btn) btn.disabled = true;
  input.disabled = true;

  try {
    const res = await addTask(state.user.profile_name, state.ui.selectedDateYmd, title);
    upsertTask(res.task);
    input.value = '';
    showToast('Task saved.', 'success', 2000);
    notifyMutation_();
  } catch (err) {
    showToast(err.message || 'Could not save task.', 'error');
  } finally {
    if (btn) btn.disabled = false;
    input.disabled = false;
    input.focus();
  }
}

async function handleToggleTask_(task, nextDone, checkboxEl) {
  const state = getState();
  if (!state.user) return;

  const prevDone = Boolean(task.is_done);
  patchTask(task.task_id, { is_done: nextDone });
  if (checkboxEl) checkboxEl.disabled = true;

  try {
    await toggleTask(state.user.profile_name, task.task_id, nextDone);
    notifyMutation_();
  } catch (err) {
    patchTask(task.task_id, { is_done: prevDone });
    showToast(err.message || 'Could not update task.', 'error');
  } finally {
    if (checkboxEl) checkboxEl.disabled = false;
  }
}

async function handleEditTaskSave_(task, rawNextTitle, saveBtn) {
  const state = getState();
  if (!state.user) return;

  const nextTitle = String(rawNextTitle || '').trim();
  if (!nextTitle) {
    showToast('Task title cannot be empty.', 'error');
    return;
  }
  if (nextTitle === task.title) {
    editingTaskId = null;
    renderDayEditor_(getState());
    return;
  }

  if (saveBtn) saveBtn.disabled = true;
  const prevTitle = task.title;

  try {
    await editTask(state.user.profile_name, task.task_id, nextTitle);
    editingTaskId = null;
    patchTask(task.task_id, { title: nextTitle });
    showToast('Task updated.', 'success', 1800);
    notifyMutation_();
  } catch (err) {
    patchTask(task.task_id, { title: prevTitle });
    showToast(err.message || 'Failed to update task.', 'error');
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function handleArchiveTask_(task, btnEl) {
  const state = getState();
  if (!state.user) return;

  if (btnEl) btnEl.disabled = true;
  patchTask(task.task_id, { is_archived: true });

  try {
    await archiveTask(state.user.profile_name, task.task_id);
    showToast('Moved to Archived History.', 'info', 2200);
    notifyMutation_();
  } catch (err) {
    patchTask(task.task_id, { is_archived: false });
    showToast(err.message || 'Could not archive task.', 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function handleRestoreTask_(task, btnEl) {
  const state = getState();
  if (!state.user) return;

  if (btnEl) btnEl.disabled = true;
  patchTask(task.task_id, { is_archived: false });

  try {
    await restoreTask(state.user.profile_name, task.task_id);
    showToast('Task restored.', 'success', 2000);
    notifyMutation_();
  } catch (err) {
    patchTask(task.task_id, { is_archived: true });
    showToast(err.message || 'Could not restore task.', 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function handleSaveCustomRange_(evt) {
  evt.preventDefault();
  const state = getState();
  if (!state.user) return;

  const nextStart = byId('range-start-input')?.value || '';
  const nextEnd = byId('range-end-input')?.value || '';
  const submitBtn = byId('btn-apply-range');

  if (!nextStart || !nextEnd) {
    showToast('Please select both start and end dates.', 'error');
    return;
  }
  if (nextStart > nextEnd) {
    showToast('Start date must be on or before the end date.', 'error');
    return;
  }

  if (submitBtn) submitBtn.disabled = true;

  try {
    const res = await updateProfileSettings({
      profileName: state.user.profile_name,
      examName: state.user.exam_name,
      examTargetIso: state.user.exam_target_iso,
      timelineStart: nextStart,
      timelineEnd: nextEnd
    });

    setUser(res.user);
    const curSelected = state.ui.selectedDateYmd;
    if (!curSelected || curSelected < nextStart || curSelected > nextEnd) {
      const today = getServerTodayYmd();
      const nextSelected = today >= nextStart && today <= nextEnd ? today : nextStart;
      updateUi({ selectedDateYmd: nextSelected, filterYear: 'ALL', filterMonth: 'ALL' });
    } else {
      updateUi({ filterYear: 'ALL', filterMonth: 'ALL' });
    }

    setHidden('range-editor-form', true);
    showToast('Timeline range updated.', 'success', 2200);
    notifyMutation_();
  } catch (err) {
    showToast(err.message || 'Could not update timeline range.', 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function notifyMutation_() {
  if (onDataMutatedCallback) onDataMutatedCallback();
}