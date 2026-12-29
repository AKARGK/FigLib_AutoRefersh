/**
 * LibPilot dashboard — orchestration + UI.
 *
 * Responsibilities:
 *  - Settings / token storage (chrome.storage.local)
 *  - Folder scanning through lib/figma-api.js
 *  - Driving a dedicated Figma tab: navigate → inject automation.js → prepare
 *    → (apply → verify) → next file
 *  - Live UI, run history, exports
 *
 * All waiting that could take a while happens inside the Figma tab (visible,
 * not throttled by Chrome) via `__libpilot.wait`; the dashboard itself only
 * uses event-driven tab listeners.
 */

import {
  STATUS,
  parseFigmaSource,
  buildFileUrl,
  formatDuration,
  formatDateTime,
  formatShortDateTime,
  summarizeResults,
  isTerminal,
  fileProgress,
  overallProgress,
  resultsToCsv,
  safeFilename,
  createRunId,
  runSummaryLine,
} from './lib/figma-core.js';
import { scanFromInput, FigmaApiError } from './lib/figma-api.js';

/* ────────────────────────────── Constants ────────────────────────────── */

const KEYS = {
  settings: 'libpilot.settings.v1',
  history: 'libpilot.history.v1',
  lastScan: 'libpilot.lastScan.v1',
};

const DEFAULT_SETTINGS = {
  token: '',
  sourceUrl: '',
  figmaEmail: '',
  figmaPassword: '',
  includeSubfolders: true,
  mode: 'update',
  openMode: 'foreground',
  urlMode: 'auto',
  loginTimeoutSec: 120,
  applyTimeoutSec: 180,
  closeTab: true,
};

const MAX_HISTORY = 20;
const AFTER_APPLY_MS = 1500; // let Figma finish saving after the update is confirmed before leaving the file
const BETWEEN_FILES_MS = 100;
// When Figma says a document has unsaved changes, LibPilot skips that file,
// keeps its tab open so Figma can keep auto-saving, finishes the other files
// and then comes back to re-check the deferred one after about 30 seconds.
// If Figma still shows the notice, keep the tab parked and re-check again
// (up to UNSAVED_MAX_RECHECKS times in total) before reporting honestly.
const UNSAVED_RETRY_MS = 30000;
const UNSAVED_MAX_RECHECKS = 3;

// declarativeNetRequest session rule that blocks Figma's local desktop bridge
// (http://127.0.0.1:44950/figma/desktop/*) for the automated tab only, so the
// page loads the editor instead of bouncing to the Figma desktop app.
const DNR_RULE_ID = 10001;
const DESKTOP_BRIDGE_REGEX = '^https?://(127\\.0\\.0\\.1|localhost)(:\\d+)?/figma/desktop/';
const DESKTOP_BRIDGE_RESOURCE_TYPES = [
  'xmlhttprequest',
  'ping',
  'other',
  'script',
  'image',
  'media',
  'font',
  'stylesheet',
  'sub_frame',
  'websocket',
  'webtransport',
  'webbundle',
  'csp_report',
  'object',
];

// MAIN-world content script (lib/visibility-shim.js) temporarily registered
// while a run is active: lets Figma keep rendering/working while its tab is
// hidden (background tab, occluded or minimized window) so LibPilot can run
// in the background without stealing focus.
const VISIBILITY_SHIM_ID = 'libpilot-figma-bg-shim';
const VISIBILITY_SHIM_FILE = 'lib/visibility-shim.js';
const VISIBILITY_SHIM_MATCHES = ['https://www.figma.com/*', 'https://figma.com/*'];

const LOGIN_PATH_RE = /^https?:\/\/(?:www\.)?figma\.com\/(?:login|signup|logout|auth)(?:\/|\?|$)/i;

// Same unthrottled wait as automation.js: when the dashboard itself is hidden
// (browser minimized, window covered, another tab in front) DOM timers are
// throttled to ~1/s, so wait on the service worker's timer instead. The
// Figma work tab keeps making progress in the background meanwhile.
const sleep = (ms) => {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs === 0) return Promise.resolve();
  let hidden = false;
  try {
    hidden = document.visibilityState === 'hidden';
  } catch {
    /* ignore */
  }
  const rt = chrome?.runtime;
  if (!hidden || !rt || typeof rt.sendMessage !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    setTimeout(done, waitMs + 1000);
    try {
      rt.sendMessage({ type: 'libpilot:sleep', ms: waitMs }, () => {
        try {
          void rt.lastError;
        } catch {
          /* ignore */
        }
        done();
      });
    } catch {
      /* the backstop timer will resolve */
    }
  });
};

function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  if (!name || !domain) return String(email || '');
  const head = name.slice(0, Math.min(2, name.length));
  return `${head}${name.length > 2 ? '…' : ''}@${domain}`;
}

const STAT_DEFS = [
  { key: 'updated', label: '已更新', tone: 'success' },
  { key: 'noUpdates', label: '无需更新', tone: 'muted' },
  { key: 'wouldUpdate', label: '待更新', tone: 'warn' },
  { key: 'deferred', label: '稍后复查', tone: 'warn' },
  { key: 'partial', label: '部分完成', tone: 'warn' },
  { key: 'failed', label: '失败', tone: 'danger' },
  { key: 'skipped', label: '已跳过', tone: 'muted' },
];

class FatalRunError extends Error {}

/* ────────────────────────────── DOM refs ─────────────────────────────── */

const $ = (id) => document.getElementById(id);

const el = {
  tokenPill: $('tokenPill'),
  tokenPillText: $('tokenPillText'),
  tokenInput: $('tokenInput'),
  tokenRevealBtn: $('tokenRevealBtn'),
  tokenSaveBtn: $('tokenSaveBtn'),
  tokenClearBtn: $('tokenClearBtn'),

  figmaEmailInput: $('figmaEmailInput'),
  figmaPasswordInput: $('figmaPasswordInput'),
  figmaPasswordRevealBtn: $('figmaPasswordRevealBtn'),
  accountSaveBtn: $('accountSaveBtn'),
  accountClearBtn: $('accountClearBtn'),
  figmaLoginBtn: $('figmaLoginBtn'),
  accountPill: $('accountPill'),
  accountPillText: $('accountPillText'),

  sourceInput: $('sourceInput'),
  sourceError: $('sourceError'),
  subfoldersChk: $('subfoldersChk'),
  scanBtn: $('scanBtn'),
  scanMeta: $('scanMeta'),
  scanWarnings: $('scanWarnings'),

  openModeSel: $('openModeSel'),
  urlModeSel: $('urlModeSel'),
  loginTimeoutSel: $('loginTimeoutSel'),
  applyTimeoutSel: $('applyTimeoutSel'),
  closeTabChk: $('closeTabChk'),

  filesSection: $('filesSection'),
  fileCountBadge: $('fileCountBadge'),
  filesMeta: $('filesMeta'),
  searchInput: $('searchInput'),
  selectAllBtn: $('selectAllBtn'),
  selectNoneBtn: $('selectNoneBtn'),
  checkAll: $('checkAll'),
  filesBody: $('filesBody'),
  filesEmpty: $('filesEmpty'),

  runPanel: $('runPanel'),
  runTitle: $('runTitle'),
  runExportActions: $('runExportActions'),
  copySummaryBtn: $('copySummaryBtn'),
  exportCsvBtn: $('exportCsvBtn'),
  exportJsonBtn: $('exportJsonBtn'),
  progressBar: $('progressBar'),
  progressFill: $('progressFill'),
  progressText: $('progressText'),
  progressPercent: $('progressPercent'),
  progressElapsed: $('progressElapsed'),
  loginNotice: $('loginNotice'),
  loginNoticeText: $('loginNoticeText'),
  statRow: $('statRow'),
  runQueue: $('runQueue'),
  queueCount: $('queueCount'),
  currentFileName: $('currentFileName'),
  currentFileStep: $('currentFileStep'),
  currentPercent: $('currentPercent'),
  currentProgress: $('currentProgress'),
  currentProgressFill: $('currentProgressFill'),
  currentStages: $('currentStages'),
  currentFileMessage: $('currentFileMessage'),
  logCount: $('logCount'),
  runLog: $('runLog'),
  runFooter: $('runFooter'),
  runSummaryText: $('runSummaryText'),
  retryFailedBtn: $('retryFailedBtn'),

  historySection: $('historySection'),
  historyList: $('historyList'),
  clearHistoryBtn: $('clearHistoryBtn'),

  dock: $('dock'),
  dockInfoText: $('dockInfoText'),
  dockProgress: $('dockProgress'),
  dockProgressFill: $('dockProgressFill'),
  modeGroup: $('modeGroup'),
  runBtn: $('runBtn'),
  stopBtn: $('stopBtn'),
  toastStack: $('toastStack'),
};

/* ────────────────────────────── State ────────────────────────────────── */

const state = {
  settings: { ...DEFAULT_SETTINGS },
  scan: null,
  selected: new Set(),
  search: '',
  results: new Map(),
  run: null,
  history: [],
  scanning: false,
};

/** @type {Map<string, any>} */
let fileByKey = new Map();
let elapsedTimer = null;

/* ────────────────────────────── Small helpers ────────────────────────── */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const escAttr = esc;

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function maskToken(token) {
  const t = String(token || '');
  if (t.length <= 10) return '••••••';
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}

