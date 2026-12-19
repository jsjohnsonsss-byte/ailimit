/* =========================================================================
 * modals.js — память проекта (+советник), файлы, новый файл, экономика, бэкап
 * ========================================================================= */

import { exportAll, importAll, saveProject } from './db.js';
import { GitHubClient } from './github.js';
import { sanitizePath } from './parser.js';
import { advisePriorities } from './advisor.js';
import {
  CURRENCIES, budgetOf, formatMoney, loadSettings, priceFor, saveSettings,
  setBudgetLimit, setModelPrice, tariffList,
} from './economy.js';

const $ = (id) => document.getElementById(id);
const KDF_ITERATIONS = 150000;
const enc = new TextEncoder();
const dec = new TextDecoder();

const MEMORY_FILES = [
  { path: 'ARCHITECTURE.md', label: 'Карта', hint: 'структура модулей и связи' },
  { path: 'DEVLOG.md', label: 'Журнал', hint: 'что сделано и что дальше' },
  { path: '.ai-rules.md', label: 'Правила', hint: 'лимиты массы файлов и запреты' },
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
  setTimeout(() => toast.remove(), 3400);
}

function field(labelText, control, hint) {
  const wrap = node('div', 'field');
  wrap.appendChild(node('label', '', labelText));
  wrap.appendChild(control);
  if (hint) wrap.appendChild(node('p', 'field__hint', hint));
  return wrap;
}

function textInput(value = '', placeholder = '', type = 'text') {
  const input = node('input');
  input.type = type;
  input.value = String(value ?? '');
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function textArea(value = '', rows = 12) {
  const area = node('textarea');
  area.rows = rows;
  area.spellcheck = false;
  area.value = String(value ?? '');
  area.style.fontFamily = 'var(--mono)';
  area.style.fontSize = '12.5px';
  area.style.minHeight = '180px';
  return area;
}

/* ------------------------------------------------------------ шаблоны памяти */

function architectureTemplate() {
  return [
    '# ARCHITECTURE', '', '## Карта модулей', '',
    '| Файл | Роль |', '| --- | --- |',
    '| ARCHITECTURE.md | карта проекта и связи модулей |',
    '| DEVLOG.md | журнал решений и задач |',
    '| .ai-rules.md | правила разработки для ассистента |', '',
    '## Связи', '', 'Зависимости записываются стрелками: модуль A → модуль B.', '',
    '## Дисциплина', '',
    '- Новый модуль попадает в таблицу в том же коммите, где появился.',
    '- Изменение структуры фиксируется здесь, а не только в чате.', '',
  ].join('\n');
}

function devlogTemplate() {
  return [
    '# DEVLOG', '', 'Формат строки: дата · что сделано · что дальше.', '',
    `- ${new Date().toISOString().slice(0, 10)} · инициализация журнала · следующий шаг: первый модуль`, '',
  ].join('\n');
}

function rulesTemplate() {
  return [
    '# Правила разработки', '', '## Масса модулей',
    '- Целевой размер файла: 250–450 строк.',
    '- Сложные системы: до 650 строк, если модуль нельзя разделить без потери связности.',
    '- Файл длиннее 650 строк разбивается на модули в том же коммите.', '',
    '## Запреты',
    '- Никаких сокращений и пометок «остальной код без изменений»: файл возвращается целиком.',
    '- Никаких заглушек, TODO вместо реализации, мнимых функций и пустых обработчиков.', '',
    '## Дисциплина изменений',
    '- Каждый коммит сопровождается строкой в DEVLOG.md.',
    '- Изменение структуры проекта отражается в ARCHITECTURE.md.', '',
  ].join('\n');
}

function templateFor(path) {
  if (path === 'ARCHITECTURE.md') return architectureTemplate();
  if (path === 'DEVLOG.md') return devlogTemplate();
  if (path === '.ai-rules.md') return rulesTemplate();
  return '';
}

/* ------------------------------------------------------------ шифрование бэкапа */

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
    app: 'AILimit', kind: 'backup', version: 1, encrypted: true,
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

async function resolveClient(projectId, client) {
  if (client) return client;
  return GitHubClient.fromProject(projectId);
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
      const element = button(className, action.label || 'OK', async () => {
        try {
          await action.onClick?.({ close, body: bodyEl, setActions });
        } catch (error) {
          toastDefault(error?.message || 'Ошибка действия', 'error');
          return;
        }
        if (action.close !== false) close();
      });
      actionsEl.appendChild(element);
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
  title = 'Подтвердите действие', message = '', confirmLabel = 'Подтвердить',
  cancelLabel = 'Отмена', danger = false,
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
  title = 'Введите значение', label = 'Значение', value = '', placeholder = '',
  confirmLabel = 'Сохранить', type = 'text',
} = {}) {
  return new Promise((resolve) => {
    let answered = false;
    let fieldRef = null;
    openModal({
      title,
      render(body) {
        const input = textInput(value, placeholder, type);
        body.appendChild(field(label, input));
        fieldRef = input;
        setTimeout(() => { input.focus(); input.select(); }, 80);
      },
      actions: [
        { id: 'cancel', label: 'Отмена', kind: 'ghost', onClick: () => { answered = true; resolve(null); } },
        { id: 'ok', label: confirmLabel, kind: 'primary', onClick: () => { answered = true; resolve(fieldRef ? fieldRef.value : ''); } },
      ],
      onClose: () => { if (!answered) resolve(null); },
    });
  });
}

