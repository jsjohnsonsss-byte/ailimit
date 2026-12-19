/* =========================================================================
 * advisor.js — ИИ-Диагност, Советник приоритетов, Улучшатель ТЗ
 *  • improvePrompt(): короткая идея → точное ТЗ (только карта + журнал)
 *  • diagnoseFailure(): сбой → «что пошло не так» + решения в 1 клик
 *  • advisePriorities(): состояние проекта + 3 следующих шага
 * ========================================================================= */

import { chatCompletion, resolveConnection } from './ai.js';
import { tariff } from './economy.js';
import { redactSecrets } from './net.js';

const IMPROVE_MAX_TOKENS = 1200;
const DIAG_MAX_TOKENS = 700;
const ADVISE_MAX_TOKENS = 1400;
const MAX_MEMORY_CHARS = 3500;

export const FIX_LABELS = Object.freeze({
  continue: 'Дописать оборванный файл',
  split: 'Разбить задачу на 2 простых шага',
  upgrade: 'Переключить на тариф Знаток и повторить',
  memory: 'Создать файлы памяти проекта',
  retry: 'Повторить запрос без изменений',
});

export const FAILURE_KINDS = Object.freeze([
  'empty-files', 'empty-answer', 'truncated', 'build-failed', 'network', 'diff-guard',
]);

const IMPROVE_SYSTEM = [
  'Ты — техлид. Превращаешь короткую идею пользователя в точное, компактное ТЗ для дешёвой модели-исполнителя.',
  'Пиши по-русски, без воды, без markdown-заголовков, максимум 12 строк.',
  'Обязательно укажи: какие конкретные файлы менять (из карты проекта), что именно в них сделать, какие связи затронуты,',
  'что обновить в ARCHITECTURE.md и какую строку добавить в DEVLOG.md.',
  'Требуй полные файлы без сокращений, заглушек и TODO. Никаких вопросов в ответе — только готовое ТЗ.',
].join('\n');

const DIAG_SYSTEM = [
  'Ты — диагностик сбоев AI-ассистента разработчика. Тебе дают факт сбоя и контекст.',
  'Ответ строго JSON без пояснений:',
  '{"cause":"конкретная причина на русском, 1–2 предложения","fixes":["continue","split","upgrade"]}',
  'Допустимые fixes: continue, split, upgrade, memory, retry. Выбери 1–3 самых полезных.',
].join('\n');

const ADVISE_SYSTEM = [
  'Ты — тимлид проекта. По карте ARCHITECTURE.md и журналу DEVLOG.md оцени состояние проекта.',
  'Ответ строго JSON без пояснений:',
  '{"state":"оценка текущего состояния, 1–2 предложения","bottlenecks":["узкое место 1","узкое место 2"],',
  '"steps":[{"title":"короткий заголовок","prompt":"готовое ТЗ для ассистента, 2–4 строки"}]}',
  'Ровно 3 шага, от самого приоритетного к менее важному.',
].join('\n');

const LOCAL_DIAGNOSIS = Object.freeze({
  'empty-files': {
    title: 'Модель не вернула файлов',
    cause: 'Ответ пришёл без тегов <file path="...">, поэтому коммитить нечего. Обычно это значит, что модель не поняла, какой файл менять, или ушла в рассуждения вместо кода.',
    fixes: ['split', 'upgrade'],
  },
  'empty-answer': {
    title: 'Пустой ответ модели',
    cause: 'В ответе нет ни текста, ни reasoning_content. Чаще всего это обрыв соединения или исчерпанный лимит ключа, а не ошибка в задаче.',
    fixes: ['retry', 'upgrade'],
  },
  truncated: {
    title: 'Ответ оборвался по лимиту токенов',
    cause: 'Модель не успела дописать последний файл: весь бюджет ушёл на рассуждения и предыдущие файлы. Уже закрытые файлы корректны, потерян только хвост последнего.',
    fixes: ['continue', 'split'],
  },
  'build-failed': {
    title: 'Сборка упала после коммита',
    cause: 'Код закоммичен, но проверка CI не прошла. Обычно причина в незакрытой зависимости, неверном импорте или синтаксисе после правки.',
    fixes: ['split', 'upgrade'],
  },
  network: {
    title: 'Сетевая ошибка шлюза',
    cause: 'Запрос не дошёл до модели или шлюз вернул ошибку. Задача не выполнена, повтор безопасен.',
    fixes: ['retry', 'upgrade'],
  },
  'diff-guard': {
    title: 'Diff Guard заблокировал изменения',
    cause: 'Модель удалила слишком большую часть кода файла — похоже на потерю логики при «оптимизации». Коммит остановлен до подтверждения.',
    fixes: ['split', 'upgrade'],
  },
});

/* ------------------------------------------------------------ утилиты */

function cheapConnection(project, key) {
  const connection = resolveConnection(project, key, { mode: 'economy' });
  if (!connection.model) connection.model = tariff('economy').models[0];
  return connection;
}

