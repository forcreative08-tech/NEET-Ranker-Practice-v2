/**
 * ============================================================================
 * NEET RANKER v2 — Safe DOM Factory, Strict URL Parser & Formatters
 * ============================================================================
 * Security Contract:
 * - Zero innerHTML, outerHTML, insertAdjacentHTML, document.write, or eval.
 * - Hard-blocks all inline on* attributes, srcdoc, and unsafe URL protocols.
 * - All user-supplied text is rendered strictly via textContent / TextNodes.
 * ============================================================================
 */

import { CONFIG } from './config.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BLOCKED_ATTR_PREFIX = /^on/i;
const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

export function byId(id) {
  return document.getElementById(id);
}

export function clearChildren(node) {
  if (!node) return;
  node.replaceChildren();
}

export function setHidden(target, hidden) {
  const node = typeof target === 'string' ? byId(target) : target;
  if (!node) return;
  node.classList.toggle('is-hidden', Boolean(hidden));
}

/**
 * Pure safe DOM element builder (zero innerHTML).
 */
export function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag);

  if (opts) {
    if (opts.id) node.id = String(opts.id);
    if (opts.className) node.className = String(opts.className);
    if (opts.text !== undefined && opts.text !== null) {
      node.textContent = String(opts.text);
    }

    if (opts.attrs && typeof opts.attrs === 'object') {
      for (const [key, val] of Object.entries(opts.attrs)) {
        if (val === undefined || val === null || val === false) continue;
        if (BLOCKED_ATTR_PREFIX.test(key) || key.toLowerCase() === 'srcdoc') {
          continue;
        }
        if ((key === 'href' || key === 'src') && !isSafeRelativeOrHttpsUrl_(String(val))) {
          continue;
        }
        node.setAttribute(key, val === true ? '' : String(val));
      }
    }

    if (opts.dataset && typeof opts.dataset === 'object') {
      for (const [key, val] of Object.entries(opts.dataset)) {
        if (val !== undefined && val !== null) {
          node.dataset[key] = String(val);
        }
      }
    }

    if (opts.props && typeof opts.props === 'object') {
      const allowedProps = new Set([
        'type', 'value', 'checked', 'disabled', 'required',
        'readOnly', 'placeholder', 'min', 'max', 'step',
        'maxLength', 'minLength', 'tabIndex', 'title', 'name'
      ]);
      for (const [key, val] of Object.entries(opts.props)) {
        if (allowedProps.has(key) && val !== undefined) {
          node[key] = val;
        }
      }
    }

    if (opts.events && typeof opts.events === 'object') {
      for (const [eventName, handler] of Object.entries(opts.events)) {
        if (typeof handler === 'function') {
          node.addEventListener(eventName, handler);
        }
      }
    }
  }

  appendChildren_(node, children);
  return node;
}

export function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || BLOCKED_ATTR_PREFIX.test(key)) continue;
      node.setAttribute(key, String(val));
    }
  }
  appendChildren_(node, children);
  return node;
}

function appendChildren_(parent, items) {
  for (const child of items) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren_(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

function isSafeRelativeOrHttpsUrl_(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('#') || trimmed.startsWith('./') || trimmed.startsWith('/')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/* ============================================================================
 * TOAST NOTIFICATIONS
 * ============================================================================ */

export function showToast(message, variant = 'info', durationMs = 3400) {
  const container = byId('toast-container');
  if (!container) return;

  const variantClass =
    variant === 'error' ? 'toast--error' :
    variant === 'success' ? 'toast--success' : '';

  const toast = el('div', {
    className: `toast ${variantClass}`.trim(),
    attrs: { role: variant === 'error' ? 'alert' : 'status' },
    text: String(message || '')
  });

  container.appendChild(toast);

  while (container.children.length > 4) {
    container.firstElementChild.remove();
  }

  window.setTimeout(() => {
    toast.remove();
  }, durationMs);
}

/* ============================================================================
 * STACK-SAFE BASE64 CONVERTERS (USED BY CHUNKED PDF + E2EE CRYPTO)
 * ============================================================================ */

export function bytesToBase64(uint8Array) {
  const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array);
  const block = 0x8000; // 32 KB sub-blocks prevent call-stack overflow
  const parts = [];
  for (let i = 0; i < bytes.length; i += block) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + block)));
  }
  return btoa(parts.join(''));
}

