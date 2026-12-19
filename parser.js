/* =========================================================================
 * parser.js — разбор ответов нейросети и Diff Guard для AILimit
 *  • строгие XML-теги верхнего уровня, устойчивые к кавычкам и обрывам
 *  • генератор осмысленного сообщения коммита из <summary>
 *  • адаптивный Diff Guard по пресету строгости проекта
 * ========================================================================= */

export const PARSER_TAGS = Object.freeze(['plan', 'summary', 'architecture', 'devlog', 'file']);

const RANK = Object.freeze({ ok: 0, note: 1, confirm: 2, block: 3 });

const LANG_BY_EXT = Object.freeze({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'tsx',
  json: 'json', css: 'css', html: 'html', md: 'markdown', yml: 'yaml', yaml: 'yaml',
  py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', sh: 'bash', xml: 'xml',
});

const TAG_RE = /<\s*(\/?)\s*(plan|summary|architecture|devlog|file)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;

/* ------------------------------------------------------------ утилиты */

export function sanitizePath(value) {
  let path = String(value || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/{2,}/g, '/');
  if (!path) return '';
  if (/^[a-zA-Z]:\//.test(path)) return '';
  if (/(^|\/)\.\.(\/|$)/.test(path)) return '';
  return path.replace(/\/+$/, '');
}

export function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttributes(raw = '') {
  const attrs = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? '').trim();
  }
  return attrs;
}

function normalizeLang(language, path) {
  const value = String(language || '').toLowerCase().replace(/^\./, '');
  if (value) return LANG_BY_EXT[value] || value;
  const ext = String(path || '').split('.').pop().toLowerCase();
  return LANG_BY_EXT[ext] || '';
}

function detectPathHint(body) {
  const match = String(body || '').match(/^\s*(?:\/\/|#|\/\*|<!--)\s*(?:file|path|файл)\s*[:=]\s*([^\s*<>]+)/i);
  return match ? sanitizePath(match[1]) : '';
}

function finalizeFile(attrs, rawBody, truncated = false) {
  const path = sanitizePath(attrs.path || attrs.file || attrs.name || attrs.filename || '') || detectPathHint(rawBody);
  if (!path) return null;

  let body = String(rawBody || '').replace(/^\s*\n+/, '');
  let language = String(attrs.lang || attrs.language || '').trim();
  const fence = body.match(/^\s*```([^\n`]*)\n/);
  const openFence = !fence && /^\s*```/.test(body);

  if (fence) {
    language = language || fence[1].trim().split(/\s+/)[0];
    body = body.slice(fence[0].length).replace(/\n?```\s*$/, '');
  }

  return {
    path,
    content: body.replace(/\s+$/, ''),
    language: normalizeLang(language, path),
    incomplete: Boolean(truncated) || openFence,
  };
}

function extractFencedFiles(text, out) {
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const info = match[1].trim();
    const pathMatch = info.match(/([\w./-]+\.[A-Za-z0-9]{1,8})/);
    const path = pathMatch ? sanitizePath(pathMatch[1]) : '';
    if (!path) continue;
    out.files.push({
      path,
      content: match[2].replace(/\s+$/, ''),
      language: normalizeLang(info.split(/\s+/)[0], path),
      incomplete: false,
    });
  }
  if (out.files.length) out.warnings.push(`Файлы извлечены из markdown-блоков: ${out.files.length}`);
}

/* ------------------------------------------------------------ парсинг */

