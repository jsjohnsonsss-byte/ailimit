/* =========================================================================
 * chat-ui.js — лента чата и управление вводом AILimit
 * ========================================================================= */

import { estimateTokens } from './ai.js';
import { parseAiResponse } from './parser.js';

const $ = (id) => document.getElementById(id);
const MAX_RENDERED = 30;
const DRAFT_PREFIX = 'ailimit:draft:';
const COARSE = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(pointer: coarse)').matches
  : false;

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

function formatCount(value) {
  const number = Number(value) || 0;
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`;
  if (number >= 1000) return `${(number / 1000).toFixed(1)}k`;
  return String(number);
}

function timeLabel(ts) {
  const date = new Date(Number(ts) || Date.now());
  try {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  } catch (_) {
    return '';
  }
}

function roleClass(role) {
  if (role === 'user') return 'user';
  if (role === 'assistant') return 'ai';
  return 'system';
}

/* ------------------------------------------------------------ контент */

function appendText(container, text) {
  String(text || '')
    .split(/\n{2,}/)
    .forEach((block) => {
      const value = block.trim();
      if (!value) return;
      const paragraph = node('p', '', value);
      paragraph.style.whiteSpace = 'pre-wrap';
      container.appendChild(paragraph);
    });
}

function appendCollapsible(container, title, value, open = false) {
  const details = node('details', 'spoiler');
  if (open) details.open = true;
  details.appendChild(node('summary', '', title));
  const body = node('div', 'spoiler-body');
  const inner = node('div');
  const paragraph = node('p', '', String(value || ''));
  paragraph.style.whiteSpace = 'pre-wrap';
  paragraph.style.padding = '10px';
  paragraph.style.margin = '0';
  inner.appendChild(paragraph);
  body.appendChild(inner);
  details.appendChild(body);
  container.appendChild(details);
}

function appendCode(container, { label = '', lang = '', value = '', open = false } = {}) {
  const details = node('details', 'spoiler');
  if (open) details.open = true;
  const title = label && lang ? `${label} · ${lang}` : (label || lang || 'код');
  details.appendChild(node('summary', '', title));
  const body = node('div', 'spoiler-body');
  const inner = node('div');
  const pre = node('pre');
  pre.appendChild(node('code', '', String(value || '').replace(/\s+$/, '')));
  inner.appendChild(pre);
  body.appendChild(inner);
  details.appendChild(body);
  container.appendChild(details);
}

const FENCE_RE = /```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g;

function splitSegments(text) {
  const source = String(text || '');
  const segments = [];
  let last = 0;
  let match;
  FENCE_RE.lastIndex = 0;
  while ((match = FENCE_RE.exec(source)) !== null) {
    if (match.index > last) segments.push({ type: 'text', value: source.slice(last, match.index) });
    const closed = match[0].endsWith('```');
    segments.push({
      type: 'code',
      lang: String(match[1] || '').trim().split(/\s+/)[0] || '',
      value: match[2],
      open: !closed,
    });
    last = FENCE_RE.lastIndex;
    if (!closed) break;
  }
  if (last < source.length) segments.push({ type: 'text', value: source.slice(last) });
  return segments.filter((segment) => segment.type === 'code' || segment.value.trim());
}

function renderLoose(container, text) {
  splitSegments(text).forEach((segment) => {
    if (segment.type === 'code') appendCode(container, { lang: segment.lang, value: segment.value, open: segment.open });
    else appendText(container, segment.value);
  });
}

/* ------------------------------------------------------------ действия */

function buildUserActions(message, ctx) {
  const row = node('div', 'msg__meta');
  row.appendChild(node('span', '', timeLabel(message.createdAt)));
  row.appendChild(button('ctrl-btn', 'Копировать', async () => {
    try {
      await navigator.clipboard.writeText(String(message.content || ''));
      ctx.toast('Скопировано', 'ok');
    } catch (_) {
      ctx.toast('Копирование недоступно', 'error');
    }
  }));
  row.appendChild(button('ctrl-btn', 'Редактировать', () => {
    ctx.setInput(String(message.content || ''));
    ctx.handlers.onEdit?.(message);
  }));
  return row;
}

function buildDiffCard(message, ctx) {
  const meta = message.meta;
  if (!meta || typeof meta !== 'object') return null;
  const files = Array.isArray(meta.files) ? meta.files : [];
  const guard = meta.guard || null;
  if (!files.length && !guard) return null;

  const status = meta.status || (meta.commit ? 'applied' : 'pending');
  const details = node('details', 'spoiler');
  details.open = true;
  const label = guard?.presetLabel ? ` · ${guard.presetLabel}` : '';
  details.appendChild(node('summary', '', `Изменения: ${files.length} файл(ов)${label}`));

  const body = node('div', 'spoiler-body');
  const inner = node('div');
  inner.style.padding = '8px';

  if (guard && (guard.level !== 'ok' || (guard.issues || []).length)) {
    const badge = node('span', 'hint-chip', guard.message || `Diff Guard: ${guard.level}`);
    badge.style.display = 'inline-block';
    badge.style.marginBottom = '8px';
    badge.style.whiteSpace = 'normal';
    if (guard.level === 'block') badge.style.color = 'var(--danger)';
    else if (guard.level === 'confirm') badge.style.color = 'var(--warn)';
    inner.appendChild(badge);
  }

  if (files.length) {
    const list = node('div', 'list');
    files.slice(0, 40).forEach((file) => {
      const added = Number(file.added ?? file.stats?.added ?? 0);
      const removed = Number(file.removed ?? file.stats?.removed ?? 0);
      const level = file.level || file.guard?.level || 'ok';
      const row = node('div', 'list-item');
      const main = node('div', 'list-item__main');
      main.appendChild(node('span', '', file.path || 'файл'));
      main.appendChild(node('span', 'list-item__sub', `+${added} / −${removed} · ${level}`));
      row.appendChild(main);
      list.appendChild(row);
    });
    inner.appendChild(list);
  }

  const actions = node('div', 'msg__meta');
  actions.style.flexWrap = 'wrap';
  actions.style.marginTop = '8px';

  if (status === 'pending') {
    const apply = button('send-btn', 'Применить и запушить в GitHub', () => ctx.handlers.onApply?.(message));
    apply.style.minWidth = 'auto';
    apply.style.fontSize = '11.5px';
    actions.append(apply, button('ghost-btn', 'Отклонить', () => ctx.handlers.onReject?.(message)));
  } else if (status === 'applied') {
    const sha = meta.commit?.sha ? String(meta.commit.sha).slice(0, 7) : '';
    actions.appendChild(node('span', '', sha ? `Запушено · ${sha}` : 'Запушено в GitHub'));
    if (meta.commit?.url) {
      actions.appendChild(button('ctrl-btn', 'Открыть коммит', () => ctx.handlers.onOpenLink?.(meta.commit.url)));
    }
    actions.appendChild(button('ctrl-btn', 'Откатить коммит (Rollback)', () => ctx.handlers.onRollback?.(message)));
  } else if (status === 'rejected') {
    actions.appendChild(node('span', '', 'Отклонено'));
    actions.appendChild(button('ctrl-btn', 'Повторить', () => ctx.handlers.onRepeat?.(message)));
  }

  inner.appendChild(actions);
  body.appendChild(inner);
  details.appendChild(body);
  return details;
}

function buildAssistantActions(message, ctx) {
  const row = node('div', 'msg__meta');
  const parts = [
    message.model ? String(message.model) : '',
    timeLabel(message.createdAt),
    message.tokens ? `${formatCount(message.tokens)} т.` : '',
  ].filter(Boolean);
  row.appendChild(node('span', '', parts.join(' · ')));
  row.appendChild(button('ctrl-btn', 'Повторить', () => ctx.handlers.onRepeat?.(message)));
  row.appendChild(button('ctrl-btn', 'Копировать', async () => {
    try {
      await navigator.clipboard.writeText(String(message.content || ''));
      ctx.toast('Скопировано', 'ok');
    } catch (_) {
      ctx.toast('Копирование недоступно', 'error');
    }
  }));
  return row;
}

function buildMessage(message, ctx) {
  const wrap = node('article', `msg msg--${roleClass(message.role)}`);
  if (message.id) wrap.dataset.id = message.id;
  if (message.error) wrap.classList.add('msg--error');

  const body = node('div', 'msg__body');
  const content = String(message.content || '');

  if (content && message.role === 'assistant') {
    const parsed = parseAiResponse(content);
    const structured = !parsed.plain && Boolean(parsed.summary || parsed.plan || parsed.files.length || parsed.architecture || parsed.devlog);
    if (structured) {
      if (parsed.summary) appendText(body, parsed.summary);
      if (parsed.plan) appendCollapsible(body, 'План работ', parsed.plan);
      if (parsed.architecture) appendCollapsible(body, 'ARCHITECTURE.md', parsed.architecture);
      if (parsed.devlog) appendCollapsible(body, 'DEVLOG.md', parsed.devlog);
      parsed.files.forEach((file) => appendCode(body, {
        label: file.path,
        lang: file.language,
        value: file.content,
        open: file.incomplete,
      }));
      if (parsed.trailing) appendText(body, parsed.trailing);
      if (parsed.truncated) {
        const hint = node('p', 'field__hint', 'Ответ оборван по лимиту токенов');
        hint.style.color = 'var(--warn)';
        body.appendChild(hint);
      }
    } else {
      renderLoose(body, content);
    }
  } else if (content) {
    renderLoose(body, content);
  } else if (message.role === 'assistant') {
    body.appendChild(node('p', '', '(пустой ответ)'));
  }
  wrap.appendChild(body);

  if (message.reasoning) {
    const details = node('details', 'spoiler');
    details.appendChild(node('summary', '', 'Рассуждения модели'));
    const container = node('div', 'spoiler-body');
    const inner = node('div');
    const paragraph = node('p', '', String(message.reasoning));
    paragraph.style.whiteSpace = 'pre-wrap';
    paragraph.style.padding = '10px';
    paragraph.style.margin = '0';
    inner.appendChild(paragraph);
    container.appendChild(inner);
    details.appendChild(container);
    wrap.appendChild(details);
  }

  if (message.role === 'user') {
    wrap.appendChild(buildUserActions(message, ctx));
  } else if (message.role === 'assistant') {
    const card = buildDiffCard(message, ctx);
    if (card) wrap.appendChild(card);
    wrap.appendChild(buildAssistantActions(message, ctx));
  }
  return wrap;
}

/* ------------------------------------------------------------ монтирование */

export function mountChatUI(handlers = {}) {
  const refs = {
    feed: $('chat-feed'),
    empty: $('chat-empty'),
    composer: $('composer'),
    input: $('prompt-input'),
    expand: $('btn-expand-input'),
    modeSwitch: $('mode-switch'),
    files: $('btn-files'),
    tokens: $('token-counter'),
    send: $('btn-send'),
    stop: $('btn-stop'),
    fs: $('fullscreen-editor'),
    fsInput: $('prompt-full'),
    fsClose: $('btn-fs-close'),
    fsApply: $('btn-fs-apply'),
    fsClear: $('btn-fs-clear'),
    fsCounter: $('fs-counter'),
  };
  if (!refs.feed || !refs.input) return null;

  const state = { messages: [], limit: MAX_RENDERED, sessionId: '', busy: false, mode: 'economy' };
  let stageTimer = null;
  let stageNode = null;
  let stageBody = null;
  let stageText = '';

  const ctx = {
    handlers,
    toast: typeof handlers.toast === 'function' ? handlers.toast : toastDefault,
    setInput: (text) => setInput(text),
  };

  function scrollToBottom() {
    refs.feed.scrollTop = refs.feed.scrollHeight;
  }

  function render(list) {
    if (Array.isArray(list)) state.messages = list;
    const all = state.messages;
    const startIndex = Math.max(0, all.length - state.limit);
    const visible = all.slice(startIndex);
    const keepStage = stageNode && stageNode.parentNode === refs.feed;
    if (keepStage) stageNode.remove();

    Array.from(refs.feed.children).forEach((child) => {
      if (child !== refs.empty) child.remove();
    });

    if (startIndex > 0) {
      const more = button('ghost-btn', `Показать ранние сообщения (${startIndex})`, () => {
        state.limit += MAX_RENDERED;
        render();
      });
      more.style.alignSelf = 'center';
      more.style.margin = '4px auto';
      refs.feed.appendChild(more);
    }

    const fragment = document.createDocumentFragment();
    visible.forEach((message) => {
      try {
        fragment.appendChild(buildMessage(message, ctx));
      } catch (_) {
        /* одно битое сообщение не ломает ленту */
      }
    });
    refs.feed.appendChild(fragment);

    if (refs.empty) refs.empty.hidden = all.length > 0;
    if (keepStage) refs.feed.appendChild(stageNode);
    scrollToBottom();
  }

  function appendMessage(message) {
    if (!message) return;
    state.messages = [...state.messages, message];
    state.limit = Math.max(state.limit, MAX_RENDERED);
    render();
  }

  function updateMessage(message) {
    if (!message?.id) return;
    const index = state.messages.findIndex((item) => item.id === message.id);
    if (index === -1) state.messages = [...state.messages, message];
    else state.messages = state.messages.map((item, position) => (position === index ? message : item));
    render();
  }

  function removeMessage(id) {
    state.messages = state.messages.filter((item) => item.id !== id);
    render();
  }

  /* ------------------------------ поле ввода */

  function autosize() {
    refs.input.style.height = 'auto';
    const limit = Math.round(window.innerHeight * 0.38);
    refs.input.style.height = `${Math.min(refs.input.scrollHeight, limit)}px`;
  }

  function updateTokenCount() {
    const value = estimateTokens(refs.input.value);
    if (refs.tokens) {
      refs.tokens.textContent = formatCount(value);
      refs.tokens.title = `≈${value} токенов`;
    }
  }

  function draftKey() {
    return `${DRAFT_PREFIX}${state.sessionId || 'none'}`;
  }

  function saveDraft(value) {
    try {
      localStorage.setItem(draftKey(), value !== undefined ? String(value) : refs.input.value);
    } catch (_) {
      /* приватный режим */
    }
  }

  function clearDraft() {
    try {
      localStorage.removeItem(draftKey());
    } catch (_) {
      /* noop */
    }
  }

  function setSession(sessionId) {
    state.sessionId = String(sessionId || '');
    let draft = '';
    try {
      draft = localStorage.getItem(draftKey()) || '';
    } catch (_) {
      draft = '';
    }
    refs.input.value = draft;
    if (refs.fsInput) refs.fsInput.value = draft;
    autosize();
    updateTokenCount();
    updateFsCounter();
  }

  function setInput(text, focus = true) {
    refs.input.value = String(text ?? '');
    autosize();
    updateTokenCount();
    saveDraft();
    if (focus) focusInput();
  }

  function focusInput() {
    requestAnimationFrame(() => {
      try {
        refs.input.focus();
        const length = refs.input.value.length;
        refs.input.setSelectionRange(length, length);
      } catch (_) {
        /* noop */
      }
    });
  }

  async function submit() {
    if (state.busy) return;
    const text = refs.input.value.trim();
    if (!text) {
      focusInput();
      return;
    }
    refs.input.value = '';
    clearDraft();
    autosize();
    updateTokenCount();
    await handlers.onSend?.({ text, mode: state.mode });
  }

  /* ------------------------------ этапы */

  function showStage(text) {
    stageText = String(text || 'Работаю…');
    if (!stageNode) {
      stageNode = node('div', 'msg msg--ai msg--typing');
      stageBody = node('div', 'msg__body');
      stageNode.appendChild(stageBody);
    }
    const started = Date.now();
    if (stageBody) stageBody.textContent = `${stageText} · 0 с`;
    if (stageTimer) clearInterval(stageTimer);
    stageTimer = setInterval(() => {
      if (!stageBody) return;
      stageBody.textContent = `${stageText} · ${Math.round((Date.now() - started) / 1000)} с`;
    }, 1000);
    refs.feed.appendChild(stageNode);
    scrollToBottom();
  }

  function hideStage() {
    if (stageTimer) {
      clearInterval(stageTimer);
      stageTimer = null;
    }
    if (stageNode) stageNode.remove();
    stageNode = null;
    stageBody = null;
    stageText = '';
  }

  function setBusy(busy) {
    state.busy = Boolean(busy);
    if (refs.send) refs.send.hidden = state.busy;
    if (refs.stop) refs.stop.hidden = !state.busy;
  }

  /* ------------------------------ режим */

  function setMode(mode) {
    state.mode = mode === 'master' ? 'master' : 'economy';
    refs.modeSwitch?.querySelectorAll('.mode-btn').forEach((btn) => {
      const active = btn.dataset.mode === state.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    handlers.onModeChange?.(state.mode);
  }

  /* ------------------------------ полноэкранный редактор */

  function updateFsCounter() {
    if (refs.fsCounter && refs.fsInput) refs.fsCounter.textContent = String(refs.fsInput.value.length);
  }

  function openFullscreen() {
    if (!refs.fs || !refs.fsInput) return;
    refs.fsInput.value = refs.input.value;
    refs.fs.hidden = false;
    updateFsCounter();
    refs.fsInput.focus();
    const length = refs.fsInput.value.length;
    try {
      refs.fsInput.setSelectionRange(length, length);
    } catch (_) {
      /* noop */
    }
  }

  function closeFullscreen() {
    if (!refs.fs || !refs.fsInput) return;
    refs.input.value = refs.fsInput.value;
    refs.fs.hidden = true;
    autosize();
    updateTokenCount();
    saveDraft();
    focusInput();
  }

  /* ------------------------------ слушатели */

  refs.composer?.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });

  refs.input.addEventListener('input', () => {
    autosize();
    updateTokenCount();
    saveDraft();
  });

  refs.input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.shiftKey || COARSE) return;
    event.preventDefault();
    submit();
  });

  refs.expand?.addEventListener('click', openFullscreen);
  refs.fsClose?.addEventListener('click', closeFullscreen);
  refs.fsApply?.addEventListener('click', closeFullscreen);
  refs.fsClear?.addEventListener('click', () => {
    if (!refs.fsInput) return;
    refs.fsInput.value = '';
    updateFsCounter();
    saveDraft('');
    refs.fsInput.focus();
  });
  refs.fsInput?.addEventListener('input', () => {
    updateFsCounter();
    saveDraft(refs.fsInput.value);
  });
  refs.fsInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeFullscreen();
    }
  });

  refs.modeSwitch?.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });

  refs.files?.addEventListener('click', () => handlers.onFiles?.());

  refs.stop?.addEventListener('click', () => {
    hideStage();
    handlers.onStop?.();
  });

  document.querySelectorAll('.hint-chip[data-prompt]').forEach((chip) => {
    chip.addEventListener('click', () => setInput(chip.dataset.prompt || ''));
  });

  setMode('economy');
  setBusy(false);
  updateTokenCount();
  render([]);

  return {
    render,
    appendMessage,
    updateMessage,
    removeMessage,
    setSession,
    saveDraft,
    clearDraft,
    setBusy,
    showStage,
    hideStage,
    setMode,
    getMode: () => state.mode,
    setInput,
    getInput: () => refs.input.value,
    focusInput,
    openFullscreen,
    closeFullscreen,
    setTokenCount(value) {
      if (refs.tokens) refs.tokens.textContent = formatCount(value);
    },
    scrollToBottom,
    getSessionId: () => state.sessionId,
  };
}
