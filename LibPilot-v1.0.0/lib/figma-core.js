/**
 * Pure helpers shared by the dashboard, tests and (where useful) the injected
 * automation script. Keep this file free of DOM / chrome.* calls.
 */

export const STATUS = Object.freeze({
  queued: { label: '等待中', tone: 'muted' },
  opening: { label: '打开文件', tone: 'active' },
  waiting_login: { label: '等待登录', tone: 'warn' },
  checking: { label: '检查更新', tone: 'active' },
  applying: { label: '正在更新', tone: 'active' },
  verifying: { label: '二次确认', tone: 'active' },
  updated: { label: '已更新', tone: 'success' },
  no_updates: { label: '无需更新', tone: 'muted' },
  would_update: { label: '待更新', tone: 'warn' },
  deferred: { label: '稍后复查', tone: 'warn' },
  partial: { label: '部分完成', tone: 'warn' },
  failed: { label: '失败', tone: 'danger' },
  skipped: { label: '已跳过', tone: 'muted' },
});

export const TERMINAL_STATUSES = new Set([
  'updated',
  'no_updates',
  'would_update',
  'partial',
  'failed',
  'skipped',
]);

const FILE_ROUTE = /^\/(?:design|file|board|slides|proto|deck|make)\/([A-Za-z0-9_-]+)/i;
const FOLDER_ROUTE = /\/(?:folder|project)\/([A-Za-z0-9_-]+)/i;

/**
 * Parse anything a user may paste as a "folder" into a canonical source.
 *
 * Supported:
 *   https://www.figma.com/files/team/<team>/folder/<folder>
 *   https://www.figma.com/files/team/<team>/project/<project>   (legacy)
 *   https://www.figma.com/files/project/<project>               (legacy)
 *   https://www.figma.com/files/<org>/team/<team>/folder/<id>    (variant)
 *   https://www.figma.com/files/team/<team>                      (whole team)
 *   folder:<id> | project:<id> | team:<id> | raw numeric id
 *
 * @param {unknown} rawInput
 * @returns {{kind:'folder'|'team'|'file'|'invalid', id?:string, teamId?:string, fileKey?:string, normalized?:string, error?:string, fromId?:boolean}}
 */
export function parseFigmaSource(rawInput) {
  let raw = String(rawInput ?? '').trim();
  // Users often copy URLs with wrapping quotes / angle brackets.
  raw = raw.replace(/^[<"'\s]+|[>"'\s]+$/g, '');
  if (!raw) {
    return { kind: 'invalid', error: '请粘贴 Figma 文件夹链接。' };
  }

  let m = raw.match(/^(folder|project|team)\s*[:：]\s*([A-Za-z0-9_-]+)$/i);
  if (m) {
    const kind = m[1].toLowerCase() === 'team' ? 'team' : 'folder';
    const id = m[2];
    return {
      kind,
      id,
      normalized:
        kind === 'team'
          ? `https://www.figma.com/files/team/${id}`
          : `https://www.figma.com/files/project/${id}`,
      fromId: true,
    };
  }

  if (/^[A-Za-z0-9_-]{5,}$/.test(raw) && !/[a-z]/i.test(raw)) {
    return {
      kind: 'folder',
      id: raw,
      normalized: `https://www.figma.com/files/project/${raw}`,
      fromId: true,
    };
  }

  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { kind: 'invalid', error: '链接格式无法识别，请从 Figma 文件夹右上角复制链接。' };
  }

  if (!/(^|\.)figma\.com$/i.test(url.hostname)) {
    return { kind: 'invalid', error: '只支持 figma.com 的链接。' };
  }

  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    path = url.pathname;
  }

  // A file link is a common mistake — give a specific, useful error.
  const fileMatch = path.match(FILE_ROUTE);
  if (fileMatch) {
    return {
      kind: 'file',
      fileKey: fileMatch[1],
      error: '这是单个文件的链接。请回到它所在的文件夹，点击文件夹的「Copy link / 复制链接」后再粘贴。',
    };
  }

  // Folder / legacy project links.
  m = path.match(FOLDER_ROUTE);
  if (m) {
    const teamMatch = path.match(/\/team\/([A-Za-z0-9_-]+)/i);
    const id = m[1];
    const teamId = teamMatch?.[1];
    return {
      kind: 'folder',
      id,
      teamId,
      normalized: teamId
        ? `https://www.figma.com/files/team/${teamId}/folder/${id}`
        : `https://www.figma.com/files/project/${id}`,
    };
  }

  // New folder URLs may put the folder id in the query string.
  for (const key of ['folder_id', 'folderId', 'project_id', 'projectId']) {
    const q = url.searchParams.get(key);
    if (q) {
      return {
        kind: 'folder',
        id: q,
        normalized: `https://www.figma.com/files/project/${q}`,
        fromId: true,
      };
    }
  }

  // Whole team: /files/team/<id>/... or /files/<org>/team/<id>/...
  m =
    path.match(/\/files\/team\/([A-Za-z0-9_-]+)/i) ||
    path.match(/\/files\/[A-Za-z0-9_-]+\/team\/([A-Za-z0-9_-]+)/i);
  if (m) {
    return {
      kind: 'team',
      id: m[1],
      normalized: `https://www.figma.com/files/team/${m[1]}`,
    };
  }

  return {
    kind: 'invalid',
    error: '没有在链接中找到文件夹 ID。请粘贴类似 figma.com/files/team/…/folder/… 的链接。',
  };
}

