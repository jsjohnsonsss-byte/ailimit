/**
 * Универсальный fetch с поддержкой CapacitorHttp и авто-повтором
 */

class UniversalFetch {
    constructor() {
        this.timeout = 180000; // 3 минуты
        this.retryDelay = 2000;
        this.maxRetries = 3;
        this.isCapacitor = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform;
    }

    async fetch(url, options = {}) {
        const retryCodes = [429, 502, 503];
        let retries = 0;

        while (retries <= this.maxRetries) {
            try {
                if (this.isCapacitor && this.isHttpUrl(url)) {
                    return await this.capacitorFetch(url, options);
                } else {
                    return await this.webFetch(url, options);
                }
            } catch (error) {
                if (retries === this.maxRetries || !retryCodes.includes(error.status)) {
                    throw error;
                }

                retries++;
                await this.delay(this.retryDelay * Math.pow(2, retries - 1));
            }
        }
    }

    async capacitorFetch(url, options) {
        const { Http } = Capacitor.Plugins;
        
        const config = {
            url,
            method: options.method || 'GET',
            headers: options.headers || {},
            connectTimeout: this.timeout,
            readTimeout: this.timeout
        };

        if (options.body) {
            if (typeof options.body === 'string') {
                config.data = options.body;
            } else if (options.body instanceof FormData) {
                // FormData обработка для Capacitor
                const formData = {};
                for (const [key, value] of options.body.entries()) {
                    formData[key] = value;
                }
                config.data = formData;
            } else {
                config.data = JSON.stringify(options.body);
                config.headers['Content-Type'] = 'application/json';
            }
        }

        try {
            const response = await Http.request(config);
            
            if (response.status >= 400) {
                const error = new Error(`HTTP ${response.status}: ${response.data}`);
                error.status = response.status;
                error.response = response;
                throw error;
            }

            return {
                ok: response.status >= 200 && response.status < 300,
                status: response.status,
                statusText: this.getStatusText(response.status),
                headers: new Headers(response.headers || {}),
                json: async () => {
                    try {
                        return typeof response.data === 'string' 
                            ? JSON.parse(response.data) 
                            : response.data;
                    } catch {
                        throw new Error('Invalid JSON response');
                    }
                },
                text: async () => {
                    return typeof response.data === 'string' 
                        ? response.data 
                        : JSON.stringify(response.data);
                },
                arrayBuffer: async () => {
                    if (typeof response.data === 'string') {
                        const encoder = new TextEncoder();
                        return encoder.encode(response.data).buffer;
                    }
                    throw new Error('ArrayBuffer not supported for non-string data');
                }
            };
        } catch (error) {
            if (error.response) {
                const httpError = new Error(`HTTP ${error.response.status}: ${error.response.data}`);
                httpError.status = error.response.status;
                httpError.response = error.response;
                throw httpError;
            }
            throw error;
        }
    }

    async webFetch(url, options) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        try {
            const response = await fetch(url, {
                ...options,
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                const error = new Error(`HTTP ${response.status}: ${response.statusText}`);
                error.status = response.status;
                error.response = response;
                throw error;
            }

            return response;
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                const timeoutError = new Error(`Request timeout after ${this.timeout}ms`);
                timeoutError.status = 408;
                throw timeoutError;
            }
            throw error;
        }
    }

    isHttpUrl(url) {
        return url.startsWith('http://') || url.startsWith('https://');
    }

    getStatusText(status) {
        const statusTexts = {
            200: 'OK',
            201: 'Created',
            204: 'No Content',
            400: 'Bad Request',
            401: 'Unauthorized',
            403: 'Forbidden',
            404: 'Not Found',
            429: 'Too Many Requests',
            500: 'Internal Server Error',
            502: 'Bad Gateway',
            503: 'Service Unavailable'
        };
        return statusTexts[status] || 'Unknown';
    }

    async delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Методы для удобства
    async get(url, options = {}) {
        return this.fetch(url, { ...options, method: 'GET' });
    }

    async post(url, data, options = {}) {
        return this.fetch(url, {
            ...options,
            method: 'POST',
            body: typeof data === 'string' ? data : JSON.stringify(data),
            headers: {
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async put(url, data, options = {}) {
        return this.fetch(url, {
            ...options,
            method: 'PUT',
            body: typeof data === 'string' ? data : JSON.stringify(data),
            headers: {
                'Content-Type': 'application/json',
                ...options.headers
            }
        });
    }

    async delete(url, options = {}) {
        return this.fetch(url, { ...options, method: 'DELETE' });
    }

    // Stream поддержка (базовая)
    async stream(url, options = {}, onChunk) {
        if (this.isCapacitor) {
            throw new Error('Streaming not supported in Capacitor mode');
        }

        const response = await this.webFetch(url, options);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                const chunk = decoder.decode(value);
                if (onChunk) onChunk(chunk);
            }
        } finally {
            reader.releaseLock();
        }

        return response;
    }
}

// Экспорт синглтона
export const net = new UniversalFetch();

// Экспорт для совместимости
export const universalFetch = net.fetch.bind(net);
