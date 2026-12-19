/* =========================================================================
 * economy.js — бюджет, валюты и 4 тарифа авто-подбора AILimit
 *  • валюты RUB/USD/EUR, ручной курс, режим «цены шлюза в рублях»
 *  • справочник расценок (₽ за 1M токенов) с ручным переопределением
 *  • pre-flight прогноз стоимости шага + учёт расходов в проекте
 * ========================================================================= */

import { getProject, saveProject } from './db.js';

const SETTINGS_KEY = 'ailimit:economy';
export const EXPENSIVE_STEP_RUB = 40;

export const CURRENCIES = Object.freeze({
  rub: Object.freeze({ id: 'rub', code: 'RUB', symbol: '₽', label: 'Рубли', decimals: 1 }),
  usd: Object.freeze({ id: 'usd', code: 'USD', symbol: '$', label: 'Доллары', decimals: 2 }),
  eur: Object.freeze({ id: 'eur', code: 'EUR', symbol: '€', label: 'Евро', decimals: 2 }),
});

export const DEFAULT_RATES = Object.freeze({ usd: 92, eur: 100 });

export const TARIFFS = Object.freeze({
  economy: Object.freeze({
    id: 'economy', label: 'Эконом', icon: '⚡', order: 0,
    hint: 'микро-правки в одном файле',
    files: 1, reserve: 1.5, minRub: 1, maxRub: 5,
    inputBudget: 12000, outputBudget: 6000, maxTokens: 8192,
    models: Object.freeze(['deepseek-v4.1-flash-1017', 'gemini-2.5-flash-lite']),
  }),
  expert: Object.freeze({
    id: 'expert', label: 'Знаток', icon: '🧠', order: 1,
    hint: 'основная разработка, 2–3 связанных файла',
    files: 3, reserve: 1.3, minRub: 5, maxRub: 15,
    inputBudget: 24000, outputBudget: 10000, maxTokens: 12288,
    models: Object.freeze(['qwen3-coder-next', 'glm-5.3']),
  }),
  pro: Object.freeze({
    id: 'pro', label: 'Профи', icon: '🛠', order: 2,
    hint: 'сложная логика и рефакторинг',
    files: 6, reserve: 1.15, minRub: 20, maxRub: 60,
    inputBudget: 40000, outputBudget: 14000, maxTokens: 16384,
    models: Object.freeze(['qwen4-max', 'gpt-5.4', 'gemini-3.8-flash']),
  }),
  master: Object.freeze({
    id: 'master', label: 'Мастер', icon: '👑', order: 3,
    hint: 'архитектура и сложные баги',
    files: 12, reserve: 1.05, minRub: 60, maxRub: 150,
    inputBudget: 60000, outputBudget: 18000, maxTokens: 16384,
    models: Object.freeze(['claude-sonnet-5.5', 'gemini-3.1-pro-preview']),
  }),
});

export const TARIFF_ORDER = Object.freeze(['economy', 'expert', 'pro', 'master']);

/* ₽ за 1M токенов: вход / выход */
export const MODEL_PRICES = Object.freeze({
  'deepseek-v4.1-flash-1017': Object.freeze({ input: 60, output: 220 }),
  'deepseek-v4.1-flash-1214': Object.freeze({ input: 60, output: 220 }),
  'deepseek-v4.1-reason': Object.freeze({ input: 120, output: 480 }),
  'gemini-2.5-flash-lite': Object.freeze({ input: 45, output: 180 }),
  'gemini-2.0-flash': Object.freeze({ input: 55, output: 220 }),
  'glm-5.3': Object.freeze({ input: 180, output: 700 }),
  'qwen3-coder-next': Object.freeze({ input: 220, output: 880 }),
  'qwen4-max': Object.freeze({ input: 700, output: 2800 }),
  'gpt-5.4': Object.freeze({ input: 900, output: 3600 }),
  'gemini-3.8-flash': Object.freeze({ input: 120, output: 480 }),
  'gemini-3.1-pro-preview': Object.freeze({ input: 900, output: 3600 }),
  'claude-sonnet-5.5': Object.freeze({ input: 1300, output: 6500 }),
  'gpt-4o-mini': Object.freeze({ input: 80, output: 320 }),
  'gpt-4.1': Object.freeze({ input: 1000, output: 4000 }),
  'deepseek/deepseek-chat': Object.freeze({ input: 60, output: 220 }),
  'deepseek/deepseek-r1': Object.freeze({ input: 200, output: 800 }),
  'anthropic/claude-sonnet-4': Object.freeze({ input: 1200, output: 6000 }),
  'gemini-2.5-pro': Object.freeze({ input: 500, output: 2000 }),
});

const FALLBACK_PRICE = Object.freeze({ input: 300, output: 1200 });

/* ------------------------------------------------------------ тарифы */

export function normalizeTariff(id) {
  const value = String(id || '').toLowerCase().trim();
  if (TARIFFS[value]) return value;
  if (value === 'эконом' || value === 'cheap' || value === 'flash') return 'economy';
  if (value === 'знаток' || value === 'basic' || value === 'standard') return 'expert';
  if (value === 'профи' || value === 'advanced') return 'pro';
  if (value === 'мастер' || value === 'best') return 'master';
  return 'expert';
}