/**
 * Build the URL that the automation tab opens. `/file/<key>` is Figma's
 * universal legacy route: it redirects to /design, /board or /slides depending
 * on the file's editor type, so folder listings (which do not include the
 * editor type) can be opened without an extra metadata request.
 *
 * @param {string} key
 * @param {'auto'|'design'|'board'|'slides'} [mode]
 */
export function buildFileUrl(key, mode = 'auto') {
  const safe = encodeURIComponent(String(key));
  if (mode === 'design') return `https://www.figma.com/design/${safe}`;
  if (mode === 'board') return `https://www.figma.com/board/${safe}`;
  if (mode === 'slides') return `https://www.figma.com/slides/${safe}`;
  return `https://www.figma.com/file/${safe}`;
}

/** Human-friendly duration, e.g. `0.8s`, `12.4s`, `1m 05s`. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/** Format an ISO timestamp as local `YYYY-MM-DD HH:mm`. */
export function formatDateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Format an ISO timestamp as local `MM-DD HH:mm`. */
export function formatShortDateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Aggregate per-file results into the numbers shown in the UI and history.
 * @param {Array<{status?:string}>} results
 */
export function summarizeResults(results = []) {
  const counts = {
    total: results.length,
    updated: 0,
    noUpdates: 0,
    wouldUpdate: 0,
    deferred: 0,
    partial: 0,
    failed: 0,
    skipped: 0,
  };
  for (const r of results) {
    switch (r.status) {
      case 'updated':
        counts.updated++;
        break;
      case 'no_updates':
        counts.noUpdates++;
        break;
      case 'would_update':
        counts.wouldUpdate++;
        break;
      case 'deferred':
        // Parked until its 3-minute re-check; not "done" while it waits.
        counts.deferred++;
        break;
      case 'partial':
        counts.partial++;
        break;
      case 'skipped':
        counts.skipped++;
        break;
      case 'failed':
        counts.failed++;
        break;
      default:
        // Non-terminal statuses are not counted until they settle.
        break;
    }
  }
  counts.done =
    counts.updated +
    counts.noUpdates +
    counts.wouldUpdate +
    counts.partial +
    counts.failed +
    counts.skipped;
  return counts;
}

/* ───────────────────────────── Per-file progress ─────────────────────── */

/** Steps of the stage ladder for a single file in update mode. */
const UPDATE_STEPS = Object.freeze([
  { id: 'opening', label: '打开' },
  { id: 'checking', label: '检查 Updates' },
  { id: 'applying', label: '更新' },
  { id: 'verifying', label: '二次确认' },
  { id: 'done', label: '完成' },
]);

/** Preview mode skips clicking / verifying, so the ladder is shorter. */
const DRY_RUN_STEPS = Object.freeze([
  { id: 'opening', label: '打开' },
  { id: 'checking', label: '检查 Updates' },
  { id: 'done', label: '完成' },
]);

/**
 * Percent range `[start, end, fallback]` for each in-flight stage.
 * `subProgress` (0–1, optional) interpolates between start and end; the
 * fallback is used while no finer signal is available.
 */
const STAGE_PERCENT = Object.freeze({
  opening: [8, 24, 14],
  checking: [32, 54, 40],
  applying: [64, 82, 64],
  verifying: [86, 96, 88],
});

const TERMINAL_TONE = Object.freeze({
  updated: 'success',
  no_updates: 'success',
  would_update: 'warn',
  partial: 'warn',
  failed: 'danger',
  skipped: 'muted',
});

const clamp01 = (n) => Math.min(1, Math.max(0, n));

/**
 * Describe the progress of a single file for the progress UI (pure).
 *
 * @param {{status?: string, subProgress?: number}|undefined} [result]
 * @param {'update'|'dryRun'} [mode]
 * @returns {{
 *   status: string,
 *   label: string,
 *   tone: 'muted'|'active'|'warn'|'success'|'danger',
 *   percent: number,
 *   indeterminate: boolean,
 *   activeStep: number,
 *   totalSteps: number,
 *   steps: Array<{id: string, label: string, state: 'pending'|'active'|'warn'|'done'|'failed'|'skipped'}>,
 * }}
 */