function showToast(message, tone = 'info', ms = 3600) {
  const div = document.createElement('div');
  div.className = 'toast';
  div.dataset.tone = tone;
  div.textContent = message;
  el.toastStack.appendChild(div);
  setTimeout(() => {
    div.classList.add('is-leaving');
    setTimeout(() => div.remove(), 240);
  }, ms);
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function statusChipHtml(status) {
  const meta = STATUS[status] || STATUS.queued;
  return `<span class="status-chip" data-tone="${meta.tone}"><i class="dot"></i>${esc(meta.label)}</span>`;
}

function setLoginNotice(show, text = '') {
  el.loginNotice.hidden = !show;
  if (show) el.loginNoticeText.textContent = text;
}

/* ────────────────────────────── Settings / token ─────────────────────── */

async function persistSettings() {
  try {
    await chrome.storage.local.set({ [KEYS.settings]: state.settings });
  } catch {
    /* storage may be unavailable in rare cases; the session still works */
  }
}

function updateTokenUI() {
  const token = state.settings.token;
  if (token) {
    el.tokenPill.dataset.tone = 'success';
    el.tokenPillText.textContent = `Token 已保存 · ${maskToken(token)}`;
    el.tokenPill.title = 'Token 只保存在本机 chrome.storage.local';
  } else {
    el.tokenPill.dataset.tone = 'muted';
    el.tokenPillText.textContent = '未连接 Figma';
    el.tokenPill.title = '';
  }
}

function fillFormFromSettings() {
  const s = state.settings;
  el.tokenInput.value = s.token || '';
  fillAccountFromSettings();
  el.sourceInput.value = s.sourceUrl || '';
  el.subfoldersChk.checked = s.includeSubfolders !== false;
  el.openModeSel.value = s.openMode === 'background' ? 'background' : 'foreground';
  el.urlModeSel.value = s.urlMode === 'design' ? 'design' : 'auto';
  el.loginTimeoutSel.value = String([60, 120, 180, 300].includes(Number(s.loginTimeoutSec)) ? Number(s.loginTimeoutSec) : 120);
  el.applyTimeoutSel.value = String([120, 180, 300, 480].includes(Number(s.applyTimeoutSec)) ? Number(s.applyTimeoutSec) : 180);
  el.closeTabChk.checked = s.closeTab !== false;
  if (s.mode !== 'dryRun' && s.mode !== 'update') s.mode = 'update';
}

function readFormSettings() {
  state.settings = {
    ...state.settings,
    sourceUrl: el.sourceInput.value.trim(),
    includeSubfolders: el.subfoldersChk.checked,
    openMode: el.openModeSel.value === 'background' ? 'background' : 'foreground',
    urlMode: el.urlModeSel.value === 'design' ? 'design' : 'auto',
    loginTimeoutSec: clamp(Number(el.loginTimeoutSel.value) || 120, 20, 900),
    applyTimeoutSec: clamp(Number(el.applyTimeoutSel.value) || 180, 60, 1200),
    closeTab: el.closeTabChk.checked,
  };
}

function saveTokenFromInput({ silent = false } = {}) {
  const value = el.tokenInput.value.trim();
  if (!value) {
    if (!silent) {
      showToast('请先粘贴 Figma Personal Access Token。', 'warn');
      el.tokenInput.focus();
    }
    return false;
  }
  const changed = value !== state.settings.token;
  state.settings.token = value;
  el.tokenInput.value = value;
  updateTokenUI();
  persistSettings();
  if (!silent) showToast(changed ? 'Token 已保存到本机浏览器。' : 'Token 已保存。', 'success');
  return true;
}

/** Make sure the token currently typed in the input is stored before a scan. */
function ensureTokenSaved() {
  const value = el.tokenInput.value.trim();
  if (!value) return false;
  if (value !== state.settings.token) {
    state.settings.token = value;
    updateTokenUI();
    persistSettings();
  }
  return true;
}

function clearToken() {
  state.settings.token = '';
  el.tokenInput.value = '';
  updateTokenUI();
  persistSettings();
  showToast('已清除本机保存的 Token。', 'info');
}

function updateAccountUI(mode = '') {
  const email = String(state.settings.figmaEmail || '').trim();
  const password = String(state.settings.figmaPassword || '');
  if (mode === 'logging_in') {
    el.accountPill.dataset.tone = 'warn';
    el.accountPillText.textContent = '正在登录 Figma 网页…';
    return;
  }
  if (email && password) {
    el.accountPill.dataset.tone = 'success';
    el.accountPillText.textContent = `账号已保存 · ${maskEmail(email)}`;
    el.accountPill.title = '账号与密码只保存在本机 chrome.storage.local';
  } else if (email || password) {
    el.accountPill.dataset.tone = 'warn';
    el.accountPillText.textContent = '账号信息不完整';
    el.accountPill.title = '';
  } else {
    el.accountPill.dataset.tone = 'muted';
    el.accountPillText.textContent = '未保存账号';
    el.accountPill.title = '';
  }
}

function fillAccountFromSettings() {
  el.figmaEmailInput.value = state.settings.figmaEmail || '';
  el.figmaPasswordInput.value = state.settings.figmaPassword || '';
}

function saveAccountFromInput({ silent = false } = {}) {
  const email = el.figmaEmailInput.value.trim();
  const password = el.figmaPasswordInput.value;
  if (!email || !password) {
    if (!silent) {
      showToast('请同时填写 Figma 账号（邮箱）和密码。', 'warn');
      (email ? el.figmaPasswordInput : el.figmaEmailInput).focus();
    }
    return false;
  }
  const changed =
    email !== state.settings.figmaEmail || password !== state.settings.figmaPassword;
  state.settings.figmaEmail = email;
  state.settings.figmaPassword = password;
  el.figmaEmailInput.value = email;
  updateAccountUI();
  persistSettings();
  if (!silent) showToast(changed ? 'Figma 账号已保存到本机浏览器。' : 'Figma 账号已保存。', 'success');
  return true;
}

/** Keep whatever account is currently typed in the inputs before a run. */
function syncAccountFromInputs() {
  const email = el.figmaEmailInput.value.trim();
  const password = el.figmaPasswordInput.value;
  if (!email || !password) return state.settings.figmaEmail && state.settings.figmaPassword;
  if (email !== state.settings.figmaEmail || password !== state.settings.figmaPassword) {
    state.settings.figmaEmail = email;
    state.settings.figmaPassword = password;
    updateAccountUI();
    persistSettings();
  }
  return true;
}

function clearAccount() {
  state.settings.figmaEmail = '';
  state.settings.figmaPassword = '';
  el.figmaEmailInput.value = '';
  el.figmaPasswordInput.value = '';
  updateAccountUI();
  persistSettings();
  showToast('已清除本机保存的 Figma 账号与密码。', 'info');
}

function setSourceError(message) {
  el.sourceError.hidden = !message;
  el.sourceError.textContent = message || '';
  el.sourceInput.setAttribute('aria-invalid', message ? 'true' : 'false');
}

/* ────────────────────────────── Scanning ─────────────────────────────── */

function renderScanMeta() {
  const s = state.scan;
  if (!s) {
    el.scanMeta.hidden = true;
    el.scanMeta.innerHTML = '';
    el.scanWarnings.hidden = true;
    el.scanWarnings.innerHTML = '';
    return;
  }
  el.scanMeta.hidden = false;
  el.scanMeta.innerHTML = `
    <div>
      <p class="scan-type">${s.kind === 'team' ? '团队' : '文件夹'}</p>
      <strong>${esc(s.name)}</strong>
    </div>
    <div class="meta-stats">
      <span><b>${s.files.length}</b> 个文件</span>
      <span><b>${s.foldersScanned}</b> 个文件夹</span>
      <span>${esc(formatDateTime(s.scannedAt))}</span>
    </div>`;

  const warnings = [...(s.warnings || [])];
  if (s.files.length === 0) {
    warnings.unshift('没有找到任何文件：请确认文件夹不是空的，且 Token 对应的账号有访问权限。');
  }
  if (warnings.length > 0) {
    el.scanWarnings.hidden = false;
    el.scanWarnings.innerHTML = warnings.map((w) => `<li>${esc(w)}</li>`).join('');
  } else {
    el.scanWarnings.hidden = true;
    el.scanWarnings.innerHTML = '';
  }
}

function setScanBusy(busy, text = '') {
  el.scanBtn.classList.toggle('is-busy', busy);
  el.scanBtn.disabled = busy;
  el.scanBtn.querySelector('.btn-label').textContent = busy ? '扫描中' : '扫描文件';
  if (busy) {
    el.scanMeta.hidden = false;
    el.scanMeta.innerHTML = `
      <div>
        <p class="scan-type">正在扫描文件夹</p>
        <strong class="scan-progress">${esc(text)}</strong>
      </div>`;
    el.scanWarnings.hidden = true;
  } else {
    renderScanMeta();
  }
  refreshDock();
}

function applyScan(result, { persist = true } = {}) {
  const files = (Array.isArray(result.files) ? result.files : []).filter((f) => f && f.key);
  state.scan = {
    name: result.name || '文件夹',
    kind: result.kind === 'team' ? 'team' : 'folder',
    files,
    foldersScanned: Number(result.foldersScanned) || 0,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    scannedAt: result.scannedAt || new Date().toISOString(),
  };
  fileByKey = new Map(files.map((f) => [f.key, f]));
  state.selected = new Set(files.map((f) => f.key));
  state.results = new Map();
  state.search = '';
  el.searchInput.value = '';

  if (!state.run?.active) {
    state.run = null;
    el.runPanel.hidden = true;
    setLoginNotice(false);
  }

  renderScanMeta();
  renderFiles();
  refreshDock();

  if (persist) {
    chrome.storage.local.set({ [KEYS.lastScan]: state.scan }).catch(() => {});
  }
}

async function handleScan() {
  if (state.scanning) return;
  if (state.run?.active) {
    showToast('运行进行中，请先等待完成或点击「停止」。', 'warn');
    return;
  }

  const raw = el.sourceInput.value.trim();
  state.settings.sourceUrl = raw;
  persistSettings();
  setSourceError('');

  const parsed = parseFigmaSource(raw);
  if (parsed.kind === 'file') {
    setSourceError(parsed.error);
    showToast('这是单个文件的链接，请粘贴它所在的文件夹链接。', 'warn');
    el.sourceInput.focus();
    return;
  }
  if (parsed.kind !== 'folder' && parsed.kind !== 'team') {
    setSourceError(parsed.error || '链接无法识别，请粘贴 Figma 文件夹链接。');
    el.sourceInput.focus();
    return;
  }
  if (!ensureTokenSaved()) {
    setSourceError('还缺少 Figma Personal Access Token：请先在上方「01 连接 Figma」里填写并保存。');
    el.tokenInput.focus();
    showToast('请先填写 Figma Token（需要 folders:read 权限）。', 'warn');
    return;
  }

  state.scanning = true;
  setScanBusy(true, '正在连接 Figma…');
  try {
    const result = await scanFromInput(raw, {
      token: state.settings.token,
      includeSubfolders: state.settings.includeSubfolders,
      onProgress: (p) => {
        if (!state.scanning) return;
        const folder = p.folderName ? `「${p.folderName}」` : '';
        setScanBusy(true, `正在读取 ${folder || '文件夹'} · 已扫描 ${p.foldersScanned} 个文件夹 · 发现 ${p.filesFound} 个文件`);
      },
    });
    state.scanning = false;
    applyScan(result);
    setScanBusy(false);
    if (result.files.length > 0) {
      showToast(`扫描完成：发现 ${result.files.length} 个文件，${result.foldersScanned} 个文件夹。`, 'success');
      el.filesSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      showToast('扫描完成，但文件夹里没有文件。', 'warn');
    }
  } catch (err) {
    state.scanning = false;
    const message = err instanceof FigmaApiError ? err.message : `扫描失败：${err?.message || err}`;
    const hint = err instanceof FigmaApiError ? err.hint : '';
    setSourceError(hint ? `${message} ${hint}` : message);
    setScanBusy(false);
    showToast(message, 'danger', 4800);
    if (err instanceof FigmaApiError && err.code === 'unauthorized') el.tokenInput.focus();
  }
}

/* ────────────────────────────── File table ───────────────────────────── */

function visibleFiles() {
  const files = state.scan?.files || [];
  const q = state.search.trim().toLowerCase();
  if (!q) return files;
  return files.filter(
    (f) =>
      f.name.toLowerCase().includes(q) ||
      (f.folderPath || '').toLowerCase().includes(q) ||
      f.key.toLowerCase().includes(q),
  );
}

function rowFor(key) {
  return el.filesBody.querySelector(`tr[data-key="${CSS.escape(key)}"]`);
}

function rowHtml(file) {
  const key = file.key;
  const selected = state.selected.has(key);
  const current = !!(state.run?.active && state.run.currentKey === key);
  const res = state.results.get(key);
  const st = res?.status || 'queued';
  const info = fileProgress(res, state.run?.mode);
  const classes = [selected ? 'is-selected' : '', current ? 'is-current' : ''].filter(Boolean).join(' ');
  const href = file.url || buildFileUrl(key);
  return `<tr data-key="${escAttr(key)}" data-status="${escAttr(st)}"${classes ? ` class="${classes}"` : ''}>
    <td class="col-check"><input type="checkbox" data-action="toggle-file" data-key="${escAttr(key)}"${selected ? ' checked' : ''} aria-label="选择 ${escAttr(file.name)}" /></td>
    <td class="cell-file">
      <a class="file-name" href="${escAttr(href)}" target="_blank" rel="noopener" title="在 Figma 中打开">${esc(file.name)}</a>
      <span class="file-key">${esc(key)}</span>
    </td>
    <td class="cell-path" title="${escAttr(file.folderPath || '')}">${esc(file.folderPath || '—')}</td>
    <td class="cell-date">${file.lastModified ? esc(formatShortDateTime(file.lastModified)) : '—'}</td>
    <td class="cell-status" data-status="${escAttr(st)}" data-tone="${escAttr(info.tone)}" data-sig="${escAttr(`${st}|${res ? 1 : 0}|${info.tone}`)}">${statusChipHtml(st)}${rowProgressHtml(info, !!res)}</td>
  </tr>`;
}

function rowProgressHtml(info, show) {
  if (!show) return '';
  return `<span class="row-progress${info.indeterminate ? ' is-busy' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${info.percent}" aria-label="文件进度"><i style="width:${info.percent}%"></i></span>`;
}

function renderFiles() {
  const scan = state.scan;
  const hasFiles = !!(scan && scan.files.length > 0);
  el.filesSection.hidden = !hasFiles;
  if (!hasFiles) {
    refreshDock();
    return;
  }
  const visible = visibleFiles();
  el.filesBody.innerHTML = visible.map(rowHtml).join('');
  el.filesEmpty.hidden = visible.length > 0;
  el.fileCountBadge.textContent = String(scan.files.length);
  refreshDock();
}

function updateRow(key) {
  const res = state.results.get(key);
  const st = res?.status || 'queued';
  const info = fileProgress(res, state.run?.mode);
  const tr = rowFor(key);
  if (tr) {
    tr.classList.toggle('is-current', !!(state.run?.active && state.run.currentKey === key));
    tr.dataset.status = st;
    const cell = tr.querySelector('.cell-status');
    if (cell) {
      const sig = `${st}|${res ? 1 : 0}|${info.tone}`;
      if (cell.dataset.sig !== sig) {
        cell.dataset.sig = sig;
        cell.dataset.status = st;
        cell.dataset.tone = info.tone;
        cell.innerHTML = statusChipHtml(st) + rowProgressHtml(info, !!res);
      }
      const bar = cell.querySelector('.row-progress');
      if (bar) {
        bar.classList.toggle('is-busy', info.indeterminate);
        bar.setAttribute('aria-valuenow', String(info.percent));
        const fill = bar.firstElementChild;
        if (fill) fill.style.width = `${info.percent}%`;
      }
    }
  }
  updateQueueItem(key);
}

function highlightCurrentRow(key) {
  for (const tr of el.filesBody.querySelectorAll('tr.is-current')) tr.classList.remove('is-current');
  for (const li of el.runQueue.querySelectorAll('.queue-item.is-current')) li.classList.remove('is-current');
  if (!key) return;
  const tr = rowFor(key);
  if (tr) tr.classList.add('is-current');
  const li = queueItemFor(key);
  if (li) {
    li.classList.add('is-current');
    try {
      li.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {
      /* ignore environments without scrollIntoView */
    }
  }
}

/* ────────────────────────────── File progress UI ─────────────────────── */

function queueItemFor(key) {
  return el.runQueue.querySelector(`.queue-item[data-key="${CSS.escape(key)}"]`);
}

function renderRunQueue() {
  const run = state.run;
  if (!run) {
    el.runQueue.innerHTML = '';
    el.queueCount.textContent = '0 / 0';
    return;
  }
  el.runQueue.innerHTML = run.keys
    .map((key, i) => {
      const res = state.results.get(key);
      const f = fileByKey.get(key);
      const name = res?.name || f?.name || key;
      return `<li class="queue-item" data-key="${escAttr(key)}" data-status="queued">
        <span class="queue-idx" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>
        <div class="queue-main">
          <div class="queue-line">
            <span class="queue-name" title="${escAttr(name)}">${esc(name)}</span>
            <span class="queue-state"></span>
          </div>
          <div class="queue-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="${escAttr(name)} 进度"><i></i></div>
        </div>
      </li>`;
    })
    .join('');
  for (const key of run.keys) updateQueueItem(key);
  el.queueCount.textContent = `0 / ${run.keys.length}`;
}

function updateQueueItem(key) {
  const li = queueItemFor(key);
  if (!li) return;
  const run = state.run;
  const res = state.results.get(key);
  const info = fileProgress(res, run?.mode);
  const st = res?.status || 'queued';
  const sig = `${st}|${res ? 1 : 0}|${info.tone}`;
  if (li.dataset.status !== st) li.dataset.status = st;
  if (li.dataset.tone !== info.tone) li.dataset.tone = info.tone;
  if (li.dataset.sig !== sig) {
    li.dataset.sig = sig;
    li.classList.toggle('is-busy', info.indeterminate);
  }
  const stateEl = li.querySelector('.queue-state');
  if (stateEl) {
    const text = `${info.label} · ${info.percent}%`;
    if (stateEl.textContent !== text) stateEl.textContent = text;
  }
  const track = li.querySelector('.queue-track');
  if (track) {
    if (track.getAttribute('aria-valuenow') !== String(info.percent)) {
      track.setAttribute('aria-valuenow', String(info.percent));
    }
    const fill = track.firstElementChild;
    const width = `${info.percent}%`;
    if (fill && fill.style.width !== width) fill.style.width = width;
  }
}

let renderedStageSig = '';

function renderCurrentProgress(info) {
  if (!info) {
    el.currentPercent.textContent = '—';
    el.currentProgressFill.style.width = '0%';
    el.currentProgress.setAttribute('aria-valuenow', '0');
    el.currentProgress.dataset.tone = 'muted';
    el.currentProgress.classList.remove('is-busy');
    if (renderedStageSig !== 'empty') {
      renderedStageSig = 'empty';
      el.currentStages.innerHTML = '';
    }
    return;
  }
  el.currentPercent.textContent = `${info.percent}%`;
  el.currentProgressFill.style.width = `${info.percent}%`;
  el.currentProgress.setAttribute('aria-valuenow', String(info.percent));
  el.currentProgress.dataset.tone = info.tone;
  el.currentProgress.classList.toggle('is-busy', info.indeterminate);

  const sig = info.steps.map((s) => s.id).join('|');
  if (renderedStageSig !== sig) {
    renderedStageSig = sig;
    el.currentStages.innerHTML = info.steps
      .map(
        (s) =>
          `<li class="stage-step" data-state="pending"><span class="stage-dot" aria-hidden="true"></span><span class="stage-label">${esc(s.label)}</span></li>`,
      )
      .join('');
  }
  const nodes = el.currentStages.children;
  info.steps.forEach((s, i) => {
    const li = nodes[i];
    if (!li) return;
    if (li.dataset.state !== s.state) li.dataset.state = s.state;
    if (s.state === 'active' || s.state === 'warn' || s.state === 'failed') li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });
}

function countSelected() {
  const files = state.scan?.files || [];
  let n = 0;
  for (const f of files) if (state.selected.has(f.key)) n++;
  return n;
}

function setVisibleSelected(select) {
  const visible = visibleFiles();
  for (const f of visible) {
    if (select) state.selected.add(f.key);
    else state.selected.delete(f.key);
    const tr = rowFor(f.key);
    if (tr) {
      tr.classList.toggle('is-selected', select);
      const box = tr.querySelector('input[data-action="toggle-file"]');
      if (box) box.checked = select;
    }
  }
  refreshDock();
}

function toggleFileSelection(key, checked) {
  if (checked) state.selected.add(key);
  else state.selected.delete(key);
  const tr = rowFor(key);
  if (tr) tr.classList.toggle('is-selected', checked);
  refreshDock();
}

/* ────────────────────────────── Dock ─────────────────────────────────── */

function refreshDock() {
  const scan = state.scan;
  const hasFiles = !!(scan && scan.files.length > 0);
  el.dock.hidden = !hasFiles;
  document.body.classList.toggle('has-dock', hasFiles);

  const run = state.run;
  const active = !!run?.active;
  el.dockProgress.hidden = !active;

  if (!state.scanning) el.scanBtn.disabled = active;

  if (!hasFiles) return;

  const total = scan.files.length;
  const selected = countSelected();
  const mode = state.settings.mode;

  for (const b of el.modeGroup.querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    b.disabled = active;
  }

  el.runBtn.hidden = active;
  el.runBtn.disabled = selected === 0 || state.scanning || active;
  el.runBtn.textContent =
    mode === 'dryRun'
      ? selected > 0
        ? `仅预览 ${selected} 个文件`
        : '仅预览'
      : selected > 0
        ? `开始更新 ${selected} 个文件`
        : '开始更新';

  el.stopBtn.hidden = !active;
  el.stopBtn.disabled = !!run?.cancelRequested;
  el.stopBtn.textContent = run?.cancelRequested ? '正在停止…' : '停止';

  if (active && run) {
    const results = run.keys.map((k) => state.results.get(k)).filter(Boolean);
    const c = summarizeResults(results);
    const pct = overallProgress(results, run.mode);
    const curRes = run.currentKey ? state.results.get(run.currentKey) : null;
    const curPct = curRes ? fileProgress(curRes, run.mode).percent : null;
    el.dockProgress.setAttribute('aria-valuenow', String(pct));
    el.dockProgressFill.style.width = `${pct}%`;
    el.dockInfoText.innerHTML = `<strong>${c.done}</strong> / ${run.keys.length} 已处理 <span class="muted">· 总进度 ${pct}%${
      curPct != null ? ` · 当前文件 ${curPct}%` : ''
    } · ${run.mode === 'dryRun' ? '仅预览' : '更新 Library'}</span>`;
  } else {
    const eta =
      selected > 0
        ? ` · 预计约 ${formatDuration(selected * (mode === 'dryRun' ? 7000 : 16000))}`
        : '';
    el.dockInfoText.innerHTML = `<strong>${selected}</strong> 个文件已选 <span class="muted">· 共 ${total} 个${eta}</span>`;
  }

  el.filesMeta.textContent = `来自「${scan.name}」· 已选 ${selected} / ${total} · 扫描于 ${formatDateTime(scan.scannedAt)}`;
  el.fileCountBadge.textContent = String(total);

  const visible = visibleFiles();
  const selectedVisible = visible.filter((f) => state.selected.has(f.key)).length;
  el.checkAll.checked = visible.length > 0 && selectedVisible === visible.length;
  el.checkAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
  el.checkAll.disabled = visible.length === 0;
  el.selectAllBtn.disabled = visible.length === 0 || selectedVisible === visible.length;
  el.selectNoneBtn.disabled = selectedVisible === 0;
}

/* ────────────────────────────── Run UI ───────────────────────────────── */

function updateRowByKey(key, patch) {
  const prev = state.results.get(key) || {
    key,
    name: fileByKey.get(key)?.name || key,
    folderPath: fileByKey.get(key)?.folderPath || '',
    status: 'queued',
    message: '',
    pendingCount: null,
    applyCycles: 0,
    verified: null,
    durationMs: 0,
    subProgress: 0,
    logs: [],
  };
  state.results.set(key, { ...prev, ...patch });
  updateRow(key);
  updateRunUI();
}

function updateRunUI() {
  const run = state.run;
  if (!run) {
    refreshDock();
    return;
  }

  const results = run.keys.map((k) => state.results.get(k)).filter(Boolean);
  const counts = summarizeResults(results);
  const total = run.keys.length;
  const done = counts.done;
  const percent = overallProgress(results, run.mode);

  el.statRow.innerHTML = STAT_DEFS.map(
    (d) =>
      `<div class="stat" data-tone="${d.tone}"><span class="stat-num">${counts[d.key] || 0}</span><span class="stat-label">${d.label}</span></div>`,
  ).join('');
  el.progressFill.style.width = `${percent}%`;
  el.progressBar.setAttribute('aria-valuenow', String(percent));
  el.progressText.textContent = `${done} / ${total}`;
  el.progressPercent.textContent = `${percent}%`;
  el.progressElapsed.textContent = formatDuration((run.finishedAt || Date.now()) - run.startedAt);
  el.queueCount.textContent = `${done} / ${total}`;

  if (run.active) {
    const cur = run.currentKey ? state.results.get(run.currentKey) : null;
    const file = run.currentKey ? fileByKey.get(run.currentKey) : null;
    if (file && cur) {
      const info = fileProgress(cur, run.mode);
      el.currentFileName.textContent = file.name;
      const stepNo = info.activeStep >= 0 ? `步骤 ${info.activeStep + 1}/${info.totalSteps} · ` : '';
      el.currentFileStep.textContent =
        cur.status === 'waiting_login'
          ? `${stepNo}${info.label} · 请查看弹出的 Figma 标签页`
          : `${stepNo}${info.label}`;
      el.currentFileMessage.hidden = !cur.message;
      el.currentFileMessage.textContent = cur.message || '';
      renderCurrentProgress(info);
    } else {
      el.currentFileName.textContent = run.cancelRequested ? '正在停止…' : '准备下一个文件…';
      el.currentFileStep.textContent = run.cancelRequested ? '等待当前步骤结束' : '行进中';
      el.currentFileMessage.hidden = true;
      el.currentFileMessage.textContent = '';
      renderCurrentProgress(null);
    }
    el.runTitle.textContent = run.cancelRequested
      ? '正在停止…'
      : run.phase === 'recheck'
        ? run.mode === 'dryRun'
          ? '正在复查未保存文件…'
          : '正在复查并更新未保存文件…'
        : run.mode === 'dryRun'
          ? '正在检查 Library 更新…'
          : '正在更新 Library…';
    el.runFooter.hidden = true;
    el.runExportActions.hidden = true;
    el.retryFailedBtn.hidden = true;
  } else {
    const finishedLabel = run.cancelRequested
      ? '已停止'
      : run.abortedReason
        ? '运行中断'
        : run.mode === 'dryRun'
          ? '预览完成'
          : '全部处理完毕';
    const lastKey = run.lastKey || run.currentKey || run.keys[run.keys.length - 1] || null;
    const lastFile = lastKey ? fileByKey.get(lastKey) : null;
    const lastRes = lastKey ? state.results.get(lastKey) : null;
    const lastInfo = lastRes ? fileProgress(lastRes, run.mode) : null;
    el.currentFileName.textContent = lastFile ? lastFile.name : finishedLabel;
    el.currentFileStep.textContent = `${finishedLabel} · 用时 ${formatDuration(run.durationMs || 0)} · 已处理 ${done} / ${total}`;
    el.currentFileMessage.hidden = !run.abortedReason;
    el.currentFileMessage.textContent = run.abortedReason || '';
    renderCurrentProgress(lastInfo);
    el.runTitle.textContent = run.title || finishedLabel;
    el.runFooter.hidden = false;
    el.runSummaryText.textContent = run.summary || '';
    el.runExportActions.hidden = false;
    const retryKeys = run.keys.filter((k) => ['failed', 'partial'].includes(state.results.get(k)?.status));
    el.retryFailedBtn.hidden = retryKeys.length === 0;
    el.retryFailedBtn.textContent = `重试失败项（${retryKeys.length}）`;
  }

  refreshDock();
}

function addLog(line) {
  const run = state.run;
  if (!run) return;
  const now = new Date();
  const stamp = now.toLocaleTimeString('zh-CN', { hour12: false });
  run.logs.push({ t: now.toISOString(), line });
  if (run.logs.length > 500) run.logs.splice(0, run.logs.length - 500);
  el.runLog.textContent += `[${stamp}] ${line}\n`;
  el.logCount.textContent = `${run.logs.length} 行`;
  el.runLog.scrollTop = el.runLog.scrollHeight;
}

function addLogs(lines) {
  for (const raw of Array.isArray(lines) ? lines : []) {
    const line = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (line) addLog(`    · ${line}`);
  }
}

function startElapsedTicker() {
  if (elapsedTimer) clearInterval(elapsedTimer);
  elapsedTimer = setInterval(() => {
    const run = state.run;
    if (run?.active) {
      el.progressElapsed.textContent = formatDuration(Date.now() - run.startedAt);
    }
  }, 250);
}

/* ────────────────────────────── Chrome tab plumbing ──────────────────── */

async function createAutomationTab(foreground) {
  let windowId;
  try {
    const win = await chrome.windows.getCurrent();
    windowId = win.id;
  } catch {
    /* use default window */
  }
  const tab = await chrome.tabs.create({
    url: 'about:blank',
    active: !!foreground,
    ...(windowId != null ? { windowId } : {}),
  });
  if (tab.id == null) throw new FatalRunError('无法创建 Figma 工作标签页。');
  return tab.id;
}

/**
 * Create the tab for a file run. Foreground mode uses a dedicated work window
 * (focused once at the start) so the Figma tab stays visible while the user
 * watches the dashboard in another window. Background mode uses an inactive
 * tab in the current window and never switches the user's active tab.
 * In both modes the visibility shim keeps Figma working once the tab is hidden
 * (user switches windows, minimizes the browser, etc.).
 */
async function createWorkTab(run) {
  if (state.settings.openMode === 'background') {
    return await createAutomationTab(false);
  }
  const wid = run?.workWindowId;
  if (wid != null) {
    try {
      await chrome.windows.get(wid);
      const tab = await chrome.tabs.create({ windowId: wid, url: 'about:blank', active: true });
      if (tab?.id != null) return tab.id;
    } catch {
      /* work window was closed by the user; create a fresh one below */
    }
  }
  const win = await chrome.windows.create({ url: 'about:blank', focused: true });
  let tab = win?.tabs?.[0];
  if (!tab?.id && win?.id != null) {
    try {
      tab = (await chrome.tabs.query({ windowId: win.id }))[0];
    } catch {
      /* fall through to the error below */
    }
  }
  if (!tab?.id) throw new FatalRunError('无法创建 Figma 工作窗口。');
  if (run) run.workWindowId = win.id;
  return tab.id;
}

/* ────────────────────────────── Desktop-app guard ────────────────────── */

/**
 * Block Figma's local desktop bridge (http://127.0.0.1:44950/figma/desktop/*)
 * for the automated work tab(s) via a declarativeNetRequest session rule.
 * Without this, Figma web tries to hand the file to the Figma desktop app (or
 * shows the "Open here instead" interstitial) instead of loading the editor.
 * Accepts one tab id or an array (a run can hold several work tabs when an
 * unsaved file is parked and the next file needs a fresh tab).
 */
async function installDesktopBridgeGuard(tabIds) {
  try {
    if (!chrome.declarativeNetRequest?.updateSessionRules) return false;
    const ids = (Array.isArray(tabIds) ? tabIds : [tabIds])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0);
    if (ids.length === 0) {
      // No work tabs left (e.g. every parked tab was released): drop the rule.
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DNR_RULE_ID] });
      return true;
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RULE_ID],
      addRules: [
        {
          id: DNR_RULE_ID,
          priority: 1,
          action: { type: 'block' },
          condition: {
            regexFilter: DESKTOP_BRIDGE_REGEX,
            tabIds: Array.from(new Set(ids)),
            resourceTypes: DESKTOP_BRIDGE_RESOURCE_TYPES,
          },
        },
      ],
    });
    return true;
  } catch (err) {
    console.warn('[LibPilot] installDesktopBridgeGuard failed', err);
    return false;
  }
}