export function tariff(id) {
  return TARIFFS[normalizeTariff(id)];
}

export function tariffList() {
  return TARIFF_ORDER.map((id) => TARIFFS[id]);
}

export function cheaperTariff(id) {
  const index = TARIFF_ORDER.indexOf(normalizeTariff(id));
  return index > 0 ? TARIFFS[TARIFF_ORDER[index - 1]] : null;
}

export function upgradeTariff(id) {
  const index = TARIFF_ORDER.indexOf(normalizeTariff(id));
  return index >= 0 && index < TARIFF_ORDER.length - 1 ? TARIFFS[TARIFF_ORDER[index + 1]] : null;
}

/* ------------------------------------------------------------ настройки */

export function defaultSettings() {
  return {
    currency: 'rub',
    rubMode: true,
    rates: { usd: DEFAULT_RATES.usd, eur: DEFAULT_RATES.eur },
    budgetLimitRub: 1000,
    modelPrices: {},
    showReserve: true,
  };
}

export function loadSettings() {
  const base = defaultSettings();
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    return {
      ...base,
      ...parsed,
      rates: { ...base.rates, ...(parsed?.rates || {}) },
      modelPrices: { ...(parsed?.modelPrices || {}) },
    };
  } catch (_) {
    return base;
  }
}

export function saveSettings(patch = {}) {
  const next = { ...loadSettings(), ...patch };
  if (patch.rates) next.rates = { ...loadSettings().rates, ...patch.rates };
  if (patch.modelPrices) next.modelPrices = { ...loadSettings().modelPrices, ...patch.modelPrices };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch (_) { /* приватный режим */ }
  return next;
}

export function setModelPrice(model, prices, settings = null) {
  const conf = settings || loadSettings();
  const next = { ...conf.modelPrices };
  const input = Number(prices?.input);
  const output = Number(prices?.output);
  if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) {
    next[String(model)] = { input, output };
  } else {
    delete next[String(model)];
  }
  return saveSettings({ modelPrices: next });
}

/* ------------------------------------------------------------ деньги */

export function priceFor(model, settings = null) {
  const conf = settings || loadSettings();
  const key = String(model || '').trim();
  if (key && conf.modelPrices[key]) {
    const custom = conf.modelPrices[key];
    return { input: Number(custom.input) || 0, output: Number(custom.output) || 0, custom: true };
  }
  if (key && MODEL_PRICES[key]) return { ...MODEL_PRICES[key], custom: false };
  const guess = Object.keys(MODEL_PRICES).find((id) => key && (key.includes(id) || id.includes(key)));
  if (guess) return { ...MODEL_PRICES[guess], custom: false };
  return { ...FALLBACK_PRICE, custom: false };
}

export function effectiveCurrency(settings = null) {
  const conf = settings || loadSettings();
  return conf.rubMode ? 'rub' : (CURRENCIES[conf.currency] ? conf.currency : 'rub');
}

export function toDisplay(rub, settings = null) {
  const conf = settings || loadSettings();
  const currency = effectiveCurrency(conf);
  if (currency === 'rub') return Number(rub) || 0;
  const rate = Number(conf.rates?.[currency]) || DEFAULT_RATES[currency] || 1;
  return (Number(rub) || 0) / rate;
}

export function formatMoney(rub, settings = null) {
  const conf = settings || loadSettings();
  const currency = CURRENCIES[effectiveCurrency(conf)] || CURRENCIES.rub;
  const amount = toDisplay(rub, conf);
  const decimals = amount >= 100 ? 0 : currency.decimals;
  let formatted;
  try {
    formatted = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: decimals }).format(amount);
  } catch (_) {
    formatted = amount.toFixed(decimals).replace('.', ',');
  }
  return `${formatted} ${currency.symbol}`;
}

export function costRub({ model = '', inputTokens = 0, outputTokens = 0, settings = null } = {}) {
  const price = priceFor(model, settings);
  const input = (Math.max(0, Number(inputTokens) || 0) / 1_000_000) * price.input;
  const output = (Math.max(0, Number(outputTokens) || 0) / 1_000_000) * price.output;
  return Math.round((input + output) * 100) / 100;
}

/* ------------------------------------------------------------ токены */

export function estimateTokens(text) {
  const value = String(text || '');
  if (!value) return 0;
  const cyrillic = (value.match(/[А-Яа-яЁё]/g) || []).length;
  const rest = Math.max(0, value.length - cyrillic);
  return Math.max(1, Math.ceil(cyrillic / 2.4 + rest / 3.6));
}

export function forecastOutput(tariffId, fileCount = 0) {
  const cfg = tariff(tariffId);
  const files = Math.max(1, Math.min(Number(fileCount) || cfg.files, cfg.files + 4));
  return Math.min(cfg.outputBudget, 1200 + files * Math.round(cfg.outputBudget / (cfg.files + 2)));
}