export function fileProgress(result, mode = 'update') {
  const status = result?.status || 'queued';
  const meta = STATUS[status] || STATUS.queued;
  const template = mode === 'dryRun' ? DRY_RUN_STEPS : UPDATE_STEPS;
  const steps = template.map((s) => ({ id: s.id, label: s.label, state: 'pending' }));
  const totalSteps = steps.length;

  if (status === 'queued') {
    return {
      status,
      label: meta.label,
      tone: 'muted',
      percent: 0,
      indeterminate: false,
      activeStep: -1,
      totalSteps,
      steps,
    };
  }

  if (TERMINAL_STATUSES.has(status)) {
    const last = totalSteps - 1;
    for (let i = 0; i < last; i++) steps[i].state = 'done';
    const tone = TERMINAL_TONE[status] || 'muted';
    steps[last].state =
      status === 'failed' ? 'failed' : status === 'skipped' ? 'skipped' : tone === 'warn' ? 'warn' : 'done';
    return {
      status,
      label: meta.label,
      tone,
      percent: 100,
      indeterminate: false,
      activeStep: last,
      totalSteps,
      steps,
    };
  }

  // In-flight statuses. `waiting_login` is a paused `opening` step.
  // `deferred` is parked after an unsaved-changes prompt until the re-check.
  let stageId = status === 'waiting_login' ? 'opening' : status;
  if (status === 'deferred') {
    stageId = result?.hadApplied && mode !== 'dryRun' ? 'verifying' : 'checking';
  }
  let idx = steps.findIndex((s) => s.id === stageId);
  if (idx < 0) idx = 0;
  const range = STAGE_PERCENT[stageId] || [0, 0, 0];

  for (let i = 0; i < idx; i++) steps[i].state = 'done';
  const paused = status === 'waiting_login' || status === 'deferred';
  steps[idx].state = paused ? 'warn' : 'active';

  const rawSub = Number(result?.subProgress);
  const sub = Number.isFinite(rawSub) ? clamp01(rawSub) : null;
  const percent = sub == null ? Math.max(range[2], status === 'deferred' ? 58 : 0) : Math.round(range[0] + sub * (range[1] - range[0]));
  const indeterminate =
    status === 'waiting_login' || (status === 'applying' && !(sub != null && sub > 0));

  return {
    status,
    label: meta.label,
    tone: paused ? 'warn' : 'active',
    percent,
    indeterminate,
    activeStep: idx,
    totalSteps,
    steps,
  };
}

/** Overall progress of a run: the mean of every file's percent (0–100). */
export function overallProgress(results = [], mode = 'update') {
  const list = (Array.isArray(results) ? results : []).filter(Boolean);
  if (list.length === 0) return 0;
  let sum = 0;
  for (const r of list) sum += fileProgress(r, mode).percent;
  return Math.round(sum / list.length);
}

/** A run is "active" while at least one file is still in a non-terminal state. */
export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

/** Escape one CSV cell (RFC 4180 style). */
export function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Build an RFC 4180 CSV report for a run. Adds a UTF-8 BOM for Excel. */
export function resultsToCsv(results = []) {
  const header = [
    'file_name',
    'file_key',
    'status',
    'status_label',
    'pending_count',
    'apply_cycles',
    'verified',
    'duration_ms',
    'message',
    'file_url',
  ];
  const lines = [header.join(',')];
  for (const r of results) {
    const fileKey = r.fileKey ?? r.key ?? '';
    lines.push(
      [
        r.name ?? '',
        fileKey,
        r.status ?? '',
        STATUS[r.status]?.label ?? '',
        r.pendingCount ?? '',
        r.applyCycles ?? '',
        r.verified == null ? '' : r.verified ? 'yes' : 'no',
        r.durationMs ?? '',
        r.message ?? '',
        r.url ?? (fileKey ? buildFileUrl(fileKey) : ''),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** Make a value safe to use as a download filename. */
export function safeFilename(name, fallback = 'report') {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/** Stable-ish id for runs and UI keys. */
export function createRunId(now = Date.now()) {
  const d = new Date(now);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}`;
}

/** Human summary line for a finished run, used in history + clipboard copy. */
export function runSummaryLine(run) {
  const c = run.counts || summarizeResults(run.results || []);
  if (run.mode === 'dryRun') {
    return `检查 ${c.total} 个文件：${c.wouldUpdate} 个有待更新，${c.noUpdates} 个无需更新` +
      (c.deferred ? `，${c.deferred} 个稍后复查` : '') +
      (c.partial ? `，${c.partial} 个部分完成` : '') +
      (c.failed ? `，${c.failed} 个失败` : '') +
      (c.skipped ? `，${c.skipped} 个跳过` : '') +
      '。';
  }
  return `处理 ${c.total} 个文件：${c.updated} 个已更新，${c.noUpdates} 个无需更新` +
    (c.deferred ? `，${c.deferred} 个稍后复查` : '') +
    (c.partial ? `，${c.partial} 个部分完成` : '') +
    (c.failed ? `，${c.failed} 个失败` : '') +
    (c.skipped ? `，${c.skipped} 个跳过` : '') +
    '。';
}