async function clearDesktopBridgeGuard() {
  try {
    if (!chrome.declarativeNetRequest?.updateSessionRules) return;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DNR_RULE_ID] });
  } catch {
    /* ignore */
  }
}

/* ────────────────────────────── Background-run shim ──────────────────── */

/**
 * Register the MAIN-world visibility/rAF shim for Figma pages during a run.
 * Registered before the work tab navigates to Figma and removed in finishRun
 * (or on pagehide / next init), so it never leaks into normal browsing.
 */
async function installVisibilityShim() {
  try {
    if (!chrome.scripting?.registerContentScripts) return false;
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [VISIBILITY_SHIM_ID] });
    } catch {
      /* not registered */
    }
    await chrome.scripting.registerContentScripts([
      {
        id: VISIBILITY_SHIM_ID,
        js: [VISIBILITY_SHIM_FILE],
        matches: VISIBILITY_SHIM_MATCHES,
        runAt: 'document_start',
        world: 'MAIN',
        allFrames: false,
        persistAcrossSessions: false,
      },
    ]);
    return true;
  } catch (err) {
    console.warn('[LibPilot] installVisibilityShim failed', err);
    return false;
  }
}

async function clearVisibilityShim() {
  try {
    if (!chrome.scripting?.unregisterContentScripts) return;
    await chrome.scripting.unregisterContentScripts({ ids: [VISIBILITY_SHIM_ID] });
  } catch {
    /* not registered */
  }
}

/* ────────────────────────────── Figma web login helpers ──────────────── */

/** Read a visible login error message from the login page (best effort). */
async function readLoginError(tabId) {
  try {
    const entries = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const text = (document.body?.innerText || '').slice(0, 6000);
        const re =
          /(incorrect|invalid|wrong password|doesn't match|does not match|too many|try again|check your (?:email|password)|verify (?:it|your)|captcha|错误|不正确|次数过多|验证)/i;
        const line = text
          .split(/\n+/)
          .map((s) => s.trim())
          .find((s) => s && s.length < 200 && re.test(s));
        return line || '';
      },
    });
    return String(entries?.[0]?.result || '');
  } catch {
    return '';
  }
}

/**
 * Wait until the login page navigates away (Figma login is a full page load,
 * not an SPA transition) and the destination finishes loading.
 */
async function waitForLoginComplete(tabId, timeoutMs = 60000) {
  const start = Date.now();
  let onLoginCompleteSince = 0;
  while (Date.now() - start < timeoutMs) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return { ok: false, message: '登录标签页被关闭。' };
    }
    const url = tab.url || '';
    if (!url || url === 'about:blank') {
      await sleep(200);
      continue;
    }
    if (!LOGIN_PATH_RE.test(url)) {
      if (tab.status === 'complete') {
        // Give a client-side redirect (e.g. to the file browser) a moment to start.
        await sleep(250);
        let again;
        try {
          again = await chrome.tabs.get(tabId);
        } catch {
          return { ok: false, message: '登录标签页被关闭。' };
        }
        if (again.status === 'complete' && !LOGIN_PATH_RE.test(again.url || '')) {
          return { ok: true, url: again.url };
        }
      }
      onLoginCompleteSince = 0;
    } else if (tab.status === 'complete') {
      onLoginCompleteSince ||= Date.now();
      const stayed = Date.now() - onLoginCompleteSince;
      if (stayed > 2500) {
        const err = await readLoginError(tabId);
        if (err) return { ok: false, message: `Figma 拒绝了登录：${err}` };
        if (stayed > 15000) {
          return {
            ok: false,
            message: '停留在 Figma 登录页（可能需要验证码或两步验证，无法自动完成）。',
          };
        }
      }
    } else {
      onLoginCompleteSince = 0;
    }
    await sleep(220);
  }
  return { ok: false, message: '登录超时（登录页没有跳转）。' };
}

/**
 * Log in inside a tab. If the tab is not already showing Figma's login page,
 * navigate it to /login first (navigating to /login while already logged in
 * just redirects to the files dashboard, which is reported as ok).
 */
