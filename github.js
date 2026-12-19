/* =========================================================================
 * github.js — GitHub REST API v3 для AILimit
 *  • Base64 для UTF-8/кириллицы через TextEncoder/TextDecoder
 *  • 404 и 409 ("Git Repository is empty") трактуются как «ещё не существует»
 *  • commitEntries: первый коммит в пустой репозиторий — через Contents API
 *  • снапшоты перед перезаписью, откат (Rollback), диагностика check-runs
 * ========================================================================= */

import { redactSecrets, universalFetch } from './net.js';
import { addSnapshot, getKey, getProject, getSnapshot, listSnapshots } from './db.js';

const API_ROOT = 'https://api.github.com';
const ACCEPT = 'application/vnd.github+json';
const API_VERSION = '2022-11-28';
const CHUNK = 0x8000;

export const MEMORY_PATHS = Object.freeze(['ARCHITECTURE.md', 'DEVLOG.md', '.ai-rules.md']);

const CODE_RE = /\.(m?js|cjs|jsx|ts|tsx|json|css|html|md|ya?ml|py|go|rs|java|kt|sh|txt)$/i;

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
  const clean = String(input ?? '').replace(/\s/g, '');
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

/* 404 — объекта нет; 409 — репозиторий пуст. Для чтения это одно и то же. */
function isEmptyLike(result) {
  if (!result) return false;
  if (result.status === 404 || result.status === 409) return true;
  return /empty/i.test(String(result?.data?.message || ''));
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

  _error(action, result) {
    const detail = result?.data?.message || result?.data?.errors?.[0]?.message || '';
    const hints = {
      401: 'Токен недействителен или истёк.',
      403: 'Недостаточно прав или исчерпан лимит запросов.',
      404: 'Объект не найден (репозиторий, ветка или файл).',
      409: 'Репозиторий пуст — сначала нужен первый коммит.',
      422: 'Невалидные данные запроса (устаревший sha или неверная ветка).',
    };
    const hint = hints[result?.status] || '';
    return redactSecrets(`${action}: GitHub ${result?.status || 0}${detail ? ` — ${detail}` : ''}${hint ? `. ${hint}` : ''}`);
  }

  async probeWrite() {
    const res = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/blobs`, {
      json: { content: 'ailimit-probe', encoding: 'utf-8' },
    });
    if (res.ok) return { writable: true, empty: false };
    if (res.status === 409) return { writable: true, empty: true };
    return { writable: false, empty: false };
  }

  async getRepo() {
    const res = await this.request('GET', `/repos/${this.owner}/${this.repo}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(this._error('Чтение репозитория', res));
    return res.data;
  }

  async isEmptyRepo() {
    if (this._emptyCache !== null) return this._emptyCache;
    const contents = await this.request('GET', `/repos/${this.owner}/${this.repo}/contents/`);
    let empty = isEmptyLike(contents);
    if (!empty) {
      const refs = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/refs/heads`);
      if (refs.ok && Array.isArray(refs.data)) empty = refs.data.length === 0;
    }
    this._emptyCache = empty;
    return empty;
  }

  async tryHead(branch = this.branch) {
    const target = String(branch || this.branch || 'main').trim();
    const ref = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/ref/heads/${encodePath(target)}`);
    if (!ref.ok) {
      if (isEmptyLike(ref)) return null;
      throw new Error(this._error(`Чтение ветки ${target}`, ref));
    }
    const commitSha = ref.data?.object?.sha;
    if (!commitSha) return null;
    const commit = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/commits/${commitSha}`);
    if (!commit.ok) {
      if (isEmptyLike(commit)) return null;
      throw new Error(this._error('Чтение коммита', commit));
    }
    return { branch: target, commitSha, treeSha: commit.data?.tree?.sha || null };
  }

  async getHead(branch = this.branch) {
    return this.tryHead(branch);
  }

  async checkAccess() {
    const state = {
      ok: false, canRead: false, canWrite: false, isEmpty: false, branchExists: false,
      permissions: null, defaultBranch: null, status: 0, message: '',
    };
    if (!this.token) {
      state.message = 'GitHub-токен не задан: добавьте его в разделе «Ключи».';
      return state;
    }

    const repoRes = await this.request('GET', `/repos/${this.owner}/${this.repo}`);
    state.status = repoRes.status;
    if (repoRes.status === 401) { state.message = 'Токен недействителен или истёк (401).'; return state; }
    if (repoRes.status === 404) { state.message = `Репозиторий ${this.fullName} не найден или недоступен токену (404).`; return state; }
    if (!repoRes.ok) { state.message = this._error('Проверка репозитория', repoRes); return state; }

    state.canRead = true;
    state.permissions = repoRes.data?.permissions || null;
    state.defaultBranch = repoRes.data?.default_branch || this.branch;
    const branchName = this.branch || state.defaultBranch || 'main';

    const head = await this.tryHead(branchName).catch(() => null);
    state.branchExists = Boolean(head);

    const contents = await this.request('GET', `/repos/${this.owner}/${this.repo}/contents/`);
    const emptyByContents = isEmptyLike(contents);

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
    if (isEmptyLike(res)) return null;
    if (!res.ok) throw new Error(this._error(`Чтение ${safe}`, res));
    const data = res.data;
    if (Array.isArray(data) || !data || data.type !== 'file') return null;
    return {
      path: data.path,
      sha: data.sha,
      size: data.size ?? 0,
      content: decodeBase64(data.content || ''),
      url: data.html_url || '',
    };
  }

  async getFileSha(path, ref = this.branch) {
    const file = await this.getFile(path, ref);
    return file?.sha || null;
  }

  async readFile(path, ref = this.branch) {
    const file = await this.getFile(path, ref);
    return file ? file.content : null;
  }

  async exists(path, ref = this.branch) {
    return Boolean(await this.getFileSha(path, ref));
  }

  async getTree(ref = this.branch) {
    const head = await this.tryHead(ref).catch(() => null);
    if (!head?.treeSha) return [];
    const res = await this.request('GET', `/repos/${this.owner}/${this.repo}/git/trees/${head.treeSha}?recursive=1`);
    if (isEmptyLike(res)) return [];
    if (!res.ok) throw new Error(this._error('Чтение дерева файлов', res));
    return (res.data?.tree || [])
      .filter((entry) => entry.type === 'blob')
      .map((entry) => ({ path: entry.path, size: entry.size || 0, sha: entry.sha, mode: entry.mode || '100644' }));
  }

  async listAllPaths(ref = this.branch) {
    const tree = await this.getTree(ref);
    return tree.map((entry) => entry.path);
  }

  async listCodeFiles(ref = this.branch) {
    const paths = await this.listAllPaths(ref);
    return paths.filter((path) => CODE_RE.test(path) && !/(^|\/)(node_modules|\.git|dist|build|android)\//.test(path));
  }

  async getMemoryFiles(ref = this.branch) {
    const rows = [];
    for (const path of MEMORY_PATHS) {
      let file = null;
      try {
        file = await this.getFile(path, ref);
      } catch (error) {
        file = null;
      }
      rows.push({ path, exists: Boolean(file), content: file?.content ?? '', sha: file?.sha || null });
    }
    return rows;
  }

  async _snapshotBefore(files, branch, reason) {
    if (!this.projectId) return [];
    const saved = [];
    for (const file of files) {
      try {
        const current = await this.getFile(file.path, branch);
        if (!current || current.content === file.content) continue;
        saved.push(await addSnapshot(this.projectId, {
          path: file.path,
          content: current.content,
          branch,
          sha: current.sha,
          reason,
          message: 'Снапшот перед коммитом',
        }));
      } catch (error) {
        saved.push(null);
      }
    }
    return saved.filter(Boolean);
  }

  async putContents({ path, content, message, branch = this.branch, sha = null, bootstrap = false } = {}) {
    const safe = normalizePath(path);
    if (!safe) throw new Error('putContents: пустой путь');
    const target = String(branch || this.branch || '').trim();

    const body = { message: String(message || `chore: обновление ${safe}`), content: encodeBase64(content) };
    const knownSha = sha || (await this.getFileSha(safe, target || undefined));
    if (knownSha) body.sha = knownSha;
    if (target) body.branch = target;

    const endpoint = `/repos/${this.owner}/${this.repo}/contents/${encodePath(safe)}`;
    let res = await this.request('PUT', endpoint, { json: body });

    if (!res.ok && bootstrap && [404, 409, 422].includes(res.status)) {
      delete body.branch;
      delete body.sha;
      res = await this.request('PUT', endpoint, { json: body });
    }
    if (!res.ok) throw new Error(this._error(`Запись ${safe}`, res));

    this._emptyCache = false;
    return {
      path: safe,
      commitSha: res.data?.commit?.sha || '',
      commitUrl: res.data?.commit?.html_url || '',
      sha: res.data?.content?.sha || '',
      branch: body.branch || target,
    };
  }

  async _commitViaTrees(files, message, branch) {
    let head = await this.tryHead(branch);
    if (!head) {
      const repo = await this.getRepo().catch(() => null);
      const baseBranch = repo?.default_branch;
      if (baseBranch && baseBranch !== branch) {
        head = await this.tryHead(baseBranch).catch(() => null);
        if (head) branch = baseBranch;
      }
    }

    const tree = [];
    for (const file of files) {
      const blob = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/blobs`, {
        json: { content: encodeBase64(file.content), encoding: 'base64' },
      });
      if (!blob.ok) throw new Error(this._error(`Создание blob для ${file.path}`, blob));
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.data?.sha });
    }

    const treeBody = { tree };
    if (head?.treeSha) treeBody.base_tree = head.treeSha;
    const treeRes = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/trees`, { json: treeBody });
    if (!treeRes.ok) throw new Error(this._error('Создание дерева', treeRes));

    const commitRes = await this.request('POST', `/repos/${this.owner}/${this.repo}/git/commits`, {
      json: { message, tree: treeRes.data?.sha, parents: head ? [head.commitSha] : [] },
    });
    if (!commitRes.ok) throw new Error(this._error('Создание коммита', commitRes));
    const commitSha = commitRes.data?.sha;

    const refRes = head
      ? await this.request('PATCH', `/repos/${this.owner}/${this.repo}/git/refs/heads/${encodePath(branch)}`, {
        json: { sha: commitSha, force: false },
      })
      : await this.request('POST', `/repos/${this.owner}/${this.repo}/git/refs`, {
        json: { ref: `refs/heads/${branch}`, sha: commitSha },
      });
    if (!refRes.ok) throw new Error(this._error(`Обновление ветки ${branch}`, refRes));

    this._emptyCache = false;
    return {
      mode: 'trees',
      branch,
      commitSha,
      commitUrl: commitRes.data?.html_url || '',
      files: files.map((file) => file.path),
    };
  }

  async _sequential(files, message, branch) {
    const done = [];
    for (const file of files) {
      const written = await this.putContents({
        path: file.path,
        content: file.content,
        message: `${message} · ${file.path}`,
        branch,
      });
      done.push(written);
    }
    const last = done[done.length - 1] || {};
    return {
      mode: 'contents',
      branch: last.branch || branch,
      commitSha: last.commitSha || '',
      commitUrl: last.commitUrl || '',
      files: files.map((file) => file.path),
    };
  }

  async commitEntries(files, { message = '', branch = this.branch, saveSnapshots = true, reason = 'pre-commit' } = {}) {
    const map = new Map();
    (Array.isArray(files) ? files : []).forEach((entry) => {
      const path = normalizePath(entry?.path);
      if (!path) return;
      map.set(path, {
        path,
        content: typeof entry.content === 'string' ? entry.content : String(entry.content ?? ''),
      });
    });
    const list = [...map.values()];
    if (!list.length) throw new Error('commitEntries: нет файлов для коммита');

    let targetBranch = String(branch || this.branch || 'main').trim() || 'main';
    const commitMessage = String(message || '').trim() || `chore: обновление ${list.length} файл(ов)`;
    const head = await this.tryHead(targetBranch);
    const snapshots = saveSnapshots && head ? await this._snapshotBefore(list, targetBranch, reason) : [];

    if (!head) {
      const [first, ...rest] = list;
      const created = await this.putContents({
        path: first.path,
        content: first.content,
        message: commitMessage,
        branch: targetBranch,
        bootstrap: true,
      });

      let newHead = await this.tryHead(targetBranch).catch(() => null);
      let notice = '';
      if (!newHead) {
        const repo = await this.getRepo().catch(() => null);
        const fallback = repo?.default_branch;
        if (fallback && fallback !== targetBranch) {
          notice = `Первый коммит создан в ветке «${fallback}» (ветка по умолчанию репозитория).`;
          targetBranch = fallback;
          this.branch = fallback;
          newHead = await this.tryHead(fallback).catch(() => null);
        }
      }

      const result = {
        mode: 'contents',
        branch: created.branch || targetBranch,
        commitSha: created.commitSha,
        commitUrl: created.commitUrl,
        files: [first.path],
        snapshots: 0,
        firstCommit: true,
        notice,
      };
      if (!rest.length) return result;

      if (newHead) {
        try {
          const tail = await this._commitViaTrees(rest, commitMessage, targetBranch);
          return { ...tail, snapshots: 0, firstCommit: true, mode: 'contents+trees', notice };
        } catch (error) {
          /* переходим к последовательной записи */
        }
      }
      const seq = await this._sequential(rest, commitMessage, targetBranch);
      return { ...seq, snapshots: 0, firstCommit: true, mode: 'contents+contents', notice };
    }

    if (list.length === 1) {
      const only = list[0];
      const written = await this.putContents({
        path: only.path,
        content: only.content,
        message: commitMessage,
        branch: targetBranch,
      });
      return {
        mode: 'contents',
        branch: written.branch || targetBranch,
        commitSha: written.commitSha,
        commitUrl: written.commitUrl,
        files: [only.path],
        snapshots: snapshots.length,
      };
    }

    try {
      const atomic = await this._commitViaTrees(list, commitMessage, targetBranch);
      return { ...atomic, snapshots: snapshots.length };
    } catch (error) {
      const seq = await this._sequential(list, commitMessage, targetBranch);
      return { ...seq, snapshots: snapshots.length, fallbackReason: redactSecrets(error?.message || 'trees failed') };
    }
  }

  async commitFiles(files, options = {}) {
    return this.commitEntries(files, options);
  }

  async writeFile(path, content, message, options = {}) {
    return this.commitEntries([{ path, content }], { message, ...options });
  }

  async ensureMemoryFiles(templates = {}, { message = '', branch = this.branch } = {}) {
    const rows = await this.getMemoryFiles(branch);
    const missing = [];
    for (const row of rows) {
      if (row.exists && row.content.trim()) continue;
      const content = templates[row.path];
      if (typeof content === 'string' && content.trim()) missing.push({ path: row.path, content });
    }
    if (!missing.length) return { created: [], files: [], missing: 0 };
    const result = await this.commitEntries(missing, {
      message: message || 'docs: инициализация памяти проекта (ARCHITECTURE, DEVLOG, .ai-rules)',
      branch,
      reason: 'memory-init',
    });
    return { ...result, created: result.files };
  }

  async rollbackSnapshot(snapshotId, { message } = {}) {
    const snapshot = await getSnapshot(snapshotId);
    if (!snapshot) throw new Error('Снапшот не найден');
    const stamp = new Date(snapshot.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    const text = message || `revert: откат ${snapshot.path} к версии от ${stamp}`;
    const result = await this.commitEntries([{ path: snapshot.path, content: snapshot.content }], {
      message: text,
      branch: snapshot.branch || this.branch,
      reason: 'rollback',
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