/* ------------------------------------------------------------ память проекта */

export async function openMemorySheet(options = {}) {
  const {
    projectId = '', client = null, project = null, key = null,
    toast = toastDefault, onSaved = null, onUsePrompt = null,
  } = options;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return null;
  }

  const sheet = openModal({
    title: 'Память проекта',
    render(body) { body.appendChild(node('p', 'panel-path', 'Читаю ARCHITECTURE.md, DEVLOG.md и .ai-rules.md…')); },
  });
  if (!sheet) return null;

  let gh = null;
  try {
    gh = await resolveClient(projectId, client);
  } catch (error) {
    sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Нет доступа к GitHub'));
    return sheet;
  }

  const rows = [];
  if (typeof gh.getMemoryFiles === 'function') {
    (await gh.getMemoryFiles()).forEach((row) => rows.push({ ...row }));
  } else {
    for (const file of MEMORY_FILES) {
      let content = null;
      try { content = await gh.readFile(file.path); } catch (_) { content = null; }
      rows.push({ path: file.path, exists: typeof content === 'string', content: content || '', sha: null });
    }
  }

  let activePath = rows[0]?.path || MEMORY_FILES[0].path;
  let area = null;
  let sync = () => {};
  let adviceBox = null;
  const tabRow = node('div', 'mode-switch');
  tabRow.style.marginBottom = '8px';
  tabRow.style.flexWrap = 'wrap';

  const currentRow = () => rows.find((row) => row.path === activePath) || rows[0];

  const renderAdvice = (result) => {
    if (!adviceBox) return;
    adviceBox.replaceChildren();
    const head = node('div', 'advice');
    head.appendChild(node('div', 'advice__title', 'Анализ приоритетов'));
    head.appendChild(node('p', 'advice__state', result.state || 'Оценка недоступна.'));
    (result.bottlenecks || []).slice(0, 3).forEach((item) => {
      head.appendChild(node('p', 'field__hint', `Узкое место: ${item}`));
    });
    (result.steps || []).forEach((step, index) => {
      const row = node('div', 'advice-step');
      row.appendChild(node('span', 'advice-step__num', String(index + 1)));
      const main = node('div', 'list-item__main');
      main.appendChild(node('span', '', step.title));
      main.appendChild(node('span', 'list-item__sub', step.prompt.slice(0, 90)));
      row.appendChild(main);
      row.appendChild(button('ctrl-btn', 'В чат', () => {
        if (typeof onUsePrompt === 'function') onUsePrompt(step.prompt);
        toast('ТЗ вставлено в поле ввода', 'ok');
      }));
      head.appendChild(row);
    });
    if (result.error) head.appendChild(node('p', 'field__hint', `Советник: ${result.error}`));
    adviceBox.appendChild(head);
  };

  const draw = () => {
    tabRow.replaceChildren();
    MEMORY_FILES.forEach((file) => {
      const row = rows.find((item) => item.path === file.path);
      const label = `${file.label}${row && row.exists ? '' : ' +'}`;
      const tab = button(`mode-btn${file.path === activePath ? ' is-active' : ''}`, label, () => {
        sync();
        activePath = file.path;
        draw();
      });
      tab.title = row && row.exists ? file.path : `${file.path} — будет создан`;
      tabRow.appendChild(tab);
    });

    sheet.body.replaceChildren(tabRow);
    adviceBox = node('div');
    sheet.body.appendChild(adviceBox);

    const row = currentRow();
    const meta = MEMORY_FILES.find((file) => file.path === activePath) || MEMORY_FILES[0];
    const hint = node('p', 'field__hint', row?.exists
      ? `${meta.path} · ${meta.hint}`
      : `${meta.path} ещё не создан — сохранение создаст его в GitHub`);
    hint.style.margin = '0 0 8px';
    if (row && !row.exists) hint.style.color = 'var(--warn)';
    sheet.body.appendChild(hint);

    area = textArea(row?.content || templateFor(activePath), 14);
    sheet.body.appendChild(field(meta.path, area));
    sync = () => {
      if (!area) return;
      const target = currentRow();
      if (target) target.content = area.value;
    };
    sheet.setActions(actions());
  };

  const actions = () => ([
    { id: 'close', label: 'Закрыть', kind: 'ghost' },
    {
      id: 'advice',
      label: 'Анализ приоритетов',
      kind: 'default',
      close: false,
      onClick: async () => {
        sync();
        if (!project || !key) {
          toast('Советник недоступен: нет проекта или AI-ключа', 'error');
          return;
        }
        if (adviceBox) adviceBox.replaceChildren(node('p', 'field__hint', 'Анализирую проект…'));
        const result = await advisePriorities({
          project,
          key,
          architecture: rows.find((item) => item.path === 'ARCHITECTURE.md')?.content || '',
          devlog: rows.find((item) => item.path === 'DEVLOG.md')?.content || '',
        });
        renderAdvice(result);
      },
    },
    {
      id: 'save',
      label: 'Сохранить в GitHub',
      kind: 'primary',
      close: false,
      onClick: async () => {
        sync();
        const target = currentRow();
        if (!target) return;
        const path = target.path;
        const content = String(target.content || '');
        if (!content.trim()) {
          toast('Пустой файл не сохраняю', 'error');
          return;
        }
        const result = await gh.writeFile(path, content, `docs: обновление ${path}`);
        target.content = content;
        target.exists = true;
        const sha = String(result.commitSha || '').slice(0, 7);
        toast(sha ? `Сохранено · ${sha}` : 'Сохранено в GitHub', 'ok');
        draw();
        if (typeof onSaved === 'function') onSaved({ path, content, commitSha: result.commitSha });
      },
    },
  ]);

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

  let gh = null;
  try {
    gh = await resolveClient(projectId, client);
  } catch (error) {
    sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Нет доступа к GitHub'));
    return sheet;
  }

  let paths = [];
  try {
    paths = await gh.listAllPaths();
  } catch (error) {
    sheet.body.replaceChildren(node('p', 'field__hint', error?.message || 'Не удалось получить дерево'));
    return sheet;
  }

  if (!paths.length) {
    sheet.body.replaceChildren(node('p', 'field__hint', 'Репозиторий пуст — создайте файлы памяти или новый файл.'));
    sheet.setActions([{ id: 'cancel', label: 'Закрыть', kind: 'ghost' }]);
    return sheet;
  }

  const chosen = new Set((Array.isArray(selected) ? selected : []).filter((path) => paths.includes(path)));
  const search = textInput('', 'например github.js', 'search');
  const counter = node('p', 'field__hint', '');
  const list = node('div', 'list');
  sheet.body.replaceChildren(field('Поиск по файлам', search), counter, list);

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

