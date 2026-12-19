/* =========================================================================
 * onboarding.js — Умный Куратор запуска AILimit
 *  5 шагов: AI-шлюз → GitHub → память проекта → интервью → MVP + коммит
 * ========================================================================= */

import { PRESET_LIST, chatCompletion, ping, resolveConnection } from './ai.js';
import { commitMessage, parseAiResponse } from './parser.js';
import { GitHubClient } from './github.js';
import { redactSecrets } from './net.js';
import { getKey, listKeys, saveKey, saveProject } from './db.js';

const ECON_DEFAULT = 'deepseek-v4.1-flash-1214';
const MASTER_DEFAULT = 'claude-sonnet-5.5';
const MODEL_KEY = 'ailimit:models:';
const DRAFT_KEY = 'ailimit:curator-draft';
const TOTAL_STEPS = 5;

const MVP_SYSTEM = [
  'Ты — архитектор MVP. По ответам пользователя собери минимальный, но рабочий каркас проекта.',
  'Верни строго теги верхнего уровня: <summary>…</summary>, <architecture>…</architecture>, <file path="...">…</file>.',
  'Не больше 4 файлов, каждый — полный работающий код без заглушек, TODO и сокращений.',
  'Каркас должен запускаться без сборки: HTML, ES-модули, CSS.',
].join('\n');

const AI_RULES = [
  '# Правила разработки',
  '',
  '## Масса модулей',
  '- Целевой размер файла: 250–450 строк.',
  '- Сложные системы: до 650 строк, если модуль нельзя разделить без потери связности.',
  '- Файл длиннее 650 строк разбивается на модули в том же коммите.',
  '',
  '## Запреты',
  '- Никаких сокращений и пометок «остальной код без изменений»: файл возвращается целиком.',
  '- Никаких заглушек, TODO вместо реализации, мнимых функций и пустых обработчиков.',
  '- Нельзя удалять публичные экспорты без замены и записи в DEVLOG.md.',
  '',
  '## Дисциплина изменений',
  '- Каждый коммит сопровождается строкой в DEVLOG.md.',
  '- Изменение структуры проекта отражается в ARCHITECTURE.md.',
  '',
].join('\n');

const QUESTIONS = [
  { id: 'type', q: 'Что это за продукт?', options: ['Мобильное веб-приложение', 'Лендинг-витрина', 'Внутренний инструмент команды', 'API-сервис'] },
  { id: 'audience', q: 'Для кого делаем?', options: ['Для себя', 'Для небольшой команды', 'Для клиентов', 'Для широкой аудитории'] },
  { id: 'feature', q: 'Что должно работать первым?', options: ['Вход и личный кабинет', 'Каталог и поиск', 'Заявки и формы', 'Автоматизация рутины'] },
  { id: 'style', q: 'Как выглядит интерфейс?', options: ['Тёмная минималистичная тема', 'Светлая чистая тема', 'Максимум простоты', 'Ярко и выразительно'] },
];

let refs = null;
let state = null;
let api = null;
let toast = defaultToast;
let onReady = () => {};

const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
};

const button = (className, label, onClick) => {
  const element = node('button', className, label);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
};

function defaultToast(message, kind) {
  const host = document.getElementById('toast-host');
  if (!host) return;
  const element = node('div', `toast${kind ? ` toast--${kind}` : ''}`, message);
  host.appendChild(element);
  setTimeout(() => element.remove(), 3200);
}

function rememberModels(keyId, models) {
  if (!keyId) return;
  try { localStorage.setItem(MODEL_KEY + keyId, JSON.stringify(models)); } catch (_) { /* noop */ }
}

function readModels(keyId, key) {
  try {
    const raw = localStorage.getItem(MODEL_KEY + keyId);
    if (raw) return JSON.parse(raw);
  } catch (_) { /* noop */ }
  return { economy: key?.model || '', master: '' };
}

function loadDraft() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}'); } catch (_) { return {}; }
}

export function saveCuratorDraft() {
  if (!state) return;
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      ai: { preset: state.ai.preset, baseUrl: state.ai.baseUrl, economy: state.ai.economy, master: state.ai.master, keyId: state.ai.keyId },
      gh: { owner: state.gh.owner, repo: state.gh.repo, branch: state.gh.branch, keyId: state.gh.keyId },
      projectId: state.projectId,
      interview: state.interview,
      aiKeyId: state.ai.keyId,
    }));
  } catch (_) { /* noop */ }
}

