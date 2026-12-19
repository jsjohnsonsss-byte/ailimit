/* =========================================================================
 * app.js — контроллер AILimit
 *  • НИ ОДНОГО статического import: все модули грузятся динамически
 *  • оболочка (вкладки, меню, 🧠, 🌐, ✨) привязывается до загрузки модулей
 *  • каждый блок инициализации и каждый обработчик — в своём try/catch
 * ========================================================================= */

window.__ailimitReady = true;

const $ = (id) => document.getElementById(id);
const ACTIVE_PROJECT = 'ailimit:active-project';

/* ---------------------------------------------------------------- загрузчик модулей */

const LOADERS = {
  db: () => import('./db.js'),
  net: () => import('./net.js'),
  github: () => import('./github.js'),
  ai: () => import('./ai.js'),
  parser: () => import('./parser.js'),
  economy: () => import('./economy.js'),
  advisor: () => import('./advisor.js'),
  chatUi: () => import('./chat-ui.js'),
  sessions: () => import('./sessions.js'),
  modals: () => import('./modals.js'),
  onboarding: () => import('./onboarding.js'),
};

const loaded = new Map();
const loadErrors = new Map();

async function load(name) {
  if (loaded.has(name)) return loaded.get(name);
  if (loadErrors.has(name)) throw loadErrors.get(name);
  const loader = LOADERS[name];
  if (!loader) throw new Error(`Неизвестный модуль: ${name}`);
  try {
    const mod = await loader();
    loaded.set(name, mod);
    return mod;
  } catch (error) {
    const wrapped = new Error(`${name}.js → ${error?.name || 'Error'}: ${error?.message || String(error)}`);
    wrapped.cause = error;
    loadErrors.set(name, wrapped);
    throw wrapped;
  }
}

async function optional(name) {
  try {
    return await load(name);
  } catch (error) {
    console.warn('[AILimit]', error.message);
    return null;
  }
}

const db = () => load('db');
const ai = () => load('ai');
const parser = () => load('parser');
const economy = () => load('economy');
const advisor = () => load('advisor');
const github = () => load('github');

/* ---------------------------------------------------------------- состояние */

const state = {
  projectId: '',
  project: null,
  gh: null,
  keyCache: null,
  chat: null,
  sessions: null,
  modals: null,
  controller: null,
  attached: [],
  tab: 'chat',
  tariff: 'expert',
  contextTokens: 0,
  lastRun: null,
  bannerShown: false,
  bindFailures: [],
};

/* ---------------------------------------------------------------- базовое */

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

let redactFn = null;

async function ensureRedact() {
  if (redactFn) return redactFn;
  const net = await optional('net');
  redactFn = typeof net?.redactSecrets === 'function'
    ? net.redactSecrets
    : (value) => String(value ?? '');
  return redactFn;
}

function redact(value) {
  try {
    return redactFn ? redactFn(value) : String(value ?? '');
  } catch (_) {
    return String(value ?? '');
  }
}

function toast(message, kind) {
  const host = $('toast-host');
  if (!host) return;
  const element = node('div', `toast${kind ? ` toast--${kind}` : ''}`, redact(message));
  host.appendChild(element);
  setTimeout(() => element.remove(), 3600);
}

function showBanner(error, where = '') {
  const text = redact(error?.stack || error?.message || String(error));
  console.error('[AILimit]', where || '', text);
  if (state.bannerShown) return;
  state.bannerShown = true;
  if (typeof window.__ailimitBanner === 'function') {
    window.__ailimitBanner('AILimit: сбой инициализации', text.slice(0, 900), where);
    return;
  }
  const box = node('div');
  box.style.cssText = 'position:fixed;left:8px;right:8px;top:8px;z-index:95;padding:10px 12px;border-radius:12px;'
    + 'border:1px solid rgba(239,68,68,.55);background:#1B0F12;color:#FFD7D7;font-size:12px;line-height:1.45;';
  box.appendChild(node('strong', '', 'AILimit: сбой инициализации'));
  const detail = node('p', '', text.slice(0, 420));
  detail.style.margin = '6px 0 8px';
  detail.style.whiteSpace = 'pre-wrap';
  box.appendChild(detail);
  box.appendChild(button('ghost-btn', 'Скрыть', () => box.remove()));
  document.body.appendChild(box);
}

function report(error) {
  if (error?.name === 'AbortedError') return;
  toast(error?.message || 'Неизвестная ошибка', 'error');
}

function safe(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      report(error);
      return null;
    }
  };
}

function openExternal(url) {
  if (!url) return;
  try {
    window.open(url, '_blank', 'noopener');
  } catch (_) {
    toast('Не удалось открыть ссылку', 'error');
  }
}

async function openModalSafe(config) {
  if (state.modals?.openModal) return state.modals.openModal(config);
  const mod = await optional('modals');
  if (mod?.openModal) return mod.openModal(config);
  report(new Error('modals.js недоступен — окно не открыто'));
  return null;
}

async function confirmAction(options) {
  if (state.modals?.confirmDialog) return state.modals.confirmDialog(options);
  const mod = await optional('modals');
  if (mod?.confirmDialog) return mod.confirmDialog(options);
  return window.confirm(options?.message || 'Подтвердить действие?');
}

/* ---------------------------------------------------------------- drawer */

function openDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  if (!drawer) return;
  drawer.hidden = false;
  if (backdrop) backdrop.hidden = false;
  drawer.setAttribute('aria-hidden', 'false');
  $('btn-menu')?.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => drawer.classList.add('is-open'));
}

function closeDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  if (!drawer) return;
  drawer.classList.remove('is-open');
  drawer.setAttribute('aria-hidden', 'true');
  $('btn-menu')?.setAttribute('aria-expanded', 'false');
  setTimeout(() => {
    drawer.hidden = true;
    if (backdrop) backdrop.hidden = true;
  }, 220);
}

/* ---------------------------------------------------------------- вкладки */

