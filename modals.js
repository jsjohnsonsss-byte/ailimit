/* =========================================================================
 * modals.js — окна AILimit: память проекта, файлы, бэкап
 * ========================================================================= */

import { exportAll, importAll } from './db.js';
import { GitHubClient } from './github.js';

const $ = (id) => document.getElementById(id);
const KDF_ITERATIONS = 150000;
const enc = new TextEncoder();
const dec = new TextDecoder();
const MEMORY_FILES = [
  { path: 'ARCHITECTURE.md', label: 'Карта проекта', hint: 'структура модулей и связи' },
  { path: 'DEVLOG.md', label: 'Журнал', hint: 'что сделано и что осталось' },
];

let current = null;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
}

function button(className, label, onClick) {
  const element = node('button', className, label);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

function toastDefault(message, kind) {
  const host = $('toast-host');
  if (!host) return;
  const toast = node('div', `toast${kind ? ` toast--${kind}` : ''}`, message);
  host.appendChild(toast);
  setTimeout(() => toast.remove(), 3200);
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveKey(password, salt, iterations = KDF_ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptBackup(payload, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(payload)));
  return {
    app: 'AILimit',
    kind: 'backup',
    version: 1,
    encrypted: true,
    createdAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: bytesToBase64(salt) },
    cipher: { name: 'AES-GCM', iv: bytesToBase64(iv) },
    payload: bytesToBase64(new Uint8Array(cipher)),
  };
}

async function decryptBackup(envelope, password) {
  const iterations = Number(envelope?.kdf?.iterations) || KDF_ITERATIONS;
  const salt = base64ToBytes(envelope?.kdf?.salt || '');
  const iv = base64ToBytes(envelope?.cipher?.iv || '');
  const key = await deriveKey(password, salt, iterations);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, base64ToBytes(envelope?.payload || ''));
  return JSON.parse(dec.decode(plain));
}

async function deliverFile(name, text) {
  const blob = new Blob([text], { type: 'application/json' });
  let shared = false;
  try {
    if (typeof navigator.share === 'function' && typeof window.File === 'function') {
      const file = new window.File([blob], name, { type: 'application/json' });
      if (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: name });
        shared = true;
      }
    }
  } catch (_) {
    shared = false;
  }
  if (shared) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ------------------------------------------------------------ базовое окно */

export function closeModal() {
  current?.close();
}

