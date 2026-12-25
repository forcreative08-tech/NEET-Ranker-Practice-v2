/**
 * ============================================================================
 * NEET RANKER v2 — Application Configuration & Constants
 * ============================================================================
 */

export const CONFIG = Object.freeze({
  APP_NAME: 'NEET Ranker',
  VERSION: '2.0',

  // Paste your deployed Google Apps Script Web App URL (.../exec) here:
  APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbyDDdrWWiKTXfHpZvYIV0QKh50kpQLIGgkmBd7fFU6wgxxm47l9WV353NmcuU171z4/exec',

  // Default Preparation Profile Settings
  DEFAULT_EXAM_NAME: 'NEET 2027',
  DEFAULT_TIMELINE_START: '2026-12-01',
  DEFAULT_TIMELINE_END: '2027-03-31',
  TIMEZONE: 'Asia/Kolkata',

  // Self-Hosted PDF.js Paths (Apache-2.0, zero external CDN requests)
  PDFJS_MODULE_URL: '../vendor/pdfjs/pdf.mjs',
  PDFJS_WORKER_URL: './vendor/pdfjs/pdf.worker.mjs',

  // No-Cap Chunked PDF Transfer Settings (exact multiples of 256 KB for Drive API)
  PDF_UPLOAD_CHUNK_BYTES: 1572864,    // 1.5 MB per upload chunk
  PDF_DOWNLOAD_CHUNK_BYTES: 1572864,  // 1.5 MB per download chunk
  PDF_TRANSFER_MAX_RETRIES: 2,

  // High-Speed Live Sync & Polling Intervals
  POLL_SESSION_MS: 1800,              // 1.8s fast updates inside active Study Session
  POLL_PRESENCE_MS: 5000,             // 5s fast Live Activity updates when idle
  POLL_DASHBOARD_MS: 30000,           // 30s background dashboard sync
  CLOCK_RESYNC_MS: 300000,            // Re-verify network clock every 5 minutes
  STUDY_FLUSH_INTERVAL_SEC: 30,       // Flush accumulated Smart Study Timer seconds
  API_TIMEOUT_MS: 45000,              // Safe timeout for cold starts & large PDF chunks

  // Ephemeral Disappearing Doubt Rules (triggered ONLY after visible on screen)
  DOUBT_LINE_THRESHOLD: 4,            // <= 4 lines -> 30s, > 4 lines -> 60s
  DOUBT_SHORT_TTL_MS: 30000,          // 30 seconds
  DOUBT_LONG_TTL_MS: 60000,           // 60 seconds (1 minute)

  // Light-Theme Bar Graph Palette (Self = deep productivity green)
  GRAPH_PALETTE: Object.freeze([
    '#216E39',
    '#065FD4',
    '#D93025',
    '#6D28D9',
    '#EA580C',
    '#0891B2',
    '#CA8A04',
    '#BE185D'
  ])
});