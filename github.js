/* =========================================================================
 * github.js — GitHub REST API v3 для AILimit
 *  • Base64 для UTF-8/кириллицы через TextEncoder/TextDecoder
 *  • checkAccess() без ложной ошибки прав на пустом репозитории
 *  • двухрежимный коммиттер: Contents API (первый коммит) + Git Trees API
 *  • снапшоты перед перезаписью и откат (Rollback)
 *  • диагностика упавших сборок через check-run annotations
 * ========================================================================= */

import { redactSecrets, universalFetch } from './net.js';
import { addSnapshot, getKey, getProject, getSnapshot, listSnapshots } from './db.js';

const API_ROOT = 'https://api.github.com';
const ACCEPT = 'application/vnd.github+json';
const API_VERSION = '2022-11-28';
const CHUNK = 0x8000;
const BLOB_ENDPOINT = (o, r) => `/repos/${o}/${r}/git/blobs`;

/* ----------------------------------------------------------- base64 / utf8 */

export function encodeBase64(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const part = bytes.subarray(i, i + CHUNK);
    for (let j = 0; j < part.length; j += 1) binary += String.fromCharCode(part[j]);
  }
  return btoa(binary);
}

export function decodeBase64(input) {
  const clean = String(input ?? '').replace(/[\s]/g, '');
  if (!clean) return '';
  let binary;
  try {
    binary = atob(clean);
  } catch (error) {
    return '';
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function normalizePath(input) {
  return String(input ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '')
    .replace(/\/{2,}/g, '/')
    .trim();
}

function encodePath(input) {
  return normalizePath(input).split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/* --------------------------------------------------------------- клиент */

export class GitHubClient {
  constructor({ token, owner, repo, branch = 'main', projectId = null, keyId = null, retries = 2 } = {}) {
    if (!owner || !repo) throw new Error('GitHubClient: нужны owner и repo');
    this.token = String(token || '').trim();
    this.owner = String(owner).trim();
    this.repo = String(repo).trim();
    this.branch = String(branch || 'main').trim();
    this.projectId = projectId;
    this.keyId = keyId;
    this.retries = retries;
    this._emptyCache = null;
  }

  static async fromProject(projectId) {
    const project = await getProject(projectId);
    if (!project) throw new Error('Проект не найден');
    if (!project.owner || !project.repo) throw new Error('В проекте не указаны owner/repo');
    const key = project.ghKeyId ? await getKey(project.ghKeyId) : null;
    if (!key?.value) throw new Error('GitHub-токен не выбран: добавьте его в «Ключи» и привяжите к проекту.');
    return new GitHubClient({
      token: key.value,
      owner: project.owner,
      repo: project.repo,
      branch: project.branch || 'main',
      projectId,
      keyId: key.id,
    });
  }

  get fullName() {
    return `${this.owner}/${this.repo}`;
  }

  _headers(extra = {}) {
    const headers = { Accept: ACCEPT, 'X-GitHub-Api-Version': API_VERSION, ...extra };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async request(method, path, options = {}) {
    const url = /^https?:/i.test(path) ? path : `${API_ROOT}${path}`;
    const response = await universalFetch(url, {
      method,
      headers: this._headers(options.headers),
      json: options.json,
      body: options.body,
      timeoutMs: options.timeoutMs,
      retries: options.retries ?? this.retries,
    });
    let data = null;
    if (response.body) {
      try {
        data = JSON.parse(response.body);
      } catch (error) {
        data = null;
      }
    }
    return { ok: response.ok, status: response.status, data, response };
  }

  _errorMessage(action, result) {
    const detail = result?.data?.message || result?.data?.errors?.[0]?.message || '';
    const hints = {
      401: 'Токен недействителен или истёк.',
      403: 'Недостаточно прав или исчерпан лимит запросов.',
      404: 'Объект не найден (репозиторий, ветка или файл).',
      409: 'Репозиторий пуст.',
      422: 'Невалидные данные запроса (устаревший sha или неверная ветка).',
    };
    const hint = hints[result?.status] || '';
    return redactSecrets(`${action}: GitHub ${result?.status || 0}${detail ? ` — ${detail}` : ''}${hint ? `. ${hint}` : ''}`);
  }

  async probeWrite() {
    const res = await this.request('POST', BLOB_ENDPOINT(this.owner, this.repo), { json: { content: 'ailimit-probe', encoding: 'utf-8' } });
    if (res.ok) return { writable: true, empty: false };
    if (res.status === 409) return { writable: true, empty: true };
    return { writable: false, empty: false };
  }

  async getRepo() {
    const res = await this.request('GET', `/repos/${this.owner}/${this.repo}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(this._errorMessage('Чтение репозитория', res));
    return res.data;
  }

  async isEmptyRepo() {
    if (this._emptyCache !== null) return this._emptyCache;
    const contents = await this.request('GET', `/repos/${this.owner}/${this.repo}/contents/`);
    let empty = contents.status === 404 && /empty/i.test(contents.data?.message || '');
    if (contents.status === 404 && !empty) {
      const refs = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/refs/heads`);
      if (refs.ok && Array.isArray(refs.data)) empty = refs.data.length === 0;
    }
    this._emptyCache = empty;
    return empty;
  }

  async getHead(branch = this.branch) {
    const ref = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/ref/heads/${encodePath(branch)}`);
    if (ref.status === 404) return null;
    if (!ref.ok) throw new Error(this._errorMessage(`Чтение ветки ${branch}`, ref));
    const commitSha = ref.data?.object?.sha;
    if (!commitSha) return null;
    const commit = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/commits/${commitSha}`);
    if (!commit.ok) throw new Error(this._errorMessage('Чтение коммита', commit));
    return { branch, commitSha, treeSha: commit.data?.tree?.sha || null };
  }

  async checkAccess() {
    const state = { ok: false, canRead: false, canWrite: false, isEmpty: false, branchExists: false, permissions: null, defaultBranch: null, status: 0, message: '' };
    if (!this.token) {
      state.message = 'GitHub-токен не задан: добавьте его в разделе «Ключи».';
      return state;
    }

    const repoRes = await this.request('GET', `/repos/${this.owner}/${this.repo}`);
    state.status = repoRes.status;
    if (repoRes.status === 401) { state.message = 'Токен недействителен или истёк (401).'; return state; }
    if (repoRes.status === 404) { state.message = `Репозиторий ${this.fullName} не найден или недоступен токену (404).`; return state; }
    if (!repoRes.ok) { state.message = this._errorMessage('Проверка репозитория', repoRes); return state; }

    state.canRead = true;
    state.permissions = repoRes.data?.permissions || null;
    state.defaultBranch = repoRes.data?.default_branch || this.branch;
    const branchName = this.branch || state.defaultBranch || 'main';

    const branchRes = await this.request('GET', `/repos/${this.owner}/${this.repo}/branches/${encodePath(branchName)}`);
    state.branchExists = branchRes.ok;

    const contentsRes = await this.request('GET', `/repos/${this.owner}/${this.repo}/contents/`);
    const emptyByContents = contentsRes.status === 404 && /empty/i.test(contentsRes.data?.message || '');

    const push = state.permissions?.push;
    let probe = null;
    if (push !== true && (emptyByContents || !state.branchExists)) probe = await this.probeWrite();

    state.isEmpty = emptyByContents || Boolean(probe?.empty);
    state.canWrite = push === true || (probe ? probe.writable : push !== false);
    state.ok = state.canRead && (state.canWrite || (state.isEmpty && push !== false));

    if (state.isEmpty) {
      state.message = state.canWrite
        ? `Репозиторий пуст. Первый коммит создаст ветку «${branchName}».`
        : 'Репозиторий пуст, но прав push у токена нет — запись невозможна.';
    } else if (!state.branchExists) {
      state.message = state.canWrite
        ? `Ветки «${branchName}» нет — она будет создана первым коммитом.`
        : `Ветка «${branchName}» не найдена, прав push у токена нет.`;
    } else {
      state.message = state.canWrite
        ? `Доступ к ${this.fullName} (${branchName}) подтверждён.`
        : 'Токен только на чтение: коммиты невозможны.';
    }
    return state;
  }

  async getFile(path, ref = this.branch) {
    const safe = normalizePath(path);
    if (!safe) return null;
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const res = await this.request('GET', `/repos/${this.owner}/${this.repo}/contents/${encodePath(safe)}${query}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(this._errorMessage(`Чтение ${safe}`, res));
    const data = res.data;
    if (Array.isArray(data)) throw new Error(`«${safe}» — каталог, а не файл.`);
    if (!data || data.type !== 'file') return null;
    return { path: data.path, sha: data.sha, size: data.size ?? 0, content: decodeBase64(data.content || ''), url: data.html_url || '' };
  }

  async readFile(path, ref) {
    const file = await this.getFile(path, ref);
    return file ? file.content : null;
  }

  async getTree(ref = this.branch) {
    const head = await this.getHead(ref);
    if (!head?.treeSha) return [];
    const res = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/trees/${head.treeSha}?recursive=1`);
    if (!res.ok) throw new Error(this._errorMessage('Чтение дерева файлов', res));
    return (res.data?.tree || [])
      .filter((entry) => entry.type === 'blob')
      .map((entry) => ({ path: entry.path, size: entry.size || 0, sha: entry.sha, mode: entry.mode || '100644' }));
  }

  async _snapshotBefore(files, branch, reason) {
    if (!this.projectId) return [];
    const saved = [];
    for (const file of files) {
      try {
        const current = await this.getFile(file.path, branch);
        if (!current || current.content === file.content) continue;
        saved.push(await addSnapshot(this.projectId, {
          path: file.path, content: current.content, branch, sha: current.sha, reason,
          message: 'Снапшот перед коммитом',
        }));
      } catch (error) {
        saved.push(null);
      }
    }
    return saved.filter(Boolean);
  }

  async putContents({ path, content, message, branch = this.branch, sha }) {
    const safe = normalizePath(path);
    const body = {
      message: String(message || `chore: обновление ${safe}`),
      content: encodeBase64(content),
      branch,
    };
    const existingSha = sha || (await this.getFile(safe, branch))?.sha;
    if (existingSha) body.sha = existingSha;
    const res = await this.request('PUT', `/repos/${this.owner}/${this.repo}/contents/${encodePath(safe)}`, { json: body });
    if (!res.ok) throw new Error(this._errorMessage(`Запись ${safe}`, res));
    return { path: safe, commitSha: res.data?.commit?.sha || '', commitUrl: res.data?.commit?.html_url || '', sha: res.data?.content?.sha || '' };
  }

  async _commitViaTrees(files, message, branch) {
    let head = await this.getHead(branch);
    if (!head) {
      const repo = await this.getRepo();
      const baseBranch = repo?.default_branch;
      if (baseBranch && baseBranch !== branch) head = await this.getHead(baseBranch);
    }

    const tree = [];
    for (const file of files) {
      const res = await this.request('POST', BLOB_ENDPOINT(this.owner, this.repo), {
        json: { content: encodeBase64(file.content), encoding: 'base64' },
      });
      if (!res.ok) throw new Error(this._errorMessage(`Создание blob для ${file.path}`, res));
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: res.data?.sha });
    }

    const treeBody = { tree };
    if (head?.treeSha) treeBody.base_tree = head.treeSha;
    const treeRes = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/trees`, { json: treeBody });
    if (!treeRes.ok) throw new Error(this._errorMessage('Создание дерева', treeRes));

    const commitRes = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/commits`, {
      json: { message, tree: treeRes.data?.sha, parents: head ? [head.commitSha] : [] },
    });
    if (!commitRes.ok) throw new Error(this._errorMessage('Создание коммита', commitRes));
    const commitSha = commitRes.data?.sha;

    const refRes = head
      ? await this.request('PATCH', `/repos/${this.owner}/${this.repo}/git/refs/heads/${encodePath(branch)}`, { json: { sha: commitSha, force: false } })
      : await this.request('POST', `/repos/${this.owner}/${this.repo}/git/refs`, { json: { ref: `refs/heads/${branch}`, sha: commitSha } });
    if (!refRes.ok) throw new Error(this._errorMessage(`Обновление ветки ${branch}`, refRes));

    this._emptyCache = false;
    return { mode: 'trees', branch, commitSha, commitUrl: commitRes.data?.html_url || '', files: files.map((file) => file.path) };
  }

  async commitFiles(files, { message = '', branch = this.branch, saveSnapshots = true, reason = 'pre-commit' } = {}) {
    const map = new Map();
    (Array.isArray(files) ? files : []).forEach((entry) => {
      const path = normalizePath(entry?.path);
      if (path) map.set(path, { path, content: typeof entry.content === 'string' ? entry.content : String(entry.content ?? '') });
    });
    const list = [...map.values()];
    if (!list.length) throw new Error('commitFiles: нет файлов для коммита');

    const targetBranch = branch || this.branch;
    const commitMessage = String(message || '').trim() || `chore: обновление ${list.length} файл(ов)`;
    const head = await this.getHead(targetBranch);
    const isEmpty = head === null && await this.isEmptyRepo();
    const snapshots = saveSnapshots ? await this._snapshotBefore(list, targetBranch, reason) : [];

    if (isEmpty) {
      const [first, ...rest] = list;
      const created = await this.putContents({ path: first.path, content: first.content, message: commitMessage, branch: targetBranch });
      const result = { mode: 'contents', branch: targetBranch, commitSha: created.commitSha, commitUrl: created.commitUrl, files: [first.path], snapshots: snapshots.length, firstCommit: true };
      if (rest.length) {
        const tail = await this._commitViaTrees(rest, commitMessage, targetBranch);
        result.mode = 'contents+trees';
        result.commitSha = tail.commitSha;
        result.commitUrl = tail.commitUrl;
        result.files.push(...tail.files);
      }
      return result;
    }

    if (!head) {
      const created = await this._commitViaTrees(list, commitMessage, targetBranch);
      return { ...created, snapshots: snapshots.length, firstCommit: false };
    }

    if (list.length === 1) {
      const only = list[0];
      const written = await this.putContents({ path: only.path, content: only.content, message: commitMessage, branch: targetBranch });
      return { mode: 'contents', branch: targetBranch, commitSha: written.commitSha, commitUrl: written.commitUrl, files: [only.path], snapshots: snapshots.length };
    }

    const atomic = await this._commitViaTrees(list, commitMessage, targetBranch);
    return { ...atomic, snapshots: snapshots.length };
  }

  async writeFile(path, content, message, options = {}) {
    return this.commitFiles([{ path, content }], { message, ...options });
  }

  async rollbackSnapshot(snapshotId, { message } = {}) {
    const snapshot = await getSnapshot(snapshotId);
    if (!snapshot) throw new Error('Снапшот не найден');
    const stamp = new Date(snapshot.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    const text = message || `revert: откат ${snapshot.path} к версии от ${stamp}`;
    const result = await this.commitFiles([{ path: snapshot.path, content: snapshot.content }], {
      message: text, branch: snapshot.branch || this.branch, reason: 'rollback',
    });
    return { ...result, rolledBackTo: snapshot.id, path: snapshot.path };
  }

  async rollbackLatest(path = null, options = {}) {
    if (!this.projectId) throw new Error('Rollback: не указан projectId');
    const rows = await listSnapshots(this.projectId, path ? normalizePath(path) : null);
    if (!rows.length) throw new Error('Нет снапшотов для отката');
    return this.rollbackSnapshot(rows[0].id, options);
  }

  async getBuildDiagnostics({ ref = this.branch, limit = 3 } = {}) {
    const runsRes = await this.request('GET', `/repos/${this.owner}/${this.repo}/commits/${encodePath(ref)}/check-runs?per_page=20`);
    const all = runsRes.ok ? runsRes.data?.check_runs || [] : [];
    const failed = all
      .filter((run) => run.conclusion && run.conclusion !== 'success' && run.conclusion !== 'neutral')
      .map((run) => ({ id: run.id, name: run.name || 'check', conclusion: run.conclusion, url: run.html_url || '' }));

    const annotations = [];
    for (const run of failed.slice(0, limit)) {
      const res = await this.request('GET', `/repos/${this.owner}/${this.repo}/check-runs/${run.id}/annotations?per_page=50`);
      if (!res.ok || !Array.isArray(res.data)) continue;
      res.data.forEach((item) => annotations.push({
        runId: run.id,
        name: run.name,
        conclusion: run.conclusion,
        path: item.path || '',
        line: item.start_line || 0,
        level: item.annotation_level || 'failure',
        title: item.title || '',
        message: String(item.message || '').replace(/\s+/g, ' ').slice(0, 400),
      }));
    }

    const result = { ok: failed.length === 0, failed, annotations };
    result.summary = GitHubClient.formatDiagnostics(result);
    return result;
  }

  static formatDiagnostics(diagnostics = {}) {
    const failed = diagnostics.failed || [];
    const annotations = diagnostics.annotations || [];
    if (!failed.length && !annotations.length) return 'Падений сборок не найдено.';
    const lines = [`Упавших проверок: ${failed.length}`];
    failed.slice(0, 3).forEach((run) => lines.push(`• ${run.name} — ${run.conclusion}`));
    annotations.slice(0, 12).forEach((item) => lines.push(`  ${item.path}:${item.line} [${item.level}] ${item.message}`));
    return lines.join('\n');
  }
}

export function createClient(config) {
  return new GitHubClient(config);
}