function createState(quick) {
  const draft = loadDraft();
  const ai = draft.ai || {};
  const gh = draft.gh || {};
  return {
    step: quick ? 'quick' : 1,
    ai: {
      preset: ai.preset || 'aitunnel',
      baseUrl: ai.baseUrl || 'https://api.aitunnel.ru/v1',
      economy: ai.economy || ECON_DEFAULT,
      master: ai.master || MASTER_DEFAULT,
      value: '',
      keyId: ai.keyId || draft.aiKeyId || null,
      verified: false,
    },
    gh: {
      token: '', owner: gh.owner || '', repo: gh.repo || '', branch: gh.branch || 'main',
      keyId: gh.keyId || null, checked: false, canWrite: false, isEmpty: false, message: '',
    },
    projectId: draft.projectId || null,
    interview: draft.interview || { type: '', audience: '', feature: '', style: '', idea: '' },
    mvp: null,
  };
}

function intro(titleText, text) {
  const wrap = node('div');
  wrap.style.padding = '2px 2px 10px';
  const head = node('h2', 'panel-title', titleText);
  head.style.fontSize = '16px';
  const paragraph = node('p', 'panel-path', text);
  paragraph.style.whiteSpace = 'normal';
  paragraph.style.marginTop = '6px';
  wrap.append(head, paragraph);
  return wrap;
}

