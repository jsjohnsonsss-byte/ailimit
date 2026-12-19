/* =========================================================================
 * sessions.js — ветки чата (сессии) внутри проекта
 * ========================================================================= */

import {
  clearMessages,
  createSession,
  deleteSession,
  listMessages,
  listSessions,
  updateSession,
} from './db.js';
import { confirmDialog, openModal, promptDialog } from './modals.js';

const $ = (id) => document.getElementById(id);
const ACTIVE_PREFIX = 'ailimit:active:';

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

function timeLabel(ts) {
  const date = new Date(Number(ts) || Date.now());
  try {
    return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
  } catch (_) {
    return '';
  }
}

function condense(text, max) {
  const clean = String(text || '')
    .replace(/<file[^>]*>[\s\S]*?<\/file>/gi, '[файл]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function radioRow(name, value, title, hint, checked, disabled) {
  const label = node('label', 'list-item');
  const input = node('input');
  input.type = 'radio';
  input.name = name;
  input.value = value;
  input.checked = Boolean(checked);
  input.disabled = Boolean(disabled);
  input.style.marginRight = '8px';
  label.appendChild(input);
  const main = node('div', 'list-item__main');
  main.appendChild(node('span', '', title));
  main.appendChild(node('span', 'list-item__sub', hint));
  label.appendChild(main);
  if (disabled) label.style.opacity = '0.5';
  return label;
}

function newChatDialog({ previous = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal({
      title: 'Новый чат',
      render(body) {
        const titleField = node('div', 'field');
        titleField.appendChild(node('label', '', 'Название ветки'));
        const input = node('input');
        input.type = 'text';
        input.id = 'new-chat-title';
        input.maxLength = 80;
        input.placeholder = 'Например: Рефакторинг github.js';
        titleField.appendChild(input);
        body.appendChild(titleField);

        const seedField = node('div', 'field');
        seedField.appendChild(node('label', '', 'С чего начать'));
        seedField.appendChild(radioRow(
          'new-chat-seed', 'blank', 'Чистый лист',
          'Только карта ARCHITECTURE.md и журнал DEVLOG.md', true, false,
        ));
        seedField.appendChild(radioRow(
          'new-chat-seed', 'resume', 'С кратким резюме прошлого чата',
          previous ? `Контекст ветки «${previous.title || 'Новый чат'}»` : 'Прошлых чатов нет — будет чистый лист',
          false, !previous,
        ));
        body.appendChild(seedField);
        setTimeout(() => input.focus(), 80);
      },
      actions: [
        { id: 'cancel', label: 'Отмена', kind: 'ghost', onClick: () => finish(null) },
        {
          id: 'create',
          label: 'Создать',
          kind: 'primary',
          onClick: ({ body }) => {
            const title = String(body.querySelector('#new-chat-title')?.value || '').trim();
            const seed = body.querySelector('input[name="new-chat-seed"]:checked')?.value || 'blank';
            finish({ title, mode: seed });
          },
        },
      ],
      onClose: () => finish(null),
    });
  });
}

