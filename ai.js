/* =========================================================================
 * ai.js — универсальный OpenAI-совместимый шлюз AILimit
 *  • 4 тарифа (economy / expert / pro / master), max_tokens до 16384
 *  • ping() принимает content ИЛИ reasoning_content
 *  • двухэтапный запрос + догенерация хвоста оборванного файла
 * ========================================================================= */

import { redactSecrets, universalFetch } from './net.js';
import { getKey, getProject } from './db.js';
import { estimateTokens, normalizeTariff, tariff } from './economy.js';
import { cleanTail } from './parser.js';

export { estimateTokens };

export const AI_TIMEOUT_MS = 180_000;
export const PING_MAX_TOKENS = 200;
export const MAX_TOKENS = 16384;

export const MAX_TOKENS_BY_MODE = Object.freeze({
  economy: 8192,
  expert: 12288,
  pro: 16384,
  master: 16384,
});

export const PRESETS = Object.freeze({
  aitunnel: Object.freeze({
    id: 'aitunnel', label: 'AITUNNEL', baseUrl: 'https://api.aitunnel.ru/v1', rub: true,
    models: Object.freeze({
      economy: 'deepseek-v4.1-flash-1017', expert: 'glm-5.3',
      pro: 'qwen4-max', master: 'claude-sonnet-5.5',
    }),
  }),
  polza: Object.freeze({
    id: 'polza', label: 'Polza AI', baseUrl: 'https://api.polza.ai/api/v1', rub: true,
    models: Object.freeze({
      economy: 'deepseek-v4.1-flash-1017', expert: 'qwen3-coder-next',
      pro: 'qwen4-max', master: 'claude-sonnet-5.5',
    }),
  }),
  proxyapi: Object.freeze({
    id: 'proxyapi', label: 'ProxyAPI', baseUrl: 'https://api.proxyapi.ru/openai/v1', rub: true,
    models: Object.freeze({
      economy: 'gpt-4o-mini', expert: 'gpt-4.1', pro: 'gpt-5.4', master: 'gpt-5.4',
    }),
  }),
  openrouter: Object.freeze({
    id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', rub: false,
    models: Object.freeze({
      economy: 'deepseek/deepseek-chat', expert: 'deepseek/deepseek-chat',
      pro: 'anthropic/claude-sonnet-4', master: 'anthropic/claude-sonnet-4',
    }),
  }),
  google: Object.freeze({
    id: 'google', label: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', rub: false,
    models: Object.freeze({
      economy: 'gemini-2.5-flash-lite', expert: 'gemini-2.5-flash',
      pro: 'gemini-3.8-flash', master: 'gemini-3.1-pro-preview',
    }),
  }),
  custom: Object.freeze({
    id: 'custom', label: 'Custom', baseUrl: '', rub: false,
    models: Object.freeze({ economy: '', expert: '', pro: '', master: '' }),
  }),
});

export const PRESET_LIST = Object.freeze(
  Object.values(PRESETS).map((preset) => ({ id: preset.id, label: preset.label, baseUrl: preset.baseUrl, rub: preset.rub })),
);

export function resolvePreset(id = 'aitunnel') {
  return PRESETS[String(id || '').toLowerCase()] || PRESETS.custom;
}

export function normalizeBaseUrl(input) {
  return String(input || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
}

export function completionsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('Не задан baseUrl AI-шлюза');
  return `${base}/chat/completions`;
}