async function performLoginInTab(tabId, creds, { timeoutMs = 45000 } = {}) {
  let tab = await chrome.tabs.get(tabId);
  if (!LOGIN_PATH_RE.test(tab.url || '')) {
    await navigateTab(tabId, 'https://www.figma.com/login', 45000);
    tab = await chrome.tabs.get(tabId);
    if (!LOGIN_PATH_RE.test(tab.url || '')) {
      return { ok: true, submitted: false, alreadyLoggedIn: true };
    }
  }
  await injectAutomation(tabId);
  let res;
  try {
    res = await callAutomation(tabId, 'login', { email: creds.email, password: creds.password });
  } catch (err) {
    if (err instanceof FatalRunError) throw err;
    return { ok: false, message: humanizeAutomationError(err) };
  }
  if (!res || !res.ok) {
    return { ok: false, message: res?.message || '无法填写 Figma 登录表单。' };
  }
  if (!res.submitted) {
    return { ok: true, submitted: false };
  }
  const done = await waitForLoginComplete(tabId, timeoutMs);
  return { ...done, submitted: true };
}

/** "登录 Figma 网页" button: log in inside a temporary tab, then close it. */
async function handleActiveLogin() {
  if (state.run?.active) {
    showToast('自动化运行中，无法单独登录。', 'warn');
    return;
  }
  if (!el.figmaEmailInput.value.trim() || !el.figmaPasswordInput.value) {
    showToast('请先填写 Figma 账号（邮箱）和密码。', 'warn');
    el.figmaEmailInput.focus();
    return;
  }
  saveAccountFromInput({ silent: true });
  const creds = { email: state.settings.figmaEmail, password: state.settings.figmaPassword };
  el.figmaLoginBtn.disabled = true;
  el.figmaLoginBtn.classList.add('is-busy');
  updateAccountUI('logging_in');
  let tabId = null;
  try {
    tabId = await createAutomationTab(true);
    await installDesktopBridgeGuard(tabId);
    const lr = await performLoginInTab(tabId, creds, { timeoutMs: 60000 });
    if (!lr.ok) throw new Error(lr.message || '登录失败。');
    showToast(lr.alreadyLoggedIn ? '当前浏览器已经登录 Figma 网页。' : 'Figma 网页登录成功。', 'success');
  } catch (err) {
    if (err instanceof FatalRunError) throw err;
    showToast(`登录失败：${err?.message || err}`, 'danger', 6000);
  } finally {
    el.figmaLoginBtn.disabled = false;
    el.figmaLoginBtn.classList.remove('is-busy');
    updateAccountUI();
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* already closed */
      }
    }
    await clearDesktopBridgeGuard();
  }
}

/**
 * Activate a work tab inside its own window. Does NOT focus the window, so a
 * background run never steals focus from whatever the user is doing.
 */
async function activateTab(tabId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch {
    /* tab may be gone; the next call will report it */
  }
}

/**
 * Bring a tab to the user's attention: activate it and (only when explicitly
 * requested, e.g. for manual login) focus its browser window.
 */
async function bringTabToFront(tabId, focusWindow = false) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (focusWindow && tab?.windowId != null) {
      try {
        await chrome.windows.update(tab.windowId, { focused: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* tab may be gone; the next call will report it */
  }
}

function navigateTab(tabId, url, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    let started = false;
    let sawLoading = false;
    let oldUrl = '';

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (timer) clearTimeout(timer);
    };
    const finish = (err, value) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onUpdated = (id, info, tab) => {
      if (id !== tabId || done) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete') {
        if (!started || sawLoading || tab.url !== oldUrl) finish(null, tab);
      }
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(new FatalRunError('Figma 标签页被关闭，运行中断。'));
    };

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (done) return;
        if (tab.url === url && tab.status === 'complete') {
          finish(null, tab);
          return;
        }
        oldUrl = tab.url || '';
        sawLoading = tab.url === url; // an earlier navigation to the target is still in flight
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.onRemoved.addListener(onRemoved);
        timer = setTimeout(
          () => finish(new Error(`打开文件超时（${Math.round(timeoutMs / 1000)} 秒内页面没有加载完成）。`)),
          timeoutMs,
        );
        if (sawLoading) return;
        started = true;
        chrome.tabs.update(tabId, { url }).catch((err) => {
          const m = String(err?.message || err);
          if (/No tab with id|Invalid tab ID/i.test(m)) finish(new FatalRunError('Figma 标签页被关闭，运行中断。'));
          else finish(new Error(`无法打开 Figma 文件：${m}`));
        });
      })
      .catch((err) => {
        const m = String(err?.message || err);
        if (/No tab with id|Invalid tab ID/i.test(m)) finish(new FatalRunError('Figma 标签页被关闭，运行中断。'));
        else finish(new Error(m));
      });
  });
}

const isNoTabMessage = (m) => /No tab with id|Invalid tab ID|tab was closed|Tab .* closed/i.test(m);

async function tabExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

async function injectAutomation(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['automation.js'] });
  } catch (err) {
    const message = String(err?.message || err);
    if (isNoTabMessage(message)) throw new FatalRunError('Figma 标签页被关闭，运行中断。');
    if (!(await tabExists(tabId))) throw new FatalRunError('Figma 标签页被关闭，运行中断。');
    throw new Error('无法访问 Figma 页面（可能加载失败、被拦截，或被重定向到了非 Figma 页面）。');
  }
}

async function callAutomation(tabId, method, arg) {
  let entries;
  try {
    entries = await chrome.scripting.executeScript({
      target: { tabId },
      func: (methodName, payload) => {
        const api = globalThis.__libpilot;
        if (!api || typeof api[methodName] !== 'function') {
          return { ok: false, state: 'not_injected', message: '自动化脚本未注入（页面可能刚刚跳转）。' };
        }
        try {
          return Promise.resolve(api[methodName](payload));
        } catch (err) {
          return { ok: false, state: 'script_error', message: String(err?.message || err) };
        }
      },
      args: [method, arg ?? null],
    });
  } catch (err) {
    const message = String(err?.message || err);
    if (isNoTabMessage(message) || !(await tabExists(tabId))) {
      throw new FatalRunError('Figma 标签页被关闭，运行中断。');
    }
    throw new Error(`与 Figma 标签页通信失败：${message}`);
  }
  const result = entries?.[0]?.result;
  return result === undefined ? null : result;
}

/**
 * Run a long automation call (`apply`) while polling the page for its live
 * runtime stats, so the dashboard can show finer sub-step progress
 * (e.g. "已点击 1 / 3 次"). Poll failures are ignored: the main call reports
 * any real error.
 */
async function callAutomationWithProgress(tabId, method, arg, onProgress, intervalMs = 400) {
  let finished = false;
  let inflight = false;
  const timer = setInterval(() => {
    if (finished || inflight) return;
    inflight = true;
    callAutomation(tabId, 'getProgress', null)
      .then((p) => {
        if (!finished && p) onProgress(p);
      })
      .catch(() => {
        /* tab is navigating or closing; the main call will surface real errors */
      })
      .finally(() => {
        inflight = false;
      });
  }, intervalMs);
  try {
    return await callAutomation(tabId, method, arg);
  } finally {
    finished = true;
    clearInterval(timer);
  }
}

/** Sleep using timers inside the (visible) Figma tab, not the hidden dashboard. */
async function pageSleep(tabId, ms) {
  if (tabId == null || ms <= 0) return;
  try {
    await callAutomation(tabId, 'wait', ms);
  } catch {
    /* tab gone or navigated; the next step will surface the real error */
  }
}

async function dismissQuiet(tabId) {
  if (tabId == null) return;
  try {
    await callAutomation(tabId, 'dismiss', null);
  } catch {
    /* ignore */
  }
}

/** Read-only: does the Figma tab currently show an unsaved-changes notice? */
async function checkUnsavedQuiet(tabId) {
  if (tabId == null) return { found: false };
  try {
    const r = await callAutomation(tabId, 'checkUnsaved', null);
    return r && r.found ? r : { found: false };
  } catch {
    return { found: false };
  }
}

/**
 * Give the run a fresh work tab. Called when the current work tab must stay
 * open (e.g. it shows an unsaved-changes notice) so the next file can still
 * be processed in its own tab.
 */
async function rotateWorkTab(run) {
  const tabId = await createWorkTab(run);
  if (!Array.isArray(run.workTabs)) run.workTabs = [];
  run.workTabs.push(tabId);
  run.tabId = tabId;
  await installDesktopBridgeGuard(run.workTabs);
  addLog(`已为下一个文件新建工作标签页（之前未保存的文件标签页保持打开，等待自动保存）`);
  return tabId;
}

function humanizeAutomationError(err) {
  const m = String(err?.message || err || '未知错误');
  if (/Cannot access contents|Cannot access a chrome|extensions gallery/i.test(m)) {
    return '无法访问该 Figma 页面（可能被重定向到登录页或非 Figma 页面）。';
  }
  if (/Frame with ID .* was removed|document was unloaded|navigated/i.test(m)) {
    return '页面在自动化过程中发生了跳转，请重试。';
  }
  return m;
}

/* ────────────────────────────── Processing one file ──────────────────── */

async function verifyNoPending(tabId, prepOpts) {
  await dismissQuiet(tabId);
  try {
    const verify = await callAutomation(tabId, 'prepare', {
      ...prepOpts,
      updatesDetectTimeoutMs: Math.min(prepOpts.updatesDetectTimeoutMs ?? 25000, 25000),
      updatesLoadingTimeoutMs: Math.min(prepOpts.updatesLoadingTimeoutMs ?? 60000, 60000),
      updatesGraceMs: 2500,
    });
    return verify || { ok: false, state: 'verify_empty', message: '二次确认没有返回结果。' };
  } catch (err) {
    if (err instanceof FatalRunError) throw err;
    return { ok: false, state: 'verify_error', message: err?.message || String(err) };
  }
}