export function mountSessions(options = {}) {
  const getProjectId = typeof options.getProjectId === 'function' ? options.getProjectId : () => '';
  const notify = typeof options.onSessionChange === 'function' ? options.onSessionChange : () => {};
  const toast = typeof options.toast === 'function' ? options.toast : toastDefault;
  const closeDrawer = typeof options.closeDrawer === 'function' ? options.closeDrawer : () => {};

  let projectId = '';
  let activeId = '';
  let sessions = [];

  const holder = (() => {
    const drawer = $('drawer');
    if (!drawer) return null;
    const existing = document.getElementById('sessions-list');
    if (existing) return existing;
    const nav = drawer.querySelector('.drawer-nav');
    if (!nav) return null;
    const label = node('p', 'panel-path', 'Ветки чата');
    label.style.margin = '12px 4px 4px';
    const list = node('div', 'list');
    list.id = 'sessions-list';
    nav.appendChild(label);
    nav.appendChild(list);
    return list;
  })();

  function activeKey(id) {
    return `${ACTIVE_PREFIX}${id || 'none'}`;
  }

  function readActive(id) {
    try {
      return localStorage.getItem(activeKey(id)) || '';
    } catch (_) {
      return '';
    }
  }

  function writeActive(id, sessionId) {
    try {
      localStorage.setItem(activeKey(id), String(sessionId || ''));
    } catch (_) {
      /* noop */
    }
  }

  async function buildSeed(session, limit = 8) {
    const messages = await listMessages(session.id);
    const picked = messages.filter((item) => item.role === 'user' || item.role === 'assistant').slice(-limit);
    if (!picked.length) return '';
    return picked
      .map((item) => `${item.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${condense(item.content, 220)}`)
      .join('\n')
      .slice(0, 2200);
  }

  function item(session) {
    const row = node('div', 'list-item');
    if (session.id === activeId) row.classList.add('is-active');
    row.tabIndex = 0;

    const main = node('div', 'list-item__main');
    main.appendChild(node('span', '', session.title || 'Новый чат'));
    const parts = [
      session.mode === 'master' ? 'Мастер' : 'Эконом',
      `${session.messageCount || 0} сообщ.`,
      timeLabel(session.updatedAt),
    ];
    main.appendChild(node('span', 'list-item__sub', parts.join(' · ')));
    row.appendChild(main);

    const menu = node('button', 'icon-btn', '⋮');
    menu.type = 'button';
    menu.setAttribute('aria-label', 'Действия с веткой');
    menu.style.width = '28px';
    menu.style.height = '28px';
    menu.style.fontSize = '15px';
    menu.addEventListener('click', (event) => {
      event.stopPropagation();
      openMenu(session);
    });
    row.appendChild(menu);

    row.addEventListener('click', () => select(session.id));
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        select(session.id);
      }
    });
    return row;
  }

  function renderList() {
    if (!holder) return;
    holder.replaceChildren();
    if (!sessions.length) {
      holder.appendChild(node('p', 'panel-path', 'Веток нет — создайте новый чат.'));
      return;
    }
    sessions.forEach((session) => holder.appendChild(item(session)));
  }

  async function refresh(id = projectId) {
    projectId = String(id || getProjectId() || '');
    if (!projectId) {
      sessions = [];
      activeId = '';
      renderList();
      return { projectId, sessions: [], activeId: '' };
    }
    sessions = await listSessions(projectId);
    const stored = readActive(projectId);
    if (sessions.length) {
      activeId = sessions.some((session) => session.id === stored) ? stored : sessions[0].id;
      writeActive(projectId, activeId);
    } else {
      activeId = '';
    }
    renderList();
    return { projectId, sessions, activeId };
  }

  function select(sessionId) {
    const session = sessions.find((item2) => item2.id === sessionId);
    if (!session) return null;
    activeId = session.id;
    writeActive(projectId, activeId);
    renderList();
    notify({ type: 'select', projectId, session });
    return session;
  }

  async function createNew() {
    if (!projectId) {
      toast('Сначала выберите проект', 'error');
      return null;
    }
    const previous = sessions.find((session) => session.id === activeId) || sessions[0] || null;
    const answer = await newChatDialog({ previous });
    if (!answer) return null;

    const seed = answer.mode === 'resume' && previous ? await buildSeed(previous) : '';
    const title = answer.title
      || (seed && previous ? `Продолжение «${String(previous.title || 'чат').slice(0, 40)}»` : 'Новый чат');

    let session = await createSession(projectId, { title: title.slice(0, 80), mode: previous?.mode || 'economy' });
    if (seed) session = await updateSession(session.id, { meta: { seed } });

    activeId = session.id;
    writeActive(projectId, session.id);
    await refresh(projectId);
    notify({ type: 'create', projectId, session, resumed: Boolean(seed) });
    return session;
  }

  async function rename(session) {
    const value = await promptDialog({
      title: 'Переименовать ветку',
      label: 'Название',
      value: session.title || '',
      confirmLabel: 'Сохранить',
    });
    if (value === null) return null;
    const title = String(value).trim();
    if (!title) return null;
    const updated = await updateSession(session.id, { title: title.slice(0, 80) });
    await refresh(projectId);
    notify({ type: 'update', projectId, session: updated });
    return updated;
  }

  async function clearBranch(session) {
    const ok = await confirmDialog({
      title: 'Очистить ветку',
      message: `Удалить все сообщения ветки «${session.title || 'Новый чат'}»? Снапшоты и коммиты останутся.`,
      confirmLabel: 'Очистить',
      danger: true,
    });
    if (!ok) return false;
    await clearMessages(session.id);
    await refresh(projectId);
    const fresh = sessions.find((item2) => item2.id === session.id) || session;
    notify({ type: 'clear', projectId, session: fresh });
    return true;
  }

  async function remove(session) {
    if (sessions.length <= 1) {
      toast('Нельзя удалить единственную ветку', 'error');
      return false;
    }
    const ok = await confirmDialog({
      title: 'Удалить ветку',
      message: `Удалить «${session.title || 'Новый чат'}» вместе с сообщениями? Действие необратимо.`,
      confirmLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return false;
    const fallback = sessions.find((item2) => item2.id !== session.id);
    await deleteSession(session.id);
    if (activeId === session.id && fallback) writeActive(projectId, fallback.id);
    await refresh(projectId);
    notify({ type: 'delete', projectId, session });
    return true;
  }

  function openMenu(session) {
    openModal({
      title: session.title || 'Ветка чата',
      render(body, modal) {
        const info = node('p', 'panel-path', [
          session.mode === 'master' ? 'Мастер' : 'Эконом',
          `${session.messageCount || 0} сообщ.`,
          timeLabel(session.updatedAt),
        ].join(' · '));
        body.appendChild(info);

        const list = node('div', 'list');
        const entries = [
          ['Переключиться на эту ветку', () => { modal.close(); select(session.id); }],
          ['Переименовать', () => { modal.close(); rename(session); }],
          ['Очистить сообщения', () => { modal.close(); clearBranch(session); }],
          ['Удалить ветку', () => { modal.close(); remove(session); }, true],
        ];
        entries.forEach(([label, handler, danger]) => {
          const entry = button('list-item', label, handler);
          if (danger) entry.style.color = 'var(--danger)';
          list.appendChild(entry);
        });
        body.appendChild(list);
      },
    });
  }

  async function openArchive() {
    if (!projectId) {
      toast('Сначала выберите проект', 'error');
      return;
    }
    const rows = await listSessions(projectId);
    openModal({
      title: 'Архив чатов',
      render(body, modal) {
        body.appendChild(node('p', 'panel-path', `Проект: ${projectId} · веток: ${rows.length}`));
        if (!rows.length) {
          body.appendChild(node('p', 'panel-path', 'Сохранённых веток нет.'));
          return;
        }
        const list = node('div', 'list');
        rows.forEach((session) => {
          const row = node('div', 'list-item');
          const main = node('div', 'list-item__main');
          main.appendChild(node('span', '', session.title || 'Новый чат'));
          main.appendChild(node('span', 'list-item__sub', [
            `${session.messageCount || 0} сообщ.`,
            timeLabel(session.updatedAt),
            session.meta?.seed ? 'с резюме' : 'чистый',
          ].join(' · ')));
          row.appendChild(main);
          row.appendChild(button('ctrl-btn', 'Открыть', () => {
            modal.close();
            select(session.id);
          }));
          list.appendChild(row);
        });
        body.appendChild(list);
      },
    });
  }

  async function ensureSession(id = null) {
    const target = String(id || getProjectId() || '');
    if (!target) return null;
    projectId = target;
    const rows = await listSessions(projectId);
    if (!rows.length) {
      const session = await createSession(projectId, { title: 'Новый чат', mode: 'economy' });
      activeId = session.id;
      writeActive(projectId, session.id);
      await refresh(projectId);
      notify({ type: 'create', projectId, session, resumed: false });
      return session;
    }
    await refresh(projectId);
    return sessions.find((session) => session.id === activeId) || sessions[0] || null;
  }

  $('btn-new-chat')?.addEventListener('click', async () => {
    await createNew();
    closeDrawer();
  });
  $('btn-archive')?.addEventListener('click', () => openArchive());

  return {
    refresh,
    ensureSession,
    select,
    createNew,
    rename,
    clearBranch,
    remove,
    openMenu,
    openArchive,
    getActiveSession: () => sessions.find((session) => session.id === activeId) || null,
    getActiveSessionId: () => activeId,
    getProjectId: () => projectId,
    list: () => sessions.slice(),
  };
}