export function buildHeaders(preset, keyRecord = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = String(keyRecord.value || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (preset.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/ailimit/app';
    headers['X-Title'] = 'AILimit';
  }
  if (keyRecord.meta && keyRecord.meta.headers && typeof keyRecord.meta.headers === 'object') {
    Object.assign(headers, keyRecord.meta.headers);
  }
  return headers;
}

export function resolveConnection(project, key, { mode = 'expert', provider } = {}) {
  const record = key || {};
  const preset = resolvePreset(record.provider || provider || 'aitunnel');
  const tariffId = normalizeTariff(mode);
  const projectModels = (project && project.meta && project.meta.models) || {};
  const keyModels = (record.meta && record.meta.models) || {};

  const manual = String(projectModels[tariffId] || '').trim();
  const perKey = String(keyModels[tariffId] || '').trim();
  const legacy = tariffId === 'economy' ? String(record.model || '').trim() : '';
  const presetModel = String((preset.models && preset.models[tariffId]) || '').trim();
  const model = (manual || perKey || legacy || presetModel).trim();

  return {
    id: preset.id,
    label: preset.label,
    provider: preset.id,
    tariffId,
    baseUrl: normalizeBaseUrl(record.baseUrl || preset.baseUrl),
    apiKey: String(record.value || '').trim(),
    model,
    mode: tariffId,
    rub: Boolean(preset.rub),
    maxTokens: MAX_TOKENS_BY_MODE[tariffId] || MAX_TOKENS,
    headers: buildHeaders(preset, record),
    keyId: record.id || null,
    keyLabel: record.label || '',
  };
}

export async function loadConnection(projectId, { mode = 'expert', keyId = null } = {}) {
  const project = projectId ? await getProject(projectId) : null;
  const effectiveKeyId = keyId || project?.keyId || null;
  const key = effectiveKeyId ? await getKey(effectiveKeyId) : null;
  if (!key) throw new Error('AI-ключ не выбран: добавьте шлюз в «Ключи» и привяжите его к проекту.');
  const connection = resolveConnection(project, key, { mode });
  if (!connection.apiKey) throw new Error('У выбранного ключа пустое значение токена.');
  if (!connection.baseUrl) throw new Error('Не задан baseUrl AI-шлюза (пресет Custom требует ручного адреса).');
  if (!connection.model) throw new Error(`Не задан ID модели для тарифа «${tariff(connection.tariffId).label}».`);
  return { project, key, connection };
}

/* --------------------------------------------------------------- ответы */

function textFromParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      return part.text || part.content || '';
    })
    .join('\n');
}

export function extractAnswer(data) {
  const choice = (data && data.choices && data.choices[0]) || {};
  const message = choice.message || {};
  return {
    content: textFromParts(message.content).trim(),
    reasoning: String(message.reasoning_content || message.reasoning || '').trim(),
    finishReason: choice.finish_reason || '',
    usage: data?.usage || null,
    model: data?.model || '',
  };
}

/* --------------------------------------------------------------- остановка */

export class AbortedError extends Error {
  constructor(message = 'Запрос остановлен пользователем') {
    super(message);
    this.name = 'AbortedError';
  }
}