/* ------------------------------------------------------------ новый файл */

export async function openFileCreate(options = {}) {
  const { projectId = '', client = null, toast = toastDefault, onCreated = null } = options;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return null;
  }

  const sheet = openModal({
    title: 'Новый файл',
    render(body) {
      const pathInput = textInput('', 'README.md или src/index.js');
      const area = textArea('# Новый файл\n\nПолный текст без сокращений.', 12);
      body.append(
        field('Путь в репозитории', pathInput, 'Полный путь от корня репозитория, без ведущего слэша.'),
        field('Содержимое', area),
      );
      body._path = pathInput;
      body._content = area;
      setTimeout(() => pathInput.focus(), 80);
    },
    actions: [
      { id: 'cancel', label: 'Отмена', kind: 'ghost' },
      {
        id: 'create',
        label: 'Создать и запушить в GitHub',
        kind: 'primary',
        close: false,
        onClick: async ({ body }) => {
          const path = sanitizePath(String(body._path?.value || '').trim());
          const content = String(body._content?.value ?? '');
          if (!path) throw new Error('Укажите корректный путь файла');
          if (!content.trim()) throw new Error('Содержимое пустое — нечего пушить');
          const gh = await resolveClient(projectId, client);
          const result = await gh.commitEntries([{ path, content }], {
            message: `feat: добавление ${path}`,
            reason: 'manual-create',
          });
          const sha = String(result.commitSha || '').slice(0, 7);
          toast(sha ? `Файл ${path} запушен · ${sha}` : `Файл ${path} запушен`, 'ok');
          if (typeof onCreated === 'function') onCreated({ path, content, commit: result });
          sheet.close();
        },
      },
    ],
  });
  return sheet;
}