function trimMemory(value) {
  const text = String(value || '').trim();
  return text.length > MAX_MEMORY_CHARS ? `${text.slice(0, MAX_MEMORY_CHARS)}\n…(обрезано)` : text;
}

function parseJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

function normalizeFixes(list, fallback) {
  const allowed = new Set(Object.keys(FIX_LABELS));
  const picked = (Array.isArray(list) ? list : [])
    .map((item) => String(item || '').trim().toLowerCase())
    .filter((id) => allowed.has(id));
  const unique = [...new Set(picked)].slice(0, 3);
  const source = unique.length ? unique : fallback;
  return source.map((id) => ({ id, label: FIX_LABELS[id] || id }));
}

function projectFiles(architecture) {
  const matches = String(architecture || '').match(/[\w./-]+\.(?:m?js|ts|json|css|html|md|ya?ml|py)/g) || [];
  return [...new Set(matches)].slice(0, 8);
}

function localImprove(text, architecture, devlog) {
  const files = projectFiles(architecture);
  const target = files.length ? files.slice(0, 3).join(', ') : 'файлы, указанные в ARCHITECTURE.md';
  const lastDevlog = String(devlog || '').trim().split('\n').filter(Boolean).slice(-1)[0] || '';
  return [
    `Задача: ${String(text || '').trim()}`,
    '',
    `Файлы: ${target}.`,
    '- Сделать только описанное изменение, не переписывая остальную логику.',
    '- Вернуть файлы целиком, без сокращений, заглушек и TODO.',
    '- Обновить ARCHITECTURE.md, если меняются связи модулей.',
    `- Добавить строку в DEVLOG.md${lastDevlog ? ` после записи «${lastDevlog.slice(0, 60)}»` : ''}.`,
  ].join('\n');
}

/* ------------------------------------------------------------ улучшение ТЗ */

export async function improvePrompt({
  project, key, text, architecture = '', devlog = '', signal, onStage = () => {},
} = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, improved: raw, error: 'Пустой запрос', via: 'none' };

  let connection = null;
  try {
    connection = cheapConnection(project, key);
  } catch (error) {
    return { ok: true, improved: localImprove(raw, architecture, devlog), via: 'local', error: redactSecrets(error?.message || '') };
  }

  const prompt = [
    `Идея пользователя: ${raw}`,
    '',
    'ARCHITECTURE.md:',
    trimMemory(architecture) || '(файла ещё нет)',
    '',
    'DEVLOG.md:',
    trimMemory(devlog) || '(файла ещё нет)',
    '',
    'Верни только текст ТЗ.',
  ].join('\n');

  onStage({ stage: 'improve', message: 'Улучшаю ТЗ…' });
  try {
    const result = await chatCompletion({
      connection,
      messages: [
        { role: 'system', content: IMPROVE_SYSTEM },
        { role: 'user', content: redactSecrets(prompt) },
      ],
      maxTokens: IMPROVE_MAX_TOKENS,
      temperature: 0.2,
      signal,
      timeoutMs: 90_000,
    });
    if (!result.ok) throw new Error(result.error);
    const improved = String(result.answer.content || result.answer.reasoning || '').trim();
    if (improved.length < 20) throw new Error('Модель вернула слишком короткое ТЗ');
    return {
      ok: true,
      improved,
      original: raw,
      via: 'ai',
      model: connection.model,
      usage: result.answer.usage || null,
    };
  } catch (error) {
    return {
      ok: true,
      improved: localImprove(raw, architecture, devlog),
      original: raw,
      via: 'local',
      error: redactSecrets(error?.message || 'Модель недоступна'),
    };
  }
}

/* ------------------------------------------------------------ диагностика */

export async function diagnoseFailure({
  project, key, kind = 'empty-answer', detail = '', userMessage = '', snippet = '',
  architecture = '', signal, onStage = () => {},
} = {}) {
  const normalized = FAILURE_KINDS.includes(kind) ? kind : 'empty-answer';
  const local = LOCAL_DIAGNOSIS[normalized];

  let connection = null;
  try {
    connection = cheapConnection(project, key);
  } catch (error) {
    return {
      ok: false,
      kind: normalized,
      title: local.title,
      cause: local.cause,
      fixes: normalizeFixes(local.fixes, ['retry']),
      via: 'local',
      error: redactSecrets(error?.message || ''),
    };
  }

  const prompt = [
    `Тип сбоя: ${normalized}`,
    `Задача пользователя: ${String(userMessage || '').slice(0, 800) || '(неизвестна)'}`,
    `Детали: ${String(detail || '').slice(0, 800) || '(нет)'}`,
    `Фрагмент ответа модели: ${String(snippet || '').slice(0, 900) || '(пусто)'}`,
    '',
    'ARCHITECTURE.md:',
    trimMemory(architecture) || '(нет)',
  ].join('\n');

  onStage({ stage: 'diagnose', message: 'Разбираю причину сбоя…' });
  try {
    const result = await chatCompletion({
      connection,
      messages: [
        { role: 'system', content: DIAG_SYSTEM },
        { role: 'user', content: redactSecrets(prompt) },
      ],
      maxTokens: DIAG_MAX_TOKENS,
      temperature: 0,
      signal,
      timeoutMs: 90_000,
    });
    if (!result.ok) throw new Error(result.error);
    const parsed = parseJson(`${result.answer.content}\n${result.answer.reasoning}`);
    if (!parsed) throw new Error('Диагност вернул не-JSON');
    const cause = String(parsed.cause || '').trim() || local.cause;
    return {
      ok: true,
      kind: normalized,
      title: local.title,
      cause,
      fixes: normalizeFixes(parsed.fixes, local.fixes),
      via: 'ai',
      model: connection.model,
      usage: result.answer.usage || null,
    };
  } catch (error) {
    return {
      ok: false,
      kind: normalized,
      title: local.title,
      cause: local.cause,
      fixes: normalizeFixes(local.fixes, ['retry']),
      via: 'local',
      error: redactSecrets(error?.message || ''),
    };
  }
}

