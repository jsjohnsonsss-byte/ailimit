/* =========================================================================
 * db.js — локальное хранилище AILimit (IndexedDB, без внешних зависимостей)
 * Сущности: keys / projects / sessions / messages / snapshots
 *  • keys.meta.options  — тонкие параметры API (max_tokens, temperature, …)
 *  • keys.meta.models   — модели 4 тарифов на уровне шлюза
 *  • projects.meta.tariffs / meta.models — переопределения под проект
 * ========================================================================= */

export const DB_NAME = 'ailimit';
export const DB_VERSION = 1;

export const STORE = Object.freeze({
  KEYS: 'keys',
  PROJECTS: 'projects',
  SESSIONS: 'sessions',
  MESSAGES: 'messages',
  SNAPSHOTS: 'snapshots',
});

export const PRESETS = Object.freeze(['prototype', 'standard', 'strict']);
export const MAX_SNAPSHOTS = 50;

const now = () => Date.now();

export function uid(prefix = 'id') {
  const rnd = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${now().toString(36)}_${rnd}`;
}

function normalizePreset(preset) {
  return PRESETS.includes(preset) ? preset : 'standard';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const byNewest = (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
const byOldest = (a, b) => (a.createdAt || 0) - (b.createdAt || 0);

/* ------------------------------------------------------------------ schema */

function createSchema(db) {
  if (!db.objectStoreNames.contains(STORE.KEYS)) {
    const keys = db.createObjectStore(STORE.KEYS, { keyPath: 'id' });
    keys.createIndex('type', 'type', { unique: false });
    keys.createIndex('provider', 'provider', { unique: false });
  }

  if (!db.objectStoreNames.contains(STORE.PROJECTS)) {
    const projects = db.createObjectStore(STORE.PROJECTS, { keyPath: 'id' });
    projects.createIndex('updatedAt', 'updatedAt', { unique: false });
    projects.createIndex('ownerRepo', 'ownerRepo', { unique: false });
  }

  if (!db.objectStoreNames.contains(STORE.SESSIONS)) {
    const sessions = db.createObjectStore(STORE.SESSIONS, { keyPath: 'id' });
    sessions.createIndex('projectId', 'projectId', { unique: false });
    sessions.createIndex('projectId_updatedAt', ['projectId', 'updatedAt'], { unique: false });
  }

  if (!db.objectStoreNames.contains(STORE.MESSAGES)) {
    const messages = db.createObjectStore(STORE.MESSAGES, { keyPath: 'id' });
    messages.createIndex('sessionId', 'sessionId', { unique: false });
    messages.createIndex('sessionId_createdAt', ['sessionId', 'createdAt'], { unique: false });
  }

  if (!db.objectStoreNames.contains(STORE.SNAPSHOTS)) {
    const snapshots = db.createObjectStore(STORE.SNAPSHOTS, { keyPath: 'id' });
    snapshots.createIndex('projectId', 'projectId', { unique: false });
    snapshots.createIndex('projectId_createdAt', ['projectId', 'createdAt'], { unique: false });
  }
}

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = (event) => createSchema(event.target.result);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) { /* noop */ }
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error('Не удалось открыть IndexedDB'));
    request.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой'));
  });

  return dbPromise;
}

/* ------------------------------------------------------------------ helpers */

function toPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readOne(storeName, key) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return toPromise(tx.objectStore(storeName).get(key));
}

async function readAll(storeName) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return toPromise(tx.objectStore(storeName).getAll());
}

async function readIndex(storeName, indexName, query) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return toPromise(tx.objectStore(storeName).index(indexName).getAll(query));
}

async function writeTx(storeNames, fn) {
  const db = await openDB();
  const names = Array.isArray(storeNames) ? storeNames : [storeNames];

  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    let value;
    let failed = false;

    const fail = (error) => {
      if (failed) return;
      failed = true;
      reject(error);
    };

    tx.oncomplete = () => { if (!failed) resolve(value); };
    tx.onerror = () => fail(tx.error || new Error('Ошибка транзакции IndexedDB'));
    tx.onabort = () => fail(tx.error || new Error('Транзакция прервана'));

    try {
      const out = fn(tx);
      if (out && typeof out.then === 'function') {
        out.then((result) => { value = result; }).catch((error) => {
          fail(error);
          try { tx.abort(); } catch (_) { /* noop */ }
        });
      } else {
        value = out;
      }
    } catch (error) {
      fail(error);
      try { tx.abort(); } catch (_) { /* noop */ }
    }
  });
}

const put = (storeName, record) => writeTx(storeName, (tx) => {
  tx.objectStore(storeName).put(record);
  return record;
});

/* ------------------------------------------------------------------ keys */

export async function listKeys(type = null) {
  const rows = await readAll(STORE.KEYS);
  const filtered = type ? rows.filter((item) => item.type === type) : rows;
  return filtered.sort(byNewest);
}

export function getKey(id) {
  return id ? readOne(STORE.KEYS, id) : Promise.resolve(undefined);
}

export async function saveKey(input = {}) {
  const value = String(input.value ?? '').trim();
  if (!value) throw new Error('Ключ не может быть пустым');

  const existing = input.id ? await getKey(input.id) : undefined;
  const record = {
    id: existing?.id || input.id || uid('key'),
    type: input.type || existing?.type || 'ai',
    provider: String(input.provider ?? existing?.provider ?? '').trim(),
    label: String(input.label ?? existing?.label ?? '').trim(),
    baseUrl: String(input.baseUrl ?? existing?.baseUrl ?? '').trim(),
    model: String(input.model ?? existing?.model ?? '').trim(),
    note: String(input.note ?? existing?.note ?? ''),
    value,
    enabled: input.enabled ?? existing?.enabled ?? true,
    meta: input.meta !== undefined ? asObject(input.meta) : asObject(existing?.meta),
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };

  return put(STORE.KEYS, record);
}

export async function patchKeyMeta(id, patch = {}) {
  const existing = await getKey(id);
  if (!existing) throw new Error('Ключ не найден');
  const meta = { ...asObject(existing.meta), ...asObject(patch) };
  return put(STORE.KEYS, { ...existing, meta, updatedAt: now() });
}

export async function deleteKey(id) {
  const projects = await readAll(STORE.PROJECTS);
  const affected = projects.filter((p) => p.keyId === id || p.ghKeyId === id);

  return writeTx([STORE.KEYS, STORE.PROJECTS], (tx) => {
    tx.objectStore(STORE.KEYS).delete(id);
    const projectsStore = tx.objectStore(STORE.PROJECTS);
    affected.forEach((project) => {
      const next = { ...project, updatedAt: now() };
      if (next.keyId === id) next.keyId = null;
      if (next.ghKeyId === id) next.ghKeyId = null;
      projectsStore.put(next);
    });
    return true;
  });
}

/* ------------------------------------------------------------------ projects */

export async function listProjects() {
  const rows = await readAll(STORE.PROJECTS);
  return rows.sort(byNewest);
}

export function getProject(id) {
  return id ? readOne(STORE.PROJECTS, id) : Promise.resolve(undefined);
}

export async function saveProject(input = {}) {
  const existing = input.id ? await getProject(input.id) : undefined;
  const owner = String(input.owner ?? existing?.owner ?? '').trim();
  const repo = String(input.repo ?? existing?.repo ?? '').trim();

  const record = {
    id: existing?.id || input.id || uid('prj'),
    name: String(input.name ?? existing?.name ?? (owner && repo ? `${owner}/${repo}` : 'Новый проект')).trim(),
    owner,
    repo,
    branch: String(input.branch ?? existing?.branch ?? 'main').trim() || 'main',
    keyId: input.keyId !== undefined ? input.keyId : (existing?.keyId ?? null),
    ghKeyId: input.ghKeyId !== undefined ? input.ghKeyId : (existing?.ghKeyId ?? null),
    preset: normalizePreset(input.preset ?? existing?.preset),
    pagesUrl: String(input.pagesUrl ?? existing?.pagesUrl ?? '').trim(),
    meta: input.meta !== undefined ? asObject(input.meta) : asObject(existing?.meta),
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  };
  record.ownerRepo = `${owner}/${repo}`.toLowerCase();

  return put(STORE.PROJECTS, record);
}

export async function patchProjectMeta(id, patch = {}) {
  const existing = await getProject(id);
  if (!existing) throw new Error('Проект не найден');
  const meta = { ...asObject(existing.meta), ...asObject(patch) };
  return put(STORE.PROJECTS, { ...existing, meta, updatedAt: now() });
}

export async function deleteProject(id) {
  const sessions = await listSessions(id);
  const messages = [];
  for (const session of sessions) {
    const rows = await listMessages(session.id);
    rows.forEach((row) => messages.push(row.id));
  }
  const snapshots = await listSnapshots(id);

  return writeTx([STORE.PROJECTS, STORE.SESSIONS, STORE.MESSAGES, STORE.SNAPSHOTS], (tx) => {
    tx.objectStore(STORE.PROJECTS).delete(id);
    const sessionsStore = tx.objectStore(STORE.SESSIONS);
    sessions.forEach((row) => sessionsStore.delete(row.id));
    const messagesStore = tx.objectStore(STORE.MESSAGES);
    messages.forEach((mid) => messagesStore.delete(mid));
    const snapshotsStore = tx.objectStore(STORE.SNAPSHOTS);
    snapshots.forEach((row) => snapshotsStore.delete(row.id));
    return true;
  });
}

/* ------------------------------------------------------------------ sessions */

export async function createSession(projectId, payload = {}) {
  if (!projectId) throw new Error('createSession: не указан projectId');

  const record = {
    id: uid('ses'),
    projectId,
    title: String(payload.title || 'Новый чат').trim() || 'Новый чат',
    mode: ['economy', 'expert', 'pro', 'master'].includes(payload.mode) ? payload.mode : 'expert',
    model: String(payload.model || ''),
    messageCount: 0,
    pinned: Boolean(payload.pinned),
    meta: asObject(payload.meta),
    createdAt: now(),
    updatedAt: now(),
  };

  await put(STORE.SESSIONS, record);
  await bumpProject(projectId);
  return record;
}

export async function listSessions(projectId) {
  const rows = projectId
    ? await readIndex(STORE.SESSIONS, 'projectId', projectId)
    : await readAll(STORE.SESSIONS);
  return rows.sort(byNewest);
}

export function getSession(id) {
  return id ? readOne(STORE.SESSIONS, id) : Promise.resolve(undefined);
}

export async function updateSession(id, patch = {}) {
  const existing = await getSession(id);
  if (!existing) throw new Error('Сессия не найдена');

  const next = {
    ...existing,
    ...patch,
    id: existing.id,
    projectId: existing.projectId,
    createdAt: existing.createdAt,
    updatedAt: now(),
  };
  if (patch.meta !== undefined) next.meta = asObject(patch.meta);

  return put(STORE.SESSIONS, next);
}

export async function deleteSession(id) {
  const session = await getSession(id);
  const rows = await listMessages(id);

  return writeTx([STORE.SESSIONS, STORE.MESSAGES], (tx) => {
    tx.objectStore(STORE.SESSIONS).delete(id);
    const messagesStore = tx.objectStore(STORE.MESSAGES);
    rows.forEach((row) => messagesStore.delete(row.id));
    return true;
  }).then((result) => {
    if (session?.projectId) bumpProject(session.projectId);
    return result;
  });
}

async function bumpProject(projectId) {
  const project = await getProject(projectId);
  if (!project) return;
  await put(STORE.PROJECTS, { ...project, updatedAt: now() });
}

/* ------------------------------------------------------------------ messages */

const ROLES = ['user', 'assistant', 'system', 'tool'];

export async function addMessage(sessionId, input = {}) {
  if (!sessionId) throw new Error('addMessage: не указан sessionId');

  const record = {
    id: uid('msg'),
    sessionId,
    role: ROLES.includes(input.role) ? input.role : 'user',
    content: String(input.content ?? ''),
    reasoning: input.reasoning ? String(input.reasoning) : '',
    model: String(input.model || ''),
    tokens: Number(input.tokens) || 0,
    error: Boolean(input.error),
    meta: input.meta ?? null,
    createdAt: now(),
  };

  await put(STORE.MESSAGES, record);

  const session = await getSession(sessionId);
  if (session) {
    await put(STORE.SESSIONS, {
      ...session,
      messageCount: (session.messageCount || 0) + 1,
      updatedAt: now(),
    });
  }
  return record;
}

export async function listMessages(sessionId) {
  if (!sessionId) return [];
  const rows = await readIndex(STORE.MESSAGES, 'sessionId', sessionId);
  return rows.sort(byOldest);
}

export function getMessage(id) {
  return id ? readOne(STORE.MESSAGES, id) : Promise.resolve(undefined);
}

export async function updateMessage(id, patch = {}) {
  const existing = await getMessage(id);
  if (!existing) throw new Error('Сообщение не найдено');

  const next = {
    ...existing,
    ...patch,
    id: existing.id,
    sessionId: existing.sessionId,
    createdAt: existing.createdAt,
  };
  return put(STORE.MESSAGES, next);
}

export async function deleteMessage(id) {
  const message = await getMessage(id);
  if (!message) return false;

  await writeTx(STORE.MESSAGES, (tx) => {
    tx.objectStore(STORE.MESSAGES).delete(id);
    return true;
  });

  const session = await getSession(message.sessionId);
  if (session) {
    await put(STORE.SESSIONS, {
      ...session,
      messageCount: Math.max(0, (session.messageCount || 1) - 1),
      updatedAt: now(),
    });
  }
  return true;
}

export async function clearMessages(sessionId) {
  const rows = await listMessages(sessionId);
  const session = await getSession(sessionId);

  return writeTx([STORE.MESSAGES, STORE.SESSIONS], (tx) => {
    const messagesStore = tx.objectStore(STORE.MESSAGES);
    rows.forEach((row) => messagesStore.delete(row.id));
    if (session) {
      tx.objectStore(STORE.SESSIONS).put({ ...session, messageCount: 0, updatedAt: now() });
    }
    return rows.length;
  });
}

/* ------------------------------------------------------------------ snapshots */

export async function addSnapshot(projectId, input = {}) {
  if (!projectId) throw new Error('addSnapshot: не указан projectId');
  if (!input.path) throw new Error('addSnapshot: не указан path');

  const content = typeof input.content === 'string' ? input.content : String(input.content ?? '');
  const record = {
    id: uid('snp'),
    projectId,
    path: String(input.path).replace(/^\/+/, ''),
    branch: String(input.branch || ''),
    content,
    size: content.length,
    sha: input.sha || null,
    commitSha: input.commitSha || null,
    reason: input.reason || 'pre-commit',
    message: String(input.message || ''),
    createdAt: now(),
  };

  await put(STORE.SNAPSHOTS, record);
  await pruneSnapshots(projectId);
  return record;
}

export async function listSnapshots(projectId, path = null) {
  const rows = projectId
    ? await readIndex(STORE.SNAPSHOTS, 'projectId', projectId)
    : await readAll(STORE.SNAPSHOTS);
  const filtered = path ? rows.filter((row) => row.path === String(path).replace(/^\/+/, '')) : rows;
  return filtered.sort(byNewest);
}

export async function getSnapshot(id) {
  return id ? readOne(STORE.SNAPSHOTS, id) : Promise.resolve(undefined);
}

export async function getLatestSnapshot(projectId, path) {
  const rows = await listSnapshots(projectId, path);
  return rows[0] || null;
}

export async function pruneSnapshots(projectId, max = MAX_SNAPSHOTS) {
  const rows = await listSnapshots(projectId);
  const extra = rows.slice(max);
  if (!extra.length) return 0;

  await writeTx(STORE.SNAPSHOTS, (tx) => {
    const store = tx.objectStore(STORE.SNAPSHOTS);
    extra.forEach((row) => store.delete(row.id));
    return extra.length;
  });
  return extra.length;
}

export async function deleteSnapshot(id) {
  return writeTx(STORE.SNAPSHOTS, (tx) => {
    tx.objectStore(STORE.SNAPSHOTS).delete(id);
    return true;
  });
}

export async function clearSnapshots(projectId) {
  const rows = await listSnapshots(projectId);
  return writeTx(STORE.SNAPSHOTS, (tx) => {
    const store = tx.objectStore(STORE.SNAPSHOTS);
    rows.forEach((row) => store.delete(row.id));
    return rows.length;
  });
}

/* ------------------------------------------------------------------ backup */

export async function exportAll() {
  const [keys, projects, sessions, messages, snapshots] = await Promise.all([
    readAll(STORE.KEYS),
    readAll(STORE.PROJECTS),
    readAll(STORE.SESSIONS),
    readAll(STORE.MESSAGES),
    readAll(STORE.SNAPSHOTS),
  ]);

  return {
    app: 'AILimit',
    schema: DB_VERSION,
    exportedAt: new Date().toISOString(),
    counts: {
      keys: keys.length,
      projects: projects.length,
      sessions: sessions.length,
      messages: messages.length,
      snapshots: snapshots.length,
    },
    keys,
    projects,
    sessions,
    messages,
    snapshots,
  };
}

export async function importAll(payload, { replace = false } = {}) {
  if (!payload || typeof payload !== 'object') throw new Error('Некорректный файл бэкапа');

  const names = Object.values(STORE);
  return writeTx(names, (tx) => {
    names.forEach((name) => {
      const store = tx.objectStore(name);
      if (replace) store.clear();
      const rows = Array.isArray(payload[name]) ? payload[name] : [];
      rows.forEach((row) => {
        if (row && row.id) store.put(row);
      });
    });
    return true;
  });
}

export async function clearAll() {
  const names = Object.values(STORE);
  return writeTx(names, (tx) => {
    names.forEach((name) => tx.objectStore(name).clear());
    return true;
  });
}