/* ------------------------------------------------------------ экономика */

export function openEconomySettings(options = {}) {
  const { project = null, toast = toastDefault, onSaved = null } = options;
  const settings = loadSettings();
  const models = { ...(project?.meta?.models || {}) };
  const budget = budgetOf(project);
  const form = {
    currency: settings.currency,
    rubMode: Boolean(settings.rubMode),
    usd: settings.rates.usd,
    eur: settings.rates.eur,
    limit: budget.limitRub,
    models: {},
    prices: {},
  };
  tariffList().forEach((cfg) => {
    form.models[cfg.id] = models[cfg.id] || cfg.models[0];
    form.prices[cfg.id] = priceFor(form.models[cfg.id], settings);
  });

  return openModal({
    title: 'Экономика и тарифы',
    render(body) {
      const currencySelect = node('select');
      Object.values(CURRENCIES).forEach((currency) => {
        const option = node('option', '', `${currency.code} ${currency.symbol}`);
        option.value = currency.id;
        currencySelect.appendChild(option);
      });
      currencySelect.value = form.currency;
      currencySelect.addEventListener('change', () => { form.currency = currencySelect.value; });

      const rubToggle = node('input');
      rubToggle.type = 'checkbox';
      rubToggle.checked = form.rubMode;
      rubToggle.addEventListener('change', () => { form.rubMode = rubToggle.checked; });
      const rubRow = node('label', 'field__hint', '');
      rubRow.append(rubToggle, document.createTextNode(' Цены шлюза в рублях (AITUNNEL, Polza AI)'));

      const usdInput = textInput(form.usd, '92', 'number');
      usdInput.addEventListener('input', () => { form.usd = Number(usdInput.value) || 0; });
      const eurInput = textInput(form.eur, '100', 'number');
      eurInput.addEventListener('input', () => { form.eur = Number(eurInput.value) || 0; });
      const limitInput = textInput(form.limit, '1000', 'number');
      limitInput.addEventListener('input', () => { form.limit = Number(limitInput.value) || 0; });

      body.append(
        field('Валюта отображения', currencySelect),
        field('Режим', rubRow, 'Выключите, чтобы пересчитывать рубли по курсу.'),
        field('Курс USD → ₽', usdInput),
        field('Курс EUR → ₽', eurInput),
        field('Предупреждающий лимит проекта, ₽', limitInput, `Сейчас потрачено: ${formatMoney(budget.spentRub, settings)}`),
      );

      const grid = node('div', 'price-grid');
      tariffList().forEach((cfg) => {
        const card = node('div', 'price-card');
        card.appendChild(node('div', 'price-card__title', `${cfg.icon} ${cfg.label}`));
        const modelInput = textInput(form.models[cfg.id], cfg.models[0]);
        modelInput.addEventListener('input', () => {
          form.models[cfg.id] = modelInput.value.trim();
          form.prices[cfg.id] = priceFor(form.models[cfg.id], loadSettings());
          priceIn.value = form.prices[cfg.id].input;
          priceOut.value = form.prices[cfg.id].output;
        });
        const priceIn = textInput(form.prices[cfg.id].input, 'вход', 'number');
        priceIn.addEventListener('input', () => {
          form.prices[cfg.id] = { input: Number(priceIn.value) || 0, output: Number(priceOut.value) || 0 };
        });
        const priceOut = textInput(form.prices[cfg.id].output, 'выход', 'number');
        priceOut.addEventListener('input', () => {
          form.prices[cfg.id] = { input: Number(priceIn.value) || 0, output: Number(priceOut.value) || 0 };
        });
        card.append(
          field('ID модели', modelInput),
          field('₽ / 1M вход', priceIn),
          field('₽ / 1M выход', priceOut),
        );
        grid.appendChild(card);
      });
      body.appendChild(grid);
    },
    actions: [
      { id: 'cancel', label: 'Закрыть', kind: 'ghost' },
      {
        id: 'save',
        label: 'Сохранить',
        kind: 'primary',
        onClick: async () => {
          saveSettings({
            currency: form.currency,
            rubMode: form.rubMode,
            rates: { usd: Number(form.usd) || 0, eur: Number(form.eur) || 0 },
          });
          tariffList().forEach((cfg) => {
            const price = form.prices[cfg.id];
            setModelPrice(form.models[cfg.id], price);
          });
          if (project?.id) {
            await setBudgetLimit(project.id, form.limit);
            await saveProject({
              id: project.id,
              meta: { ...(project.meta || {}), models: { ...form.models } },
            });
          }
          toast('Настройки экономики сохранены', 'ok');
          if (typeof onSaved === 'function') onSaved();
        },
      },
    ],
  });
}