export function parseAiResponse(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  const out = {
    plan: '', summary: '', architecture: '', devlog: '',
    files: [], raw: text, truncated: false, order: [], warnings: [], plain: false, trailing: '',
  };
  if (!text) {
    out.warnings.push('Пустой ответ модели');
    return out;
  }

  const chunks = { plan: [], summary: [], architecture: [], devlog: [] };
  let current = null;
  let last = 0;
  let seen = false;

  const closeCurrent = ({ truncated = false, closedBy = '' } = {}) => {
    if (!current) return;
    const body = current.parts.join('');
    if (current.name === 'file') {
      const file = finalizeFile(current.attrs, body, truncated);
      if (file) out.files.push(file);
      else out.warnings.push('Тег <file> без атрибута path — пропущен');
    } else {
      chunks[current.name].push(body.trim());
    }
    if (truncated) {
      out.truncated = true;
      if (current.name === 'file') out.warnings.push('Тег <file> оборван — файл помечен неполным');
    } else if (closedBy) {
      out.warnings.push(`Тег <${current.name}> не был закрыт перед <${closedBy}>`);
    }
    current = null;
  };

  TAG_RE.lastIndex = 0;
  let match;
  while ((match = TAG_RE.exec(text)) !== null) {
    seen = true;
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    const attrs = parseAttributes(match[3] || '');
    const chunk = text.slice(last, match.index);

    if (current) current.parts.push(chunk);
    else if (!closing && chunk.trim()) out.trailing = out.trailing ? `${out.trailing}\n${chunk.trim()}` : chunk.trim();

    if (!closing) {
      if (current) closeCurrent({ closedBy: name });
      current = { name, attrs, parts: [] };
      out.order.push(name);
    } else if (current && current.name === name) {
      closeCurrent({});
    } else {
      out.warnings.push(`Лишний закрывающий тег </${name}>`);
    }
    last = TAG_RE.lastIndex;
  }

  const tail = text.slice(last);
  if (current) {
    current.parts.push(tail);
    closeCurrent({ truncated: true });
  } else if (tail.trim()) {
    out.trailing = out.trailing ? `${out.trailing}\n${tail.trim()}` : tail.trim();
  }

  out.plan = chunks.plan.join('\n\n').trim();
  out.summary = chunks.summary.join('\n\n').trim();
  out.architecture = chunks.architecture.join('\n\n').trim();
  out.devlog = chunks.devlog.join('\n\n').trim();

  if (!seen) {
    out.plain = true;
    out.summary = text;
    out.warnings.push('Теги не найдены — ответ принят как свободный текст');
    extractFencedFiles(text, out);
  }

  const unique = new Map();
  out.files.forEach((file) => {
    if (file && file.path) unique.set(file.path, file);
  });
  out.files = [...unique.values()];

  if (!out.summary && !out.plan && !out.files.length && out.trailing) out.summary = out.trailing;
  return out;
}

/* ------------------------------------------------------------ коммит */

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)($[^)]*$)?!?:\s*/i;
const PLACEHOLDER = /^(update|updates|updated|change|changes|fix|fixes|patch|wip|обновление|обновлено|изменения|правки|фикс|работа|правка)$/i;

function firstSentence(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  const match = value.match(/^(.{3,240}?[.!?…])(?:\s|$)/);
  return (match ? match[1] : value.split('\n')[0]).replace(/[.!?…]+$/, '').trim();
}

function detectType(subject, files, plan) {
  const text = `${subject} ${plan || ''}`;
  if (/(^|\s)(fix|bug|исправ|баг|hotfix|ошибк)/i.test(text)) return 'fix';
  if (/(тест|test|spec)/i.test(text)) return 'test';
  if (/(докум|readme|docs)/i.test(text)) return 'docs';
  if (/(рефактор|refactor|перепис|структур)/i.test(text)) return 'refactor';
  if (/(стил|css|оформлен|верстк|вёрстк)/i.test(text)) return 'style';
  if (/(сборк|workflow|ci|deploy|apk)/i.test(text)) return 'build';
  if (/(добав|нов|add|new|implement|реализ)/i.test(text)) return 'feat';
  if (files.length && files.every((file) => /\.(md|txt|rst)$/i.test(file))) return 'docs';
  return 'chore';
}