async function processFile(run, key, ctx = {}) {
  const file = fileByKey.get(key);
  if (!file) return;
  const settings = state.settings;
  const t0 = Date.now();
  const isResume = !!ctx.resume;
  const deferEntry = ctx.entry || null;
  const retryMs = Number.isFinite(Number(run.unsavedRetryMs))
    ? Math.max(0, Number(run.unsavedRetryMs))
    : UNSAVED_RETRY_MS;
  const maxRechecks =
    Number.isFinite(Number(run.unsavedMaxRechecks)) && Number(run.unsavedMaxRechecks) >= 1
      ? Math.floor(Number(run.unsavedMaxRechecks))
      : UNSAVED_MAX_RECHECKS;
  const retryLabel =
    retryMs >= 60000 ? `${Math.round(retryMs / 60000)} 分钟` : `${Math.max(1, Math.round(retryMs / 1000))} 秒`;
  const fileUrl = buildFileUrl(key, settings.urlMode === 'design' ? 'design' : 'auto');
  const keepVisible = settings.openMode !== 'background';
  const prepOpts = {
    applyTimeoutMs: Math.max(60000, settings.applyTimeoutSec * 1000),
    // Real Figma can take 10–45 s after the nav bar appears before the
    // Assets / library-updates entry is rendered (longer when the machine or
    // the network is busy), and the Updates list itself may keep loading
    // ("It's taking longer than expected…") for a while.
    assetsTimeoutMs: 60000,
    updatesDetectTimeoutMs: 25000,
    updatesLoadingTimeoutMs: 90000,
  };
  let settled = false;
  let cleanApply = false;
  let deferredHere = false; // parked / final-failed because of an unsaved notice
  let prevTabId = null;
  let resumeTabActive = false;

  const writeResult = (status, patch = {}) => {
    const durationMs = Date.now() - t0;
    const merged = { durationMs, ...patch };
    updateRowByKey(key, { status, ...merged });
    const icon =
      { updated: '✓', no_updates: '✓', would_update: '◐', deferred: '⏸', partial: '◐', skipped: '–', failed: '✗' }[
        status
      ] || '·';
    const extra = merged.message ? ` · ${merged.message}` : '';
    addLog(`${icon} ${file.name} — ${STATUS[status]?.label || status}（${formatDuration(durationMs)}）${extra}`);
  };

  const settle = (status, patch = {}) => {
    if (settled) return;
    settled = true;
    writeResult(status, patch);
  };

  /**
   * Figma showed an unsaved-changes notice. Never click Discard / Leave:
   *  - first pass: park the file (`deferred`), keep its tab open so Figma can
   *    keep auto-saving, and let the run continue with the next file;
   *  - re-check pass: if the notice is still there, keep the file parked and
   *    try again after another grace period, up to UNSAVED_MAX_RECHECKS times;
   *  - after the last failed re-check: report honestly and keep the tab open
   *    for the user to save manually.
   */
  const parkOrFailUnsaved = (info, opts = {}) => {
    const tabId = run.tabId;
    const cur = state.results.get(key) || {};
    const isConnSaving = info?.kind === 'connection_saving';
    const shortText = String(info?.text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const pendingCount =
      opts.pendingCount ?? (isResume ? deferEntry?.pendingCount : undefined) ?? cur.pendingCount ?? null;
    const applyCycles =
      opts.applyCycles ?? (isResume ? deferEntry?.applyCycles : undefined) ?? cur.applyCycles ?? 0;
    deferredHere = true;
    if (isResume) {
      const attempt = Math.max(1, Math.floor(Number(deferEntry?.attempt) || 1));
      const hadApplied = !!(opts.hadApplied ?? deferEntry?.hadApplied);
      if (attempt < maxRechecks && !run.cancelRequested) {
        // Still unsaved after this re-check: keep the tab parked and open, and
        // try again after another grace period instead of giving up after one.
        const nextAttempt = attempt + 1;
        const dueAt = Date.now() + retryMs;
        if (tabId != null) {
          run.lockedTabs?.add(tabId);
          run.keepTabs?.add(tabId);
        }
        if (!Array.isArray(run.deferred)) run.deferred = [];
        run.deferred = run.deferred.filter((e) => e.key !== key);
        run.deferred.push({
          key,
          tabId,
          dueAt,
          detectedAt: deferEntry?.detectedAt || Date.now(),
          fromStatus: deferEntry?.fromStatus || 'checking',
          kind: info?.kind || 'unsaved',
          hadApplied,
          pendingCount,
          applyCycles,
          attempt: nextAttempt,
        });
        const word = isConnSaving ? '保存连接异常' : '文件未保存';
        addLog(
          `  ↻ 第 ${attempt}/${maxRechecks} 次复查仍提示${word}${shortText ? `（${shortText}）` : ''}，保留标签页，约 ${retryLabel}后进行第 ${nextAttempt}/${maxRechecks} 次复查…`,
        );
        settle('deferred', {
          message: `${word}（第 ${attempt}/${maxRechecks} 次复查仍未消失），已保留标签页，约 ${retryLabel}后进行第 ${nextAttempt}/${maxRechecks} 次复查`,
          pendingCount,
          applyCycles,
          verified: null,
          hadApplied,
          logs: opts.logs,
        });
        return 'deferred';
      }
      if (tabId != null) run.keepTabs?.add(tabId);
      const status = run.mode === 'update' && hadApplied ? 'partial' : 'failed';
      settle(status, {
        message: isConnSaving
          ? `复查时 Figma 仍提示保存连接异常${shortText ? `（${shortText}）` : ''}（已复查 ${attempt} 次），无法确认 Library 更新是否已保存。请检查网络连接后在该 Figma 标签页手动保存（标签页已保持打开）。`
          : `复查时仍提示文件未保存${shortText ? `（${shortText}）` : ''}（已复查 ${attempt} 次），无法确认 Library 更新是否已保存。请在该 Figma 标签页手动保存（标签页已保持打开）。`,
        pendingCount,
        applyCycles,
        verified: false,
        logs: opts.logs,
      });
      return status;
    }
    if (tabId != null) {
      run.lockedTabs?.add(tabId);
      run.keepTabs?.add(tabId);
    }
    const dueAt = Date.now() + retryMs;
    if (!Array.isArray(run.deferred)) run.deferred = [];
    run.deferred = run.deferred.filter((e) => e.key !== key);
    run.deferred.push({
      key,
      tabId,
      dueAt,
      detectedAt: Date.now(),
      fromStatus: opts.fromStatus || cur.status || 'checking',
      kind: info?.kind || 'unsaved',
      hadApplied: !!opts.hadApplied,
      pendingCount,
      applyCycles,
      attempt: 1,
    });
    const message =
      opts.message ||
      (isConnSaving
        ? `Figma 提示保存连接异常${shortText ? `（${shortText}）` : ''}，已先跳过该文件并保持标签页打开（连接恢复后 Figma 会自动继续保存），约 ${retryLabel}后自动复查（最多 ${maxRechecks} 次）`
        : `Figma 提示文件未保存${shortText ? `（${shortText}）` : ''}，已先跳过该文件并保持标签页打开，约 ${retryLabel}后自动复查（最多 ${maxRechecks} 次）`);
    settle('deferred', {
      message,
      pendingCount,
      applyCycles,
      verified: null,
      hadApplied: !!opts.hadApplied,
      logs: opts.logs,
    });
    return 'deferred';
  };

  const cancelledEarly = () => {
    if (!run.cancelRequested) return false;
    settle('skipped', { message: '已停止，当前文件未完成' });
    return true;
  };

  const unsavedLog = (where, info) => {
    addLog(
      info?.kind === 'connection_saving'
        ? `  ⏸ ${where} Figma 提示保存连接异常：不点击「丢弃/放弃更改」，先跳过该文件并保持标签页打开。`
        : `  ⏸ ${where} Figma 提示文件未保存：不点击「丢弃/放弃更改」，先跳过该文件。`,
    );
  };

  /* ---- 1. Wait for the editor (auto-login, login walls, wrong landing pages) ---- */
  const waitEditor = async (extra = {}) => {
    try {
      return await callAutomation(run.tabId, 'waitForEditor', {
        timeoutMs: 24000,
        pollMs: 150,
        fileKey: key,
        returnIfOffFileAfterMs: 5000,
        earlyReturnOnLoginMs: 1200,
        ...extra,
      });
    } catch (err) {
      if (err instanceof FatalRunError) throw err;
      if (cancelledEarly()) return { ok: false, state: 'cancelled', message: '已停止' };
      // The page navigated right in the middle of the call (e.g. a login
      // redirect): give it a beat, re-inject and let the loop retry.
      await sleep(250);
      if (!(await tabExists(run.tabId))) throw new FatalRunError('Figma 标签页被关闭，运行中断。');
      try {
        await injectAutomation(run.tabId);
      } catch (e) {
        if (e instanceof FatalRunError) throw e;
      }
      return {
        ok: false,
        state: 'loading',
        transient: true,
        message: humanizeAutomationError(err),
      };
    }
  };

  const reopenFile = async (reason = '') => {
    if (reason) addLog(reason);
    updateRowByKey(key, { status: 'opening', subProgress: 0, message: '' });
    await sleep(120);
    if (keepVisible) await activateTab(run.tabId);
    await navigateTab(run.tabId, fileUrl, 45000);
    if (cancelledEarly()) return false;
    await injectAutomation(run.tabId);
    return !cancelledEarly();
  };

  try {
    if (isResume && deferEntry) {
      if (!(await tabExists(deferEntry.tabId))) {
        addLog(`→ ${file.name}（约 ${retryLabel}后复查）`);
        const status = run.mode === 'update' && deferEntry.hadApplied ? 'partial' : 'failed';
        settle(status, {
          message: '复查时该文件的 Figma 标签页已被关闭，无法确认 Library 更新是否已保存；请手动打开文件检查。',
          pendingCount: deferEntry.pendingCount ?? null,
          applyCycles: deferEntry.applyCycles || 0,
          verified: false,
        });
        run.keepTabs?.delete(deferEntry.tabId);
        deferredHere = true; // nothing left to check in this tab
        return;
      }
      prevTabId = run.tabId;
      run.tabId = deferEntry.tabId;
      resumeTabActive = true;
      run.lockedTabs?.delete(deferEntry.tabId);
      // A parked tab sits behind the newer work tab in the work window; make
      // it the active tab again so Figma renders its UI while we re-check it.
      if (keepVisible) await activateTab(run.tabId);
    }

    updateRowByKey(key, {
      status: 'opening',
      message: '',
      pendingCount: null,
      applyCycles: 0,
      verified: null,
      durationMs: 0,
      subProgress: 0,
      logs: [],
    });
    addLog(
      `→ ${file.name}${
        isResume
          ? `（第 ${Math.max(1, Math.floor(Number(deferEntry?.attempt) || 1))}/${maxRechecks} 次复查，约 ${retryLabel}后）`
          : ''
      }`,
    );
    let w = null;
    let autoLoginTried = false;

    if (isResume) {
      /* ---- Re-check a file that showed an unsaved notice earlier ---- */
      updateRowByKey(key, { status: 'checking', subProgress: 0, message: '复查：检查未保存提示是否已消失…' });
      addLog('  ↻ 复查未保存文件：检查未保存提示是否已消失、Library 更新是否已保存…');
      await injectAutomation(run.tabId);
      let u = await checkUnsavedQuiet(run.tabId);
      if (u?.found) {
        const ack = await callAutomation(run.tabId, 'acknowledgeUnsavedNotice', null).catch((err) => {
          if (err instanceof FatalRunError) throw err;
          return null;
        });
        if (ack?.message) addLog(`  ${ack.ok ? '✓' : '⚠'} ${ack.message}`);
        if (ack?.ok && ack.found) {
          await sleep(900);
          u = await checkUnsavedQuiet(run.tabId);
        }
      }
      if (cancelledEarly()) return;
      if (u?.found) {
        parkOrFailUnsaved(u, { fromStatus: 'checking' });
        return;
      }
      addLog('  ✓ 未保存提示已消失，继续检查 Library 更新状态…');
      const w0 = await callAutomation(run.tabId, 'waitForEditor', {
        timeoutMs: 12000,
        pollMs: 150,
        fileKey: key,
        returnIfOffFileAfterMs: 0,
        earlyReturnOnLoginMs: 0,
      }).catch((err) => {
        if (err instanceof FatalRunError) throw err;
        return { ok: false, state: 'transient', message: humanizeAutomationError(err) };
      });
      if (cancelledEarly()) return;
      if (w0?.state === 'unsaved') {
        parkOrFailUnsaved(w0.unsaved, { fromStatus: 'checking' });
        return;
      }
      if (!w0?.ok || w0.state !== 'editor_ready') {
        const status = run.mode === 'update' && deferEntry?.hadApplied ? 'partial' : 'failed';
        settle(status, {
          message: `复查时无法打开 Figma 编辑器：${w0?.message || w0?.state || '没有返回结果'}`,
          pendingCount: deferEntry?.pendingCount ?? null,
          applyCycles: deferEntry?.applyCycles || 0,
          verified: false,
        });
        return;
      }
    } else {
    if (keepVisible) await activateTab(run.tabId);
    await navigateTab(run.tabId, fileUrl, 45000);
    if (cancelledEarly()) return;
    updateRowByKey(key, { subProgress: 0.6 });
    await injectAutomation(run.tabId);
    if (cancelledEarly()) return;
    updateRowByKey(key, { subProgress: 0.9 });

    for (let round = 0; round < 6; round++) {
      w = await waitEditor();
      if (cancelledEarly()) return;
      if (w?.state === 'unsaved') {
        parkOrFailUnsaved(w.unsaved, { fromStatus: 'opening' });
        return;
      }
      if (w?.state === 'off_file' || w?.transient) {
        if (!(await reopenFile(w?.state === 'off_file' ? '  登录后没有回到目标文件，正在重新打开…' : ''))) {
          return;
        }
        continue;
      }

      if ((w?.state === 'login_required' || w?.loginWall) && !autoLoginTried) {
        const email = String(settings.figmaEmail || '').trim();
        const password = String(settings.figmaPassword || '');
        if (email && password) {
          autoLoginTried = true;
          updateRowByKey(key, { status: 'waiting_login', message: '正在自动登录 Figma…' });
          addLog('  ⚠ 检测到 Figma 登录页：正在用保存的账号自动登录…');
          await bringTabToFront(run.tabId, true);
          setLoginNotice(
            true,
            '正在自动登录 Figma 网页…如果出现验证码或两步验证，请在 Figma 标签页手动完成，LibPilot 会自动继续。',
          );
          let lr;
          try {
            lr = await performLoginInTab(run.tabId, { email, password });
          } catch (err) {
            lr = { ok: false, message: humanizeAutomationError(err) };
          } finally {
            setLoginNotice(false);
          }
          if (cancelledEarly()) return;
          if (lr.ok) {
            addLog('  ✓ 自动登录成功，正在打开目标文件…');
            if (!(await reopenFile())) return;
            continue;
          }
          addLog(`  ⚠ 自动登录未完成：${lr.message || '原因未知'}。改为等待手动登录。`);
          // Re-check the page (the form may have been submitted and failed).
          w = await waitEditor({ timeoutMs: 8000 });
          if (cancelledEarly()) return;
          if (w?.state === 'editor_ready') break;
          if (w?.state === 'off_file' || w?.transient) {
            if (!(await reopenFile())) return;
            continue;
          }
        }
      }

      if (w?.state === 'login_required' || w?.loginWall) {
        // Figma's signed-out file viewer has no login form; open /login so the
        // user gets a real form (and the manual fallback works).
        try {
          const tab = await chrome.tabs.get(run.tabId);
          if (!LOGIN_PATH_RE.test(tab.url || '')) {
            await navigateTab(run.tabId, 'https://www.figma.com/login', 45000);
            if (cancelledEarly()) return;
            await injectAutomation(run.tabId);
          }
        } catch (err) {
          if (err instanceof FatalRunError) throw err;
          /* keep the current page */
        }
        updateRowByKey(key, { status: 'waiting_login', message: '需要登录 Figma' });
        addLog('  ⚠ 检测到 Figma 登录页：已切换到该标签页，请完成登录。');
        await bringTabToFront(run.tabId, true);
        setLoginNotice(
          true,
          `请在弹出的 Figma 标签页完成登录或授权，登录后 LibPilot 会自动继续（最多等待 ${Math.round(settings.loginTimeoutSec)} 秒）。`,
        );
        try {
          for (let round = 0; round < 3; round++) {
            w = await waitEditor({
              timeoutMs: Math.max(15, settings.loginTimeoutSec) * 1000,
              pollMs: 250,
              earlyReturnOnLoginMs: 0,
              returnIfOffFileAfterMs: 4000,
            });
            if (cancelledEarly()) return;
            if (w?.state === 'off_file') {
              addLog('  登录成功；正在返回目标文件…');
              if (!(await reopenFile())) return;
              continue;
            }
            if (w?.state === 'transient') continue;
            break;
          }
        } finally {
          setLoginNotice(false);
        }
        if (cancelledEarly()) return;
      }

      break;
    }

    if (!w || w.state !== 'editor_ready') {
      if (w?.state === 'unsaved') {
        parkOrFailUnsaved(w.unsaved, { fromStatus: 'opening' });
        return;
      }
      let msg;
      switch (w?.state) {
        case 'login_required':
          msg = `登录超时（${Math.round(settings.loginTimeoutSec)} 秒内没有完成登录）。`;
          break;
        case 'no_access':
          msg = '没有访问权限或文件不存在（可能是私有文件，或当前账号只有仅查看权限）。';
          break;
        case 'unsupported_editor':
          msg = '这个文件类型不支持 Library 更新（例如 Figma Make / Sites）。';
          break;
        case 'off_file':
          msg = 'Figma 登录后没有回到目标文件，请重试。';
          break;
        default:
          msg = w?.message || (w?.timedOut ? '等待 Figma 编辑器加载超时。' : '无法打开 Figma 编辑器。');
      }
      settle('failed', {
        message: msg,
        logs: w?.diagnosticsText ? [`页面诊断：${w.diagnosticsText}`] : [],
      });
      return;
    }
    if (cancelledEarly()) return;
    } // end of non-resume (navigation + editor wait)

    /* ---- 2. Open Assets → Libraries → Updates (dry run stops here) ---- */
    updateRowByKey(key, { status: 'checking', subProgress: 0, message: '' });
    let prep = null;
    let prepareReloads = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (keepVisible) await activateTab(run.tabId);
      try {
        prep = await callAutomation(run.tabId, 'prepare', prepOpts);
      } catch (err) {
        if (err instanceof FatalRunError) throw err;
        if (attempt >= 2) throw err;
        // Page re-rendered or navigated mid-call: re-inject and retry.
        await sleep(250);
        await injectAutomation(run.tabId);
        continue;
      }
      if (cancelledEarly()) return;
      if (prep && !prep.ok && prep.state === 'loading_timeout') {
        const noAssets = !!prep.noAssets;
        // Figma is still loading (the Updates list, or the editor UI itself).
        // Keep the file open and try again rather than failing with a bogus
        // "UI changed" error.
        addLog(`  ⏳ ${prep.message || 'Figma 更新列表仍在加载'}${noAssets ? '' : ' 继续等待加载…'}`);
        if (prep.logs?.length) addLogs(prep.logs.slice(-4));
        if (noAssets) {
          if (!isResume && prepareReloads < 1 && attempt < 2) {
            // Editor chrome is up but the rail never rendered an Assets /
            // Libraries entry: usually a slow or half-broken page load. Reload
            // the file once instead of reporting a Figma UI redesign.
            prepareReloads++;
            updateRowByKey(key, {
              status: 'opening',
              subProgress: 0,
              message: '编辑器界面尚未加载完成，正在重新加载该文件…',
            });
            addLog('  ↻ 编辑器界面没有加载出 Assets / Libraries 入口，重新加载该文件后再试…');
            if (!(await reopenFile())) return;
            const wReload = await waitEditor();
            if (cancelledEarly()) return;
            if (wReload?.state === 'unsaved') {
              parkOrFailUnsaved(wReload.unsaved, { fromStatus: 'opening' });
              return;
            }
            if (!wReload?.ok || wReload.state !== 'editor_ready') {
              prep = {
                ok: false,
                state: 'loading_timeout',
                noAssets: true,
                message: wReload?.message || '重新加载后仍无法打开 Figma 编辑器。',
                logs: [
                  ...(prep.logs || []),
                  ...(wReload?.diagnosticsText ? [`页面诊断：${wReload.diagnosticsText}`] : []),
                ],
              };
              break;
            }
            updateRowByKey(key, { status: 'checking', subProgress: 0, message: '' });
            continue;
          }
          // Already reloaded once (or re-checking a parked unsaved tab, where
          // reloading could lose edits): stop and report honestly.
          break;
        }
        updateRowByKey(key, {
          status: 'checking',
          message: 'Figma 仍在加载 Library 更新列表，继续等待…',
        });
        await sleep(1500);
        await injectAutomation(run.tabId).catch(() => {});
        continue;
      }
      if (!prep || prep.ok || !(prep.state === 'login_required' || prep.loginWall)) break;

      // The session expired while the file was open (Figma swapped the editor
      // for its signed-out viewer). Sign in with the saved account once — the
      // login cookie persists in this browser profile, so later files open
      // directly without visiting the login page — then reopen the file.
      const email = String(settings.figmaEmail || '').trim();
      const password = String(settings.figmaPassword || '');
      if (!email || !password || autoLoginTried) break;
      autoLoginTried = true;
      updateRowByKey(key, { status: 'waiting_login', message: '正在自动登录 Figma…' });
      addLog('  ⚠ 登录状态已失效：正在用保存的账号自动登录…');
      await bringTabToFront(run.tabId, true);
      setLoginNotice(
        true,
        '正在自动登录 Figma 网页…如果出现验证码或两步验证，请在 Figma 标签页手动完成，LibPilot 会自动继续。',
      );
      let lr;
      try {
        lr = await performLoginInTab(run.tabId, { email, password });
      } catch (err) {
        lr = { ok: false, message: humanizeAutomationError(err) };
      } finally {
        setLoginNotice(false);
      }
      if (cancelledEarly()) return;
      if (!lr.ok) {
        addLog(`  ⚠ 自动登录未完成：${lr.message || '原因未知'}。`);
        break;
      }
      addLog('  ✓ 自动登录成功，正在打开目标文件…');
      updateRowByKey(key, { status: 'opening', subProgress: 0, message: '' });
      if (!(await reopenFile())) return;
      updateRowByKey(key, { status: 'checking', subProgress: 0, message: '' });
      const wAfter = await waitEditor();
      if (cancelledEarly()) return;
      if (!wAfter || wAfter.state !== 'editor_ready') {
        prep = {
          ok: false,
          state: wAfter?.state || 'loading',
          message: wAfter?.message || '自动登录后仍无法打开编辑器。',
        };
        break;
      }
      prep = null;
    }
    if (!prep) {
      prep = { ok: false, state: 'loading', message: '检查 Library 更新时没有得到结果。' };
    }

    if (!prep || typeof prep !== 'object') {
      settle('failed', { message: '自动化脚本没有返回结果。' });
      return;
    }
    if (!prep.ok && prep.state === 'unsaved') {
      if (prep.logs?.length) addLogs(prep.logs.slice(-5));
      const u =
        prep.unsaved && prep.unsaved.found
          ? prep.unsaved
          : { found: true, kind: 'unsaved', text: String(prep.message || '') };
      unsavedLog('检查时', u);
      parkOrFailUnsaved(u, {
        fromStatus: 'checking',
        pendingCount: isResume ? deferEntry?.pendingCount ?? null : null,
        applyCycles: isResume ? deferEntry?.applyCycles ?? 0 : 0,
        hadApplied: isResume ? !!deferEntry?.hadApplied : false,
        logs: prep.logs || [],
      });
      return;
    }
    if (prep.ok && prep.state === 'no_updates') {
      if (isResume && deferEntry) {
        const hadApplied = !!deferEntry.hadApplied && run.mode !== 'dryRun';
        settle(hadApplied ? 'updated' : 'no_updates', {
          message: hadApplied
            ? `复查通过：未保存提示已消失，Library 更新已生效并保存（原先待更新 ${deferEntry.pendingCount ?? '若干'} 项）`
            : '复查通过：未保存提示已消失，没有待更新的 Library 内容',
          pendingCount: hadApplied ? deferEntry.pendingCount ?? 0 : 0,
          applyCycles: hadApplied ? deferEntry.applyCycles || 0 : 0,
          verified: true,
          logs: prep.logs || [],
        });
        return;
      }
      settle('no_updates', {
        message: '没有待更新的 Library 内容',
        pendingCount: 0,
        verified: true,
        logs: prep.logs || [],
      });
      return;
    }
    if (isResume && deferEntry) {
      addLog(`  ℹ 复查时文件仍有待更新内容${prep.ok ? `（${prep.pendingCount || '若干'} 项）` : ''}，继续处理…`);
    }
    if (!prep.ok || prep.state !== 'updates_available') {
      if (prep.logs?.length) addLogs(prep.logs.slice(-5));
      settle('failed', {
        message: prep.message || '检查 Library 更新失败。',
        pendingCount: 0,
        verified: null,
        logs: prep.logs || [],
      });
      return;
    }

    const pendingCount = Math.max(1, Number(prep.pendingCount) || 1);
    if (run.mode === 'dryRun') {
      settle('would_update', {
        message: `发现 ${pendingCount} 项待更新（仅预览，未改动文件）`,
        pendingCount,
        verified: null,
        logs: prep.logs || [],
      });
      return;
    }

    /* ---- 3. Apply ---- */
    if (keepVisible) await activateTab(run.tabId);
    updateRowByKey(key, {
      status: 'applying',
      pendingCount,
      subProgress: 0,
      message: prep.updateAllAvailable
        ? `发现 ${pendingCount} 项待更新，点击 Update all…`
        : `发现 ${pendingCount} 项待更新，逐个点击…`,
    });
    addLog(`  发现 ${pendingCount} 项待更新${prep.updateAllAvailable ? '，点击 Update all…' : '，逐个点击更新…'}`);

    const onApplyProgress = (p) => {
      if (settled || p.phase !== 'apply') return;
      const totalClicks = Math.max(1, Number(p.totalClicks) || 1);
      const clicks = Math.max(0, Math.min(totalClicks, Number(p.clicks) || 0));
      // Figma reports "Updating assets 21 / 26" in a live region after clicking
      // Update all; use it for the sub-step progress and message when present.
      const statusText = String(p.statusText || '').trim();
      const m = statusText ? /(\d+)\s*\/\s*(\d+)/.exec(statusText) : null;
      const frac =
        m && Number(m[2]) > 0 ? Math.max(0, Math.min(1, Number(m[1]) / Number(m[2]))) : clicks / totalClicks;
      const message = statusText
        ? `正在更新：${statusText}`
        : totalClicks > 1
          ? `正在更新：已点击 ${clicks} / ${totalClicks} 次，等待 Figma 写入…`
          : clicks > 0
            ? '已点击 Update all，等待 Figma 写入…'
            : '正在定位更新按钮…';
      updateRowByKey(key, { subProgress: frac, message });
    };

    const ap = await callAutomationWithProgress(run.tabId, 'apply', prepOpts, onApplyProgress);
    if (ap?.logs?.length) addLogs(ap.logs);
    let applyCycles = Number(ap?.clicked) || 0;

    if (run.cancelRequested) {
      if (ap?.ok && ap.state === 'applied') {
        settle('skipped', {
          message: '已点击 Update all，但运行被停止，未做二次确认',
          pendingCount,
          applyCycles,
          verified: null,
        });
      } else {
        settle('skipped', { message: '已停止，当前文件未完成', pendingCount });
      }
      return;
    }

    if (!ap || !ap.ok) {
      if (ap && ap.state === 'unsaved') {
        unsavedLog('更新过程中', ap.unsaved);
        parkOrFailUnsaved(ap.unsaved, {
          fromStatus: 'applying',
          hadApplied: applyCycles > 0 || (Number(ap.clicked) || 0) > 0,
          pendingCount,
          applyCycles,
          logs: [...(prep.logs || []), ...(ap.logs || [])],
        });
        return;
      }
      settle(ap?.state === 'partial' ? 'partial' : 'failed', {
        message: ap?.message || '应用 Library 更新失败。',
        pendingCount,
        applyCycles,
        verified: false,
        logs: [...(prep.logs || []), ...(ap?.logs || [])],
      });
      return;
    }
    if (ap.state === 'no_pending') {
      settle('no_updates', {
        message: '没有需要点击的更新',
        pendingCount: 0,
        applyCycles: 0,
        verified: true,
        logs: ap.logs || [],
      });
      return;
    }

    /* ---- 4. Verify from scratch and wait until Figma finishes committing ----
     * Real Figma shows "Successfully updated assets" before the file has
     * actually finished writing all updates. The Updates list refreshes in
     * batches while the page stays open; closing / navigating away too early
     * cancels the remaining writes. So keep the file open and re-check the
     * Updates panel until the pending count reaches 0 (or stops moving). */
    updateRowByKey(key, {
      status: 'verifying',
      applyCycles,
      subProgress: 0,
      message: '重新打开 Libraries 面板确认更新结果…',
    });
    addLog('  ↻ 二次确认：重新打开 Libraries → Updates…');
    if (keepVisible) await activateTab(run.tabId);
    let verify = await verifyNoPending(run.tabId, prepOpts);
    const commitWaitMs = Math.max(120000, Math.min(settings.applyTimeoutSec * 1000, 300000));
    let commitDeadline = Date.now() + commitWaitMs;
    const trail = [];
    let retryClicks = 0;
    let verifyRetries = 0;
    const transientVerify = (v) => {
      if (!v) return true;
      if (v.ok) return false;
      if (['loading_timeout', 'timeout', 'dialog_closed', 'verify_empty', 'verify_error'].includes(v.state)) {
        return true;
      }
      return /加载|被关闭|没有返回结果/.test(v.message || '');
    };

    while (!run.cancelRequested) {
      if (verify && !verify.ok && verify.state === 'unsaved') {
        if (verify.logs?.length) addLogs(verify.logs);
        unsavedLog('二次确认时', verify.unsaved);
        parkOrFailUnsaved(verify.unsaved, {
          fromStatus: 'verifying',
          hadApplied: true,
          pendingCount,
          applyCycles,
          logs: [...(prep.logs || []), ...(ap.logs || []), ...(verify.logs || [])],
        });
        return;
      }
      if (!verify?.ok) {
        // Slow loading / transient failure: keep the file open and re-check
        // instead of concluding the update outcome from a half-loaded list.
        if (transientVerify(verify) && Date.now() < commitDeadline && verifyRetries < 8) {
          verifyRetries++;
          addLog(`  ↻ 二次确认暂未完成（${verify?.message || verify?.state || '无结果'}），稍后重试…`);
          updateRowByKey(key, {
            status: 'verifying',
            subProgress: 0,
            applyCycles,
            message: 'Figma 更新列表尚未加载完成，稍后再次确认…',
          });
          await sleep(3000);
          if (run.cancelRequested) break;
          if (keepVisible) await activateTab(run.tabId);
          verify = await verifyNoPending(run.tabId, prepOpts);
          continue;
        }
        break;
      }
      if (verify.state !== 'updates_available') break;
      const nowPending = Math.max(1, Number(verify.pendingCount) || 1);
      const prev = trail.length ? trail[trail.length - 1] : null;
      trail.push(nowPending);

      if (prev != null && nowPending < prev) {
        addLog(`  … Figma 仍在写入更新：剩余 ${nowPending} 项（上次检查 ${prev} 项），继续等待…`);
      } else if (trail.length === 1) {
        addLog(`  ↻ 二次确认仍显示 ${nowPending} 项待更新：Figma 写入可能尚未完成，持续复核（文件保持打开）…`);
      } else if (
        trail.length >= 4 &&
        trail[trail.length - 1] === trail[trail.length - 2] &&
        trail[trail.length - 2] === trail[trail.length - 3] &&
        trail[trail.length - 3] === trail[trail.length - 4]
      ) {
        // Count has plateaued for four checks (~30 s): Figma really stopped writing.
        if (retryClicks >= 2) {
          addLog(`  ⚠ 剩余 ${nowPending} 项在多次复核中不再减少，判定为部分完成。`);
          break;
        }
        retryClicks++;
        addLog(`  ⚠ 剩余 ${nowPending} 项连续复核不再减少，再点一次 Update all…`);
        if (keepVisible) await activateTab(run.tabId);
        updateRowByKey(key, {
          status: 'applying',
          subProgress: 0,
          applyCycles,
          message: `剩余 ${nowPending} 项待更新，再点一次 Update all…`,
        });
        const ap2 = await callAutomationWithProgress(run.tabId, 'apply', prepOpts, onApplyProgress);
        if (ap2?.logs?.length) addLogs(ap2.logs);
        if (ap2 && !ap2.ok && ap2.state === 'unsaved') {
          applyCycles += Number(ap2.clicked) || 0;
          unsavedLog('补点更新时', ap2.unsaved);
          parkOrFailUnsaved(ap2.unsaved, {
            fromStatus: 'verifying',
            hadApplied: true,
            pendingCount: nowPending,
            applyCycles,
            logs: [...(prep.logs || []), ...(ap.logs || []), ...(ap2.logs || [])],
          });
          return;
        }
        applyCycles += Number(ap2?.clicked) || 0;
        trail.length = 0;
        commitDeadline = Date.now() + commitWaitMs;
      } else if (trail.length > 1) {
        addLog(`  ↻ 复核中：当前仍显示 ${nowPending} 项待更新…`);
      }

      if (Date.now() >= commitDeadline) {
        addLog(`  ⚠ 等待 Figma 写入超时（${Math.round(commitWaitMs / 1000)} 秒），仍显示 ${nowPending} 项待更新。`);
        break;
      }
      updateRowByKey(key, {
        status: 'verifying',
        subProgress: 0,
        applyCycles,
        message: `等待 Figma 写入完成（当前显示剩余 ${nowPending} 项待更新）…`,
      });
      await sleep(3000);
      if (run.cancelRequested) break;
      if (keepVisible) await activateTab(run.tabId);
      verify = await verifyNoPending(run.tabId, prepOpts);
    }

    if (run.cancelRequested) {
      settle('skipped', {
        message: '运行被停止（已点击更新，二次确认未完成）',
        pendingCount,
        applyCycles,
        verified: null,
      });
      return;
    }

    if (verify?.ok && verify.state === 'no_updates') {
      cleanApply = true;
      settle('updated', {
        message: `已更新并确认：${pendingCount} 项待更新，共点击 ${applyCycles} 次`,
        pendingCount,
        applyCycles,
        verified: true,
        logs: [...(prep.logs || []), ...(ap.logs || [])],
      });
      return;
    }
    if (verify?.ok && verify.state === 'updates_available') {
      settle('partial', {
        message: `点击后仍显示有 ${verify.pendingCount || 1} 项可更新。`,
        pendingCount,
        applyCycles,
        verified: false,
        logs: [...(prep.logs || []), ...(ap.logs || []), ...(verify.logs || [])],
      });
      return;
    }

    const reason = verify?.message || '二次确认失败';
    if (ap.blind) {
      settle('partial', {
        message: `已点击 Update all，但无法确认是否生效：${reason}`,
        pendingCount,
        applyCycles,
        verified: false,
        logs: [...(prep.logs || []), ...(ap.logs || [])],
      });
    } else {
      cleanApply = true;
      settle('updated', {
        message: `界面已显示更新完成；二次确认未完成：${reason}`,
        pendingCount,
        applyCycles,
        verified: false,
        logs: [...(prep.logs || []), ...(ap.logs || [])],
      });
    }
  } catch (err) {
    if (err instanceof FatalRunError) {
      if (isResume) {
        // A deferred file's tab disappeared mid re-check: report it, don't abort the run.
        const status = run.mode === 'update' && deferEntry?.hadApplied ? 'partial' : 'failed';
        settle(status, {
          message: '复查时 Figma 标签页被关闭，无法确认 Library 更新是否已保存；请手动打开文件检查。',
          pendingCount: deferEntry?.pendingCount ?? null,
          applyCycles: deferEntry?.applyCycles || 0,
          verified: false,
        });
        if (deferEntry?.tabId != null) run.keepTabs?.delete(deferEntry.tabId);
        return;
      }
      settle('failed', { message: err.message });
      throw err;
    }
    if (run.cancelRequested) {
      settle('skipped', { message: '已停止，当前文件未完成' });
      return;
    }
    settle('failed', {
      message: humanizeAutomationError(err),
      logs: [String(err?.stack || err?.message || err)],
    });
  } finally {
    const tabId = run.tabId;
    if (!run.cancelRequested && !deferredHere && !(isResume && !resumeTabActive)) {
      await dismissQuiet(tabId);
      if (cleanApply) await pageSleep(tabId, AFTER_APPLY_MS);
      else if (run.mode === 'update') await pageSleep(tabId, 300);
      // Leaving a file that still shows an unsaved notice would risk losing
      // changes: catch it here as well (also after a "successful" result).
      const post = await checkUnsavedQuiet(tabId);
      if (post?.found && !run.cancelRequested) {
        const cur = state.results.get(key) || {};
        addLog('  ⏸ 离开文件前检测到 Figma 未保存提示，不关闭该标签页。');
        const hadApplied = cleanApply || cur.status === 'updated' || (Number(cur.applyCycles) || 0) > 0;
        settled = false; // allow overriding the provisional result
        parkOrFailUnsaved(post, {
          fromStatus: cur.status,
          hadApplied: isResume ? true : hadApplied,
          pendingCount: cur.pendingCount ?? null,
          applyCycles: cur.applyCycles ?? 0,
        });
      }
    }
    if (resumeTabActive) {
      const finalStatus = state.results.get(key)?.status;
      if (!deferredHere && tabId != null && finalStatus !== 'skipped') run.keepTabs?.delete(tabId);
      if (prevTabId !== null) run.tabId = prevTabId;
    }
  }
}