export function base64ToBytes(base64) {
  const binary = atob(String(base64 || ''));
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/* ============================================================================
 * STRICT LECTURE LINK EXTRACTOR
 * ============================================================================ */

const SUPPORTED_VIDEO_HOSTS = new Set([
  'youtu.be',
  'www.youtu.be',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com'
]);

export function extractLectureVideoId(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { valid: false, videoId: '', error: 'Please paste a lecture link first.' };
  }

  if (VIDEO_ID_REGEX.test(raw)) {
    return { valid: true, videoId: raw, error: '' };
  }

  let parsed;
  try {
    parsed = new URL(raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`);
  } catch {
    return { valid: false, videoId: '', error: 'That does not look like a valid lecture link.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, videoId: '', error: 'Only standard web links (https) are allowed.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!SUPPORTED_VIDEO_HOSTS.has(host)) {
    return {
      valid: false,
      videoId: '',
      error: 'Unsupported lecture link host. Please paste a valid watch or share link.'
    };
  }

  let candidate = '';
  const pathParts = parsed.pathname.split('/').filter(Boolean);

  if (host.endsWith('youtu.be')) {
    candidate = pathParts[0] || '';
  } else if (parsed.searchParams.has('v')) {
    candidate = parsed.searchParams.get('v') || '';
  } else if (pathParts.length >= 2 && ['embed', 'live', 'shorts', 'v'].includes(pathParts[0])) {
    candidate = pathParts[1] || '';
  }

  if (!VIDEO_ID_REGEX.test(candidate)) {
    return {
      valid: false,
      videoId: '',
      error: 'Could not detect a valid lecture ID from that link.'
    };
  }

  return { valid: true, videoId: candidate, error: '' };
}

/* ============================================================================
 * DATE, TIME, DURATION & BYTE FORMATTERS
 * ============================================================================ */

export function formatMsToYmd(ms, timeZone = CONFIG.TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms));

  const map = {};
  for (const part of parts) {
    map[part.type] = part.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

export function formatClockTime(ms, timeZone = CONFIG.TIMEZONE) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(new Date(ms));
}

export function formatClockDate(ms, timeZone = CONFIG.TIMEZONE) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(new Date(ms));
}

export function formatTargetDateTimeReadable(isoString, timeZone = CONFIG.TIMEZONE) {
  if (!isoString) return '';
  const ms = Date.parse(isoString);
  if (Number.isNaN(ms)) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }).format(new Date(ms));
}

export function parseYmdToUtcDate(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
}

export function utcDateToYmd(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatYmdHuman(ymd, includeWeekday = true) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return String(ymd || '');
  const d = parseYmdToUtcDate(ymd);
  const opts = {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  };
  if (includeWeekday) opts.weekday = 'short';
  return new Intl.DateTimeFormat('en-US', opts).format(d);
}

export function formatYmdShort(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return String(ymd || '');
  const d = parseYmdToUtcDate(ymd);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short'
  }).format(d);
}

export function formatRangeLabel(startYmd, endYmd) {
  return `${formatYmdHuman(startYmd, false)} – ${formatYmdHuman(endYmd, false)}`;
}

export function enumerateYmdRange(startYmd, endYmd) {
  const out = [];
  if (!startYmd || !endYmd || startYmd > endYmd) return out;
  const cursor = parseYmdToUtcDate(startYmd);
  const endMs = parseYmdToUtcDate(endYmd).getTime();

  let guard = 0;
  while (cursor.getTime() <= endMs && guard < 1850) {
    out.push(utcDateToYmd(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return out;
}

export function countDaysInclusive(startYmd, endYmd) {
  if (!startYmd || !endYmd || startYmd > endYmd) return 0;
  const s = parseYmdToUtcDate(startYmd).getTime();
  const e = parseYmdToUtcDate(endYmd).getTime();
  return Math.floor((e - s) / 86400000) + 1;
}

export function isoToLocalDatetimeInput(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

export function localDatetimeInputToIso(inputVal) {
  const trimmed = String(inputVal || '').trim();
  if (!trimmed) return '';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

export function computeCountdownParts(targetIso, nowMs) {
  if (!targetIso) {
    return { configured: false, expired: false, days: '--', hours: '--', mins: '--', secs: '--' };
  }
  const targetMs = Date.parse(targetIso);
  if (Number.isNaN(targetMs)) {
    return { configured: false, expired: false, days: '--', hours: '--', mins: '--', secs: '--' };
  }
  const diff = targetMs - nowMs;
  if (diff <= 0) {
    return { configured: true, expired: true, days: '00', hours: '00', mins: '00', secs: '00' };
  }
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  return {
    configured: true,
    expired: false,
    days: String(days).padStart(2, '0'),
    hours: String(hours).padStart(2, '0'),
    mins: String(mins).padStart(2, '0'),
    secs: String(secs).padStart(2, '0')
  };
}

export function formatDurationSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatMinutesHuman(totalMins) {
  const rounded = Math.round(Number(totalMins) || 0);
  if (rounded < 60) return `${rounded} min`;
  const hrs = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(2)} MB`;
  return `${(b / 1073741824).toFixed(2)} GB`;
}

export function getInitials(name) {
  const parts = String(name || 'S').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'S';
  return parts[0].slice(0, 1).toUpperCase();
}