export function openModal(config = {}) {
  const host = $('modal-host');
  const titleEl = $('modal-title');
  const bodyEl = $('modal-body');
  const actionsEl = $('modal-actions');
  if (!host || !titleEl || !bodyEl || !actionsEl) return null;
  if (current) current.close();

  const backdrop = $('modal-backdrop');
  const closeBtn = $('modal-close');
  let apiRef = null;

  function onKey(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  function close() {
    host.hidden = true;
    bodyEl.replaceChildren();
    actionsEl.replaceChildren();
    actionsEl.hidden = true;
    backdrop?.removeEventListener('click', close);
    closeBtn?.removeEventListener('click', close);
    document.removeEventListener('keydown', onKey);
    if (current === apiRef) current = null;
    if (typeof config.onClose === 'function') config.onClose();
  }

  function setActions(list) {
    const items = Array.isArray(list) ? list : [];
    actionsEl.replaceChildren();
    actionsEl.hidden = items.length === 0;
    items.forEach((action) => {
      const kind = action.kind || 'default';
      const className = kind === 'primary'
        ? 'send-btn'
        : kind === 'danger'
          ? 'send-btn send-btn--stop'
          : kind === 'ghost'
            ? 'ghost-btn'
            : 'ctrl-btn';
      actionsEl.appendChild(button(className, action.label || 'OK', async () => {
        try {
          await action.onClick?.({ close, body: bodyEl, setActions });
        } catch (error) {
          toastDefault(error?.message || 'Ошибка действия', 'error');
          return;
        }
        if (action.close !== false) close();
      }));
    });
  }

  const api = {
    close,
    body: bodyEl,
    actions: actionsEl,
    setTitle: (value) => { titleEl.textContent = String(value || 'AILimit'); },
    setActions,
  };
  apiRef = api;
  current = api;

  host.hidden = false;
  api.setTitle(config.title);
  bodyEl.replaceChildren();
  setActions(config.actions);
  backdrop?.addEventListener('click', close);
  closeBtn?.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  if (typeof config.render === 'function') {
    try {
      config.render(bodyEl, api);
    } catch (error) {
      bodyEl.appendChild(node('p', 'field__hint', error?.message || 'Ошибка отрисовки'));
    }
  }
  return api;
}

export function confirmDialog({
  title = 'Подтвердите действие',
  message = '',
  confirmLabel = 'Подтвердить',
  cancelLabel = 'Отмена',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    let answered = false;
    openModal({
      title,
      render(body) {
        const paragraph = node('p', '', message);
        paragraph.style.whiteSpace = 'pre-wrap';
        body.appendChild(paragraph);
      },
      actions: [
        { id: 'cancel', label: cancelLabel, kind: 'ghost', onClick: () => { answered = true; resolve(false); } },
        { id: 'ok', label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: () => { answered = true; resolve(true); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

export function promptDialog({
  title = 'Введите значение',
  label = 'Значение',
  value = '',
  placeholder = '',
  confirmLabel = 'Сохранить',
  type = 'text',
} = {}) {
  return new Promise((resolve) => {
    let answered = false;
    let field = null;
    openModal({
      title,
      render(body) {
        const wrap = node('div', 'field');
        wrap.appendChild(node('label', '', label));
        const input = node('input');
        input.type = type;
        input.value = String(value ?? '');
        input.placeholder = placeholder || '';
        wrap.appendChild(input);
        body.appendChild(wrap);
        field = input;
        setTimeout(() => { input.focus(); input.select(); }, 80);
      },
      actions: [
        { id: 'cancel', label: 'Отмена', kind: 'ghost', onClick: () => { answered = true; resolve(null); } },
        { id: 'ok', label: confirmLabel, kind: 'primary', onClick: () => { answered = true; resolve(field ? field.value : ''); } },
      ],
      onClose: () => { if (!answered) resolve(null); },
    });
  });
}

/* ------------------------------------------------------------ память проекта */

export async function openMemorySheet(options = {}) {
  const { projectId = '', onSaved = null, client = null, toast = toastDefault } = options;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return null;
  }
  const sheet = openModal({
    title: 'Память проекта',
    render(body) { body.appendChild(node('p', 'panel-path', 'Читаю ARCHITECTURE.md и DEVLOG.md из GitHub…')); },
  });
  if (!sheet) return null;

  let gh = client;
  if (!gh) {
    try {
      gh = await GitHubClient.fromProject(projectId);
    } catch (error) {
      sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Нет доступа к GitHub'));
      return sheet;
    }
  }

  const loaded = {};
  for (const file of MEMORY_FILES) {
    try {
      loaded[file.path] = (await gh.readFile(file.path)) || '';
    } catch (_) {
      loaded[file.path] = '';
    }
  }

  let activePath = MEMORY_FILES[0].path;
  let area = null;
  let sync = () => {};
  const tabRow = node('div', 'mode-switch');

  const actions = () => ([
    { id: 'close', label: 'Закрыть', kind: 'ghost' },
    {
      id: 'save',
      label: 'Сохранить в GitHub',
      kind: 'primary',
      close: false,
      onClick: async () => {
        sync();
        const path = activePath;
        const content = loaded[path] || '';
        if (!content.trim()) {
          toast('Пустой файл не сохраняю', 'error');
          return;
        }
        try {
          const result = await gh.writeFile(path, content, `docs: обновление ${path}`);
          loaded[path] = content;
          toast(`Сохранено · ${String(result.commitSha || '').slice(0, 7)}`, 'ok');
          if (typeof onSaved === 'function') onSaved({ path, content, commitSha: result.commitSha });
        } catch (error) {
          toast(error?.message || 'Не удалось сохранить', 'error');
        }
      },
    },
  ]);

  const draw = () => {
    tabRow.replaceChildren();
    MEMORY_FILES.forEach((file) => {
      const tab = node('button', `mode-btn${file.path === activePath ? ' is-active' : ''}`, file.label);
      tab.type = 'button';
      tab.addEventListener('click', () => { sync(); activePath = file.path; draw(); });
      tabRow.appendChild(tab);
    });

    const entry = MEMORY_FILES.find((file) => file.path === activePath) || MEMORY_FILES[0];
    sheet.body.replaceChildren(tabRow);
    const hint = node('p', 'field__hint', `${entry.path} · ${entry.hint}`);
    hint.style.margin = '8px 0';
    sheet.body.appendChild(hint);

    const wrap = node('div', 'field');
    wrap.appendChild(node('label', '', entry.path));
    area = node('textarea');
    area.rows = 12;
    area.spellcheck = false;
    area.style.minHeight = '200px';
    area.style.fontFamily = 'var(--mono)';
    area.style.fontSize = '12.5px';
    area.value = loaded[activePath] || '';
    wrap.appendChild(area);
    sheet.body.appendChild(wrap);

    sync = () => { if (area) loaded[activePath] = area.value; };
    sheet.setActions(actions());
  };

  draw();
  return sheet;
}

/* ------------------------------------------------------------ выбор файлов */

export async function openFilesPicker(options = {}) {
  const { projectId = '', selected = [], onConfirm = null, client = null, toast = toastDefault } = options;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return null;
  }
  const sheet = openModal({
    title: 'Файлы проекта',
    render(body) { body.appendChild(node('p', 'panel-path', 'Загружаю дерево репозитория…')); },
  });
  if (!sheet) return null;

  let gh = client;
  if (!gh) {
    try {
      gh = await GitHubClient.fromProject(projectId);
    } catch (error) {
      sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Нет доступа к GitHub'));
      return sheet;
    }
  }

  let paths = [];
  try {
    const tree = await gh.getTree();
    paths = tree
      .map((entry) => entry.path)
      .filter((path) => path && !/^(node_modules|\.git|android|dist)\//.test(path));
  } catch (error) {
    sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Не удалось получить дерево'));
    return sheet;
  }

  const chosen = new Set((Array.isArray(selected) ? selected : []).filter((path) => paths.includes(path)));
  const wrap = node('div', 'field');
  wrap.appendChild(node('label', '', 'Поиск по файлам'));
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'например github.js';
  wrap.appendChild(search);
  const counter = node('p', 'field__hint', '');
  wrap.appendChild(counter);
  const list = node('div', 'list');
  sheet.body.replaceChildren(wrap, list);

  const updateCounter = () => { counter.textContent = `Выбрано: ${chosen.size} из ${paths.length}`; };

  const draw = () => {
    const query = String(search.value || '').trim().toLowerCase();
    const matched = paths.filter((path) => !query || path.toLowerCase().includes(query)).slice(0, 400);
    list.replaceChildren();
    if (!matched.length) {
      list.appendChild(node('p', 'panel-path', 'Ничего не найдено'));
      return;
    }
    matched.forEach((path) => {
      const row = node('label', 'list-item');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = chosen.has(path);
      box.style.marginRight = '8px';
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(path);
        else chosen.delete(path);
        updateCounter();
      });
      const main = node('div', 'list-item__main');
      main.appendChild(node('span', '', path));
      row.append(box, main);
      list.appendChild(row);
    });
  };

  search.addEventListener('input', draw);
  draw();
  updateCounter();

  sheet.setActions([
    { id: 'cancel', label: 'Отмена', kind: 'ghost' },
    {
      id: 'apply',
      label: 'Прикрепить',
      kind: 'primary',
      onClick: () => { if (typeof onConfirm === 'function') onConfirm([...chosen]); },
    },
  ]);
  return sheet;
}

/* ------------------------------------------------------------ бэкап */

export function openBackup(options = {}) {
  const { toast = toastDefault, onImported = null } = options;
  const sheet = openModal({
    title: 'Бэкап',
    render(body) {
      const exportField = node('div', 'field');
      exportField.appendChild(node('label', '', 'Экспорт'));
      const password = node('input');
      password.type = 'password';
      password.placeholder = 'Пароль (пусто — без шифрования)';
      password.autocomplete = 'new-password';
      exportField.appendChild(password);
      exportField.appendChild(node('p', 'field__hint', 'PBKDF2 (150 000 итераций) + AES-GCM. Без пароля ключи лежат открыто.'));
      const exportBtn = button('send-btn', 'Скачать JSON', async () => {
        const label = exportBtn.textContent;
        try {
          exportBtn.disabled = true;
          exportBtn.textContent = 'Готовлю…';
          const data = await exportAll();
          const secret = String(password.value || '').trim();
          const envelope = secret
            ? await encryptBackup(data, secret)
            : { app: 'AILimit', kind: 'backup', version: 1, encrypted: false, createdAt: new Date().toISOString(), payload: data };
          const name = `ailimit-backup-${new Date().toISOString().slice(0, 10)}.json`;
          await deliverFile(name, JSON.stringify(envelope, null, 2));
          toast(secret ? 'Зашифрованный бэкап готов' : 'Бэкап без пароля готов', 'ok');
        } catch (error) {
          toast(error?.message || 'Не удалось создать бэкап', 'error');
        } finally {
          exportBtn.disabled = false;
          exportBtn.textContent = label;
        }
      });
      exportBtn.style.width = '100%';
      exportBtn.style.marginTop = '8px';
      exportField.appendChild(exportBtn);
      body.appendChild(exportField);

      const importField = node('div', 'field');
      importField.style.marginTop = '18px';
      importField.appendChild(node('label', '', 'Импорт'));
      const fileInput = node('input');
      fileInput.type = 'file';
      fileInput.accept = 'application/json,.json';
      importField.appendChild(fileInput);
      const importPassword = node('input');
      importPassword.type = 'password';
      importPassword.placeholder = 'Пароль (если файл зашифрован)';
      importPassword.autocomplete = 'current-password';
      importField.appendChild(importPassword);
      const replaceRow = node('label', 'field__hint', '');
      const replace = node('input');
      replace.type = 'checkbox';
      replace.style.marginRight = '6px';
      replaceRow.append(replace, document.createTextNode('Заменить существующие данные'));
      importField.appendChild(replaceRow);

      const importBtn = button('send-btn', 'Импортировать', async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) {
          toast('Выберите JSON-файл', 'error');
          return;
        }
        const label = importBtn.textContent;
        try {
          importBtn.disabled = true;
          importBtn.textContent = 'Импортирую…';
          const envelope = JSON.parse(await file.text());
          let payload = envelope;
          if (envelope && envelope.encrypted) {
            const secret = String(importPassword.value || '').trim();
            if (!secret) throw new Error('Файл зашифрован — нужен пароль');
            payload = await decryptBackup(envelope, secret);
          } else if (envelope && envelope.kind === 'backup' && envelope.payload) {
            payload = envelope.payload;
          }
          if (!payload || typeof payload !== 'object') throw new Error('Некорректный файл бэкапа');
          await importAll(payload, { replace: Boolean(replace.checked) });
          if (typeof onImported === 'function') onImported(payload);
          toast('Импорт завершён', 'ok');
          sheet.close();
        } catch (error) {
          toast(error?.message || 'Импорт не удался', 'error');
        } finally {
          importBtn.disabled = false;
          importBtn.textContent = label;
        }
      });
      importBtn.style.width = '100%';
      importBtn.style.marginTop = '8px';
      importField.appendChild(importBtn);
      body.appendChild(importField);
    },
  });
  return sheet;
}

/* ------------------------------------------------------------ монтаж */

export function mountModals(options = {}) {
  const getProjectId = typeof options.getProjectId === 'function' ? options.getProjectId : () => '';
  const getClient = typeof options.getClient === 'function' ? options.getClient : () => null;
  const toast = typeof options.toast === 'function' ? options.toast : toastDefault;

  $('btn-memory')?.addEventListener('click', () => {
    const projectId = getProjectId();
    if (!projectId) {
      toast('Сначала выберите проект', 'error');
      return;
    }
    openMemorySheet({ projectId, client: getClient(), toast, onSaved: options.onMemorySaved });
  });

  $('btn-backup')?.addEventListener('click', () => openBackup({ toast, onImported: options.onImported }));

  return {
    openModal,
    closeModal,
    confirmDialog,
    promptDialog,
    openMemorySheet,
    openFilesPicker,
    openBackup,
  };
}