/* ────────────────────────────── Run lifecycle ────────────────────────── */

/**
 * Re-check one parked file in its original tab (kept open so Figma can keep
 * auto-saving). Once the re-check settles and the tab no longer holds unsaved
 * changes, release that tab right away to free memory for the rest of the run.
 */
async function recheckDeferredEntry(run, entry) {
  const name = fileByKey.get(entry.key)?.name || entry.key;
  const maxRechecks =
    Number.isFinite(Number(run.unsavedMaxRechecks)) && Number(run.unsavedMaxRechecks) >= 1
      ? Math.floor(Number(run.unsavedMaxRechecks))
      : UNSAVED_MAX_RECHECKS;
  const attempt = Math.max(1, Math.floor(Number(entry.attempt) || 1));
  addLog(
    `↻ 第 ${attempt}/${maxRechecks} 次复查 ${name}：检查未保存提示是否已消失、Library 更新是否已保存…`,
  );
  run.currentKey = entry.key;
  run.lastKey = entry.key;
  highlightCurrentRow(entry.key);
  updateRunUI();
  if (state.settings.openMode !== 'background' && entry.tabId != null) {
    await activateTab(entry.tabId);
  }
  try {
    await processFile(run, entry.key, { resume: true, entry });
  } catch (err) {
    if (err instanceof FatalRunError) {
      run.abortedReason = err.message;
      addLog(`✗ ${err.message}`);
    } else {
      const res = state.results.get(entry.key);
      if (res && !isTerminal(res.status)) {
        updateRowByKey(entry.key, { status: 'failed', message: `复查时意外错误：${err?.message || err}` });
        addLog(`✗ ${res.name} — 复查时意外错误：${err?.message || err}`);
      }
    }
  }
  run.currentKey = null;
  highlightCurrentRow(null);
  updateRunUI();

  const tabId = entry.tabId;
  if (tabId != null && !run.keepTabs?.has(tabId)) {
    // Re-check passed (or the tab was already closed by the user): this parked
    // tab is no longer needed.
    run.lockedTabs?.delete(tabId);
    if (Array.isArray(run.workTabs)) run.workTabs = run.workTabs.filter((id) => id !== tabId);
    if (run.tabId === tabId) run.tabId = null;
    if (run.closeTab) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* already closed */
      }
    }
    await installDesktopBridgeGuard(run.workTabs || []);
  }
}