export function modelFor(tariffId, settings = null) {
  const cfg = tariff(tariffId);
  const conf = settings || loadSettings();
  const custom = Object.keys(conf.modelPrices || {});
  const hit = custom.find((id) => cfg.models.some((base) => id === base));
  return hit || cfg.models[0];
}

/* ------------------------------------------------------------ pre-flight */

export function preflight({
  tariffId = 'expert', model = '', inputTokens = 0, outputTokens = 0,
  settings = null, project = null, files = 0,
} = {}) {
  const cfg = tariff(tariffId);
  const conf = settings || loadSettings();
  const resolvedModel = String(model || modelFor(cfg.id, conf));
  const input = Math.max(0, Math.round(Number(inputTokens) || 0));
  const output = Math.max(0, Math.round(Number(outputTokens) || forecastOutput(cfg.id, files)));
  const rub = costRub({ model: resolvedModel, inputTokens: input, outputTokens: output, settings: conf });
  const withReserve = Math.round(rub * cfg.reserve * 100) / 100;
  const cheaper = cheaperTariff(cfg.id);
  const budget = budgetOf(project);

  let suggestion = null;
  if (withReserve > EXPENSIVE_STEP_RUB && cheaper) {
    const altRub = costRub({
      model: modelFor(cheaper.id, conf),
      inputTokens: Math.min(input, cheaper.inputBudget),
      outputTokens: Math.min(output, cheaper.outputBudget),
      settings: conf,
    });
    const altReserve = Math.round(altRub * cheaper.reserve * 100) / 100;
    suggestion = {
      tariffId: cheaper.id,
      label: cheaper.label,
      rub: altRub,
      withReserve: altReserve,
      text: `Снизить до ${cheaper.label} за ~${formatMoney(altReserve, conf)}`,
    };
  }

  const text = `Тариф: ${cfg.label} | Прогноз: ~${formatMoney(rub, conf)} (с запасом на правки: ~${formatMoney(withReserve, conf)})`;

  return {
    tariffId: cfg.id,
    label: cfg.label,
    icon: cfg.icon,
    model: resolvedModel,
    inputTokens: input,
    outputTokens: output,
    rub,
    withReserve,
    reserve: cfg.reserve,
    display: formatMoney(rub, conf),
    displayReserve: formatMoney(withReserve, conf),
    text,
    suggestion,
    budget,
    overBudget: Boolean(budget.limitRub > 0 && budget.spentRub + withReserve > budget.limitRub),
  };
}

/* ------------------------------------------------------------ бюджет проекта */

export function budgetOf(project) {
  const meta = project && typeof project.meta === 'object' ? project.meta : {};
  const economy = meta.economy && typeof meta.economy === 'object' ? meta.economy : {};
  return {
    spentRub: Math.max(0, Number(economy.spentRub) || 0),
    fixRub: Math.max(0, Number(economy.fixRub) || 0),
    limitRub: Math.max(0, Number(economy.limitRub) || loadSettings().budgetLimitRub || 0),
    steps: Math.max(0, Number(economy.steps) || 0),
    updatedAt: Number(economy.updatedAt) || 0,
  };
}

export function budgetLine(project, settings = null) {
  const conf = settings || loadSettings();
  const budget = budgetOf(project);
  const spent = formatMoney(budget.spentRub, conf);
  const fix = formatMoney(budget.fixRub, conf);
  const tail = budget.limitRub > 0 ? ` · лимит ${formatMoney(budget.limitRub, conf)}` : '';
  return `Всего потрачено на проект: ${spent} (из них на лечение ошибок: ${fix})${tail}`;
}

export async function recordSpend(projectId, { rub = 0, kind = 'step' } = {}) {
  const amount = Math.max(0, Number(rub) || 0);
  if (!projectId || amount <= 0) return null;
  const project = await getProject(projectId);
  if (!project) return null;
  const meta = project.meta && typeof project.meta === 'object' ? project.meta : {};
  const economy = meta.economy && typeof project.meta?.economy === 'object' ? project.meta.economy : {};
  const next = {
    ...economy,
    spentRub: Math.round(((Number(economy.spentRub) || 0) + amount) * 100) / 100,
    fixRub: Math.round(((Number(economy.fixRub) || 0) + (kind === 'fix' ? amount : 0)) * 100) / 100,
    steps: (Number(economy.steps) || 0) + 1,
    limitRub: Number(economy.limitRub) || 0,
    updatedAt: Date.now(),
  };
  return saveProject({ id: project.id, meta: { ...meta, economy: next } });
}

export async function setBudgetLimit(projectId, limitRub) {
  const project = await getProject(projectId);
  if (!project) return null;
  const meta = project.meta && typeof project.meta === 'object' ? project.meta : {};
  const economy = meta.economy && typeof meta.economy === 'object' ? meta.economy : {};
  const limit = Math.max(0, Number(limitRub) || 0);
  return saveProject({
    id: project.id,
    meta: { ...meta, economy: { ...economy, limitRub: limit, updatedAt: Date.now() } },
  });
}
