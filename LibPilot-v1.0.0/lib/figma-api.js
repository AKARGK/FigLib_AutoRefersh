/**
 * Minimal Figma REST client used by the dashboard to enumerate files in a
 * folder. Runs in the extension page (host permissions cover api.figma.com).
 * The token only ever goes to https://api.figma.com.
 */

import { parseFigmaSource } from './figma-core.js';

const API_BASE = 'https://api.figma.com';
const MAX_FOLDERS = 2000;

export class FigmaApiError extends Error {
  /**
   * @param {string} message User-facing (Chinese) summary.
   * @param {{status?:number, code?:string, hint?:string, detail?:string, endpoint?:string, cause?:unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'FigmaApiError';
    this.status = info.status ?? 0;
    this.code = info.code ?? 'unknown';
    this.hint = info.hint ?? '';
    this.detail = info.detail ?? '';
    this.endpoint = info.endpoint ?? '';
    this.cause = info.cause;
  }
}

function mapHttpError(status, body, endpoint) {
  const detail =
    (body && (body.message || body.err || body.error || body.code)) ||
    (typeof body === 'string' ? body : '') ||
    '';
  const detailStr = String(detail).slice(0, 300);

  if (status === 401) {
    return new FigmaApiError('Figma Token 无效或已过期。', {
      status,
      code: 'unauthorized',
      endpoint,
      detail: detailStr,
      hint: '请到 Figma 设置 → Security → Personal access tokens 重新生成 Token，并重新保存。',
    });
  }
  if (status === 403) {
    return new FigmaApiError('Figma 拒绝了这个请求：Token 缺少权限，或账号无权访问该文件夹。', {
      status,
      code: 'forbidden',
      endpoint,
      detail: detailStr,
      hint: '请确认 Token 勾选了 folders:read（旧 Token 可改用 projects:read），并确认你已登录有权限的 Figma 账号。',
    });
  }
  if (status === 404) {
    return new FigmaApiError('找不到这个文件夹，或 Token 对应用户没有访问权限。', {
      status,
      code: 'not_found',
      endpoint,
      detail: detailStr,
      hint: '请确认粘贴的是文件夹链接（不是文件链接），并且 Token 属于能访问该文件夹的账号。',
    });
  }
  if (status === 429) {
    return new FigmaApiError('Figma API 请求太频繁，已被限流。', {
      status,
      code: 'rate_limited',
      endpoint,
      detail: detailStr,
      hint: '请等待约 1 分钟后重试；文件很多时可以缩小文件夹范围。',
    });
  }
  return new FigmaApiError(`Figma API 请求失败（HTTP ${status}）。`, {
    status,
    code: `http_${status}`,
    endpoint,
    detail: detailStr,
    hint: detailStr || '请稍后重试；如果持续失败，可在 Figma 开发者文档中查看 API 状态。',
  });
}

async function apiGet(path, token, fetchImpl = globalThis.fetch, baseUrl = API_BASE) {
  const endpoint = `${baseUrl}${path}`;
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        'X-Figma-Token': token,
        Accept: 'application/json',
      },
    });
  } catch (cause) {
    throw new FigmaApiError('无法连接 Figma API。', {
      code: 'network',
      endpoint,
      detail: cause?.message || String(cause),
      hint: '请检查网络、VPN 或代理设置后重试。',
      cause,
    });
  }

  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    throw mapHttpError(response.status, body, endpoint);
  }
  if (!body || typeof body !== 'object') {
    throw new FigmaApiError('Figma API 返回了无法解析的数据。', {
      code: 'bad_response',
      endpoint,
      detail: String(text).slice(0, 200),
      hint: '请稍后重试。',
    });
  }
  return body;
}

function cleanToken(token) {
  const t = String(token ?? '').trim();
  if (!t) {
    throw new FigmaApiError('还没有填写 Figma Personal Access Token。', {
      code: 'missing_token',
      hint: '请先到 Figma 设置中生成 Token 并保存。',
    });
  }
  return t;
}

const fetchFolderFilesV2 = (folderId, token, fetchImpl, baseUrl) =>
  apiGet(`/v2/folders/${encodeURIComponent(folderId)}/files`, token, fetchImpl, baseUrl);

const fetchSubfoldersV2 = (folderId, token, fetchImpl, baseUrl) =>
  apiGet(`/v2/folders/${encodeURIComponent(folderId)}/folders`, token, fetchImpl, baseUrl);

const fetchTeamFoldersV2 = (teamId, token, fetchImpl, baseUrl) =>
  apiGet(`/v2/teams/${encodeURIComponent(teamId)}/folders`, token, fetchImpl, baseUrl);

const fetchProjectFilesV1 = (projectId, token, fetchImpl, baseUrl) =>
  apiGet(`/v1/projects/${encodeURIComponent(projectId)}/files`, token, fetchImpl, baseUrl);

function normalizeFiles(rawFiles, folder, folderPath) {
  const out = [];
  for (const f of Array.isArray(rawFiles) ? rawFiles : []) {
    if (!f || typeof f !== 'object' || !f.key) continue;
    out.push({
      key: String(f.key),
      name: String(f.name || '未命名文件'),
      lastModified: f.last_modified || null,
      folderId: folder.id,
      folderName: folder.name,
      folderPath,
      url: `https://www.figma.com/file/${encodeURIComponent(String(f.key))}`,
    });
  }
  return out;
}

/**
 * List all files under a parsed source (folder or team).
 *
 * @param {{kind:string,id:string}} source Result of parseFigmaSource().
 * @param {{token:string, includeSubfolders?:boolean, fetchImpl?:Function, baseUrl?:string, onProgress?:Function, maxFolders?:number}} options
 */
export async function listSourceFiles(source, options = {}) {
  const {
    token: rawToken,
    includeSubfolders = true,
    fetchImpl = globalThis.fetch,
    baseUrl = API_BASE,
    onProgress = () => {},
    maxFolders = MAX_FOLDERS,
  } = options;

  if (!source || (source.kind !== 'folder' && source.kind !== 'team') || !source.id) {
    throw new FigmaApiError('链接不是有效的文件夹。', {
      code: 'invalid_source',
      hint: '请粘贴 Figma 文件夹链接。',
    });
  }

  const token = cleanToken(rawToken);
  const warnings = [];
  const filesByKey = new Map();
  const visited = new Set();
  let foldersScanned = 0;

  const report = (phase, folderName) =>
    onProgress({ phase, folderName, foldersScanned, filesFound: filesByKey.size });

  const addFiles = (rawFiles, folder, folderPath) => {
    for (const file of normalizeFiles(rawFiles, folder, folderPath)) {
      if (!filesByKey.has(file.key)) filesByKey.set(file.key, file);
    }
  };

  /**
   * Fetch the root folder, falling back to the legacy project endpoint when
   * the folder is old or the token only has the deprecated projects:read scope.
   */
  async function loadRootFolder(folder) {
    try {
      const data = await fetchFolderFilesV2(folder.id, token, fetchImpl, baseUrl);
      return { data, legacy: false };
    } catch (err) {
      if (err instanceof FigmaApiError && (err.status === 403 || err.status === 404)) {
        try {
          const data = await fetchProjectFilesV1(folder.id, token, fetchImpl, baseUrl);
          return { data, legacy: true };
        } catch (legacyErr) {
          throw legacyErr instanceof FigmaApiError ? legacyErr : err;
        }
      }
      throw err;
    }
  }

  /**
   * Scan one folder whose file listing has already been fetched.
   * @param {{id:string,name:string}} folder
   */
  async function scanTree(folder, parentPath, preloaded, isRoot) {
    if (visited.has(folder.id)) return;
    if (visited.size >= maxFolders) {
      warnings.push(`文件夹数量超过 ${maxFolders} 个，已停止继续展开子文件夹。`);
      return;
    }
    visited.add(folder.id);
    foldersScanned++;

    const folderPath = parentPath ? `${parentPath} / ${folder.name}` : folder.name;
    const effective = { id: folder.id, name: String(preloaded.data?.name || folder.name) };
    addFiles(preloaded.data?.files, effective, folderPath);
    report('files', effective.name);

    if (preloaded.legacy) {
      warnings.push(
        isRoot
          ? '该文件夹通过旧版 Project API 读取，未展开子文件夹。'
          : `「${effective.name}」通过旧版 Project API 读取，未展开子文件夹。`,
      );
      return;
    }
    if (!includeSubfolders) return;

    let subfolders = [];
    try {
      const sub = await fetchSubfoldersV2(folder.id, token, fetchImpl, baseUrl);
      subfolders = Array.isArray(sub?.folders) ? sub.folders : [];
    } catch (err) {
      warnings.push(
        `读取「${effective.name}」的子文件夹失败：${err instanceof FigmaApiError ? err.message : String(err)}`,
      );
    }

    for (const child of subfolders) {
      if (!child || !child.id) continue;
      const childFolder = { id: String(child.id), name: String(child.name || '未命名文件夹') };
      try {
        let listing;
        try {
          listing = { data: await fetchFolderFilesV2(childFolder.id, token, fetchImpl, baseUrl), legacy: false };
        } catch (err) {
          if (err instanceof FigmaApiError && (err.status === 403 || err.status === 404)) {
            listing = { data: await fetchProjectFilesV1(childFolder.id, token, fetchImpl, baseUrl), legacy: true };
          } else {
            throw err;
          }
        }
        await scanTree(childFolder, folderPath, listing, false);
      } catch (err) {
        warnings.push(
          `读取子文件夹「${childFolder.name}」失败：${err instanceof FigmaApiError ? err.message : String(err)}`,
        );
      }
    }
  }

  let rootName = '';

  if (source.kind === 'team') {
    report('folders', '团队');
    const team = await fetchTeamFoldersV2(source.id, token, fetchImpl, baseUrl);
    rootName = String(team?.name || '团队');
    const topFolders = Array.isArray(team?.folders) ? team.folders : [];
    if (topFolders.length === 0) warnings.push('这个团队里没有可见的文件夹。');

    let firstError = null;
    for (const f of topFolders) {
      if (!f || !f.id) continue;
      const folder = { id: String(f.id), name: String(f.name || '未命名文件夹') };
      try {
        const listing = await loadRootFolder(folder);
        await scanTree(folder, '', listing, true);
      } catch (err) {
        if (!firstError) firstError = err;
        warnings.push(
          `读取文件夹「${folder.name}」失败：${err instanceof FigmaApiError ? err.message : String(err)}`,
        );
      }
    }
    if (filesByKey.size === 0 && topFolders.length > 0 && warnings.length >= topFolders.length && firstError) {
      throw firstError;
    }
  } else {
    report('folders', '');
    const root = { id: String(source.id), name: '' };
    const listing = await loadRootFolder(root);
    rootName = String(listing.data?.name || '文件夹');
    root.name = rootName;
    await scanTree(root, '', listing, true);
  }

  const files = Array.from(filesByKey.values()).sort((a, b) => {
    const p = a.folderPath.localeCompare(b.folderPath, 'zh-Hans-CN', { numeric: true });
    return p !== 0 ? p : a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
  });

  return {
    name: rootName || (source.kind === 'team' ? '团队' : '文件夹'),
    kind: source.kind,
    files,
    foldersScanned,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}

/**
 * Convenience wrapper: parse user input and list files.
 * @param {string} input
 * @param {object} [options]
 */
export async function scanFromInput(input, options = {}) {
  const source = parseFigmaSource(input);
  if (source.kind !== 'folder' && source.kind !== 'team') {
    throw new FigmaApiError(source.error || '链接无法识别。', {
      code: 'invalid_source',
      hint: '请粘贴类似 figma.com/files/team/…/folder/… 的文件夹链接。',
    });
  }
  const result = await listSourceFiles(source, options);
  return { source, ...result };
}