function detectScope(files) {
  if (!files.length) return '';
  const dirs = files.map((file) => file.split('/').slice(0, -1).join('/'));
  const common = dirs.every((dir) => dir && dir === dirs[0]) ? dirs[0] : '';
  const raw = common || files[0].split('/').pop().replace(/\.[^.]+$/, '');
  return /^[a-z0-9._-]{2,16}$/i.test(raw) ? raw.toLowerCase() : '';
}

function derivedSubject(files, plan) {
  const names = files.slice(0, 3).map((file) => file.split('/').pop()).filter(Boolean);
  const planLine = firstSentence(stripMarkdown(plan));
  if (planLine.length >= 8 && !PLACEHOLDER.test(planLine)) return planLine.slice(0, 60);
  if (names.length) return `правки в ${names.join(', ')}`;
  return 'автоматический коммит AILimit';
}

export function commitMessage(summaryOrResult, { maxLength = 72, scope = '' } = {}) {
  const input = typeof summaryOrResult === 'string' ? { summary: summaryOrResult } : (summaryOrResult || {});
  const files = (Array.isArray(input.files) ? input.files : [])
    .map((file) => (typeof file === 'string' ? file : file?.path))
    .filter(Boolean);

  const summary = stripMarkdown(input.summary || '');
  const conventional = summary.match(CONVENTIONAL);
  let type = conventional ? conventional[1].toLowerCase() : '';

  let subject = conventional ? summary.slice(conventional[0].length) : summary;
  subject = firstSentence(subject);

  if (!subject || PLACEHOLDER.test(subject)) {
    type = '';
    subject = derivedSubject(files, input.plan);
  }
  if (!type) type = detectType(subject, files, input.plan);

  const targetScope = scope || detectScope(files);
  const message = `${type}${targetScope ? `(${targetScope})` : ''}: ${subject}`;
  return message.length > maxLength ? `${message.slice(0, maxLength - 1).trimEnd()}…` : message;
}

/* ------------------------------------------------------------ Diff Guard */

export const DIFF_PRESETS = Object.freeze({
  prototype: Object.freeze({
    id: 'prototype', label: 'Прототип',
    softDeletionPercent: 70, confirmDeletionPercent: 101, blockDeletionPercent: 101,
    maxFileBytes: 500_000, blockOnTruncated: false,
  }),
  standard: Object.freeze({
    id: 'standard', label: 'Стандарт',
    softDeletionPercent: 20, confirmDeletionPercent: 35, blockDeletionPercent: 95,
    maxFileBytes: 300_000, blockOnTruncated: false,
  }),
  strict: Object.freeze({
    id: 'strict', label: 'Строгий',
    softDeletionPercent: 5, confirmDeletionPercent: 15, blockDeletionPercent: 50,
    maxFileBytes: 150_000, blockOnTruncated: true,
  }),
});

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