/* ------------------------------------------------------------ бэкап */

export function openBackup(options = {}) {
  const { toast = toastDefault, onImported = null } = options;
  return openModal({
    title: 'Бэкап',
    render(body) {
      const password = textInput('', 'Пароль (пусто — без шифрования)', 'password');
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

      const fileInput = node('input');
      fileInput.type = 'file';
      fileInput.accept = 'application/json,.json';
      const importPassword = textInput('', 'Пароль (если файл зашифрован)', 'password');
      const replace = node('input');
      replace.type = 'checkbox';
      const replaceRow = node('label', 'field__hint', '');
      replaceRow.append(replace, document.createTextNode(' Заменить существующие данные'));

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
        } catch (error) {
          toast(error?.message || 'Импорт не удался', 'error');
        } finally {
          importBtn.disabled = false;
          importBtn.textContent = label;
        }
      });
      importBtn.style.width = '100%';

      body.append(
        field('Экспорт', password, 'PBKDF2 (150 000 итераций) + AES-GCM. Без пароля ключи лежат открыто.'),
        exportBtn,
        field('Импорт', fileInput),
        field('Пароль импорта', importPassword),
        replaceRow,
        importBtn,
      );
    },
  });
}

/* ------------------------------------------------------------ монтаж */

export function mountModals(options = {}) {
  const getProjectId = typeof options.getProjectId === 'function' ? options.getProjectId : () => '';
  const getClient = typeof options.getClient === 'function' ? options.getClient : () => null;
  const getContext = typeof options.getContext === 'function' ? options.getContext : () => ({ project: null, key: null });
  const toast = typeof options.toast === 'function' ? options.toast : toastDefault;

  const memoryOptions = () => {
    const context = getContext() || {};
    return {
      projectId: getProjectId(),
      client: getClient(),
      project: context.project || null,
      key: context.key || null,
      toast,
      onSaved: (event) => { if (typeof options.onMemorySaved === 'function') options.onMemorySaved(event); },
      onUsePrompt: (text) => { if (typeof options.onUsePrompt === 'function') options.onUsePrompt(text); },
    };
  };

  $('btn-memory')?.addEventListener('click', () => {
    const projectId = getProjectId();
    if (!projectId) {
      toast('Сначала выберите проект', 'error');
      return;
    }
    openMemorySheet(memoryOptions());
  });

  $('btn-backup')?.addEventListener('click', () => openBackup({ toast, onImported: options.onImported }));

  const createFile = () => {
    const projectId = getProjectId();
    if (!projectId) {
      toast('Сначала выберите проект', 'error');
      return;
    }
    openFileCreate({
      projectId,
      client: getClient(),
      toast,
      onCreated: (event) => { if (typeof options.onFileCreated === 'function') options.onFileCreated(event); },
    });
  };

  $('btn-files-new')?.addEventListener('click', createFile);

  const filesActions = document.querySelector('#panel-files .panel-actions');
  if (filesActions && !$('btn-create-file')) {
    const extra = button('ghost-btn', '+ Новый файл', createFile);
    extra.id = 'btn-create-file';
    filesActions.insertBefore(extra, filesActions.firstChild);
  }

  $('btn-economy')?.addEventListener('click', () => {
    const context = getContext() || {};
    openEconomySettings({
      project: context.project || null,
      toast,
      onSaved: () => { if (typeof options.onEconomySaved === 'function') options.onEconomySaved(); },
    });
  });

  return {
    openModal,
    closeModal,
    confirmDialog,
    promptDialog,
    openMemorySheet,
    openFilesPicker,
    openFileCreate,
    openEconomySettings,
    openBackup,
  };
}
