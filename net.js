/* =========================================================================
 * net.js — универсальный сетевой адаптер AILimit
 *  • CapacitorHttp в APK (обход CORS) / fetch в браузере
 *  • таймаут 180 000 мс для долгих reasoning-моделей
 *  • маскировка секретов + авто-повтор на 429 / 502 / 503
 * ========================================================================= */

export const TIMEOUT_MS = 180_000;
export const CONNECT_TIMEOUT_MS = 30_000;
export const RETRY_STATUSES = Object.freeze([429, 502, 503]);

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 800;
const MAX_DELAY_MS = 8_000;
const DEFAULT_HEADERS = Object.freeze({ Accept: 'application/json' });

/* ------------------------------------------------------------- redaction */

const SECRET_PATTERNS = [
  { re: /\bsk-[A-Za-z0-9_-]{6,}/g, tag: 'sk' },
  { re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{6,}/g, tag: 'sk' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{10,}/g, tag: 'github_pat' },
  { re: /\bghp_[A-Za-z0-9]{10,}/g, tag: 'ghp' },
  { re: /\bgh[ousr]_[A-Za-z0-9]{10,}/g, tag: 'gh' },
  { re: /\bAKIA[0-9A-Z]{12,}/g, tag: 'aws' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}/g, tag: 'google' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{8,}/g, tag: 'slack' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{12,}/gi, tag: 'bearer' },
];

function safeStringify(input) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(input, (_key, value) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[circular]';
        seen.add(value);
      }
      return value;
    });
  } catch (_) {
    try { return String(input); } catch (__) { return '[unserializable]'; }
  }
}

export function redactSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : safeStringify(input);
  for (const { re, tag } of SECRET_PATTERNS) {
    text = text.replace(re, `${tag}-••••••`);
  }
  return text;
}

const SENSITIVE_HEADERS = ['authorization', 'x-api-key', 'api-key', 'private-token', 'x-goog-api-key'];

export function redactHeaders(headers = {}) {
  const out = {};
  Object.entries(headers || {}).forEach(([key, value]) => {
    const lowered = key.toLowerCase();
    out[key] = SENSITIVE_HEADERS.includes(lowered) ? redactSecrets(String(value)) : String(value);
  });
  return out;
}

/* ------------------------------------------------------------- errors */

export class NetworkError extends Error {
  constructor(message, { url = '', status = 0, cause = null } = {}) {
    super(redactSecrets(message));
    this.name = 'NetworkError';
    this.url = url;
    this.status = status;
    this.cause = cause;
  }
}

export class HttpError extends NetworkError {
  constructor(response) {
    super(`HTTP ${response.status}`, { url: response.url, status: response.status });
    this.name = 'HttpError';
    this.body = redactSecrets(response.body || '');
  }
}

/* ------------------------------------------------------------- response */

export class HttpResponse {
  constructor({ url = '', status = 0, statusText = '', headers = {}, body = '', via = 'fetch' }) {
    this.url = url;
    this.status = Number(status) || 0;
    this.statusText = statusText || '';
    this.headers = headers || {};
    this.body = typeof body === 'string' ? body : safeStringify(body);
    this.via = via;
  }

  get ok() {
    return this.status >= 200 && this.status < 300;
  }

  header(name) {
    const target = String(name).toLowerCase();
    for (const [key, value] of Object.entries(this.headers || {})) {
      if (key.toLowerCase() === target) return value;
    }
    return null;
  }

  async text() {
    return this.body;
  }

  async json() {
    if (!this.body) return null;
    return JSON.parse(this.body);
  }

  toJSON() {
    return {
      url: this.url,
      status: this.status,
      ok: this.ok,
      via: this.via,
      headers: redactHeaders(this.headers),
      body: redactSecrets(this.body).slice(0, 2000),
    };
  }
}

/* ------------------------------------------------------------- platform */

export function isNative() {
  const cap = globalThis.Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') return cap.isNativePlatform();
  return Boolean(cap.isNative);
}

function capacitorHttp() {
  const plugin = globalThis.Capacitor?.Plugins?.CapacitorHttp;
  return plugin && typeof plugin.request === 'function' ? plugin : null;
}

/* ------------------------------------------------------------- helpers */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