export function meaningfulLines(code) {
  return String(code || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^(\/\/|#|\*|\/\*|\*\/|<!--|-->)/.test(line));
}

export function diffStats(before = '', after = '') {
  const beforeLines = meaningfulLines(before);
  const afterLines = meaningfulLines(after);
  const bag = new Map();
  afterLines.forEach((line) => bag.set(line, (bag.get(line) || 0) + 1));

  let removed = 0;
  beforeLines.forEach((line) => {
    const count = bag.get(line) || 0;
    if (count > 0) bag.set(line, count - 1);
    else removed += 1;
  });

  const previousLines = beforeLines.length;
  const nextLines = afterLines.length;
  const added = Math.max(0, nextLines - (previousLines - removed));
  const deletionPercent = previousLines === 0 ? 0 : Math.round((removed / previousLines) * 1000) / 10;

  return {
    previousLines,
    nextLines,
    removed,
    added,
    deletionPercent,
    bytesBefore: byteLength(before),
    bytesAfter: byteLength(after),
    delta: nextLines - previousLines,
  };
}

export function evaluateDiff({
  path = '', before = '', after = '', preset = 'standard', truncated = false, isNew = false,
} = {}) {
  const rules = DIFF_PRESETS[preset] || DIFF_PRESETS.standard;
  const stats = diffStats(before, after);
  const issues = [];
  let level = 'ok';

  const raise = (candidate) => {
    if (RANK[candidate] > RANK[level]) level = candidate;
  };

  if (!isNew && stats.bytesBefore > 0 && stats.bytesAfter === 0) {
    raise('block');
    issues.push('Итоговый файл пуст — весь код удалён');
  }
  if (truncated) {
    raise(rules.blockOnTruncated ? 'block' : 'confirm');
    issues.push('Ответ оборван по лимиту токенов — файл неполный');
  }
  if (stats.bytesAfter > rules.maxFileBytes) {
    raise(rules.blockOnTruncated ? 'block' : 'confirm');
    issues.push(`Файл слишком большой: ${Math.round(stats.bytesAfter / 1024)} КБ > ${Math.round(rules.maxFileBytes / 1024)} КБ`);
  }
  if (!isNew) {
    if (stats.deletionPercent >= rules.blockDeletionPercent) {
      raise('block');
      issues.push(`Удалено ${stats.deletionPercent}% кода — превышен жёсткий лимит`);
    } else if (stats.deletionPercent >= rules.confirmDeletionPercent) {
      raise(rules.id === 'prototype' ? 'note' : 'confirm');
      issues.push(`Удалено ${stats.deletionPercent}% кода — похоже на рефакторинг`);
    } else if (stats.deletionPercent >= rules.softDeletionPercent) {
      raise('note');
      issues.push(`Сокращение ${stats.deletionPercent}% — проверьте, не потерян ли код`);
    }
  }

  const actions = [];
  if (level === 'confirm') {
    actions.push(
      { id: 'confirm', label: 'Подтвердить рефакторинг', kind: 'primary' },
      { id: 'restore', label: 'Вернуть полный код', kind: 'ghost' },
    );
  } else if (level === 'block') {
    actions.push(
      { id: 'restore', label: 'Вернуть полный код', kind: 'primary' },
      { id: 'confirm', label: 'Подтвердить всё равно', kind: 'ghost' },
    );
  }

  return {
    path,
    preset: rules.id,
    presetLabel: rules.label,
    level,
    blocking: level === 'block',
    requiresConfirmation: level === 'confirm',
    stats,
    issues,
    actions,
    message: formatGuard({ path, stats, issues }),
  };
}

export function evaluateChanges({ files = [], previous = {}, preset = 'standard' } = {}) {
  const items = (Array.isArray(files) ? files : []).map((file) => {
    const before = previous[file?.path];
    return evaluateDiff({
      path: file?.path || '',
      before: typeof before === 'string' ? before : '',
      after: file?.content || '',
      preset,
      truncated: Boolean(file?.incomplete || file?.truncated),
      isNew: typeof before !== 'string',
    });
  });

  const level = items.reduce((acc, item) => (RANK[item.level] > RANK[acc] ? item.level : acc), 'ok');
  const blocking = items.filter((item) => item.level === 'block');
  const confirming = items.filter((item) => item.level === 'confirm');

  return {
    preset,
    level,
    items,
    blocking,
    confirming,
    canCommit: blocking.length === 0 && confirming.length === 0,
    requiresConfirmation: blocking.length === 0 && confirming.length > 0,
    actions: confirming[0]?.actions || blocking[0]?.actions || [],
  };
}

export function formatGuard(verdict = {}) {
  const stats = verdict.stats || {};
  const head = `${verdict.path || 'файл'}: ${stats.previousLines || 0} → ${stats.nextLines || 0} строк, -${stats.deletionPercent ?? 0}%`;
  const body = (verdict.issues || []).join('; ');
  return body ? `${head}. ${body}` : head;
}

export function needsConfirmation(verdict) {
  return Boolean(verdict && (verdict.requiresConfirmation || verdict.blocking));
}
