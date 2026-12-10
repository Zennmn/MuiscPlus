import { TranslationProvider } from '../TranslationProvider.js';
import { createTranslationPrompt } from '../prompts.js';
import { GeminiRomanizer } from '../../../gemini/geminiRomanizer.js';
import { GeminiService } from '../../../gemini/geminiService.js';
import { unitSystemPrompt } from '../../../gemini/unitRomanization.js';
import { chatMessages, fetchLLMJson, validateLLMInput } from '../llmTransport.js';
import { parseStructuredTranslation, parseTranslationJson, TRANSLATION_SYSTEM_PROMPT, validateTranslationInput } from '../structuredTranslation.js';

export function customLLMEndpoint(value) {
    const url = new URL(String(value || '').trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Enter an HTTP(S) API base URL without credentials or query parameters.');
    }
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/chat/completions') ? path : `${path || '/v1'}/chat/completions`;
    return url;
}

const transportHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'trailer', 'upgrade', 'te']);

export function parseCustomHeaders(value = '') {
    const invalid = () => new Error('Invalid custom LLM headers. Use one permitted HTTP header per line.');
    if (value.length > 16 * 1024) throw invalid();
    const headers = new Map();
    for (const raw of value.split(/\r?\n/)) {
        const line = raw.replace(/^[ \t]+|[ \t]+$/g, '');
        if (!line) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) throw invalid();
        const name = line.slice(0, colon).replace(/[ \t]+$/g, '').toLowerCase();
        const content = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
        if (!/^[!#$%&'*+.^_|~0-9a-z\x60-]+$/.test(name) || transportHeaders.has(name) ||
            /[\x00-\x08\x0A-\x1F\x7F\u0100-\uFFFF]/.test(content)) throw invalid();
        headers.set(name, content);
    }
    return headers;
}

export function resolveLLMThinkingFormat(settings = {}) {
    if (['deepseek', 'openrouter', 'none'].includes(settings.llmThinkingFormat)) {
        return settings.llmThinkingFormat;
    }
    let hostname = '';
    try { hostname = new URL(String(settings.customLLMBaseUrl || '').trim()).hostname; } catch (_) {}
    if (hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai')) return 'openrouter';
    if (hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com')
        || /deepseek/i.test(String(settings.customLLMModel || '')) || settings.llmThinkingEnabled === true) {
        return 'deepseek';
    }
    return 'none';
}

export function buildLLMThinkingParameters(settings = {}, format = resolveLLMThinkingFormat(settings)) {
    if (format === 'none') return {};
    const enabled = settings.llmThinkingEnabled === true;
    const effort = ['low', 'high', 'max'].includes(settings.llmThinkingEffort)
        ? settings.llmThinkingEffort : 'high';
    if (format === 'openrouter') {
        return { reasoning: { enabled, exclude: true, ...(enabled ? { effort } : {}) } };
    }
    if (format === 'deepseek') {
        return {
            thinking: { type: enabled ? 'enabled' : 'disabled' },
            ...(enabled ? { reasoning_effort: effort } : {})
        };
    }
    return {};
}

export class CustomLLMProvider extends TranslationProvider {
    async translate(texts, targetLang, songInfo = {}, { signal, useCustomHeaders = true } = {}) {
        if (!texts.length) return [];
        validateLLMInput(texts);
        const { title, artist } = songInfo;
        const prompt = `Translate these lyrics into ${targetLang}. Song metadata: ${JSON.stringify({ title, artist })}\n`
            + `INPUT LINES:\n${JSON.stringify(texts)}\nReturn only JSON: {"translated_lyrics": [one translated string per input line]}. Keep exactly ${texts.length} lines in order.`;
        const messages = chatMessages(this.settings.customLLMModel,
            'Translate song lyrics. Return only the requested JSON.', [{ role: 'user', content: prompt }]);
        const content = await this.requestContent(messages, { signal, useCustomHeaders });
        const { translated_lyrics: lines } = parseTranslationJson(content);
        if (!Array.isArray(lines) || lines.length !== texts.length || lines.some(line => typeof line !== 'string' || !line.trim())) {
            throw new Error('The LLM translation line count or format does not match the input.');
        }
        return lines;
    }

    async translateStructured(lines, targetLang, songInfo, { signal } = {}) {
        validateTranslationInput(lines);
        const prompt = createTranslationPrompt(this.settings, lines, targetLang, songInfo);
        const messages = chatMessages(this.settings.customLLMModel, TRANSLATION_SYSTEM_PROMPT, [{ role: 'user', content: prompt }]);
        const content = await this.requestContent(messages, { signal, useCustomHeaders: true });
        return parseStructuredTranslation(content, lines);
    }

    async romanize(originalLyrics, targetLang, songInfo = {}, targetScript = 'latin', options = {}) {
        const romanizer = new GeminiRomanizer(this.settings, {
            providerName: 'Third-party LLM',
            requestContent: (contents, schema, signal, unitOptions) => {
                const system = unitOptions ? unitSystemPrompt()
                    : 'Transliterate how lyrics are sung into the requested script. Return only JSON matching ' + JSON.stringify(schema);
                const messages = chatMessages(this.settings.customLLMModel, system, contents.map(({ role, parts }) => ({
                    role: role === 'model' ? 'assistant' : role,
                    content: parts.map(part => part.text).join('\n'),
                })));
                return this.requestContent(messages, { signal, useCustomHeaders: true });
            },
        });
        return romanizer.romanize(
            GeminiService.prepareStructuredInput(originalLyrics), GeminiService.romanizationContext(originalLyrics, songInfo), targetLang, targetScript, options
        );
    }

    async requestContent(messages, { signal, useCustomHeaders = true } = {}) {
        signal?.throwIfAborted();
        const endpoint = customLLMEndpoint(this.settings.customLLMBaseUrl);
        const model = this.settings.customLLMModel?.trim();
        if (!model) throw new Error('Set the third-party LLM model name in Settings.');
        const permissions = globalThis.browser?.permissions || globalThis.chrome?.permissions;
        if (permissions && !await permissions.contains({ origins: [`${endpoint.origin}/*`] })) {
            throw new Error('Authorize the API address using the connection test in Settings.');
        }
        const headers = { 'Content-Type': 'application/json' };
        if (this.settings.customLLMApiKey?.trim()) headers.Authorization = 'Bearer ' + this.settings.customLLMApiKey.trim();
        if (useCustomHeaders) {
            for (const [name, value] of parseCustomHeaders(this.settings.customLLMHeaders)) {
                if (name === 'authorization') delete headers.Authorization;
                if (name === 'content-type') delete headers['Content-Type'];
                Object.defineProperty(headers, name, { value, enumerable: true });
            }
        }
        const data = await fetchLLMJson(endpoint.href, 'Third-party LLM', {
            headers, credentials: 'omit', redirect: 'error', signal,
            body: { model, stream: false, messages, ...buildLLMThinkingParameters(this.settings) },
        });
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new Error('The API response has no message content.');
        return content;
    }
}
