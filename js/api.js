/**
 * ============================================================================
 * NEET RANKER v2 — CORS-Safe Apps Script Client & Chunked PDF Engine
 * ============================================================================
 * - Uses text/plain;charset=utf-8 JSON POST bodies to bypass CORS preflight.
 * - Syncs monotonic server clock automatically on every API response.
 * - Supports unlimited PDF sizes via 1.5 MB resumable Drive uploads and
 *   byte-range streaming straight into browser RAM (Uint8Array).
 * ============================================================================
 */

import { CONFIG } from './config.js';
import { bytesToBase64, base64ToBytes } from './dom.js';
import { syncServerClock } from './state.js';

export class ApiError extends Error {
  constructor(message, code = 'API_ERROR') {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

function assertBackendConfigured_() {
  const url = String(CONFIG.APPS_SCRIPT_URL || '').trim();
  if (!url || !url.startsWith('https://script.google.com/')) {
    throw new ApiError(
      'Backend URL not configured yet. Open js/config.js and paste your Google Apps Script Web App URL.',
      'CONFIG_MISSING'
    );
  }
  return url;
}

async function postAction(action, payload = {}, options = {}) {
  const endpoint = assertBackendConfigured_();
  const timeoutMs = options.timeoutMs || CONFIG.API_TIMEOUT_MS;

  const controller = new AbortController();
  const externalSignal = options.signal;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new ApiError('Request cancelled.', 'ABORTED');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8'
      },
      body: JSON.stringify({ action, payload }),
      signal: controller.signal
    });

    const t1 = performance.now();
    if (!response.ok) {
      throw new ApiError(`Server returned HTTP ${response.status}.`, 'HTTP_ERROR');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new ApiError('Server returned an unexpected response. Confirm Web App access is set to "Anyone".', 'BAD_JSON');
    }

    if (data && data.server_now_ms) {
      syncServerClock(data.server_now_ms, t0, t1);
    }

    if (!data || data.ok !== true) {
      throw new ApiError((data && data.error) || 'Backend request rejected.', 'BACKEND_REJECTED');
    }

    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err && err.name === 'AbortError') {
      throw new ApiError(
        externalSignal && externalSignal.aborted
          ? 'Transfer cancelled.'
          : 'Request timed out. Please check your connection and retry.',
        'TIMEOUT'
      );
    }
    throw new ApiError(err && err.message ? err.message : 'Network error connecting to backend.', 'NETWORK');
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/* ============================================================================
 * 1. SERVER CLOCK SYNC
 * ============================================================================ */

export async function pingServerTime() {
  const endpoint = assertBackendConfigured_();
  const t0 = performance.now();
  const res = await fetch(endpoint, {
    method: 'GET',
    mode: 'cors',
    redirect: 'follow',
    cache: 'no-store'
  });
  const t1 = performance.now();
  if (!res.ok) throw new ApiError(`Clock sync failed (HTTP ${res.status}).`);
  const data = await res.json();
  if (data && data.server_now_ms) {
    syncServerClock(data.server_now_ms, t0, t1);
  }
  return data;
}

/* ============================================================================
 * 2. PROFILE AUTHENTICATION & DASHBOARD
 * ============================================================================ */

export function authProfile({
  mode = 'login',
  profileName,
  adminPasskey = '',
  examName = '',
  examTargetIso = '',
  timelineStart = '',
  timelineEnd = ''
}) {
  return postAction('auth_profile', {
    mode,
    profile_name: profileName,
    admin_passkey: adminPasskey,
    exam_name: examName,
    exam_target_iso: examTargetIso,
    timeline_start: timelineStart,
    timeline_end: timelineEnd
  });
}

export function updateProfileSettings({ profileName, examName, examTargetIso, timelineStart, timelineEnd }) {
  return postAction('update_profile_settings', {
    profile_name: profileName,
    exam_name: examName,
    exam_target_iso: examTargetIso,
    timeline_start: timelineStart,
    timeline_end: timelineEnd
  });
}

export function getDashboard(profileName) {
  return postAction('get_dashboard', { profile_name: profileName });
}

/* ============================================================================
 * 3. TASKS (ARCHIVE / RESTORE ONLY FOR STUDENTS)
 * ============================================================================ */

export function addTask(profileName, dateYmd, title) {
  return postAction('add_task', { profile_name: profileName, date_ymd: dateYmd, title });
}

export function toggleTask(profileName, taskId, isDone) {
  return postAction('toggle_task', { profile_name: profileName, task_id: taskId, is_done: Boolean(isDone) });
}

export function editTask(profileName, taskId, title) {
  return postAction('edit_task', { profile_name: profileName, task_id: taskId, title });
}

export function archiveTask(profileName, taskId) {
  return postAction('archive_task', { profile_name: profileName, task_id: taskId });
}

export function restoreTask(profileName, taskId) {
  return postAction('restore_task', { profile_name: profileName, task_id: taskId });
}