function switchTab(name) {
  const target = name || 'chat';
  state.tab = target;
  document.querySelectorAll('.panel').forEach((panel) => {
    const active = panel.dataset.panel === target;
    panel.hidden = !active;
    panel.style.display = active ? 'flex' : 'none';
    panel.style.pointerEvents = active ? 'auto' : 'none';
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    const active = tab.dataset.tab === target;
    tab.classList.toggle('is-active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  if (target === 'files') safe(renderFiles)();
  if (target === 'keys') safe(renderKeys)();
  if (target === 'projects') safe(renderProjects)();
}

/* ---------------------------------------------------------------- шапка */

function updateHeader() {
  const nameEl = $('active-project-name');
  const branchEl = $('active-branch-name');
  const session = state.sessions?.getActiveSession?.() || null;
  if (nameEl) nameEl.textContent = state.project?.name || 'AILimit';
  if (branchEl) branchEl.textContent = session?.title || 'новый чат';
  const label = $('drawer-project-label');
  if (label) {
    label.textContent = state.project
      ? `${state.project.owner}/${state.project.repo}`
      : 'проект не выбран';
  }
  const dot = $('dirty-indicator');
  if (dot) dot.hidden = true;
}

async function refreshBudget() {
  if (!state.chat) return;
  try {
    const eco = await optional('economy');
    const line = eco && state.project ? eco.budgetLine(state.project) : '';
    state.chat.setBudget(line);
  } catch (error) {
    console.warn('[AILimit] budget', error);
  }
}

async function ensureClient(force = false) {
  if (state.gh && !force) return state.gh;
  if (!state.projectId) throw new Error('Проект не выбран');
  const { GitHubClient } = await github();
  state.gh = await GitHubClient.fromProject(state.projectId);
  return state.gh;
}

/* ---------------------------------------------------------------- проект */

async function ensureLocalSession() {
  if (!state.projectId) return null;
  const { listSessions, createSession } = await db();
  const rows = await listSessions(state.projectId);
  if (rows.length) return rows[0];
  return createSession(state.projectId, { title: 'Новый чат', mode: state.tariff });
}

async function activateProject(projectId) {
  const { getProject, getKey, listSessions } = await db();
  const project = await getProject(projectId);
  if (!project) throw new Error('Проект не найден');
  state.project = project;
  state.projectId = project.id;
  state.attached = [];
  state.contextTokens = 0;
  try {
    localStorage.setItem(ACTIVE_PROJECT, project.id);
  } catch (_) { /* приватный режим */ }

  try {
    const { GitHubClient } = await github();
    state.gh = await GitHubClient.fromProject(project.id);
  } catch (error) {
    state.gh = null;
    console.warn('[AILimit] github', error?.message || error);
  }

  try {
    state.keyCache = project.keyId ? await getKey(project.keyId) : null;
  } catch (_) {
    state.keyCache = null;
  }

  if (state.gh) {
    try {
      const eco = await optional('economy');
      const architecture = (await state.gh.readFile('ARCHITECTURE.md')) || '';
      const tokens = eco ? eco.estimateTokens(architecture) : Math.ceil(architecture.length / 3.5);
      state.contextTokens = Math.min(24000, tokens + 900);
    } catch (_) {
      state.contextTokens = 900;
    }
  }

  if (state.sessions) {
    try {
      await state.sessions.refresh(project.id);
      const session = await state.sessions.ensureSession(project.id);
      await loadSession(session);
    } catch (error) {
      console.warn('[AILimit] sessions', error);
      await loadSession(await ensureLocalSession());
    }
  } else {
    const rows = await listSessions(project.id);
    await loadSession(rows[0] || (await ensureLocalSession()));
  }

  updateHeader();
  await refreshBudget();
  if (state.tab === 'files') safe(renderFiles)();
  if (state.tab === 'projects') safe(renderProjects)();
  return project;
}

async function loadSession(session) {
  if (!state.chat) return;
  if (!session) {
    state.chat.setSession('');
    state.chat.render([]);
    return;
  }
  const { listMessages } = await db();
  const eco = await optional('economy');
  state.chat.setSession(session.id);
  const messages = await listMessages(session.id);
  state.chat.render(messages);
  if (session.mode && eco) state.chat.setTariff(eco.normalizeTariff(session.mode));
}

async function handleSessionChange(event) {
  if (!event) return;
  if (event.projectId && state.projectId && event.projectId !== state.projectId) return;
  const session = state.sessions?.getActiveSession?.() || event.session || null;
  await loadSession(session);
  updateHeader();
}

/* ---------------------------------------------------------------- прогноз */

async function computePreflight({ text = '', tariffId = state.tariff } = {}) {
  const eco = await optional('economy');
  if (!eco) return null;
  const cfg = eco.tariff(tariffId);
  const inputTokens = eco.estimateTokens(text) + state.contextTokens;
  return eco.preflight({
    tariffId: cfg.id,
    inputTokens,
    files: state.attached.length || cfg.files,
    project: state.project,
  });
}

/* ---------------------------------------------------------------- чат */

async function handleSend({ text, mode }) {
  if (!state.chat) {
    toast('Интерфейс чата не загрузился — обновите приложение', 'error');
    return;
  }
  const {
    addMessage, getKey, getProject, listMessages,
  } = await db();
  const project = state.project || (state.projectId ? await getProject(state.projectId) : null);
  if (!project) {
    toast('Сначала создайте или выберите проект', 'error');
    return;
  }
  if (!text || !text.trim()) return;

  const eco = await optional('economy');
  const session = state.sessions?.getActiveSession?.() || await ensureLocalSession();
  if (!session) {
    toast('Не удалось создать ветку чата', 'error');
    return;
  }

  const tariffId = eco ? eco.normalizeTariff(mode || state.tariff) : (mode || state.tariff);
  state.chat.setBusy(true);
  state.chat.showStage('Проверяю доступ к репозиторию…');
  const userMessage = await addMessage(session.id, { role: 'user', content: text });
  state.chat.appendMessage(userMessage);
  const aiMod = await ai();
  state.controller = new AbortController();
  const estimate = (await computePreflight({ text, tariffId })) || { inputTokens: 0 };

  try {
    const client = await ensureClient();
    const key = await getKey(project.keyId);
    if (!key) throw new Error('В проекте не выбран AI-ключ — добавьте его в «Ключи».');

    state.chat.showStage('Читаю карту проекта…');
    const tree = await client.getTree();
    const architecture = (await client.readFile('ARCHITECTURE.md')) || '';
    const history = (await listMessages(session.id))
      .slice(-14)
      .map((item) => ({ role: item.role, content: item.content }));

    const result = await aiMod.runAssistant({
      project,
      key,
      mode: tariffId,
      userMessage: text,
      history,
      architecture,
      tree,
      manualFiles: state.attached,
      readFile: (path) => client.readFile(path),
      preset: project.preset || 'standard',
      signal: state.controller.signal,
      onStage: (stage) => state.chat.showStage(stage.message || 'Работаю…'),
    });

    const parserMod = await parser();
    state.contextTokens = Math.min(30000, result.promptTokens || state.contextTokens);
    const parsed = parserMod.parseAiResponse(result.answer.content, { finishReason: result.finishReason });
    state.lastRun = { userMessage: text, files: parsed.files.map((file) => file.path), tariffId };

    const previous = {};
    for (const file of parsed.files) {
      previous[file.path] = (await client.readFile(file.path)) ?? '';
    }
    const guard = parserMod.evaluateChanges({
      files: parsed.files,
      previous,
      preset: project.preset || 'standard',
    });
    const issues = guard.items.flatMap((item) => item.issues);
    const tokensOut = eco ? eco.estimateTokens(result.answer.content) : 0;

    const meta = {
      status: 'pending',
      summary: parsed.summary,
      router: result.router?.files || [],
      truncated: parsed.truncated,
      finishReason: result.finishReason,
      truncatedPath: parsed.truncatedFile?.path || '',
      tariffId,
      guard: {
        level: guard.level,
        presetLabel: `Diff Guard · ${guard.preset}`,
        message: issues.length ? `${issues.length} замечани(й) Diff Guard` : 'Diff Guard: без замечаний',
        issues,
        blocking: guard.blocking.length,
        confirming: guard.confirming.length,
      },
      files: guard.items.map((item) => ({
        path: item.path,
        added: item.stats?.added || 0,
        removed: item.stats?.removed || 0,
        level: item.level,
      })),
    };

    const assistant = await addMessage(session.id, {
      role: 'assistant',
      content: result.answer.content,
      reasoning: result.answer.reasoning,
      model: result.model,
      tokens: result.usage?.total_tokens || tokensOut,
      meta,
    });
    state.chat.hideStage();
    state.chat.appendMessage(assistant);
    state.chat.setTokenCount(result.usage?.total_tokens || tokensOut);

    if (eco) {
      const usage = result.usage || {};
      const spent = eco.costRub({
        model: result.model,
        inputTokens: usage.prompt_tokens || result.promptTokens || estimate.inputTokens,
        outputTokens: usage.completion_tokens || tokensOut,
      });
      state.project = (await eco.recordSpend(state.projectId, { rub: spent, kind: 'step' })) || state.project;
      await refreshBudget();
    }

    if (!parsed.files.length) {
      await runDiagnosis({
        kind: 'empty-files',
        userMessage: text,
        snippet: result.answer.content,
        messageId: assistant.id,
      });
    } else if (parsed.truncated && parserMod.needsTail(parsed)) {
      await runDiagnosis({
        kind: 'truncated',
        userMessage: text,
        snippet: result.answer.content,
        messageId: assistant.id,
      });
    }
    updateHeader();
  } catch (error) {
    state.chat.hideStage();
    if (error?.name === 'AbortedError') {
      toast('Остановлено', 'ok');
    } else {
      const failed = await addMessage(session.id, {
        role: 'assistant',
        content: redact(error?.message || 'Ошибка запроса'),
        error: true,
      });
      state.chat.appendMessage(failed);
      await runDiagnosis({
        kind: 'network',
        detail: error?.message || '',
        userMessage: text,
        messageId: failed.id,
      });
    }
  } finally {
    state.chat.setBusy(false);
    state.controller = null;
  }
}

function stopGeneration() {
  if (state.controller) {
    try {
      state.controller.abort();
    } catch (_) { /* noop */ }
  }
  state.chat?.hideStage();
  state.chat?.setBusy(false);
}

async function truncateFrom(sessionId, messageId) {
  const { listMessages, deleteMessage } = await db();
  const all = await listMessages(sessionId);
  const index = all.findIndex((item) => item.id === messageId);
  if (index < 0) return all;
  for (const item of all.slice(index)) await deleteMessage(item.id);
  return listMessages(sessionId);
}

async function handleEdit(message) {
  const session = state.sessions?.getActiveSession?.() || await ensureLocalSession();
  if (!session) return;
  const remaining = await truncateFrom(session.id, message.id);
  state.chat?.render(remaining);
  state.chat?.setInput(message.content || '');
  updateHeader();
}

async function handleRepeat(message) {
  const { listMessages } = await db();
  const session = state.sessions?.getActiveSession?.() || await ensureLocalSession();
  if (!session) return;
  const all = await listMessages(session.id);
  const index = all.findIndex((item) => item.id === message.id);
  const source = (index >= 0 ? [...all.slice(0, index)].reverse() : [...all].reverse())
    .find((item) => item.role === 'user');
  if (!source) {
    toast('Нет исходного запроса для повтора', 'error');
    return;
  }
  const remaining = await truncateFrom(session.id, source.id);
  state.chat?.render(remaining);
  await handleSend({ text: source.content, mode: state.chat?.getTariff?.() || state.tariff });
}

/* ---------------------------------------------------------------- диагностика */

async function runDiagnosis({ kind, detail = '', userMessage = '', snippet = '', messageId = null }) {
  const { addMessage } = await db();
  const session = state.sessions?.getActiveSession?.() || await ensureLocalSession();
  if (!session || !state.project) return null;
  state.chat?.showStage('Разбираю причину сбоя…');
  try {
    const advisorMod = await advisor();
    const { getKey } = await db();
    const key = state.keyCache || (state.project.keyId ? await getKey(state.project.keyId) : null);
    let architecture = '';
    if (state.gh) {
      try {
        architecture = (await state.gh.readFile('ARCHITECTURE.md')) || '';
      } catch (_) {
        architecture = '';
      }
    }
    const result = await advisorMod.diagnoseFailure({
      project: state.project,
      key,
      kind,
      detail,
      userMessage,
      snippet,
      architecture,
    });
    const message = await addMessage(session.id, {
      role: 'system',
      content: result.title,
      meta: {
        diagnosis: {
          kind: result.kind,
          title: result.title,
          cause: result.cause,
          fixes: result.fixes,
          via: result.via,
        },
        context: { kind, userMessage, messageId },
      },
    });
    state.chat?.hideStage();
    state.chat?.appendMessage(message);
    if (result.via === 'ai') {
      const eco = await optional('economy');
      if (eco) state.project = (await eco.recordSpend(state.projectId, { rub: 0.4, kind: 'fix' })) || state.project;
      await refreshBudget();
    }
    return message;
  } catch (error) {
    console.warn('[AILimit] diagnosis', error);
    toast('Диагност недоступен', 'error');
    return null;
  } finally {
    state.chat?.hideStage();
  }
}

async function handleDiagnose({ kind = 'empty-answer', message = null }) {
  const context = message?.meta?.context || {};
  await runDiagnosis({
    kind,
    userMessage: context.userMessage || '',
    snippet: message?.content || '',
    messageId: context.messageId || message?.id || null,
  });
}

async function continueTail(message) {
  const { getMessage, updateMessage, getKey } = await db();
  const session = state.sessions?.getActiveSession?.() || await ensureLocalSession();
  const project = state.project;
  if (!session || !project) throw new Error('Нет активного проекта');

  const parserMod = await parser();
  const aiMod = await ai();
  const record = (await getMessage(message.id)) || message;
  const parsed = parserMod.parseAiResponse(record.content, { finishReason: record.meta?.finishReason });
  const file = parsed.truncatedFile;
  if (!file?.path) throw new Error('В ответе нет оборванного файла');

  const key = state.keyCache || (project.keyId ? await getKey(project.keyId) : null);
  if (!key) throw new Error('AI-ключ не выбран');
  const eco = await optional('economy');
  const mode = eco ? eco.normalizeTariff(record.meta?.tariffId || state.tariff) : state.tariff;
  const connection = aiMod.resolveConnection(project, key, { mode });
  const architecture = state.gh ? (await state.gh.readFile('ARCHITECTURE.md')) || '' : '';

  state.chat?.showStage(`Дописываю ${file.path}…`);
  try {
    const result = await aiMod.continueFileTail({
      connection,
      path: file.path,
      partialContent: file.content,
      userMessage: state.lastRun?.userMessage || '',
      architecture,
    });
    if (!result.ok) throw new Error(result.error || 'Не удалось дописать файл');
    const merged = parserMod.mergeTail(file, result.tail);
    const updated = await updateMessage(record.id, {
      meta: { ...(record.meta || {}), tailFix: { path: merged.path, content: merged.content } },
    });
    state.chat?.updateMessage(updated);
    if (eco) state.project = (await eco.recordSpend(state.projectId, { rub: 0.3, kind: 'fix' })) || state.project;
    await refreshBudget();
    toast(`Хвост ${file.path} дописан`, 'ok');
  } finally {
    state.chat?.hideStage();
  }
}

async function handleFix({ action, message }) {
  const context = message?.meta?.context || {};
  if (action === 'continue') {
    await continueTail(message);
    return;
  }
  if (action === 'split') {
    const advisorMod = await advisor();
    switchTab('chat');
    state.chat?.setInput(advisorMod.splitIntoTwoSteps(context.userMessage || '', state.lastRun?.files || []));
    toast('Задача разбита на 2 шага', 'ok');
    return;
  }
  if (action === 'upgrade') {
    state.chat?.setTariff('expert');
    if (context.userMessage) await handleSend({ text: context.userMessage, mode: 'expert' });
    else toast('Тариф переключён на Знаток', 'ok');
    return;
  }
  if (action === 'memory') {
    await onMemoryClick();
    return;
  }
  if (action === 'retry') {
    if (context.userMessage) {
      await handleSend({ text: context.userMessage, mode: state.chat?.getTariff?.() || state.tariff });
    } else {
      toast('Нет исходного запроса для повтора', 'error');
    }
  }
}

/* ---------------------------------------------------------------- применение */

async function handleApply(message) {
  const { getMessage, updateMessage, updateSession } = await db();
  const parserMod = await parser();
  const project = state.project;
  if (!project) throw new Error('Проект не выбран');
  const client = await ensureClient();
  const record = (await getMessage(message.id)) || message;
  const parsed = parserMod.parseAiResponse(record.content, { finishReason: record.meta?.finishReason });
  if (!parsed.files.length) throw new Error('В ответе нет файлов для коммита');

  const tailFix = record.meta?.tailFix;
  const files = parsed.files.map((file) => ({
    path: file.path,
    content: tailFix && tailFix.path === file.path ? tailFix.content : file.content,
  }));
  if (parsed.architecture) files.push({ path: 'ARCHITECTURE.md', content: parsed.architecture });
  if (parsed.devlog) {
    const current = (await client.readFile('DEVLOG.md')) || '';
    const stamp = new Date().toISOString().slice(0, 10);
    files.push({ path: 'DEVLOG.md', content: `${current.trimEnd()}\n- ${stamp} · ${parsed.devlog}\n` });
  }

  const result = await client.commitFiles(files, {
    message: parserMod.commitMessage({ summary: parsed.summary, plan: parsed.plan, files: parsed.files }),
    branch: project.branch,
    reason: 'apply',
  });

  const meta = {
    ...(record.meta || {}),
    status: 'applied',
    commit: { sha: result.commitSha, url: result.commitUrl, files: result.files, mode: result.mode },
  };
  const updated = await updateMessage(record.id, { meta });
  state.chat?.updateMessage(updated);
  toast(`Запушено файлов: ${result.files.length}`, 'ok');

  const session = state.sessions?.getActiveSession?.() || null;
  if (session && (!session.title || session.title === 'Новый чат') && parsed.summary) {
    await updateSession(session.id, { title: parsed.summary.slice(0, 60) });
    await state.sessions?.refresh?.(state.projectId);
    updateHeader();
  }
  if (state.tab === 'files') safe(renderFiles)();
}

async function handleReject(message) {
  const { getMessage, updateMessage } = await db();
  const record = (await getMessage(message.id)) || message;
  const meta = { ...(record.meta || {}), status: 'rejected' };
  const updated = await updateMessage(record.id, { meta });
  state.chat?.updateMessage(updated);
}

async function handleRollback(message) {
  const { getMessage, updateMessage, listSnapshots } = await db();
  const project = state.project;
  if (!project) throw new Error('Проект не выбран');
  const client = await ensureClient();
  const record = (await getMessage(message.id)) || message;
  const paths = record.meta?.commit?.files || [];
  if (!paths.length) throw new Error('Нечего откатывать: нет списка файлов коммита');

  const restores = [];
  for (const path of paths) {
    const snapshots = await listSnapshots(state.projectId, path);
    if (snapshots.length) restores.push({ path, content: snapshots[0].content });
  }
  if (!restores.length) throw new Error('Снапшоты не найдены — откат невозможен');

  const sha = String(record.meta?.commit?.sha || '').slice(0, 7);
  const result = await client.commitFiles(restores, {
    message: `revert: откат коммита ${sha || '(без sha)'}`,
    branch: project.branch,
    reason: 'rollback',
  });
  const meta = {
    ...(record.meta || {}),
    status: 'rejected',
    rollback: { sha: result.commitSha, url: result.commitUrl, files: result.files },
  };
  const updated = await updateMessage(record.id, { meta });
  state.chat?.updateMessage(updated);
  toast(`Откат применён: ${result.files.length} файл(ов)`, 'ok');
}

async function handleFilesPicker() {
  if (!state.projectId) {
    toast('Сначала выберите проект', 'error');
    return;
  }
  const mod = state.modals?.openFilesPicker ? state.modals : await optional('modals');
  if (!mod?.openFilesPicker) {
    report(new Error('modals.js: openFilesPicker недоступен'));
    return;
  }
  await mod.openFilesPicker({
    projectId: state.projectId,
    client: state.gh,
    selected: state.attached,
    toast,
    onConfirm: (paths) => {
      state.attached = Array.isArray(paths) ? paths : [];
      toast(`Прикреплено файлов: ${state.attached.length}`, 'ok');
      state.chat?.refreshPreflight?.();
    },
  });
}

async function handleImprove(text) {
  const { getKey } = await db();
  const project = state.project;
  if (!project) {
    toast('Сначала выберите проект', 'error');
    return { improved: '', error: 'Нет проекта' };
  }
  const advisorMod = await advisor();
  const key = state.keyCache || (project.keyId ? await getKey(project.keyId) : null);
  let architecture = '';
  let devlog = '';
  if (state.gh) {
    try {
      architecture = (await state.gh.readFile('ARCHITECTURE.md')) || '';
    } catch (_) {
      architecture = '';
    }
    try {
      devlog = (await state.gh.readFile('DEVLOG.md')) || '';
    } catch (_) {
      devlog = '';
    }
  }
  state.chat?.showStage('Улучшаю ТЗ…');
  try {
    const result = await advisorMod.improvePrompt({ project, key, text, architecture, devlog });
    if (result.via === 'ai') {
      const eco = await optional('economy');
      if (eco) state.project = (await eco.recordSpend(state.projectId, { rub: 0.2, kind: 'fix' })) || state.project;
      await refreshBudget();
    }
    return result;
  } finally {
    state.chat?.hideStage();
  }
}

/* ---------------------------------------------------------------- ключи */

async function renderKeys() {
  const list = $('keys-list');
  if (!list) return;
  list.replaceChildren(node('p', 'panel-path', 'Загрузка…'));
  const { listKeys } = await db();
  const keys = await listKeys();
  list.replaceChildren();
  if (!keys.length) {
    list.appendChild(node('p', 'panel-path', 'Ключей нет. Добавьте AI-шлюз и GitHub-токен.'));
    return;
  }
  const aiMod = await optional('ai');
  const githubMod = await optional('github');

  keys.forEach((key) => {
    const row = node('div', 'list-item');
    const main = node('div', 'list-item__main');
    main.appendChild(node('span', '', key.label || (key.type === 'github' ? 'GitHub-токен' : 'AI-ключ')));
    main.appendChild(node('span', 'list-item__sub', [
      key.type === 'github' ? 'GitHub' : 'AI',
      key.type === 'github' ? (key.baseUrl || 'api.github.com') : (key.provider || 'custom'),
      key.type === 'github' ? '' : (key.model || 'модель из пресета'),
    ].filter(Boolean).join(' · ')));
    row.appendChild(main);

    row.appendChild(button('ctrl-btn', 'Проверить', async () => {
      try {
        if (key.type === 'github') {
          if (!githubMod?.GitHubClient) throw new Error('github.js недоступен');
          const client = new githubMod.GitHubClient({ token: key.value, owner: 'octocat', repo: 'hello-world' });
          const access = await client.checkAccess();
          toast(access.canRead ? 'Токен валиден' : access.message, access.canRead ? 'ok' : 'error');
          return;
        }
        if (!aiMod?.resolveConnection || !aiMod?.ping) throw new Error('ai.js недоступен');
        const connection = aiMod.resolveConnection({ meta: {} }, key, { mode: 'economy' });
        const result = await aiMod.ping({ connection, model: connection.model });
        toast(result.ok ? `Связь есть · ${result.model}` : result.error, result.ok ? 'ok' : 'error');
      } catch (error) {
        report(error);
      }
    }));
    row.appendChild(button('ctrl-btn', 'Изменить', () => safe(openKeyEditor)(key)));
    row.appendChild(button('icon-btn', '🗑', () => safe(async () => {
      const ok = await confirmAction({
        title: 'Удалить ключ',
        message: 'Ключ исчезнет из пула, а проекты, которые его использовали, потребуют новый.',
        confirmLabel: 'Удалить',
        danger: true,
      });
      if (!ok) return;
      const { deleteKey } = await db();
      await deleteKey(key.id);
      state.gh = null;
      state.keyCache = null;
      await renderKeys();
      await renderProjects();
    })()));
    list.appendChild(row);
  });
}

async function openKeyEditor(existing) {
  const { getKey, saveKey } = await db();
  const aiMod = await optional('ai');
  const githubMod = await optional('github');
  const record = existing?.id ? await getKey(existing.id) : existing || null;
  const form = {
    type: record?.type === 'github' ? 'github' : 'ai',
    label: record?.label || '',
    value: record?.value || '',
    provider: record?.provider || 'aitunnel',
    baseUrl: record?.baseUrl || 'https://api.aitunnel.ru/v1',
    model: record?.model || '',
  };

  await openModalSafe({
    title: record ? 'Ключ' : 'Новый ключ',
    render(body) {
      const group = (labelText, control, hint) => {
        const wrap = node('div', 'field');
        wrap.appendChild(node('label', '', labelText));
        wrap.appendChild(control);
        if (hint) wrap.appendChild(node('p', 'field__hint', hint));
        return wrap;
      };

      const typeSelect = node('select');
      [['ai', 'AI-шлюз'], ['github', 'GitHub-токен']].forEach(([value, label]) => {
        const option = node('option', '', label);
        option.value = value;
        typeSelect.appendChild(option);
      });
      typeSelect.value = form.type;
      typeSelect.addEventListener('change', () => { form.type = typeSelect.value; });

      const labelInput = node('input');
      labelInput.type = 'text';
      labelInput.value = form.label;
      labelInput.placeholder = 'AITUNNEL основной';
      labelInput.addEventListener('input', () => { form.label = labelInput.value; });

      const valueInput = node('input');
      valueInput.type = 'password';
      valueInput.value = form.value;
      valueInput.placeholder = 'sk-... / ghp_... / github_pat_...';
      valueInput.addEventListener('input', () => { form.value = valueInput.value; });

      const providerSelect = node('select');
      [
        ['aitunnel', 'AITUNNEL'],
        ['polza', 'Polza AI'],
        ['proxyapi', 'ProxyAPI'],
        ['openrouter', 'OpenRouter'],
        ['google', 'Google AI Studio'],
        ['custom', 'Custom'],
      ].forEach(([value, label]) => {
        const option = node('option', '', label);
        option.value = value;
        providerSelect.appendChild(option);
      });
      providerSelect.value = form.provider;
      providerSelect.addEventListener('change', () => { form.provider = providerSelect.value; });

      const baseInput = node('input');
      baseInput.type = 'text';
      baseInput.value = form.baseUrl;
      baseInput.addEventListener('input', () => { form.baseUrl = baseInput.value; });

      const modelInput = node('input');
      modelInput.type = 'text';
      modelInput.value = form.model;
      modelInput.placeholder = 'deepseek-v4.1-flash-1017';
      modelInput.addEventListener('input', () => { form.model = modelInput.value; });

      body.append(
        group('Тип', typeSelect),
        group('Название', labelInput),
        group('Значение', valueInput),
        group('Провайдер (для AI)', providerSelect),
        group('Base URL (для AI)', baseInput),
        group('Модель «Эконом» по умолчанию', modelInput, 'Модели остальных тарифов задаются в «Экономике».'),
      );

      body.appendChild(button('ctrl-btn', 'Проверить связь', async () => {
        try {
          if (!form.value.trim()) throw new Error('Вставьте ключ');
          if (form.type === 'github') {
            if (!githubMod?.GitHubClient) throw new Error('github.js недоступен');
            const client = new githubMod.GitHubClient({ token: form.value.trim(), owner: 'octocat', repo: 'hello-world' });
            const access = await client.checkAccess();
            toast(access.canRead ? 'Токен валиден' : access.message, access.canRead ? 'ok' : 'error');
            return;
          }
          if (!aiMod?.resolveConnection || !aiMod?.ping) throw new Error('ai.js недоступен');
          const connection = aiMod.resolveConnection(
            { meta: {} },
            { provider: form.provider, baseUrl: form.baseUrl, value: form.value, model: form.model },
            { mode: 'economy' },
          );
          const result = await aiMod.ping({ connection, model: connection.model });
          toast(result.ok ? `Связь есть · ${result.model}` : result.error, result.ok ? 'ok' : 'error');
        } catch (error) {
          report(error);
        }
      }));
    },
    actions: [
      { id: 'cancel', label: 'Отмена', kind: 'ghost' },
      {
        id: 'save',
        label: 'Сохранить',
        kind: 'primary',
        onClick: async () => {
          if (!form.value.trim()) throw new Error('Значение ключа пустое');
          const saved = await saveKey({
            id: record?.id,
            type: form.type,
            provider: form.type === 'github' ? 'github' : form.provider,
            label: form.label.trim() || (form.type === 'github' ? 'GitHub-токен' : 'AI-ключ'),
            baseUrl: form.type === 'github' ? 'https://api.github.com' : form.baseUrl.trim(),
            model: form.type === 'github' ? '' : form.model.trim(),
            value: form.value.trim(),
            note: '',
          });
          if (state.project?.keyId === saved.id) state.keyCache = saved;
          if (state.project?.ghKeyId === saved.id) state.gh = null;
          await renderKeys();
        },
      },
    ],
  });
}

/* ---------------------------------------------------------------- проекты */

async function renderProjects() {
  const list = $('projects-list');
  if (!list) return;
  list.replaceChildren(node('p', 'panel-path', 'Загрузка…'));
  const { listProjects } = await db();
  const projects = await listProjects();
  list.replaceChildren();
  if (!projects.length) {
    list.appendChild(node('p', 'panel-path', 'Проектов нет. Создайте первый или запустите Куратор старта.'));
    return;
  }
  projects.forEach((project) => {
    const row = node('div', 'list-item');
    if (project.id === state.projectId) row.classList.add('is-active');
    const main = node('div', 'list-item__main');
    main.appendChild(node('span', '', project.name || `${project.owner}/${project.repo}`));
    main.appendChild(node('span', 'list-item__sub', [
      `${project.owner}/${project.repo}`,
      project.branch || 'main',
      project.preset || 'standard',
    ].join(' · ')));
    row.appendChild(main);
    row.appendChild(button('ctrl-btn', project.id === state.projectId ? 'Активен' : 'Открыть', () => safe(async () => {
      await activateProject(project.id);
      switchTab('chat');
      await renderProjects();
    })()));
    row.appendChild(button('ctrl-btn', 'Изменить', () => safe(openProjectEditor)(project)));
    row.appendChild(button('icon-btn', '🗑', () => safe(async () => {
      const ok = await confirmAction({
        title: 'Удалить проект',
        message: `Удалить профиль ${project.owner}/${project.repo} вместе с ветками чатов и снапшотами? Репозиторий на GitHub останется.`,
        confirmLabel: 'Удалить',
        danger: true,
      });
      if (!ok) return;
      const { deleteProject, listProjects: reload } = await db();
      await deleteProject(project.id);
      if (state.projectId === project.id) {
        state.projectId = '';
        state.project = null;
        state.gh = null;
        state.keyCache = null;
        const rest = await reload();
        if (rest.length) await activateProject(rest[0].id);
        else {
          state.chat?.render([]);
          state.chat?.setSession('');
          await refreshBudget();
          updateHeader();
        }
      }
      await renderProjects();
    })()));
    list.appendChild(row);
  });
}

async function openProjectEditor(existing) {
  const { getProject, listKeys, saveProject } = await db();
  const project = existing?.id ? await getProject(existing.id) : null;
  const aiKeys = await listKeys('ai');
  const ghKeys = await listKeys('github');
  if (!aiKeys.length || !ghKeys.length) {
    toast('Сначала добавьте AI-ключ и GitHub-токен на вкладке «Ключи»', 'error');
    switchTab('keys');
    return;
  }

  const form = {
    owner: project?.owner || '',
    repo: project?.repo || '',
    branch: project?.branch || 'main',
    keyId: project?.keyId || aiKeys[0].id,
    ghKeyId: project?.ghKeyId || ghKeys[0].id,
    preset: project?.preset || 'standard',
  };

  await openModalSafe({
    title: project ? 'Проект' : 'Новый проект',
    render(body) {
      const group = (labelText, control, hint) => {
        const wrap = node('div', 'field');
        wrap.appendChild(node('label', '', labelText));
        wrap.appendChild(control);
        if (hint) wrap.appendChild(node('p', 'field__hint', hint));
        return wrap;
      };

      const ownerInput = node('input');
      ownerInput.type = 'text';
      ownerInput.value = form.owner;
      ownerInput.placeholder = 'owner';
      ownerInput.addEventListener('input', () => { form.owner = ownerInput.value.trim(); });

      const repoInput = node('input');
      repoInput.type = 'text';
      repoInput.value = form.repo;
      repoInput.placeholder = 'repo';
      repoInput.addEventListener('input', () => { form.repo = repoInput.value.trim(); });

      const branchInput = node('input');
      branchInput.type = 'text';
      branchInput.value = form.branch;
      branchInput.placeholder = 'main';
      branchInput.addEventListener('input', () => { form.branch = branchInput.value.trim() || 'main'; });

      const aiSelect = node('select');
      aiKeys.forEach((key) => {
        const option = node('option', '', key.label || key.model || 'AI-ключ');
        option.value = key.id;
        aiSelect.appendChild(option);
      });
      aiSelect.value = form.keyId;
      aiSelect.addEventListener('change', () => { form.keyId = aiSelect.value; });

      const ghSelect = node('select');
      ghKeys.forEach((key) => {
        const option = node('option', '', key.label || 'GitHub-токен');
        option.value = key.id;
        ghSelect.appendChild(option);
      });
      ghSelect.value = form.ghKeyId;
      ghSelect.addEventListener('change', () => { form.ghKeyId = ghSelect.value; });

      const presetSelect = node('select');
      [
        ['prototype', 'Прототип — быстрые правки'],
        ['standard', 'Стандарт — баланс'],
        ['strict', 'Строгий — без потерь кода'],
      ].forEach(([value, label]) => {
        const option = node('option', '', label);
        option.value = value;
        presetSelect.appendChild(option);
      });
      presetSelect.value = form.preset;
      presetSelect.addEventListener('change', () => { form.preset = presetSelect.value; });

      body.append(
        group('Owner', ownerInput, 'Никнейм из github.com/никнейм/репозиторий'),
        group('Репозиторий', repoInput),
        group('Ветка', branchInput),
        group('AI-ключ', aiSelect, 'Модели 4 тарифов настраиваются в «Экономике».'),
        group('GitHub-токен', ghSelect),
        group('Строгость правил', presetSelect),
      );
    },
    actions: [
      { id: 'cancel', label: 'Отмена', kind: 'ghost' },
      {
        id: 'save',
        label: 'Сохранить',
        kind: 'primary',
        onClick: async () => {
          if (!form.owner || !form.repo) throw new Error('Заполните owner и репозиторий');
          const saved = await saveProject({
            id: project?.id,
            name: `${form.owner}/${form.repo}`,
            owner: form.owner,
            repo: form.repo,
            branch: form.branch,
            keyId: form.keyId,
            ghKeyId: form.ghKeyId,
            preset: form.preset,
            pagesUrl: `https://${form.owner}.github.io/${form.repo}/`,
            meta: { ...(project?.meta || {}) },
          });
          state.gh = null;
          await renderProjects();
          if (!project || state.projectId !== saved.id) {
            await activateProject(saved.id);
            switchTab('chat');
          }
        },
      },
    ],
  });
}

/* ---------------------------------------------------------------- файлы */

async function renderFiles() {
  const list = $('files-list');
  const label = $('files-branch-label');
  if (!list) return;
  if (!state.projectId) {
    list.replaceChildren(node('p', 'panel-path', 'Выберите проект на вкладке «Проекты».'));
    return;
  }
  list.replaceChildren(node('p', 'panel-path', 'Загрузка дерева…'));
  let client = null;
  try {
    client = await ensureClient();
  } catch (error) {
    list.replaceChildren(node('p', 'panel-path', error?.message || 'GitHub недоступен'));
    return;
  }
  try {
    const tree = await client.getTree();
    if (label) label.textContent = `ветка: ${state.project?.branch || 'main'} · файлов: ${tree.length}`;
    list.replaceChildren();
    if (!tree.length) {
      list.appendChild(node('p', 'panel-path', 'Репозиторий пуст — запустите Куратор старта или создайте файл.'));
      return;
    }
    tree.slice(0, 400).forEach((entry) => {
      const row = node('div', 'list-item');
      const main = node('div', 'list-item__main');
      main.appendChild(node('span', '', entry.path));
      main.appendChild(node('span', 'list-item__sub', `${Math.max(1, Math.round((entry.size || 0) / 1024))} КБ`));
      row.appendChild(main);
      row.appendChild(button('ctrl-btn', 'Открыть', () => safe(openFileEditor)(entry.path)));
      list.appendChild(row);
    });
  } catch (error) {
    list.replaceChildren(node('p', 'panel-path', redact(error?.message || 'Не удалось прочитать дерево')));
  }
}

async function openFileEditor(path) {
  const client = await ensureClient();
  let content = '';
  try {
    content = (await client.readFile(path)) ?? '';
  } catch (error) {
    toast(error?.message || 'Файл не прочитан', 'error');
    return;
  }
  await openModalSafe({
    title: path,
    render(body) {
      const wrap = node('div', 'field');
      wrap.appendChild(node('label', '', 'Содержимое файла'));
      const area = node('textarea');
      area.rows = 18;
      area.spellcheck = false;
      area.value = content;
      area.style.minHeight = '240px';
      area.style.fontFamily = 'var(--mono)';
      area.style.fontSize = '12.5px';
      wrap.appendChild(area);
      body.appendChild(wrap);
      body._area = area;
    },
    actions: [
      { id: 'close', label: 'Закрыть', kind: 'ghost' },
      {
        id: 'save',
        label: 'Сохранить в GitHub',
        kind: 'primary',
        close: false,
        onClick: async ({ body, close }) => {
          const value = body._area ? body._area.value : '';
          const result = await client.commitFiles([{ path, content: value }], {
            message: `chore: правка ${path}`,
            branch: state.project?.branch,
            reason: 'manual-edit',
          });
          toast(`Сохранено · ${String(result.commitSha || '').slice(0, 7)}`, 'ok');
          close();
          safe(renderFiles)();
        },
      },
    ],
  });
}

/* ---------------------------------------------------------------- обработчики оболочки */

function onPagesClick() {
  const url = state.project
    ? (state.project.pagesUrl || `https://${state.project.owner}.github.io/${state.project.repo}/`)
    : '';
  if (!url) {
    toast('Сначала выберите проект', 'error');
    return;
  }
  openExternal(url);
}

function onMemoryClick() {
  if (state.modals?.openMemorySheet) return;
  const projectId = state.projectId;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return;
  }
  safe(async () => {
    const mod = await optional('modals');
    if (!mod?.openMemorySheet) throw new Error('modals.js: openMemorySheet недоступен');
    await mod.openMemorySheet({
      projectId,
      client: state.gh,
      project: state.project,
      key: state.keyCache,
      toast,
      onUsePrompt: (text) => {
        switchTab('chat');
        state.chat?.setInput(text);
      },
      onSaved: () => safe(renderFiles)(),
    });
  })();
}

function onEconomyClick() {
  if (state.modals?.openEconomySettings) return;
  safe(async () => {
    const mod = await optional('modals');
    if (!mod?.openEconomySettings) throw new Error('modals.js: openEconomySettings недоступен');
    await mod.openEconomySettings({
      project: state.project,
      toast,
      onSaved: () => {
        safe(renderProjects)();
        refreshBudget();
      },
    });
  })();
}

function onCreateFileClick() {
  if (state.modals?.openFileCreate) return;
  const projectId = state.projectId;
  if (!projectId) {
    toast('Сначала выберите проект', 'error');
    return;
  }
  safe(async () => {
    const mod = await optional('modals');
    if (!mod?.openFileCreate) throw new Error('modals.js: openFileCreate недоступен');
    await mod.openFileCreate({
      projectId,
      client: state.gh,
      toast,
      onCreated: () => safe(renderFiles)(),
    });
  })();
}

function onCuratorClick() {
  closeDrawer();
  safe(async () => {
    const mod = await optional('onboarding');
    if (!mod?.openCurator) throw new Error('onboarding.js: openCurator недоступен');
    mod.openCurator({
      toast,
      onProjectReady: (projectId) => {
        safe(activateProject)(projectId).then(() => {
          switchTab('chat');
          safe(renderProjects)();
        });
      },
    });
  })();
}

function onClearChatClick() {
  safe(async () => {
    const session = state.sessions?.getActiveSession?.() || null;
    if (!session) {
      toast('Нет активной ветки', 'error');
      return;
    }
    closeDrawer();
    if (state.sessions?.clearBranch) {
      await state.sessions.clearBranch(session);
      return;
    }
    const ok = await confirmAction({
      title: 'Очистить чат',
      message: 'Удалить сообщения текущей ветки?',
      confirmLabel: 'Очистить',
      danger: true,
    });
    if (!ok) return;
    const { clearMessages } = await db();
    await clearMessages(session.id);
    state.chat?.render([]);
    updateHeader();
  })();
}

function onImproveClick() {
  if (state.chat) return;
  safe(async () => {
    const input = $('prompt-input');
    const text = String(input?.value || '').trim();
    if (!text) {
      toast('Сначала напишите идею обычными словами', 'error');
      return;
    }
    const result = await handleImprove(text);
    const improved = String(result?.improved || '').trim();
    if (!improved) {
      toast(result?.error || 'Не удалось улучшить ТЗ', 'error');
      return;
    }
    if (input) input.value = improved;
    toast('ТЗ улучшено ✨', 'ok');
  })();
}

function onFilesClick() {
  if (state.chat) return;
  safe(handleFilesPicker)();
}

/* ---------------------------------------------------------------- привязка оболочки */

function bindShell() {
  const blocks = [
    ['tabs', () => {
      document.querySelectorAll('.tab').forEach((tab) => {
        tab.addEventListener('click', () => switchTab(tab.dataset.tab));
      });
    }],
    ['menu', () => $('btn-menu')?.addEventListener('click', openDrawer)],
    ['drawer-close', () => $('btn-drawer-close')?.addEventListener('click', closeDrawer)],
    ['drawer-backdrop', () => $('drawer-backdrop')?.addEventListener('click', closeDrawer)],
    ['pages', () => $('btn-pages')?.addEventListener('click', onPagesClick)],
    ['memory', () => $('btn-memory')?.addEventListener('click', onMemoryClick)],
    ['improve', () => $('btn-improve')?.addEventListener('click', onImproveClick)],
    ['files', () => $('btn-files')?.addEventListener('click', onFilesClick)],
    ['key-new', () => $('btn-key-new')?.addEventListener('click', () => safe(openKeyEditor)(null))],
    ['project-new', () => $('btn-project-new')?.addEventListener('click', () => safe(openProjectEditor)(null))],
    ['files-refresh', () => $('btn-files-refresh')?.addEventListener('click', () => safe(renderFiles)())],
    ['files-new', () => $('btn-files-new')?.addEventListener('click', onCreateFileClick)],
    ['economy', () => $('btn-economy')?.addEventListener('click', onEconomyClick)],
    ['curator', () => $('btn-curator')?.addEventListener('click', onCuratorClick)],
    ['clear-chat', () => $('btn-clear-chat')?.addEventListener('click', onClearChatClick)],
    ['hints', () => {
      document.querySelectorAll('.hint-chip[data-prompt]').forEach((chip) => {
        chip.addEventListener('click', () => {
          if (state.chat?.setInput) state.chat.setInput(chip.dataset.prompt || '');
          else {
            const input = $('prompt-input');
            if (input) input.value = chip.dataset.prompt || '';
          }
        });
      });
    }],
    ['panels', () => switchTab(state.tab)],
  ];

  blocks.forEach(([name, fn]) => {
    try {
      fn();
    } catch (error) {
      state.bindFailures.push(name);
      console.warn('[AILimit] bind', name, error);
    }
  });
}

/* ---------------------------------------------------------------- модули */

async function mountModules() {
  await ensureRedact();

  try {
    const mod = await load('chatUi');
    if (typeof mod.mountChatUI !== 'function') throw new Error('chat-ui.js: нет экспорта mountChatUI');
    state.chat = mod.mountChatUI({
      toast,
      onSend: safe(handleSend),
      onStop: () => stopGeneration(),
      onRepeat: safe(handleRepeat),
      onEdit: safe(handleEdit),
      onApply: safe(handleApply),
      onReject: safe(handleReject),
      onRollback: safe(handleRollback),
      onFiles: safe(handleFilesPicker),
      onTariffChange: (tariffId) => {
        state.tariff = tariffId;
        const session = state.sessions?.getActiveSession?.() || null;
        if (!session) return;
        db().then(({ updateSession }) => updateSession(session.id, { mode: tariffId })).catch(() => {});
      },
      onOpenLink: (url) => openExternal(url),
      onImprove: safe(handleImprove),
      onDowngrade: () => toast('Тариф снижен — прогноз пересчитан', 'ok'),
      onPreflight: (payload) => computePreflight(payload),
      onDiagnose: safe(handleDiagnose),
      onFix: safe(handleFix),
    });
    if (!state.chat) throw new Error('chat-ui.js: mountChatUI вернул null');
  } catch (error) {
    state.chat = null;
    showBanner(error, 'chat-ui.js');
  }

  try {
    const mod = await load('sessions');
    if (typeof mod.mountSessions !== 'function') throw new Error('sessions.js: нет экспорта mountSessions');
    state.sessions = mod.mountSessions({
      getProjectId: () => state.projectId,
      onSessionChange: (event) => { handleSessionChange(event).catch(report); },
      closeDrawer,
      toast,
    });
  } catch (error) {
    state.sessions = null;
    console.warn('[AILimit] sessions.js', error);
  }

  try {
    const mod = await load('modals');
    if (typeof mod.mountModals !== 'function') throw new Error('modals.js: нет экспорта mountModals');
    state.modals = mod.mountModals({
      getProjectId: () => state.projectId,
      getClient: () => state.gh,
      getContext: () => ({ project: state.project, key: state.keyCache }),
      toast,
      onMemorySaved: () => safe(renderFiles)(),
      onFileCreated: () => safe(renderFiles)(),
      onEconomySaved: () => {
        safe(renderProjects)();
        refreshBudget();
      },
      onUsePrompt: (text) => {
        switchTab('chat');
        state.chat?.setInput(text);
      },
      onImported: () => safe(afterImport)(),
    });
  } catch (error) {
    state.modals = null;
    console.warn('[AILimit] modals.js', error);
  }
}

async function afterImport() {
  state.gh = null;
  state.keyCache = null;
  const { listProjects } = await db();
  const projects = await listProjects();
  if (projects.length) await activateProject(projects[0].id);
  await renderKeys();
  await renderProjects();
  await renderFiles();
}

/* ---------------------------------------------------------------- запуск */

async function boot() {
  /* 1. Оболочка: вкладки и меню — до IndexedDB, сети и модулей */
  bindShell();

  try {
    switchTab(state.tab);
  } catch (error) {
    console.warn('[AILimit] tabs', error);
  }

  /* 2. Дополнительные модули — каждый в своём try/catch */
  await mountModules();

  /* 3. Хранилище */
  try {
    const { openDB } = await db();
    await openDB();
  } catch (error) {
    showBanner(error, 'db.js (IndexedDB)');
  }

  /* 4. Данные */
  try {
    const { listProjects } = await db();
    const projects = await listProjects();
    let stored = '';
    try {
      stored = localStorage.getItem(ACTIVE_PROJECT) || '';
    } catch (_) {
      stored = '';
    }
    const target = projects.find((project) => project.id === stored) || projects[0] || null;
    if (target) {
      await activateProject(target.id);
    } else {
      updateHeader();
      await refreshBudget();
      state.chat?.render([]);
    }
  } catch (error) {
    showBanner(error, 'listProjects');
  }

  try {
    await renderProjects();
  } catch (error) {
    console.warn('[AILimit] projects', error);
  }
  try {
    await renderKeys();
  } catch (error) {
    console.warn('[AILimit] keys', error);
  }

  if (state.bindFailures.length) {
    console.warn('[AILimit] не привязаны:', state.bindFailures.join(', '));
  }
}

window.addEventListener('error', (event) => showBanner(event?.error || event?.message, 'window.error'));
window.addEventListener('unhandledrejection', (event) => showBanner(event?.reason, 'unhandledrejection'));

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { boot().catch((error) => showBanner(error, 'boot')); }, { once: true });
} else {
  boot().catch((error) => showBanner(error, 'boot'));
}