function normalize(options = {}) {
  const headers = { ...DEFAULT_HEADERS, ...(options.headers || {}) };
  let body = options.body ?? options.data;

  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
  }

  if (body !== undefined && body !== null && typeof body !== 'string') {
    body = safeStringify(body);
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
  }

  return {
    method: String(options.method || (body ? 'POST' : 'GET')).toUpperCase(),
    headers,
    body: body === undefined || body === null ? undefined : body,
    timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS,
  };
}

function headersToObject(headers) {
  const out = {};
  try {
    headers.forEach((value, key) => { out[key] = value; });
  } catch (_) {
    return {};
  }
  return out;
}

function retryDelay(attempt, response) {
  const retryAfter = response?.header?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_DELAY_MS);
    const stamp = Date.parse(retryAfter);
    if (!Number.isNaN(stamp)) return Math.min(Math.max(stamp - Date.now(), 0), MAX_DELAY_MS);
  }
  const base = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  return base + Math.floor(Math.random() * 250);
}

/* ------------------------------------------------------------- transports */

async function nativeRequest(url, options) {
  const plugin = capacitorHttp();
  const { method, headers, body, timeoutMs } = normalize(options);

  const payload = {
    url,
    method,
    headers,
    responseType: 'text',
    connectTimeout: CONNECT_TIMEOUT_MS,
    readTimeout: timeoutMs,
  };

  if (body !== undefined) {
    payload.data = body;
    payload.dataType = 'text';
  }

  let result;
  try {
    result = await plugin.request(payload);
  } catch (error) {
    throw new NetworkError(error?.message || 'CapacitorHttp: сетевая ошибка', {
      url, status: Number(error?.status) || 0, cause: error,
    });
  }

  const raw = result?.data;
  const text = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : safeStringify(raw);

  return new HttpResponse({
    url: result?.url || url,
    status: result?.status ?? 0,
    statusText: '',
    headers: result?.headers || {},
    body: text,
    via: 'native',
  });
}

async function browserRequest(url, options) {
  const { method, headers, body, timeoutMs } = normalize(options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body ?? undefined,
      signal: controller.signal,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
    });

    const text = await response.text();
    return new HttpResponse({
      url: response.url || url,
      status: response.status,
      statusText: response.statusText,
      headers: headersToObject(response.headers),
      body: text,
      via: 'fetch',
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    throw new NetworkError(
      aborted ? `Таймаут запроса (${Math.round(timeoutMs / 1000)} с): ${redactSecrets(url)}` : 'Сетевая ошибка',
      { url, status: 0, cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
}

function requestOnce(url, options) {
  return isNative() && capacitorHttp() ? nativeRequest(url, options) : browserRequest(url, options);
}

/* ------------------------------------------------------------- public API */

export async function universalFetch(url, options = {}) {
  if (!url) throw new NetworkError('universalFetch: пустой URL');

  const attempts = Math.min(Math.max(Number(options.retries) || MAX_ATTEMPTS, 1), 5);
  const retryOnNetworkError = options.retryOnNetworkError !== false;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await requestOnce(url, options);
      const retryable = RETRY_STATUSES.includes(response.status);
      if (!retryable || attempt === attempts) return response;
      await sleep(retryDelay(attempt, response));
    } catch (error) {
      lastError = error instanceof NetworkError
        ? error
        : new NetworkError(error?.message || 'Неизвестная сетевая ошибка', { url, cause: error });

      if (!retryOnNetworkError || attempt === attempts) throw lastError;
      await sleep(retryDelay(attempt, null));
    }
  }

  throw lastError || new NetworkError('Запрос не выполнен', { url });
}

export async function fetchJson(url, options = {}) {
  const response = await universalFetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    throw new NetworkError('Ответ не является корректным JSON', { url: response.url, status: response.status, cause: error });
  }
  if (!response.ok) throw new HttpError(response);
  return data;
}

export function describeError(error) {
  if (!error) return 'Неизвестная ошибка';
  if (error instanceof NetworkError) {
    const status = error.status ? ` [${error.status}]` : '';
    return `${redactSecrets(error.message)}${status}`;
  }
  return redactSecrets(error.message || String(error));
}
