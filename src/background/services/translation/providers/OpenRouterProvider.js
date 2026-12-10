
import { TranslationProvider } from '../TranslationProvider.js';
import { createTranslationPrompt, createRomanizationPrompt } from '../prompts.js';
import { Utilities } from '../../../utils/utilities.js';
import { buildLLMThinkingParameters } from './CustomLLMProvider.js';
import { GeminiRomanizer } from '../../../gemini/geminiRomanizer.js';
import { GeminiService } from '../../../gemini/geminiService.js';
import { unitSystemPrompt } from '../../../gemini/unitRomanization.js';
import { chatMessages, cleanLLMJson, fetchLLMJson, llmRequestSignal } from '../llmTransport.js';
import { parseStructuredTranslation, TRANSLATION_SYSTEM_PROMPT, validateTranslationInput } from '../structuredTranslation.js';

export class OpenRouterProvider extends TranslationProvider {
    constructor(settings) {
        super(settings);
        this.apiKey = settings.openRouterApiKey;
        this.model = settings.openRouterModel || 'google/gemini-2.0-flash-001';
    }

    async translateStructured(lines, targetLang, songInfo, { signal } = {}) {
        validateTranslationInput(lines);
        const prompt = createTranslationPrompt(this.settings, lines, targetLang, songInfo);
        const messages = chatMessages(this.model, TRANSLATION_SYSTEM_PROMPT, [{ role: 'user', content: prompt }]);
        const content = await this.requestContent(messages, signal);
        return parseStructuredTranslation(content, lines);
    }