function fieldBlock(labelText, control, hint) {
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

function selectFrom(pairs, value) {
  const select = node('select');
  pairs.forEach(([id, label]) => {
    const option = node('option', '', label);
    option.value = id;
    select.appendChild(option);
  });
  select.value = value;
  return select;
}

function chipGroup(question) {
  const wrap = node('div');
  wrap.style.display = 'flex';
  wrap.style.flexWrap = 'wrap';
  wrap.style.gap = '6px';
  const chips = [];
  question.options.forEach((option) => {
    const chip = button('hint-chip', option, () => {
      state.interview[question.id] = option;
      chips.forEach((item) => item.classList.toggle('is-active', item === chip));
      chips.forEach((item) => { item.style.borderColor = item === chip ? 'var(--accent-line)' : 'var(--line)'; item.style.color = item === chip ? 'var(--text)' : 'var(--muted)'; });
      saveCuratorDraft();
    });
    chips.push(chip);
    wrap.appendChild(chip);
  });
  return wrap;
}

function archTemplate(project) {
  const owner = project?.owner || '';
  const repo = project?.repo || '';
  return [
    '# ARCHITECTURE', '',
    `Репозиторий: ${owner}/${repo}`,
    `Ветка по умолчанию: ${project?.branch || 'main'}`, '',
    '## Карта модулей', '',
    '| Файл | Роль |',
    '| --- | --- |',
    '| ARCHITECTURE.md | карта проекта и связи модулей |',
    '| DEVLOG.md | журнал решений и задач |',
    '| .ai-rules.md | правила разработки для ассистента |', '',
    '## Связи', '',
    'Зависимости записываются стрелками: модуль A → модуль B.', '',
    '## Дисциплина', '',
    '- Новый модуль попадает в таблицу в том же коммите, где появился.',
    '- Изменение структуры фиксируется здесь, а не только в чате.', '',
  ].join('\n');
}

function devlogTemplate() {
  const stamp = new Date().toISOString().slice(0, 10);
  return [
    '# DEVLOG', '',
    'Формат строки: дата · что сделано · что дальше.', '',
    `- ${stamp} · инициализация памяти проекта Куратором старта · следующий шаг: собрать MVP`, '',
  ].join('\n');
}

function scaffoldFiles(answers) {
  const idea = String(answers.idea || 'Новый проект').trim();
  const title = (idea.split(/[.!?\n]/)[0] || 'Новый проект').slice(0, 60);
  return [
    {
      path: 'README.md',
      content: [
        `# ${title}`, '', idea, '',
        `- Тип: ${answers.type || 'не указан'}`,
        `- Аудитория: ${answers.audience || 'не указана'}`,
        `- Первый сценарий: ${answers.feature || 'не указан'}`,
        `- Интерфейс: ${answers.style || 'не указан'}`, '',
        '## Запуск', '', '```bash', 'npx --yes http-server . -p 8080 -c-1', '```', '',
      ].join('\n'),
    },
    {
      path: 'src/app.js',
      content: [
        'export function mount(root = document.body) {',
        "  const shell = document.createElement('main');",
        "  shell.className = 'app-shell';",
        '',
        "  const heading = document.createElement('h1');",
        `  heading.textContent = ${JSON.stringify(title)};`,
        '',
        "  const note = document.createElement('p');",
        `  note.textContent = ${JSON.stringify(idea.slice(0, 200))};`,
        '',
        '  shell.append(heading, note);',
        '  root.append(shell);',
        '  return shell;',
        '}', '',
        "if (document.readyState === 'loading') {",
        "  document.addEventListener('DOMContentLoaded', () => mount(), { once: true });",
        '} else {',
        '  mount();',
        '}', '',
      ].join('\n'),
    },
    {
      path: 'src/styles.css',
      content: [
        ':root { --bg: #0B0D12; --text: #E6EAF2; --accent: #4F8CFF; }',
        'body { margin: 0; background: var(--bg); color: var(--text);',
        "  font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; }",
        '.app-shell { display: grid; gap: 10px; padding: 24px 16px; }',
        'h1 { margin: 0; font-size: 22px; }',
        'p { margin: 0; color: #8A93A6; line-height: 1.5; }', '',
      ].join('\n'),
    },
  ];
}

/* ---------------------------------------------------------------- оболочка */

function buildShell() {
  const shell = node('section', 'fs-editor');
  shell.id = 'onboarding-overlay';
  shell.setAttribute('role', 'dialog');
  shell.setAttribute('aria-label', 'Куратор старта');

  const head = node('header', 'fs-head');
  const minimize = button('icon-btn', '✕', () => close());
  minimize.setAttribute('aria-label', 'Свернуть куратор');
  const title = node('span', 'fs-title', 'Куратор старта');
  const counter = node('span', 'fs-counter', '');
  head.append(minimize, title, counter);

  const track = node('div');
  track.style.height = '3px';
  track.style.background = 'var(--line-soft)';
  const bar = node('div');
  bar.style.height = '100%';
  bar.style.width = '0%';
  bar.style.background = 'var(--accent)';
  bar.style.transition = 'width .25s ease';
  track.appendChild(bar);

  const body = node('div', 'panel-body');
  const foot = node('footer', 'fs-foot');
  shell.append(head, track, body, foot);

  return { shell, title, counter, bar, body, foot };
}

function setFoot(entries) {
  refs.foot.replaceChildren();
  entries.forEach((entry) => {
    const className = entry.kind === 'primary' ? 'send-btn' : 'ghost-btn';
    const element = button(className, entry.label, async () => {
      const label = element.textContent;
      element.disabled = true;
      if (entry.busy) element.textContent = entry.busy;
      try { await entry.onClick?.(); } catch (error) { toast(redactSecrets(error?.message || 'Ошибка'), 'error'); }
      finally { element.disabled = false; element.textContent = label; }
    });
    refs.foot.appendChild(element);
  });
}

function nextStep() {
  state.step = state.step === 'quick' ? 1 : Math.min(TOTAL_STEPS, state.step + 1);
  saveCuratorDraft();
  renderStep();
}

function prevStep() {
  state.step = Math.max(1, state.step === 'quick' ? 1 : state.step - 1);
  renderStep();
}

/* ---------------------------------------------------------------- шаг 1 */

function renderAi() {
  refs.body.appendChild(intro('Шаг 1. Подключаем AI-шлюз', 'Ключ остаётся на этом устройстве: он уходит только на выбранную площадку.'));

  const presetSelect = selectFrom(PRESET_LIST.map((preset) => [preset.id, preset.label]), state.ai.preset);
  presetSelect.addEventListener('change', () => {
    state.ai.preset = presetSelect.value;
    const preset = PRESET_LIST.find((item) => item.id === state.ai.preset);
    if (preset?.baseUrl) { state.ai.baseUrl = preset.baseUrl; baseInput.value = preset.baseUrl; }
    saveCuratorDraft();
  });
  refs.body.appendChild(fieldBlock('Площадка', presetSelect, 'AITUNNEL и Polza AI работают из РФ без VPN.'));

  const baseInput = textInput(state.ai.baseUrl, 'https://api.aitunnel.ru/v1');
  baseInput.addEventListener('input', () => { state.ai.baseUrl = baseInput.value; saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Base URL (правится вручную)', baseInput, 'Для Custom укажите адрес своего шлюза.'));

  const keyInput = textInput(state.ai.value, 'sk-...', 'password');
  keyInput.addEventListener('input', () => { state.ai.value = keyInput.value; });
  refs.body.appendChild(fieldBlock('API-ключ', keyInput, 'AITUNNEL: личный кабинет api.aitunnel.ru → раздел «Ключи».'));

  const econInput = textInput(state.ai.economy, ECON_DEFAULT);
  econInput.addEventListener('input', () => { state.ai.economy = econInput.value; saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Модель «Эконом»', econInput, 'Дешёвая модель для рутины и маршрутизации файлов.'));

  const masterInput = textInput(state.ai.master, MASTER_DEFAULT);
  masterInput.addEventListener('input', () => { state.ai.master = masterInput.value; saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Модель «Мастер»', masterInput, 'Сильная модель для сложных ТЗ и архитектуры.'));

  const status = node('p', 'field__hint', 'Проверка не обязательна, но экономит время.');
  status.style.whiteSpace = 'normal';
  const rawKeys = document.createElement('div');
  rawKeys.style.marginBottom = '12px';
  rawKeys.appendChild(status);
  refs.body.appendChild(rawKeys);

  const test = button('ctrl-btn', 'Проверить связь', async () => {
    test.disabled = true;
    status.textContent = 'Проверяю…';
    try {
      const secret = state.ai.value.trim() || (state.ai.keyId ? (await getKey(state.ai.keyId))?.value || '' : '');
      if (!secret) throw new Error('Вставьте API-ключ');
      const connection = resolveConnection(
        { meta: { models: { economy: state.ai.economy, master: state.ai.master } } },
        { provider: state.ai.preset, baseUrl: state.ai.baseUrl, value: secret, model: state.ai.economy },
        { mode: 'economy' },
      );
      const result = await ping({ connection, model: state.ai.economy });
      if (!result.ok) throw new Error(result.error);
      state.ai.verified = true;
      status.textContent = `Связь есть · ${result.model} · ${Math.round((result.latencyMs || 0) / 1000)} с${result.usedReasoning ? ' · reasoning' : ''}`;
      status.style.color = 'var(--ok)';
    } catch (error) {
      status.textContent = redactSecrets(error?.message || 'Проверка не удалась');
      status.style.color = 'var(--danger)';
    } finally {
      test.disabled = false;
    }
  });
  rawKeys.appendChild(test);

  setFoot([
    { label: 'Свернуть', onClick: () => close() },
    { label: 'Быстрый проект', onClick: () => { state.step = 'quick'; renderStep(); } },
    { label: 'Далее', kind: 'primary', busy: 'Сохраняю…', onClick: saveAiAndContinue },
  ]);
}

async function saveAiAndContinue() {
  const secret = state.ai.value.trim() || (state.ai.keyId ? (await getKey(state.ai.keyId))?.value || '' : '');
  if (!secret) throw new Error('Вставьте API-ключ шлюза');
  if (!state.ai.baseUrl.trim()) throw new Error('Укажите Base URL');
  if (!state.ai.economy.trim()) throw new Error('Укажите ID модели для «Эконом»');
  if (!state.ai.master.trim()) throw new Error('Укажите ID модели для «Мастер»');

  const preset = PRESET_LIST.find((item) => item.id === state.ai.preset);
  const key = await saveKey({
    id: state.ai.keyId || undefined,
    type: 'ai',
    provider: state.ai.preset,
    label: `${preset?.label || state.ai.preset} · ${state.ai.economy}`,
    baseUrl: state.ai.baseUrl.trim(),
    model: state.ai.economy.trim(),
    value: secret,
    note: '',
  });
  state.ai.keyId = key.id;
  rememberModels(key.id, { economy: state.ai.economy.trim(), master: state.ai.master.trim() });
  saveCuratorDraft();
  nextStep();
}

/* ---------------------------------------------------------------- шаг 2 */

function renderGh() {
  refs.body.appendChild(intro('Шаг 2. Подключаем GitHub', 'Токен даёт ассистенту право читать и коммитить в ваш репозиторий.'));

  const keyInput = textInput('', 'ghp_... или github_pat_...', 'password');
  keyInput.addEventListener('input', () => { state.gh.token = keyInput.value; });
  refs.body.appendChild(fieldBlock('Personal access token', keyInput, 'Телефон: аватар → Settings → Developer settings → Personal access tokens → Tokens (classic), галочки repo и workflow. Fine-grained: Repositories → Contents: Read and write, Actions: Read-only.'));

  const ownerInput = textInput(state.gh.owner, 'ваш-никнейм');
  ownerInput.addEventListener('input', () => { state.gh.owner = ownerInput.value.trim(); saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Owner', ownerInput, 'Никнейм из адресной строки: github.com/ВОТ_ЭТО/репозиторий.'));

  const repoInput = textInput(state.gh.repo, 'мой-проект');
  repoInput.addEventListener('input', () => { state.gh.repo = repoInput.value.trim(); saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Репозиторий', repoInput, 'Имя репозитория без owner и без .git.'));

  const branchInput = textInput(state.gh.branch, 'main');
  branchInput.addEventListener('input', () => { state.gh.branch = branchInput.value.trim() || 'main'; saveCuratorDraft(); });
  refs.body.appendChild(fieldBlock('Ветка', branchInput, 'Пустой репозиторий — ветка создастся первым коммитом.'));

  const status = node('p', 'field__hint', 'Проверим права до коммита — так спокойнее.');
  status.style.whiteSpace = 'normal';
  const test = button('ctrl-btn', 'Проверить доступ', async () => {
    test.disabled = true;
    status.textContent = 'Проверяю…';
    try {
      const token = state.gh.token.trim() || (state.gh.keyId ? (await getKey(state.gh.keyId))?.value || '' : '');
      if (!token) throw new Error('Вставьте GitHub-токен');
      if (!state.gh.owner || !state.gh.repo) throw new Error('Заполните owner и репозиторий');
      const client = new GitHubClient({ token, owner: state.gh.owner, repo: state.gh.repo, branch: state.gh.branch || 'main' });
      const access = await client.checkAccess();
      if (!access.canRead) throw new Error(access.message);
      state.gh.checked = true;
      state.gh.canWrite = access.canWrite;
      state.gh.isEmpty = access.isEmpty;
      state.gh.message = access.message;
      status.textContent = access.message;
      status.style.color = access.canWrite ? 'var(--ok)' : 'var(--warn)';
    } catch (error) {
      state.gh.checked = false;
      status.textContent = redactSecrets(error?.message || 'Проверка не удалась');
      status.style.color = 'var(--danger)';
    } finally {
      test.disabled = false;
    }
  });
  const wrap = node('div');
  wrap.style.marginBottom = '12px';
  wrap.append(status, test);
  refs.body.appendChild(wrap);

  setFoot([
    { label: 'Назад', onClick: prevStep },
    { label: 'Свернуть', onClick: () => close() },
    { label: 'Далее', kind: 'primary', busy: 'Сохраняю…', onClick: saveGhAndContinue },
  ]);
}

async function saveGhAndContinue() {
  const token = state.gh.token.trim() || (state.gh.keyId ? (await getKey(state.gh.keyId))?.value || '' : '');
  if (!token) throw new Error('Вставьте GitHub-токен');
  if (!state.gh.owner || !state.gh.repo) throw new Error('Заполните owner и репозиторий');

  const ghKey = await saveKey({
    id: state.gh.keyId || undefined,
    type: 'github',
    provider: 'github',
    label: `${state.gh.owner}/${state.gh.repo}`,
    baseUrl: 'https://api.github.com',
    model: '',
    value: token,
    note: '',
  });
  state.gh.keyId = ghKey.id;

  const project = await saveProject({
    id: state.projectId || undefined,
    name: `${state.gh.owner}/${state.gh.repo}`,
    owner: state.gh.owner,
    repo: state.gh.repo,
    branch: state.gh.branch || 'main',
    keyId: state.ai.keyId,
    ghKeyId: ghKey.id,
    preset: 'standard',
    pagesUrl: `https://${state.gh.owner}.github.io/${state.gh.repo}/`,
    meta: { models: { economy: state.ai.economy, master: state.ai.master } },
  });
  state.projectId = project.id;
  saveCuratorDraft();
  nextStep();
}

/* ---------------------------------------------------------------- шаг 3 */

function renderMemory() {
  refs.body.appendChild(intro('Шаг 3. Память проекта', 'Создаём три служебных файла: карту ARCHITECTURE.md, журнал DEVLOG.md и правила .ai-rules.md.'));

  const status = node('p', 'panel-path', state.projectId ? 'Проект готов — можно создавать файлы.' : 'Сначала пройдите шаг 2.');
  status.style.whiteSpace = 'normal';
  refs.body.appendChild(status);

  const rules = node('div', 'field');
  rules.appendChild(node('label', '', 'Правило массы файлов в .ai-rules.md'));
  const rulesHint = node('p', 'field__hint', 'Целевой размер 250–450 строк, предел сложных систем до 650 строк, запрет сокращений и заглушек.');
  rulesHint.style.whiteSpace = 'normal';
  rules.appendChild(rulesHint);
  refs.body.appendChild(rules);

  setFoot([
    { label: 'Назад', onClick: prevStep },
    {
      label: 'Создать файлы памяти', kind: 'primary', busy: 'Коммичу…',
      onClick: async () => {
        if (!state.projectId) throw new Error('Проект ещё не создан');
        const client = await GitHubClient.fromProject(state.projectId);
        const project = { owner: state.gh.owner, repo: state.gh.repo, branch: state.gh.branch || 'main' };
        const candidates = [
          { path: 'ARCHITECTURE.md', content: archTemplate(project) },
          { path: 'DEVLOG.md', content: devlogTemplate() },
          { path: '.ai-rules.md', content: AI_RULES },
        ];
        const missing = [];
        for (const file of candidates) {
          const current = await client.readFile(file.path);
          if (!current || !current.trim()) missing.push(file);
        }
        if (!missing.length) {
          status.textContent = 'Все служебные файлы уже на месте.';
          status.style.color = 'var(--ok)';
          return;
        }
        await client.commitFiles(missing, { message: 'docs: инициализация памяти проекта (ARCHITECTURE, DEVLOG, .ai-rules)' });
        status.textContent = `Готово: создано файлов — ${missing.length}.`;
        status.style.color = 'var(--ok)';
      },
    },
    { label: 'Пропустить', onClick: nextStep },
    { label: 'Далее', kind: 'primary', onClick: nextStep },
  ]);
}

/* ---------------------------------------------------------------- шаг 4 */

function renderInterview() {
  refs.body.appendChild(intro('Шаг 4. Пара вопросов об идее', 'Отвечайте кнопками — можно дописать своё.'));

  QUESTIONS.forEach((question) => {
    const wrap = node('div', 'field');
    wrap.appendChild(node('label', '', question.q));
    wrap.appendChild(chipGroup(question));
    refs.body.appendChild(wrap);
  });

  const ideaField = node('div', 'field');
  ideaField.appendChild(node('label', '', 'Своя идея проекта'));
  const idea = node('textarea');
  idea.rows = 4;
  idea.placeholder = 'Например: приложение для учёта заявок на ремонт с фотографиями и статусами.';
  idea.value = state.interview.idea || '';
  idea.style.minHeight = '96px';
  idea.addEventListener('input', () => { state.interview.idea = idea.value; saveCuratorDraft(); });
  ideaField.appendChild(idea);
  ideaField.appendChild(node('p', 'field__hint', 'Одна-две фразы достаточно — остальное соберёт ассистент.'));
  refs.body.appendChild(ideaField);

  setFoot([
    { label: 'Назад', onClick: prevStep },
    { label: 'Свернуть', onClick: () => close() },
    { label: 'Далее', kind: 'primary', onClick: async () => {
      const answers = state.interview;
      const chosen = QUESTIONS.every((question) => Boolean(answers[question.id]));
      if (!answers.idea.trim() && !chosen) throw new Error('Ответьте на вопросы или опишите идею');
      if (!answers.idea.trim()) answers.idea = QUESTIONS.map((question) => answers[question.id]).join(', ');
      saveCuratorDraft();
      nextStep();
    } },
  ]);
}

/* ---------------------------------------------------------------- шаг 5 */

function mvpPrompt(answers, architecture) {
  return [
    `Идея: ${answers.idea}`,
    `Тип: ${answers.type || 'не указан'}`,
    `Аудитория: ${answers.audience || 'не указана'}`,
    `Первый сценарий: ${answers.feature || 'не указан'}`,
    `Интерфейс: ${answers.style || 'не указан'}`,
    '',
    'ARCHITECTURE.md:', String(architecture || '').slice(0, 3000), '',
    'Собери 2–4 файла каркаса. Формат ответа — только теги <summary>, <architecture>, <file path="...">.',
  ].join('\n');
}

async function buildMvp() {
  if (!state.projectId) throw new Error('Проект ещё не создан');
  const client = await GitHubClient.fromProject(state.projectId);
  const project = await GitHubClient.fromProject(state.projectId);
  const architecture = (await client.readFile('ARCHITECTURE.md')) || '';

  let files = [];
  let summary = '';
  try {
    const record = await getKey(state.ai.keyId);
    const projectRecord = { meta: { models: { economy: state.ai.economy, master: state.ai.master } } };
    const connection = { ...resolveConnection(projectRecord, record, { mode: 'master' }) };
    if (!connection.model) connection.model = state.ai.master || state.ai.economy;
    const result = await chatCompletion({
      connection,
      messages: [
        { role: 'system', content: MVP_SYSTEM },
        { role: 'user', content: redactSecrets(mvpPrompt(state.interview, architecture)) },
      ],
      maxTokens: 4000,
      temperature: 0.2,
    });
    if (result.ok) {
      const parsed = parseAiResponse(result.answer.content || result.answer.reasoning);
      summary = parsed.summary;
      files = parsed.files.map((file) => ({ path: file.path, content: file.content }));
      if (parsed.architecture) files.push({ path: 'ARCHITECTURE.md', content: parsed.architecture });
    }
  } catch (_) {
    files = [];
  }

  if (!files.length) {
    files = scaffoldFiles(state.interview);
    summary = summary || 'стартовый каркас проекта';
  }

  const commit = await client.commitFiles(files, {
    message: commitMessage({ summary, files: files.map((file) => file.path) }),
  });
  return { files, commit, projectName: project.fullName };
}

function renderMvp() {
  refs.body.appendChild(intro('Шаг 5. Стартовый MVP', 'Собираю каркас и делаю первый коммит в репозиторий.'));

  const status = node('p', 'panel-path', state.mvp ? 'MVP уже закоммичен.' : 'Нажмите кнопку — ассистент соберёт структуру и запушит её.');
  status.style.whiteSpace = 'normal';
  refs.body.appendChild(status);

  if (state.mvp?.commit) {
    const info = node('p', 'field__hint', `Коммит ${String(state.mvp.commit.commitSha || '').slice(0, 7)} · файлов: ${state.mvp.files.length}`);
    info.style.whiteSpace = 'normal';
    refs.body.appendChild(info);
  }

  setFoot([
    { label: 'Назад', onClick: prevStep },
    {
      label: 'Сгенерировать MVP', kind: 'primary', busy: 'Собираю…',
      onClick: async () => {
        state.mvp = await buildMvp();
        status.textContent = 'Готово: каркас в репозитории.';
        status.style.color = 'var(--ok)';
        renderStep();
      },
    },
    { label: 'Готово', onClick: () => { const id = state.projectId; close(); if (id) onReady(id); } },
  ]);
}

/* ---------------------------------------------------------------- быстрый проект */

async function renderQuick() {
  refs.body.appendChild(intro('Быстрый проект', 'Создаём проект на базе уже сохранённых ключей — без повторного ввода токенов.'));
  const aiKeys = await listKeys('ai');
  const ghKeys = await listKeys('github');

  if (!aiKeys.length || !ghKeys.length) {
    refs.body.appendChild(node('p', 'field__hint', 'Нужны хотя бы один AI-ключ и один GitHub-токен. Пройдите шаги 1 и 2.'));
    setFoot([{ label: 'К шагу 1', kind: 'primary', onClick: () => { state.step = 1; renderStep(); } }]);
    return;
  }

  const aiSelect = selectFrom(aiKeys.map((key) => [key.id, key.label || key.model || 'AI-ключ']), aiKeys[0].id);
  const ghSelect = selectFrom(ghKeys.map((key) => [key.id, key.label || 'GitHub-токен']), ghKeys[0].id);
  const ownerInput = textInput(state.gh.owner, 'owner');
  const repoInput = textInput(state.gh.repo, 'repo');
  const branchInput = textInput(state.gh.branch || 'main', 'main');

  refs.body.append(
    fieldBlock('AI-ключ', aiSelect, 'Модели «Эконом»/«Мастер» подтянутся из сохранённого профиля.'),
    fieldBlock('GitHub-токен', ghSelect),
    fieldBlock('Owner', ownerInput, 'Никнейм из адреса github.com/никнейм/...'),
    fieldBlock('Репозиторий', repoInput),
    fieldBlock('Ветка', branchInput),
  );

  setFoot([
    { label: 'Назад', onClick: () => { state.step = 1; renderStep(); } },
    {
      label: 'Создать проект', kind: 'primary', busy: 'Создаю…',
      onClick: async () => {
        const owner = ownerInput.value.trim();
        const repo = repoInput.value.trim();
        if (!owner || !repo) throw new Error('Заполните owner и репозиторий');
        const aiKey = aiKeys.find((key) => key.id === aiSelect.value);
        const models = readModels(aiSelect.value, aiKey);
        const project = await saveProject({
          name: `${owner}/${repo}`,
          owner, repo,
          branch: branchInput.value.trim() || 'main',
          keyId: aiSelect.value,
          ghKeyId: ghSelect.value,
          preset: 'standard',
          pagesUrl: `https://${owner}.github.io/${repo}/`,
          meta: { models },
        });
        state.projectId = project.id;
        state.ai.keyId = aiSelect.value;
        state.gh.keyId = ghSelect.value;
        state.gh.owner = owner;
        state.gh.repo = repo;
        saveCuratorDraft();
        close();
        onReady(project.id);
      },
    },
  ]);
}

/* ---------------------------------------------------------------- рендер */

function renderStep() {
  if (!refs) return;
  refs.body.replaceChildren();
  refs.foot.replaceChildren();
  const step = state.step;
  refs.counter.textContent = step === 'quick' ? 'быстрый проект' : `шаг ${step}/${TOTAL_STEPS}`;
  refs.bar.style.width = step === 'quick' ? '100%' : `${(step / TOTAL_STEPS) * 100}%`;
  if (step === 'quick') { renderQuick(); return; }
  if (step === 1) { renderAi(); return; }
  if (step === 2) { renderGh(); return; }
  if (step === 3) { renderMemory(); return; }
  if (step === 4) { renderInterview(); return; }
  renderMvp();
}

/* ---------------------------------------------------------------- api */

function close() {
  if (refs?.shell) refs.shell.hidden = true;
}

export function restartCurator() {
  if (!refs) return openCurator({});
  state.step = 1;
  renderStep();
  refs.shell.hidden = false;
  return api;
}

export function openCurator(options = {}) {
  toast = typeof options.toast === 'function' ? options.toast : defaultToast;
  onReady = typeof options.onProjectReady === 'function' ? options.onProjectReady : () => {};
  if (refs?.shell?.isConnected) {
    refs.shell.hidden = false;
    return api;
  }
  state = createState(Boolean(options.quick));
  refs = buildShell();
  document.body.appendChild(refs.shell);
  api = {
    close,
    restart: restartCurator,
    render: () => renderStep(),
    open: () => { if (refs?.shell) refs.shell.hidden = false; },
    getState: () => state,
    getProjectId: () => state?.projectId || null,
  };
  renderStep();
  return api;
}

export function isCuratorOpen() {
  return Boolean(refs?.shell?.isConnected && !refs.shell.hidden);
}