export function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(new AbortedError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/* --------------------------------------------------------------- запросы */

export async function chatCompletion({
  connection, messages, maxTokens, temperature, topP, signal, timeoutMs = AI_TIMEOUT_MS, extra = {},
}) {
  if (!connection) throw new Error('chatCompletion: не передано подключение');
  const fallback = MAX_TOKENS_BY_MODE[normalizeTariff(connection.mode)] || MAX_TOKENS;
  const payload = {
    model: connection.model,
    messages: Array.isArray(messages) ? messages : [],
    stream: false,
    max_tokens: Number(maxTokens) > 0 ? Number(maxTokens) : fallback,
    temperature: typeof temperature === 'number' ? temperature : 0.2,
    ...extra,
  };
  if (typeof topP === 'number') payload.top_p = topP;

  const started = Date.now();
  const response = await raceAbort(
    universalFetch(completionsUrl(connection.baseUrl), {
      method: 'POST',
      headers: connection.headers,
      json: payload,
      timeoutMs,
      retries: 2,
    }),
    signal,
  );
  const latencyMs = Date.now() - started;

  let data = null;
  try {
    data = response.body ? JSON.parse(response.body) : null;
  } catch (_) {
    data = null;
  }

  if (!response.ok) {
    const detail = data?.error?.message || data?.message || response.body || '';
    return {
      ok: false,
      status: response.status,
      latencyMs,
      error: redactSecrets(`${connection.label || 'AI'}: HTTP ${response.status}${detail ? ` — ${String(detail).slice(0, 300)}` : ''}`),
    };
  }
  if (!data) return { ok: false, status: response.status, latencyMs, error: 'Ответ шлюза не является корректным JSON' };

  const answer = extractAnswer(data);
  return {
    ok: true,
    status: response.status,
    latencyMs,
    answer,
    finishReason: answer.finishReason,
    truncated: answer.finishReason === 'length',
    raw: data,
  };
}

export async function ping({ connection, model, signal, timeoutMs = 45_000 } = {}) {
  if (!connection) throw new Error('ping: не передано подключение');
  const target = { ...connection, model: String(model || connection.model || '').trim() };
  if (!target.apiKey) return { ok: false, error: 'Пустой API-ключ' };
  if (!target.model) return { ok: false, error: 'Не задан ID модели' };

  const result = await chatCompletion({
    connection: target,
    messages: [
      { role: 'system', content: 'Ты проверка связи. Ответь одним коротким словом.' },
      { role: 'user', content: 'ping' },
    ],
    maxTokens: PING_MAX_TOKENS,
    temperature: 0,
    signal,
    timeoutMs,
  });

  if (!result.ok) return { ok: false, error: result.error, latencyMs: result.latencyMs, model: target.model };
  const { content, reasoning, usage } = result.answer;
  if (!content && !reasoning) {
    return {
      ok: false,
      error: `Модель ${target.model} вернула пустой ответ (ни content, ни reasoning_content)`,
      latencyMs: result.latencyMs,
      model: target.model,
    };
  }
  return {
    ok: true,
    latencyMs: result.latencyMs,
    model: target.model,
    content: content.slice(0, 120),
    reasoning: reasoning.slice(0, 120),
    usage,
    usedReasoning: !content && Boolean(reasoning),
  };
}

export async function pingKey(keyId, { mode = 'economy', model = '', projectId = null, signal } = {}) {
  const key = await getKey(keyId);
  if (!key) return { ok: false, error: 'Ключ не найден' };
  const project = projectId ? await getProject(projectId) : null;
  const connection = resolveConnection(project, key, { mode });
  return ping({ connection, model: model || connection.model, signal });
}

/* ----------------------------------------------------------- маршрутизатор */

const ROUTER_SYSTEM = [
  'Ты — маршрутизатор файлов проекта для AI-ассистента разработчика.',
  'Тебе дают задачу, ARCHITECTURE.md, список путей репозитория и файлы, прикреплённые пользователем.',
  'Выбери от 1 до N файлов, которые действительно нужно прочитать, чтобы выполнить задачу.',
  'Ответ строго JSON без пояснений: {"files":["path/to/file.js"],"reason":"кратко почему"}',
].join('\n');

export function parseRouterAnswer(text) {
  const raw = String(text || '').trim();
  if (!raw) return { files: [], reason: 'пустой ответ маршрутизатора', via: 'router' };
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  const body = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  try {
    const parsed = JSON.parse(body);
    const files = Array.isArray(parsed.files) ? parsed.files : Array.isArray(parsed.paths) ? parsed.paths : [];
    return {
      files: files.map((item) => String(item).trim()).filter(Boolean),
      reason: String(parsed.reason || ''),
      via: 'router',
    };
  } catch (_) {
    const matches = body.match(/[\w./-]+\.(?:js|mjs|ts|json|css|html|md|py|go|rs|java|kt|yml|yaml)/g) || [];
    return { files: [...new Set(matches)].slice(0, 5), reason: 'маршрутизатор вернул не-JSON, пути извлечены регуляркой', via: 'router-regex' };
  }
}

const KEYWORD_HINTS = [
  { re: /(стил|css|оформлен|дизайн|тем)/i, ext: ['.css'] },
  { re: /(html|разметк|верстк|вёрстк|интерфейс)/i, ext: ['.html'] },
  { re: /(тест|test|spec)/i, ext: ['.test.js', '.spec.js'] },
  { re: /(докум|readme|описан)/i, ext: ['.md'] },
  { re: /(сборк|workflow|ci|action|apk)/i, ext: ['.yml', '.yaml'] },
  { re: /(github|коммит|репозитор|rollback)/i, names: ['github.js'] },
  { re: /(сеть|запрос|fetch|http|токен|ключ)/i, names: ['net.js'] },
  { re: /(хранен|indexeddb|снапшот|snapshot)/i, names: ['db.js'] },
];

function matchPath(paths, candidate) {
  const value = String(candidate || '').replace(/^\.?\//, '').trim();
  if (!value) return null;
  return paths.find((path) => path === value)
    || paths.find((path) => path.endsWith(`/${value}`))
    || paths.find((path) => path.split('/').pop() === value)
    || null;
}

export function heuristicFiles(userMessage, tree = [], manualFiles = [], limit = 3) {
  const text = String(userMessage || '');
  const paths = tree.map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
  const picked = new Set();
  manualFiles.forEach((file) => {
    const hit = matchPath(paths, file);
    if (hit) picked.add(hit);
  });
  paths.forEach((path) => {
    if (picked.size >= limit) return;
    if (text.includes(path)) picked.add(path);
    else {
      const base = path.split('/').pop();
      if (base && base.length > 3 && text.includes(base)) picked.add(path);
    }
  });
  for (const hint of KEYWORD_HINTS) {
    if (picked.size >= limit) break;
    if (!hint.re.test(text)) continue;
    const candidate = paths.find((path) => {
      if (picked.has(path)) return false;
      return hint.names ? hint.names.includes(path.split('/').pop()) : hint.ext.some((ext) => path.endsWith(ext));
    });
    if (candidate) picked.add(candidate);
  }
  if (!picked.size) {
    const anchor = paths.find((path) => /(^|\/)(ARCHITECTURE|README)\.md$/i.test(path));
    if (anchor) picked.add(anchor);
  }
  return [...picked].slice(0, limit);
}

export async function routeFiles({
  connection, userMessage, architecture = '', tree = [], manualFiles = [], limit = 3, signal, onStage = () => {},
}) {
  const paths = tree.map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
  const fallback = heuristicFiles(userMessage, paths, manualFiles, limit);
  if (!paths.length) return { files: fallback, reason: 'дерево проекта пусто — маршрутизация по эвристике', via: 'heuristic' };

  const manual = manualFiles.length ? `Прикреплено пользователем: ${manualFiles.join(', ')}` : 'Пользователь файлы не прикреплял.';
  const prompt = [
    `Задача пользователя:\n${redactSecrets(userMessage).slice(0, 2000)}`,
    `\nARCHITECTURE.md:\n${redactSecrets(architecture).slice(0, 4000) || '(файла нет)'}`,
    `\nПути репозитория (до 200):\n${paths.slice(0, 200).join('\n')}`,
    `\n${manual}`,
    `\nВыбери от 1 до ${limit} файлов. Ответ строго JSON: {"files":["path"],"reason":"кратко"}`,
  ].join('\n');

  onStage({ stage: 'router', message: 'Маршрутизатор выбирает файлы…' });
  const result = await chatCompletion({
    connection,
    messages: [{ role: 'system', content: ROUTER_SYSTEM }, { role: 'user', content: prompt }],
    maxTokens: 500,
    temperature: 0,
    signal,
    timeoutMs: 90_000,
  });
  if (!result.ok) return { files: fallback, reason: `маршрутизатор недоступен: ${result.error}`, via: 'heuristic' };

  const parsed = parseRouterAnswer(`${result.answer.content}\n${result.answer.reasoning}`);
  const valid = parsed.files.map((file) => matchPath(paths, file)).filter(Boolean);
  const manualHit = manualFiles.map((file) => matchPath(paths, file)).filter(Boolean);
  const merged = [...new Set([...manualHit, ...valid])].slice(0, limit);
  return {
    files: merged.length ? merged : fallback,
    reason: parsed.reason || 'выбор маршрутизатора',
    via: merged.length ? parsed.via : 'heuristic',
  };
}

/* ------------------------------------------------------------ основной ход */

const MAIN_SYSTEM = [
  'Ты — AILimit, автономный ассистент разработчика с доступом к репозиторию GitHub.',
  'Отвечай на русском языке, имена файлов и код — как в проекте.',
  'Формат ответа — строгие XML-теги верхнего уровня, без markdown-обёрток вокруг самих тегов:',
  '<plan>план работ по пунктам</plan>',
  '<summary>одно осмысленное предложение: что и зачем изменилось</summary>',
  '<architecture>новое содержимое ARCHITECTURE.md, если структура проекта изменилась</architecture>',
  '<devlog>одна строка для журнала разработки</devlog>',
  '<file path="src/app.js">полное содержимое файла целиком</file>',
  'Правила: файлы возвращай целиком, без сокращений, многоточий и «остальное без изменений»;',
  'неизменённые файлы не возвращай; заглушки и TODO вместо кода запрещены; сохраняй публичные экспорты.',
].join('\n');

const CONTINUE_SYSTEM = [
  'Ты продолжаешь оборванный файл с места обрыва.',
  'Верни ТОЛЬКО недостающий хвост кода: без повторения уже написанного,',
  'без открывающих и закрывающих тегов <file>, без markdown-заборов и пояснений.',
].join('\n');

function trimHistory(history, budget) {
  const rows = Array.isArray(history) ? history.filter((item) => item && item.content) : [];
  const out = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const content = String(row.content);
    if (used + content.length > budget) break;
    out.unshift({ role: row.role === 'assistant' ? 'assistant' : 'user', content: redactSecrets(content) });
    used += content.length;
  }
  return out;
}

export function buildMainMessages({
  architecture = '', files = [], history = [], userMessage = '', preset = 'standard', maxChars = 60_000,
}) {
  const system = [MAIN_SYSTEM, `Пресет строгости проекта: ${preset}.`, architecture ? `ARCHITECTURE.md:\n${architecture}` : '']
    .filter(Boolean)
    .join('\n\n');

  const budget = Math.max(6000, maxChars - system.length);
  const kept = [];
  let used = 0;
  files.forEach((file) => {
    if (!file || typeof file.content !== 'string') return;
    const block = `<current_file path="${file.path}">\n${file.content}\n</current_file>`;
    if (used + block.length > budget) return;
    kept.push(block);
    used += block.length;
  });

  return [
    { role: 'system', content: redactSecrets(system) },
    ...trimHistory(history, Math.max(2000, budget - used)),
    { role: 'user', content: redactSecrets([String(userMessage || ''), kept.join('\n\n')].filter(Boolean).join('\n\n')) },
  ];
}

export async function runAssistant({
  project, key, mode = 'expert', userMessage, history = [], architecture = '',
  tree = [], manualFiles = [], readFile = null, preset = 'standard', signal, onStage = () => {}, maxTokens,
}) {
  const connection = resolveConnection(project, key, { mode });
  if (!connection.apiKey) throw new Error('Не задан API-ключ AI-шлюза');
  if (!connection.model) throw new Error(`Не задан ID модели для тарифа «${tariff(connection.tariffId).label}»`);

  const tariffCfg = tariff(connection.tariffId);
  const router = await routeFiles({
    connection,
    userMessage,
    architecture,
    tree,
    manualFiles,
    limit: tariffCfg.files,
    signal,
    onStage,
  });

  const files = [];
  for (const path of router.files) {
    if (typeof readFile !== 'function') break;
    onStage({ stage: 'read', message: `Читаю ${path}…` });
    const content = await readFile(path);
    if (typeof content === 'string') files.push({ path, content });
  }

  const messages = buildMainMessages({
    architecture,
    files,
    history,
    userMessage,
    preset,
    maxChars: Math.max(20_000, tariffCfg.inputBudget * 3),
  });

  onStage({ stage: 'answer', message: `Запрос к ${connection.model}…` });
  const result = await chatCompletion({
    connection,
    messages,
    maxTokens: maxTokens || connection.maxTokens || MAX_TOKENS,
    temperature: connection.tariffId === 'master' ? 0.15 : 0.25,
    signal,
  });
  if (!result.ok) throw new Error(result.error);

  return {
    connection,
    tariff: tariffCfg,
    router,
    files,
    model: connection.model,
    provider: connection.label,
    answer: result.answer,
    finishReason: result.finishReason,
    truncated: result.truncated,
    usage: result.answer.usage,
    latencyMs: result.latencyMs,
    promptTokens: estimateTokens(messages.map((message) => message.content).join('\n')),
  };
}

/* ------------------------------------------------------------ догенерация хвоста */

export async function continueFileTail({
  connection, path, partialContent, userMessage = '', architecture = '', signal, maxTokens = 4000,
}) {
  if (!connection) throw new Error('continueFileTail: не передано подключение');
  const tailOf = String(partialContent || '').slice(-3000);
  const prompt = [
    `Файл: ${path}`,
    `Исходная задача: ${String(userMessage || '').slice(0, 600) || '(не указана)'}`,
    architecture ? `ARCHITECTURE.md:\n${String(architecture).slice(0, 1500)}` : '',
    '',
    'Уже написанный хвост файла:',
    tailOf,
    '',
    'Продолжи строго с места обрыва. Ничего не повторяй, не открывай теги заново.',
  ].filter(Boolean).join('\n');

  const result = await chatCompletion({
    connection,
    messages: [
      { role: 'system', content: CONTINUE_SYSTEM },
      { role: 'user', content: redactSecrets(prompt) },
    ],
    maxTokens,
    temperature: 0.1,
    signal,
  });
  if (!result.ok) return { ok: false, error: result.error, tail: '' };

  const raw = `${result.answer.content}\n${result.answer.reasoning}`;
  const tail = cleanTail(raw);
  if (!tail.trim()) return { ok: false, error: 'Модель вернула пустое продолжение', tail: '' };
  return {
    ok: true,
    tail,
    finishReason: result.finishReason,
    usage: result.answer.usage || null,
    model: connection.model,
  };
}