/* ------------------------------------------------------------ приоритеты */

function localAdvice(devlog) {
  const lines = String(devlog || '')
    .split('\n')
    .map((line) => line.replace(/^[-*\s]+/, '').trim())
    .filter(Boolean)
    .slice(-3)
    .reverse();
  const steps = lines.length
    ? lines.map((line, index) => ({
      title: `Шаг ${index + 1}`,
      prompt: `Продолжи работу по журналу: ${line}. Верни полные файлы без сокращений и добавь запись в DEVLOG.md.`,
    }))
    : [{ title: 'Первый модуль', prompt: 'Создай базовый каркас приложения по ARCHITECTURE.md: один экран, один модуль логики, стили. Верни полные файлы.' }];
  return {
    state: 'Журнал проекта короткий — оценка состояния приблизительная. Двигаемся по последним записям DEVLOG.md.',
    bottlenecks: ['Мало данных в DEVLOG.md для точной оценки'],
    steps,
  };
}

export async function advisePriorities({
  project, key, architecture = '', devlog = '', signal, onStage = () => {},
} = {}) {
  let connection = null;
  try {
    connection = cheapConnection(project, key);
  } catch (error) {
    const local = localAdvice(devlog);
    return { ok: false, ...local, via: 'local', error: redactSecrets(error?.message || '') };
  }

  const prompt = [
    'ARCHITECTURE.md:',
    trimMemory(architecture) || '(нет)',
    '',
    'DEVLOG.md:',
    trimMemory(devlog) || '(нет)',
  ].join('\n');

  onStage({ stage: 'advise', message: 'Анализирую приоритеты…' });
  try {
    const result = await chatCompletion({
      connection,
      messages: [
        { role: 'system', content: ADVISE_SYSTEM },
        { role: 'user', content: redactSecrets(prompt) },
      ],
      maxTokens: ADVISE_MAX_TOKENS,
      temperature: 0.2,
      signal,
      timeoutMs: 120_000,
    });
    if (!result.ok) throw new Error(result.error);
    const parsed = parseJson(`${result.answer.content}\n${result.answer.reasoning}`);
    if (!parsed) throw new Error('Советник вернул не-JSON');
    const steps = (Array.isArray(parsed.steps) ? parsed.steps : [])
      .map((step, index) => ({
        title: String(step?.title || `Шаг ${index + 1}`).slice(0, 80),
        prompt: String(step?.prompt || '').trim(),
      }))
      .filter((step) => step.prompt)
      .slice(0, 3);
    if (!steps.length) throw new Error('Советник не вернул шагов');
    return {
      ok: true,
      state: String(parsed.state || '').trim() || 'Оценка недоступна.',
      bottlenecks: (Array.isArray(parsed.bottlenecks) ? parsed.bottlenecks : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .slice(0, 4),
      steps,
      via: 'ai',
      model: connection.model,
      usage: result.answer.usage || null,
    };
  } catch (error) {
    const local = localAdvice(devlog);
    return { ok: false, ...local, via: 'local', error: redactSecrets(error?.message || '') };
  }
}

/* ------------------------------------------------------------ шаги для фиксов */

export function splitIntoTwoSteps(text, files = []) {
  const target = files.length ? files.slice(0, 3).join(', ') : 'файлы из ARCHITECTURE.md';
  const base = String(text || '').trim();
  return [
    `Шаг 1 (только структура). Задача: ${base}`,
    `Сделай минимальный каркас в ${target}: функции, экспорты, заглушки запрещены — сразу рабочая логика без UI-полировки.`,
    'Верни полные файлы и обнови ARCHITECTURE.md.',
    '',
    'Шаг 2 (доводка) выполню следующим сообщением — сначала проверю шаг 1.',
  ].join('\n');
}