/**
 * While the normal queue is still running, re-check parked files whose grace
 * period is already over — but only after at least two later files have been
 * processed, so a short batch still parks every file before re-checking.
 * Without this, parked Figma tabs would pile up for the whole batch and their
 * ~30 s re-check would be delayed by tens of minutes.
 */
async function runDueDeferred(run) {
  if (!Array.isArray(run.deferred) || run.deferred.length === 0 || run.abortedReason) return;
  for (;;) {
    if (run.cancelRequested || run.abortedReason) return;
    const now = Date.now();
    const cursor = Number.isFinite(run.cursor) ? run.cursor : -1;
    const due = run.deferred
      .filter((e) => e.dueAt <= now && run.keys.indexOf(e.key) <= cursor - 2)
      .sort((a, b) => a.dueAt - b.dueAt);
    if (due.length === 0) return;
    const entry = due[0];
    run.deferred = run.deferred.filter((e) => e !== entry);
    const prevPhase = run.phase;
    run.phase = 'recheck';
    updateRunUI();
    await recheckDeferredEntry(run, entry);
    run.phase = prevPhase === 'recheck' ? 'recheck' : 'normal';
    updateRunUI();
  }
}

/**
 * Come back to files that were parked because Figma showed an unsaved notice.
 * Waits until each file's due time, then re-checks / finishes it in its
 * original tab (kept open so Figma can keep auto-saving).
 */
async function processDeferred(run) {
  if (!Array.isArray(run.deferred) || run.deferred.length === 0) return;
  const maxRechecks =
    Number.isFinite(Number(run.unsavedMaxRechecks)) && Number(run.unsavedMaxRechecks) >= 1
      ? Math.floor(Number(run.unsavedMaxRechecks))
      : UNSAVED_MAX_RECHECKS;
  run.phase = 'recheck';
  addLog(
    `⏳ ${run.deferred.length} 个文件因保存提示已跳过；其余文件处理完后将自动复查（提示仍在时最多复查 ${maxRechecks} 次）：`,
  );
  for (const e of run.deferred) {
    const dueLabel = new Date(e.dueAt).toLocaleTimeString('zh-CN', { hour12: false });
    const eAttempt = Math.max(1, Math.floor(Number(e.attempt) || 1));
    addLog(
      `    · ${fileByKey.get(e.key)?.name || e.key}（第 ${eAttempt}/${maxRechecks} 次复查约 ${dueLabel}）`,
    );
  }
  while (run.deferred.length > 0 && !run.cancelRequested) {
    run.deferred.sort((a, b) => a.dueAt - b.dueAt);
    const entry = run.deferred[0];
    const name = fileByKey.get(entry.key)?.name || entry.key;
    const dueLabel = new Date(entry.dueAt).toLocaleTimeString('zh-CN', { hour12: false });
    const attempt = Math.max(1, Math.floor(Number(entry.attempt) || 1));
    const roundLabel = `第 ${attempt}/${maxRechecks} 次复查`;
    const word = entry.kind === 'connection_saving' ? '保存连接异常' : '未保存';
    run.currentKey = entry.key;
    run.lastKey = entry.key;
    highlightCurrentRow(entry.key);
    const waitMs = entry.dueAt - Date.now();
    if (waitMs > 0) {
      addLog(
        `⏳ 等待自动复查 ${name}（${roundLabel}，约 ${dueLabel}，还有 ${formatDuration(waitMs)}）…`,
      );
      updateRowByKey(entry.key, {
        status: 'deferred',
        message: `${word}，已跳过；${roundLabel}约 ${dueLabel}（剩余 ${formatDuration(waitMs)}）`,
      });
      let lastTick = Date.now();
      while (!run.cancelRequested && Date.now() < entry.dueAt) {
        await sleep(Math.min(1000, Math.max(50, entry.dueAt - Date.now())));
        if (Date.now() - lastTick >= 15000 && Date.now() < entry.dueAt) {
          lastTick = Date.now();
          const cur = state.results.get(entry.key);
          if (cur?.status === 'deferred') {
            updateRowByKey(entry.key, {
              message: `${word}，已跳过；${roundLabel}约 ${dueLabel}（剩余 ${formatDuration(Math.max(0, entry.dueAt - Date.now()))}）`,
            });
          }
        }
      }
      if (run.cancelRequested) break;
    }
    run.deferred = run.deferred.filter((e) => e !== entry);
    await recheckDeferredEntry(run, entry);
    if (run.abortedReason) break;
  }
}

function buildRunRecord(run) {
  const results = run.keys.map((k) => {
    const r = state.results.get(k) || {};
    const f = fileByKey.get(k);
    const fk = r.key || k;
    return {
      key: fk,
      name: r.name || f?.name || k,
      folderPath: r.folderPath || f?.folderPath || '',
      status: r.status || 'failed',
      message: r.message || '',
      pendingCount: r.pendingCount ?? null,
      applyCycles: r.applyCycles ?? 0,
      verified: r.verified ?? null,
      durationMs: r.durationMs ?? 0,
      url: buildFileUrl(fk),
      logs: (r.logs || []).slice(-8),
    };
  });
  const counts = summarizeResults(results);
  return {
    id: run.id,
    startedAt: new Date(run.startedAt).toISOString(),
    finishedAt: new Date(run.finishedAt || Date.now()).toISOString(),
    durationMs: run.durationMs || 0,
    mode: run.mode,
    source: {
      name: state.scan?.name || '文件夹',
      kind: state.scan?.kind || 'folder',
      input: state.settings.sourceUrl || '',
    },
    summary: run.summary || runSummaryLine({ mode: run.mode, results, counts }),
    counts,
    results,
  };
}

async function finishRun(run) {
  // Settle anything still queued / in-flight. Files whose re-check never ran
  // (run stopped / aborted) keep their unsaved tab open for manual saving.
  const deferredKeys = new Set((run.deferred || []).map((e) => e.key));
  for (const key of run.keys) {
    const res = state.results.get(key);
    if (res && !isTerminal(res.status)) {
      if (res.status === 'deferred' || deferredKeys.has(key)) {
        for (const e of run.deferred || []) {
          if (e.key === key && e.tabId != null) run.keepTabs.add(e.tabId);
        }
        if (run.cancelRequested) {
          updateRowByKey(key, { status: 'skipped', message: '已停止，未复查未保存的文件（标签页已保留，可手动保存）' });
        } else {
          updateRowByKey(key, {
            status: 'failed',
            message: `未完成复查：${run.abortedReason || '运行提前结束'}（未保存的标签页已保留，可手动保存）`,
          });
        }
      } else if (run.cancelRequested) {
        updateRowByKey(key, { status: 'skipped', message: '已停止，未处理' });
      } else {
        updateRowByKey(key, { status: 'failed', message: `未处理：${run.abortedReason || '运行提前结束'}` });
      }
    }
  }
  run.deferred = [];

  run.currentKey = null;
  if (run.lastKey == null) run.lastKey = run.keys[run.keys.length - 1] || null;
  highlightCurrentRow(null);
  run.finishedAt = Date.now();
  run.durationMs = run.finishedAt - run.startedAt;
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  setLoginNotice(false);

  const workTabs = Array.from(
    new Set([...(run.workTabs || []), ...(run.tabId != null ? [run.tabId] : [])]),
  );
  let keptTabs = 0;
  for (const tabId of workTabs) {
    if (run.keepTabs?.has(tabId)) {
      // A kept tab the user already closed is not a tab we kept open.
      if (await tabExists(tabId)) keptTabs++;
      continue; // unsaved file: keep the tab open so Figma can finish saving / the user can save
    }
    if (run.closeTab) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        /* already closed by the user */
      }
    }
  }
  if (keptTabs > 0) {
    addLog(`ℹ ${keptTabs} 个未保存文件的 Figma 标签页已保留，请在浏览器中手动保存后再关闭。`);
  }
  await clearDesktopBridgeGuard();
  await clearVisibilityShim();

  const results = run.keys.map((k) => state.results.get(k)).filter(Boolean);
  const counts = summarizeResults(results);
  run.counts = counts;
  run.summary = runSummaryLine({ mode: run.mode, results, counts });
  run.title = run.cancelRequested
    ? '已停止运行'
    : run.abortedReason
      ? '运行中断'
      : run.mode === 'dryRun'
        ? '预览完成'
        : '更新完成';

  const clean = !run.cancelRequested && !run.abortedReason && counts.failed === 0 && counts.partial === 0;
  el.runPanel.classList.remove('is-active', 'is-done', 'is-stopped');
  el.runPanel.classList.add(run.cancelRequested ? 'is-stopped' : clean ? 'is-done' : 'is-stopped');
  addLog(`■ ${run.summary} 用时 ${formatDuration(run.durationMs)}${run.cancelRequested ? '（已停止）' : ''}`);

  // Persist history
  const record = buildRunRecord(run);
  state.history.unshift(record);
  if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
  try {
    await chrome.storage.local.set({ [KEYS.history]: state.history });
  } catch {
    /* ignore quota errors */
  }
  run.active = false;
  renderHistory();
  updateRunUI();

  if (run.cancelRequested) showToast('运行已停止，已处理的结果已保存到运行记录。', 'warn');
  else if (counts.failed || counts.partial) showToast(run.summary, counts.failed ? 'danger' : 'warn', 5200);
  else showToast(run.summary, 'success', 4600);
}