    async romanize(originalLyrics, targetLang, songInfo = {}, targetScript = 'latin', options = {}) {
        // Latin output follows the shared per-unit contract instead of the
        // free-text path below, so both AI providers behave identically.
        if (targetScript === 'latin') {
            const romanizer = new GeminiRomanizer(this.settings, {
                providerName: 'OpenRouter',
                requestContent: (contents, _schema, signal) => {
                    const messages = chatMessages(this.model, unitSystemPrompt(), contents.map(({ role, parts }) => ({
                        role: role === 'model' ? 'assistant' : role,
                        content: parts.map(part => part.text).join('\n'),
                    })));
                    return this.requestContent(messages, signal);
                },
            });
            return romanizer.romanize(
                GeminiService.prepareStructuredInput(originalLyrics), GeminiService.romanizationContext(originalLyrics, songInfo), targetLang, targetScript, options
            );
        }

        if (!this.apiKey) {
            throw new Error('OpenRouter API Key is missing. Please set it in Settings.');
        }
        const signal = llmRequestSignal(options.signal);
        signal.throwIfAborted();
        const { lyricsForApi, reconstructionPlan } = this.prepareLyrics(originalLyrics, targetScript);
        const hasAnyChunks = lyricsForApi.some(line => line.chunk && line.chunk.length > 0);

        if (lyricsForApi.length === 0) {
            return this.reconstructLyrics([], reconstructionPlan);
        }

        let prompt;
        if (this.settings.overrideGeminiRomanizePrompt && this.settings.customGeminiRomanizePrompt) {
            const songContext = (songInfo.title && songInfo.artist)
                ? `\n# SONG CONTEXT\n- Title: ${songInfo.title}\n- Artist: ${songInfo.artist}\n`
                : '';
            prompt = songContext + this.settings.customGeminiRomanizePrompt;
        } else {
            prompt = createRomanizationPrompt(lyricsForApi, hasAnyChunks, songInfo, targetLang, targetScript);
        }

        // Add specific instruction for OpenRouter
        const refinedPrompt = prompt + `\n\nIMPORTANT: Return PURE JSON only. No markdown formatting.`;

        const messages = chatMessages(this.model, 'Transliterate how lyrics are sung into the requested script. Return only JSON.',
            [{ role: 'user', content: refinedPrompt }]);

        const validResultsMap = new Map();
        let lastError = null;
        const maxAttempts = 3;

        let lastBrokenIndices = [];

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const rawContent = await this.requestContent(messages, signal, false);
                const cleanedText = cleanLLMJson(rawContent);

                let parsedJson;
                try {
                    parsedJson = JSON.parse(cleanedText);
                } catch (jsonErr) {
                    if (attempt < maxAttempts) {
                        messages.push({ role: "assistant", content: rawContent || "" });
                        messages.push({
                            role: "user",
                            content: `Your previous response was not valid JSON. Please provide valid JSON adhering to the schema. Error: ${jsonErr.message}`
                        });
                        continue;
                    } else {
                        throw jsonErr;
                    }
                }

                const returnedLines = Array.isArray(parsedJson)
                    ? parsedJson
                    : (parsedJson?.romanized_lyrics || parsedJson?.fixed_lines || []);

                if (Array.isArray(returnedLines)) {
                    returnedLines.forEach((retLine, i) => {
                        if (!retLine) return;
                        let lineIndex = -1;
                        if (typeof retLine.original_line_index === 'number') {
                            lineIndex = retLine.original_line_index;
                        } else if (returnedLines.length === lyricsForApi.length) {
                            lineIndex = i;
                        } else if (lastBrokenIndices.length > 0 && returnedLines.length === lastBrokenIndices.length) {
                            lineIndex = lastBrokenIndices[i];
                        }

                        if (lineIndex >= 0 && lineIndex < lyricsForApi.length) {
                            const origLine = lyricsForApi[lineIndex];
                            if (this.isLineValid(origLine, retLine, targetScript)) {
                                validResultsMap.set(lineIndex, {
                                    ...retLine,
                                    original_line_index: lineIndex
                                });
                            }
                        }
                    });
                }

                const brokenLineIndices = [];
                lyricsForApi.forEach((origLine, index) => {
                    if (!validResultsMap.has(index)) {
                        brokenLineIndices.push(index);
                    }
                });
                lastBrokenIndices = brokenLineIndices;

                if (brokenLineIndices.length === 0) {
                    console.log(`OpenRouter romanization completed successfully on attempt ${attempt}`);
                    break;
                }

                if (attempt < maxAttempts) {
                    console.warn(`OpenRouter romanization attempt ${attempt}: ${brokenLineIndices.length} broken/missing line(s) [indices: ${brokenLineIndices.join(', ')}]. Sending targeted repair user prompt.`);

                    const brokenLinesForApi = brokenLineIndices.map(idx => lyricsForApi[idx]);

                    messages.push({ role: "assistant", content: rawContent || "" });
                    messages.push({
                        role: "user",
                        content: `Your previous response was missing, incomplete, or contained text that was not fully transliterated into the target script for line index(es): [${brokenLineIndices.join(', ')}].

Please fix and return ONLY the transliteration for these broken line(s) below in a JSON object with a "romanized_lyrics" array:

${JSON.stringify(brokenLinesForApi, null, 2)}

Requirements:
1. Include ONLY the broken line(s) requested above. Do NOT include previously valid lines.
2. Every item MUST include its correct "original_line_index" matching the input (${brokenLineIndices.join(', ')}).
3. The "text" field (and "chunk" text fields if chunks were provided) MUST be fully transliterated into the target script ("${targetScript}"). Do NOT leave source-script text.`
                    });
                } else {
                    console.warn(`OpenRouter romanization reached max attempts (${maxAttempts}). Proceeding with best-effort results.`);
                }

            } catch (e) {
                signal.throwIfAborted();
                if (e instanceof RangeError) throw e;
                console.warn(`OpenRouter API attempt ${attempt} failed:`, e.message);
                lastError = e;
                if (attempt === maxAttempts && validResultsMap.size === 0) {
                    throw e;
                }
            }
        }

        if (validResultsMap.size === 0 && lastError) {
            throw new Error(`OpenRouter romanization failed: ${lastError.message}`);
        }

        const assembledLines = lyricsForApi.map((origLine, index) => {
            const retLine = validResultsMap.get(index);
            if (retLine) return retLine;
            return { text: origLine.text, original_line_index: index };
        });

        return this.reconstructLyrics(assembledLines, reconstructionPlan);
    }

    async requestContent(messages, signal, useThinking = true) {
        if (!this.apiKey) throw new Error('OpenRouter API Key is missing. Please set it in Settings.');
        const data = await fetchLLMJson('https://openrouter.ai/api/v1/chat/completions', 'OpenRouter API', {
            headers: {
                Authorization: 'Bearer ' + this.apiKey,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://github.com/ibratabian17/youlyplus',
                'X-Title': 'YouLy+'
            },
            signal,
            body: {
                model: this.model,
                messages,
                response_format: { type: 'json_object' },
                ...(useThinking ? buildLLMThinkingParameters(this.settings, 'openrouter') : {}),
            },
        });
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new Error('OpenRouter returned no message content.');
        return content;
    }

    isLineValid(origLine, retLine, targetScript = 'latin') {
        if (!retLine || typeof retLine !== 'object') return false;

        if (!retLine.text || typeof retLine.text !== 'string' || retLine.text.trim() === '') {
            return false;
        }

        if (targetScript === 'latin') {
            if (!Utilities.isPurelyLatinScript(retLine.text)) {
                return false;
            }
            if (retLine.text.trim() === origLine.text.trim()) {
                return false;
            }
        } else {
            if (!Utilities.containsScript(retLine.text, targetScript)) {
                return false;
            }
            if (retLine.text.trim() === origLine.text.trim()) {
                return false;
            }
        }

        if (origLine.chunk && Array.isArray(origLine.chunk) && origLine.chunk.length > 0) {
            if (!Array.isArray(retLine.chunk) || retLine.chunk.length === 0) {
                return false;
            }
            for (const c of retLine.chunk) {
                if (!c || typeof c.text !== 'string' || c.text.trim() === '') return false;
                if (targetScript === 'latin') {
                    if (!Utilities.isPurelyLatinScript(c.text)) return false;
                } else {
                    if (!Utilities.containsScript(c.text, targetScript)) return false;
                }
            }
        }

        return true;
    }

    prepareLyrics(originalLyrics, targetScript = 'latin') {
        const lyricsForApi = [];
        const reconstructionPlan = [];
        const contentToApiIndexMap = new Map();

        // Inspect input structure – originalLyrics usually has a 'data' property array
        const lines = originalLyrics.data || [];

        lines.forEach((line, originalIndex) => {
            // Lines already written in the requested target script are passed through unchanged.
            if (Utilities.isInTargetScript(line.text, targetScript)) {
                reconstructionPlan.push({ type: 'latin', data: line, originalIndex });
                return;
            }

            const contentKey = JSON.stringify({ text: line.text, chunk: line.chunk });

            if (contentToApiIndexMap.has(contentKey)) {
                reconstructionPlan.push({
                    type: 'api',
                    apiIndex: contentToApiIndexMap.get(contentKey),
                    originalIndex
                });
            } else {
                const newApiIndex = lyricsForApi.length;
                const apiLine = { text: line.text, original_line_index: newApiIndex };

                // Map syllabus to chunk if present (structure used in GeminiRomanizer)
                // originalLyrics often uses 'syllabus' for chunks, but GeminiRomanizer expects 'chunk' in apiLine
                if (line.syllabus && line.syllabus.length > 0) {
                    apiLine.chunk = line.syllabus.map((s, idx) => ({ text: s.text, chunkIndex: idx }));
                }

                lyricsForApi.push(apiLine);
                contentToApiIndexMap.set(contentKey, newApiIndex);
                reconstructionPlan.push({ type: 'api', apiIndex: newApiIndex, originalIndex });
            }
        });

        return { lyricsForApi, reconstructionPlan };
    }

    reconstructLyrics(romanizedApiLyrics, reconstructionPlan) {
        const fullList = [];

        reconstructionPlan.forEach(planItem => {
            let reconstructedLine;

            if (planItem.type === 'latin') {
                // For already Latin lines, we need to ensure structure matches what the app expects
                // Usually mapping back to 'syllabus' if 'chunk' is used internally
                reconstructedLine = {
                    ...planItem.data, // preserves original
                    // ensure we don't accidentally overwrite something wrong, but keep original structure
                };
            } else {
                const apiResult = romanizedApiLyrics[planItem.apiIndex];
                if (!apiResult) {
                    // Fallback if API missed a line
                    reconstructedLine = { text: "", original_line_index: planItem.originalIndex };
                } else {
                    reconstructedLine = {
                        ...apiResult,
                        original_line_index: planItem.originalIndex
                    };
                }
            }

            fullList[planItem.originalIndex] = reconstructedLine;
        });

        return fullList;
    }
}