/* ============================================================================
 * 4. STUDENTS (ADD BY NAME, READ-ONLY TIMELINE, CLONE TIMELINE)
 * ============================================================================ */

export function addStudent(profileName, studentName) {
  return postAction('add_student', { profile_name: profileName, student_name: studentName });
}

export function getStudentTimeline(profileName, studentName) {
  return postAction('get_student_timeline', { profile_name: profileName, student_name: studentName });
}

export function cloneStudentTimeline(profileName, studentName, syncTimelineDates = true) {
  return postAction('clone_student_timeline', {
    profile_name: profileName,
    student_name: studentName,
    sync_timeline_dates: Boolean(syncTimelineDates)
  });
}

/* ============================================================================
 * 5. LIVE STUDY SESSIONS, FAST PRESENCE & MEDIA CONTROLS
 * ============================================================================ */

export function startStudySession(profileName, studentName = '') {
  return postAction('start_study_session', {
    profile_name: profileName,
    student_name: studentName
  });
}

export function openStudySession(profileName, sessionId) {
  return postAction('open_study_session', {
    profile_name: profileName,
    session_id: sessionId
  });
}

export function deleteStudySession(profileName, sessionId) {
  return postAction('delete_study_session', {
    profile_name: profileName,
    session_id: sessionId
  });
}

export function setSessionVideo(profileName, sessionId, videoId, videoTitle = '') {
  return postAction('set_session_video', {
    profile_name: profileName,
    session_id: sessionId,
    video_id: videoId,
    video_title: videoTitle
  });
}

export function clearSessionVideo(profileName, sessionId) {
  return postAction('clear_session_video', {
    profile_name: profileName,
    session_id: sessionId
  });
}

export function selectSessionPdf(profileName, sessionId, driveFileId) {
  return postAction('select_session_pdf', {
    profile_name: profileName,
    session_id: sessionId || '',
    drive_file_id: driveFileId
  });
}

export function clearSessionPdf(profileName, sessionId) {
  return postAction('clear_session_pdf', {
    profile_name: profileName,
    session_id: sessionId
  });
}

export function listDrivePdfs(profileName, forceRefresh = false) {
  return postAction('list_drive_pdfs', {
    profile_name: profileName,
    force_refresh: Boolean(forceRefresh)
  });
}

export function pingGlobalPresence({
  profileName,
  sessionId = '',
  activityMode = 'idle',
  videoTimeSec = 0,
  pdfPage = 1,
  pdfTotalPages = 0,
  studentNames = []
}) {
  return postAction('presence_ping', {
    profile_name: profileName,
    session_id: sessionId,
    activity_mode: activityMode,
    video_time_sec: videoTimeSec,
    pdf_page: pdfPage,
    pdf_total_pages: pdfTotalPages,
    student_names: studentNames
  }, { timeoutMs: 12000 });
}

export function pollStudySession({
  profileName,
  sessionId,
  activityMode,
  videoTimeSec,
  pdfPage,
  pdfTotalPages,
  ackPacketIds = [],
  studentNames = [],
  studyDeltaSec = 0,
  dateYmd = ''
}) {
  return postAction('session_poll', {
    profile_name: profileName,
    session_id: sessionId,
    activity_mode: activityMode,
    video_time_sec: videoTimeSec,
    pdf_page: pdfPage,
    pdf_total_pages: pdfTotalPages,
    ack_packet_ids: ackPacketIds,
    student_names: studentNames,
    study_delta_sec: studyDeltaSec,
    date_ymd: dateYmd
  }, { timeoutMs: 15000 });
}

export function logStudyTime(profileName, studyDeltaSec, dateYmd) {
  return postAction('log_study_time', {
    profile_name: profileName,
    study_delta_sec: studyDeltaSec,
    date_ymd: dateYmd
  });
}

/* ============================================================================
 * 6. E2EE VOLATILE DOUBT RELAY (ZERO SERVER STORAGE)
 * ============================================================================ */

export function publishE2eeKey(profileName, sessionId, keyId, pubJwk) {
  return postAction('publish_e2ee_key', {
    profile_name: profileName,
    session_id: sessionId,
    key_id: keyId,
    pub_jwk: pubJwk
  });
}

export function sendE2eePacket({
  profileName,
  sessionId,
  toProfile,
  kind,
  packetId,
  senderKeyId,
  ivB64,
  ciphertextB64
}) {
  return postAction('send_e2ee_packet', {
    profile_name: profileName,
    session_id: sessionId,
    to_profile: toProfile,
    kind,
    packet_id: packetId,
    sender_key_id: senderKeyId,
    iv_b64: ivB64,
    ciphertext_b64: ciphertextB64
  });
}

export function ackE2eePackets(profileName, sessionId, ackPacketIds) {
  return postAction('ack_e2ee_packets', {
    profile_name: profileName,
    session_id: sessionId,
    ack_packet_ids: ackPacketIds
  });
}

export function wipeE2eeSession(profileName, sessionId) {
  return postAction('wipe_e2ee_session', {
    profile_name: profileName,
    session_id: sessionId
  });
}