async function startRun(keysOverride = null, options = {}) {
  if (state.run?.active) return;
  if (!state.scan || state.scan.files.length === 0) {
    showToast('请先扫描一个包含文件的文件夹。', 'warn');
    return;
  }
  const keys = (Array.isArray(keysOverride) ? keysOverride : Array.from(state.selected)).filter((k) =>
    fileByKey.has(k),
  );
  if (keys.length === 0) {
    showToast('请至少勾选一个文件。', 'warn');
    return;
  }
  if (state.scanning) return;

  const mode = options.mode === 'dryRun' || options.mode === 'update' ? options.mode : state.settings.mode;
  const unsavedRetryMs =
    options.unsavedRetryMs != null && Number.isFinite(Number(options.unsavedRetryMs)) && Number(options.unsavedRetryMs) >= 0
      ? Number(options.unsavedRetryMs)
      : UNSAVED_RETRY_MS;
  const unsavedMaxRechecks =
    options.unsavedMaxRechecks != null &&
    Number.isFinite(Number(options.unsavedMaxRechecks)) &&
    Number(options.unsavedMaxRechecks) >= 1
      ? Math.floor(Number(options.unsavedMaxRechecks))
      : UNSAVED_MAX_RECHECKS;
  syncAccountFromInputs();
  ensureTokenSaved();
  const run = {
    id: createRunId(),
    mode,
    active: true,
    cancelRequested: false,
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: 0,
    keys: keys.slice(),
    currentKey: null,
    lastKey: null,
    tabId: null,
    workWindowId: null,
    workTabs: [],
    lockedTabs: new Set(),
    keepTabs: new Set(),
    deferred: [],
    unsavedRetryMs,
    unsavedMaxRechecks,
    phase: 'normal',
    cursor: -1,
    closeTab: state.settings.closeTab !== false,
    logs: [],
    abortedReason: '',
    summary: '',
    title: '',
  };
  state.run = run;
  state.results = new Map();
  for (const key of keys) {
    const f = fileByKey.get(key);
    state.results.set(key, {
      key,
      name: f.name,
      folderPath: f.folderPath || '',
      status: 'queued',
      message: '',
      pendingCount: null,
      applyCycles: 0,
      verified: null,
      durationMs: 0,
      subProgress: 0,
      logs: [],
    });
  }

  el.runLog.textContent = '';
  el.logCount.textContent = '0 行';
  el.loginNotice.hidden = true;
  el.runFooter.hidden = true;
  el.runExportActions.hidden = true;
  el.retryFailedBtn.hidden = true;
  el.runPanel.hidden = false;
  el.runPanel.classList.remove('is-done', 'is-stopped');
  el.runPanel.classList.add('is-active');
  el.runTitle.textContent = mode === 'dryRun' ? '正在检查 Library 更新…' : '正在更新 Library…';
  el.currentFileName.textContent = '准备开始…';
  el.currentFileStep.textContent = '正在准备工作标签页';
  el.currentFileMessage.hidden = true;

  renderRunQueue();
  renderFiles();
  updateRunUI();
  addLog(
    `开始${mode === 'dryRun' ? '预览' : '更新'} · ${keys.length} 个文件 · 来源「${state.scan.name}」${
      mode === 'dryRun' ? ' · 仅检查，不改动文件' : ''
    }`,
  );
  startElapsedTicker();

  try {
    // Let Figma keep working in hidden tabs (background tab, occluded or
    // minimized window) so the user can switch windows / minimize the browser
    // while the run continues in the background.
    const shimOn = await installVisibilityShim();
    if (!shimOn) {
      addLog('⚠ 无法启用后台渲染兼容：请保持 Figma 工作标签页所在窗口可见，否则可能加载很慢或超时。');
    }
    run.tabId = await createWorkTab(run);
    run.workTabs.push(run.tabId);
    await installDesktopBridgeGuard(run.workTabs);
    addLog(
      state.settings.openMode === 'background'
        ? '已准备后台标签页（不会切到前台；你可以继续操作或最小化浏览器，LibPilot 会在后台继续）'
        : '已准备独立工作窗口（开始时切到前台；之后可随时切到其它窗口或最小化浏览器，LibPilot 会在后台继续）',
    );

    for (let i = 0; i < run.keys.length; i++) {
      if (run.cancelRequested) break;
      const key = run.keys[i];
      run.cursor = i;
      run.currentKey = key;
      run.lastKey = key;
      highlightCurrentRow(key);
      updateRunUI();
      try {
        await processFile(run, key);
      } catch (err) {
        if (err instanceof FatalRunError) {
          run.abortedReason = err.message;
          addLog(`✗ ${err.message}`);
          break;
        }
        const res = state.results.get(key);
        if (res && !isTerminal(res.status)) {
          updateRowByKey(key, { status: 'failed', message: `意外错误：${err?.message || err}` });
          addLog(`✗ ${res.name} — 意外错误：${err?.message || err}`);
        }
        if (run.cancelRequested) break;
      }
      run.currentKey = null;
      highlightCurrentRow(null);
      updateRunUI();
      if (run.cancelRequested) break;
      // Re-check parked (unsaved) files that are due while the queue is still
      // running, so Figma tabs are not kept open for the whole batch.
      await runDueDeferred(run);
      if (run.cancelRequested || run.abortedReason) break;
      if (i < run.keys.length - 1) {
        // If this file was parked on an unsaved notice, its tab stays open so
        // Figma can keep auto-saving; give the next file its own fresh tab.
        if (run.lockedTabs.has(run.tabId)) {
          try {
            await rotateWorkTab(run);
          } catch (err) {
            run.abortedReason =
              err instanceof FatalRunError ? err.message : `无法新建工作标签页：${err?.message || err}`;
            addLog(`✗ ${run.abortedReason}`);
            break;
          }
        }
        await pageSleep(run.tabId, BETWEEN_FILES_MS);
      }
    }

    // Files parked on an unsaved notice: wait until ~30 seconds have passed,
    // then come back and check whether they were saved (and finish updating).
    // Still-unsaved files stay parked and are re-checked up to the limit.
    if (run.deferred.length > 0 && !run.cancelRequested && !run.abortedReason) {
      await processDeferred(run);
    }
  } catch (err) {
    run.abortedReason =
      err instanceof FatalRunError ? err.message : `无法启动自动化：${err?.message || err}`;
    addLog(`✗ ${run.abortedReason}`);
  } finally {
    await finishRun(run);
  }
}

function stopRun() {
  const run = state.run;
  if (!run?.active || run.cancelRequested) return;
  run.cancelRequested = true;
  addLog('收到停止指令：正在安全结束当前步骤（等待中的登录/打开步骤会立即中断）…');
  const cur = run.currentKey ? state.results.get(run.currentKey) : null;
  // Break out of long in-page waits immediately by unloading the tab. The apply
  // step is NOT aborted so an in-flight save isn't cut in half.
  if (run.tabId != null && cur && (cur.status === 'opening' || cur.status === 'waiting_login')) {
    chrome.tabs.update(run.tabId, { url: 'about:blank' }).catch(() => {});
  }
  updateRunUI();
}

function retryFailed() {
  const run = state.run;
  if (!run || run.active) return;
  const keys = run.keys.filter((k) => ['failed', 'partial'].includes(state.results.get(k)?.status));
  if (keys.length === 0) return;
  startRun(keys, { mode: run.mode });
}

/* ────────────────────────────── Exports / summary ────────────────────── */

function exportRun(kind, record, sourceName) {
  if (!record) return;
  const base = `libpilot-${safeFilename(sourceName || record.source?.name || 'report')}-${record.id}`;
  if (kind === 'csv') {
    downloadFile(`${base}.csv`, resultsToCsv(record.results || []), 'text/csv;charset=utf-8');
    showToast('已导出 CSV 报告。', 'success');
  } else {
    downloadFile(`${base}.json`, JSON.stringify(record, null, 2), 'application/json');
    showToast('已导出 JSON 报告。', 'success');
  }
}

async function copyCurrentSummary() {
  const run = state.run;
  if (!run) return;
  const record = buildRunRecord(run);
  const lines = [
    `LibPilot · ${formatDateTime(record.startedAt)} · ${record.mode === 'dryRun' ? '仅预览' : '更新 Library'}`,
    `来源：${record.source.name}`,
    record.summary,
  ];
  for (const r of record.results) {
    if (['failed', 'partial', 'would_update'].includes(r.status)) {
      lines.push(`- [${STATUS[r.status]?.label || r.status}] ${r.name}：${r.message || ''}`);
    }
  }
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast('摘要已复制到剪贴板。', 'success');
  } catch {
    showToast('复制失败：请检查剪贴板权限。', 'danger');
  }
}

/* ────────────────────────────── History UI ───────────────────────────── */

function historyItemHtml(run) {
  const counts = run.counts || summarizeResults(run.results || []);
  const chips = STAT_DEFS.filter((d) => (counts[d.key] || 0) > 0)
    .map((d) => `<span class="h-chip" data-tone="${d.tone}"><b>${counts[d.key]}</b>${d.label}</span>`)
    .join('');
  const rows = (run.results || [])
    .map((r) => {
      const href = r.url || buildFileUrl(r.key);
      return `<div class="hist-file">
        ${statusChipHtml(r.status)}
        <a class="file-name" href="${escAttr(href)}" target="_blank" rel="noopener">${esc(r.name)}</a>
        <span class="hist-file-msg">${esc(r.message || '')}</span>
      </div>`;
    })
    .join('');
  return `<article class="history-item" data-run-id="${escAttr(run.id)}">
    <details>
      <summary>
        <span class="hist-date">${esc(formatShortDateTime(run.startedAt))}</span>
        <span class="mode-chip" data-mode="${escAttr(run.mode)}">${run.mode === 'dryRun' ? '仅预览' : '更新 Library'}</span>
        <span class="hist-name" title="${escAttr(run.source?.name || '')}">${esc(run.source?.name || '文件夹')}</span>
        <span class="hist-sum">${esc(run.summary || '')}</span>
        <span class="hist-chevron" aria-hidden="true"></span>
      </summary>
      <div class="hist-body">
        <div class="hist-chips">${chips}${
          run.durationMs ? `<span class="h-chip"><b>${esc(formatDuration(run.durationMs))}</b>用时</span>` : ''
        }</div>
        <div class="hist-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-action="hist-csv" data-run-id="${escAttr(run.id)}">导出 CSV</button>
          <button class="btn btn-ghost btn-sm" type="button" data-action="hist-json" data-run-id="${escAttr(run.id)}">导出 JSON</button>
          <button class="btn btn-ghost btn-sm" type="button" data-action="hist-delete" data-run-id="${escAttr(run.id)}">删除</button>
        </div>
        <div class="hist-files">${rows || '<div class="history-empty">没有文件记录</div>'}</div>
      </div>
    </details>
  </article>`;
}

function renderHistory() {
  const list = Array.isArray(state.history) ? state.history : [];
  el.historySection.hidden = list.length === 0;
  el.historyList.innerHTML = list.map(historyItemHtml).join('');
}

async function persistHistory() {
  try {
    await chrome.storage.local.set({ [KEYS.history]: state.history });
  } catch {
    /* ignore */
  }
}

function onHistoryClick(event) {
  const btn = event.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const runId = btn.dataset.runId;
  const record = state.history.find((r) => r.id === runId);
  if (!record) return;

  if (action === 'hist-csv' || action === 'hist-json') {
    exportRun(action === 'hist-csv' ? 'csv' : 'json', record, record.source?.name);
  } else if (action === 'hist-delete') {
    state.history = state.history.filter((r) => r.id !== runId);
    persistHistory();
    renderHistory();
    showToast('已删除这条运行记录。', 'info');
  }
}

/* ────────────────────────────── Events ───────────────────────────────── */

function bindEvents() {
  // Token
  el.tokenSaveBtn.addEventListener('click', () => saveTokenFromInput());
  el.tokenClearBtn.addEventListener('click', clearToken);
  el.tokenRevealBtn.addEventListener('click', () => {
    const showing = el.tokenInput.type === 'text';
    el.tokenInput.type = showing ? 'password' : 'text';
    el.tokenRevealBtn.textContent = showing ? '显示' : '隐藏';
    el.tokenRevealBtn.setAttribute('aria-pressed', String(!showing));
  });
  el.tokenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveTokenFromInput();
    }
  });

  // Figma account (web login)
  el.accountSaveBtn.addEventListener('click', () => saveAccountFromInput());
  el.accountClearBtn.addEventListener('click', clearAccount);
  el.figmaLoginBtn.addEventListener('click', handleActiveLogin);
  el.figmaPasswordRevealBtn.addEventListener('click', () => {
    const showing = el.figmaPasswordInput.type === 'text';
    el.figmaPasswordInput.type = showing ? 'password' : 'text';
    el.figmaPasswordRevealBtn.textContent = showing ? '显示' : '隐藏';
    el.figmaPasswordRevealBtn.setAttribute('aria-pressed', String(!showing));
  });
  for (const node of [el.figmaEmailInput, el.figmaPasswordInput]) {
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveAccountFromInput();
      }
    });
  }

  // Source / scan
  el.sourceInput.addEventListener('input', () => {
    if (!el.sourceError.hidden) setSourceError('');
    state.settings.sourceUrl = el.sourceInput.value.trim();
  });
  el.sourceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleScan();
    }
  });
  el.scanBtn.addEventListener('click', handleScan);

  // Advanced settings
  for (const node of [el.subfoldersChk, el.openModeSel, el.urlModeSel, el.loginTimeoutSel, el.applyTimeoutSel, el.closeTabChk]) {
    node.addEventListener('change', () => {
      readFormSettings();
      persistSettings();
    });
  }

  // Mode segmented control
  el.modeGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn || btn.disabled || state.run?.active) return;
    const mode = btn.dataset.mode === 'dryRun' ? 'dryRun' : 'update';
    if (state.settings.mode === mode) return;
    state.settings.mode = mode;
    persistSettings();
    refreshDock();
  });

  el.runBtn.addEventListener('click', () => startRun());
  el.stopBtn.addEventListener('click', stopRun);
  el.retryFailedBtn.addEventListener('click', retryFailed);

  // File table
  el.searchInput.addEventListener('input', () => {
    state.search = el.searchInput.value;
    renderFiles();
  });
  el.checkAll.addEventListener('change', () => setVisibleSelected(el.checkAll.checked));
  el.selectAllBtn.addEventListener('click', () => setVisibleSelected(true));
  el.selectNoneBtn.addEventListener('click', () => setVisibleSelected(false));
  el.filesBody.addEventListener('change', (e) => {
    const box = e.target.closest('input[data-action="toggle-file"]');
    if (!box) return;
    toggleFileSelection(box.dataset.key, box.checked);
  });

  // Run exports
  el.copySummaryBtn.addEventListener('click', copyCurrentSummary);
  el.exportCsvBtn.addEventListener('click', () => {
    const run = state.run;
    if (run) exportRun('csv', buildRunRecord(run), state.scan?.name);
  });
  el.exportJsonBtn.addEventListener('click', () => {
    const run = state.run;
    if (run) exportRun('json', buildRunRecord(run), state.scan?.name);
  });

  // History
  el.historyList.addEventListener('click', onHistoryClick);
  el.clearHistoryBtn.addEventListener('click', () => {
    if (state.history.length === 0) return;
    if (!window.confirm('确定清空全部运行记录吗？此操作不可撤销。')) return;
    state.history = [];
    persistHistory();
    renderHistory();
    showToast('已清空运行记录。', 'info');
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.run?.active) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  // Best effort: if the user leaves anyway, don't leave the Figma work tabs
  // behind — except unsaved ones (they must stay open so changes aren't lost).
  window.addEventListener('pagehide', () => {
    const run = state.run;
    if (run?.active) {
      const tabs = Array.from(new Set([...(run.workTabs || []), ...(run.tabId != null ? [run.tabId] : [])]));
      for (const tabId of tabs) {
        if (run.keepTabs?.has(tabId)) continue;
        try {
          chrome.tabs.remove(tabId).catch(() => {});
        } catch {
          /* ignore */
        }
      }
    }
    clearDesktopBridgeGuard();
    clearVisibilityShim();
  });
}

/* ────────────────────────────── Init ─────────────────────────────────── */

async function init() {
  bindEvents();

  let stored = {};
  try {
    stored = await chrome.storage.local.get([KEYS.settings, KEYS.history, KEYS.lastScan]);
  } catch {
    stored = {};
  }

  state.settings = { ...DEFAULT_SETTINGS, ...(stored[KEYS.settings] || {}) };
  state.history = Array.isArray(stored[KEYS.history]) ? stored[KEYS.history] : [];
  fillFormFromSettings();
  updateTokenUI();
  updateAccountUI();
  // Drop any leftover desktop-bridge guard / shim from an earlier interrupted session.
  clearDesktopBridgeGuard();
  clearVisibilityShim();

  const lastScan = stored[KEYS.lastScan];
  if (lastScan && Array.isArray(lastScan.files) && lastScan.files.length > 0) {
    applyScan(lastScan, { persist: false });
  }

  renderScanMeta();
  renderFiles();
  renderHistory();
  refreshDock();
}

// Handy for debugging from DevTools and for the e2e tests.
globalThis.__libpilotDebug = {
  getState: () => state,
  handleScan,
  startRun,
};

init().catch((err) => {
  console.error('[LibPilot] init failed', err);
  showToast(`控制台初始化失败：${err?.message || err}`, 'danger', 8000);
});