/* ============================================================================
 * 7. ADMIN CONTROL PANEL APIs (SERVER-VERIFIED PASSKEY TOKEN)
 * ============================================================================ */

export function adminListProfiles(adminToken) {
  return postAction('admin_list_profiles', { admin_token: adminToken });
}

export function adminWipeProfile(adminToken, targetProfileName) {
  return postAction('admin_wipe_profile', {
    admin_token: adminToken,
    target_profile_name: targetProfileName
  });
}

/* ============================================================================
 * 8. NO-CAP CHUNKED PDF UPLOAD & BYTE-RANGE STREAMING DOWNLOAD
 * ============================================================================ */

export async function uploadDrivePdf(profileName, sessionId, file, onProgress = null, signal = null) {
  if (!file || !file.name.toLowerCase().endsWith('.pdf')) {
    throw new ApiError('Please select a valid .pdf file.');
  }
  if (file.size <= 0) {
    throw new ApiError('The selected PDF file appears to be empty.');
  }

  if (onProgress) {
    onProgress({ loaded: 0, total: file.size, percent: 0, phase: 'init' });
  }

  const initRes = await postAction('upload_pdf_init', {
    profile_name: profileName,
    session_id: sessionId || '',
    filename: file.name,
    total_size_bytes: file.size
  }, { signal });

  const uploadSessionId = initRes.upload_session_id;
  const rawChunkSize = Number(initRes.recommended_chunk_bytes) || CONFIG.PDF_UPLOAD_CHUNK_BYTES;
  const chunkSize = Math.max(262144, Math.floor(rawChunkSize / 262144) * 262144);

  let offset = 0;
  let finalResult = null;

  while (offset < file.size) {
    if (signal && signal.aborted) {
      throw new ApiError('PDF upload cancelled.', 'ABORTED');
    }

    const end = Math.min(offset + chunkSize, file.size);
    const sliceBuffer = await file.slice(offset, end).arrayBuffer();
    const chunkBase64 = bytesToBase64(new Uint8Array(sliceBuffer));

    const chunkRes = await withRetry_(
      () => postAction('upload_pdf_chunk', {
        profile_name: profileName,
        upload_session_id: uploadSessionId,
        offset,
        chunk_base64: chunkBase64
      }, { timeoutMs: 60000, signal }),
      CONFIG.PDF_TRANSFER_MAX_RETRIES,
      signal
    );

    offset = end;
    const percent = Math.min(100, Math.round((offset / file.size) * 100));
    if (onProgress) {
      onProgress({ loaded: offset, total: file.size, percent, phase: 'upload' });
    }

    if (chunkRes.completed) {
      finalResult = chunkRes;
      break;
    }
  }

  if (!finalResult) {
    throw new ApiError('Upload reached end of file without confirmation. Please retry.');
  }
  return finalResult;
}

export async function downloadDrivePdf(profileName, driveFileId, knownSizeBytes = 0, onProgress = null, signal = null) {
  let offset = 0;
  let totalSize = Number(knownSizeBytes) || 0;
  const chunks = [];
  let totalReceived = 0;

  if (onProgress) {
    onProgress({ loaded: 0, total: totalSize, percent: 0, phase: 'download' });
  }

  while (true) {
    if (signal && signal.aborted) {
      throw new ApiError('PDF loading cancelled.', 'ABORTED');
    }

    const res = await withRetry_(
      () => postAction('download_pdf_chunk', {
        profile_name: profileName,
        drive_file_id: driveFileId,
        offset,
        length: CONFIG.PDF_DOWNLOAD_CHUNK_BYTES
      }, { timeoutMs: 60000, signal }),
      CONFIG.PDF_TRANSFER_MAX_RETRIES,
      signal
    );

    if (res.total_size_bytes) {
      totalSize = Number(res.total_size_bytes);
    }

    if (res.chunk_base64) {
      const bytes = base64ToBytes(res.chunk_base64);
      chunks.push(bytes);
      totalReceived += bytes.byteLength;
    }

    offset = Number(res.next_offset) || totalReceived;
    const percent = totalSize > 0 ? Math.min(100, Math.round((totalReceived / totalSize) * 100)) : 100;

    if (onProgress) {
      onProgress({ loaded: totalReceived, total: totalSize, percent, phase: 'download' });
    }

    if (res.done || (totalSize > 0 && offset >= totalSize)) {
      break;
    }
  }

  const merged = new Uint8Array(totalReceived);
  let cursor = 0;
  for (const part of chunks) {
    merged.set(part, cursor);
    cursor += part.byteLength;
  }
  return merged;
}

async function withRetry_(fn, maxRetries, signal) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal && signal.aborted) {
      throw new ApiError('Transfer cancelled.', 'ABORTED');
    }
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (err.code === 'ABORTED' || err.code === 'BACKEND_REJECTED' || attempt === maxRetries) {
        throw err;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 900 * (attempt + 1)));
    }
  }
  throw lastErr;
}