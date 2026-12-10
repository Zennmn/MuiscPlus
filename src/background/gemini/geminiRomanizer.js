import { CONFIG } from '../constants.js';
import { Utilities } from '../utils/utilities.js';
import { createRomanizationPrompt } from '../services/translation/prompts.js';
import { cleanLLMJson, fetchGeminiContent, llmRequestSignal } from '../services/translation/llmTransport.js';
import { SchemaBuilder } from './schemaBuilder.js';
import { GoogleService } from '../services/googleService.js';
import {
  prepareUnitLines,
  createUnitSchema,
  createUnitPrompt,
  createUnitRepairPrompt,
  normalizeLatinLanguageTag,
  RomanizationResponseError,
  unitSystemPrompt,
  applyUnitReadings,
} from './unitRomanization.js';

export class GeminiRomanizer {
  constructor(settings, { requestContent, providerName = 'Gemini' } = {}) {
    this.settings = settings;
    this.requestContent = requestContent;
    this.providerName = providerName;
    this.modelName = settings.geminiRomanizationModel;
  }

  async romanize(structuredInput, songInfo = {}, targetLang, targetScript = 'latin', options = {}) {
    // Latin output follows the per-unit contract: one reading string per timed
    // unit, so no free-text alignment step is needed.
    if (targetScript === 'latin') {
      return this.romanizeUnits(structuredInput, songInfo, options);
    }

    const signal = llmRequestSignal(options.signal);
    signal.throwIfAborted();
    const { lyricsForApi, reconstructionPlan } = this.prepareLyrics(structuredInput, targetScript);
    const hasAnyChunks = lyricsForApi.some(line => line.chunk && line.chunk.length > 0);

    if (lyricsForApi.length === 0) {
      return this.reconstructLyrics([], reconstructionPlan, hasAnyChunks);
    }

    const initialPrompt = this.createInitialPrompt(lyricsForApi, hasAnyChunks, songInfo, targetLang, targetScript);
    const schema = SchemaBuilder.buildRomanizationSchema(hasAnyChunks);

    const contents = [{ role: 'user', parts: [{ text: initialPrompt }] }];
    const validResultsMap = new Map();

    let responseText;
    let lastError = null;
    const maxAttempts = 3;

    let lastBrokenIndices = [];

    // Ask the provider up to 3 times to repair missing/unromanized lines.
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        responseText = await this.callGeminiAPI(contents, schema, signal);
        const cleanedText = cleanLLMJson(responseText);
        let parsedJson;

        try {
          parsedJson = JSON.parse(cleanedText);
        } catch (jsonErr) {
          if (attempt < maxAttempts) {
            contents.push({ role: 'model', parts: [{ text: responseText || '' }] });
            contents.push({
              role: 'user',
              parts: [{ text: `Your previous response was not valid JSON. Please provide valid JSON adhering to the schema. Error: ${jsonErr.message}` }]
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
          console.log(`${this.providerName} romanization completed successfully on attempt ${attempt}`);
          break;
        }

        if (attempt < maxAttempts) {
          console.warn(`${this.providerName} romanization attempt ${attempt}: ${brokenLineIndices.length} broken/missing line(s) [indices: ${brokenLineIndices.join(', ')}]. Sending targeted repair user prompt.`);

          const brokenLinesForApi = brokenLineIndices.map(idx => lyricsForApi[idx]);

          contents.push({ role: 'model', parts: [{ text: responseText || '' }] });
          contents.push({
            role: 'user',
            parts: [{
              text: `Your previous response was missing, incomplete, or contained text that was not fully transliterated into the target script for line index(es): [${brokenLineIndices.join(', ')}].

Please fix and return ONLY the transliteration for these broken line(s) below as {"romanized_lyrics": [the corrected line objects]}:

${JSON.stringify(brokenLinesForApi, null, 2)}

Requirements:
1. Include ONLY the broken line(s) requested above. Do NOT include previously valid lines.
2. Every item MUST include its correct "original_line_index" matching the input (${brokenLineIndices.join(', ')}).
3. The "text" field (and "chunk" text fields if chunks were provided) MUST be fully transliterated into the target script ("${targetScript}"). Do NOT leave source-script text.`
            }]
          });
        } else {
          console.warn(`${this.providerName} romanization reached max attempts (${maxAttempts}). Proceeding with best-effort results for remaining ${brokenLineIndices.length} line(s).`);
        }

      } catch (e) {
        signal.throwIfAborted();
        if (e instanceof RangeError) throw e;
        console.warn(`${this.providerName} API call attempt ${attempt} failed:`, e.message);
        lastError = e;
        if (attempt === maxAttempts && validResultsMap.size === 0) {
          throw e;
        }
      }
    }

    if (validResultsMap.size === 0) {
      throw new Error(`${this.providerName} romanization failed: ${lastError?.message || 'No valid transliterated lines were returned.'}`);
    }

    // Align each line using GoogleService.alignRomanizationAnchors directly
    const alignedApiLyrics = lyricsForApi.map((origLine, index) => {
      const retLine = validResultsMap.get(index);

      let chunkTexts = [];
      if (retLine && Array.isArray(retLine.chunk)) {
        chunkTexts = retLine.chunk.map(c => (c && typeof c.text === 'string') ? c.text.trim() : '').filter(Boolean);
      }

      let fullLineRom = '';
      if (retLine && retLine.text) {
        fullLineRom = retLine.text;
      } else if (chunkTexts.length > 0) {
        fullLineRom = chunkTexts.join('');
      } else {
        fullLineRom = origLine.text;
      }

      if (!origLine.chunk || origLine.chunk.length === 0) {
        return {
          text: fullLineRom,
          original_line_index: index
        };
      }

      const originalSyllables = origLine.chunk;
      const M = originalSyllables.length;

      let romanizedGuides = chunkTexts;
      if (romanizedGuides.length !== M) {
        romanizedGuides = originalSyllables.map(s => s.text || '');
      }

      // Direct call to GoogleService's DP Anchor Alignment algorithm
      const alignedChunks = GoogleService.alignRomanizationAnchors(fullLineRom, romanizedGuides, originalSyllables);

      const formattedChunks = originalSyllables.map((s, i) => ({
        text: alignedChunks[i] || ""
      }));

      return {
        text: formattedChunks.map(c => c.text).join(""),
        chunk: formattedChunks,
        original_line_index: index
      };
    });

    return this.reconstructLyrics(alignedApiLyrics, reconstructionPlan, hasAnyChunks);
  }

  async romanizeUnits(structuredInput, songInfo = {}, { signal, cantoneseOnly = false } = {}) {
    signal = llmRequestSignal(signal);
    signal.throwIfAborted();
    const lines = prepareUnitLines(structuredInput);
    if (!lines.length) return [];
    const results = new Map();
    const schema = createUnitSchema(cantoneseOnly);
    const customPrompt = this.settings.overrideGeminiRomanizePrompt ? this.settings.customGeminiRomanizePrompt : '';
    const timing = structuredInput.some(line => line.chunk?.length) ? 'Word' : 'Line';
    const initial = { role: 'user', parts: [{ text: createUnitPrompt(lines, { ...songInfo, timing }, customPrompt, cantoneseOnly) }] };
    let pending = lines;
    let lang = '';
    let lastError;
    for (let attempt = 0; attempt < 3 && pending.length; attempt++) {
      signal.throwIfAborted();
      const contents = attempt
        ? [initial, { role: 'user', parts: [{ text: createUnitRepairPrompt(pending, lang) }] }]
        : [initial];
      let parsed;
      try {
        const response = await this.callGeminiAPI(contents, schema, signal, { cantoneseOnly });
        signal.throwIfAborted();
        parsed = JSON.parse(cleanLLMJson(response));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RangeError) throw error;
        lastError = error;
        continue;
      }
      if (cantoneseOnly && !results.size && parsed?.skip === true && Object.keys(parsed).length === 1) return null;
      const candidate = normalizeLatinLanguageTag(parsed?.lang);
      if (!candidate || (lang && candidate !== lang) || !Array.isArray(parsed?.lines) ||
          (cantoneseOnly && candidate !== 'zh-Latn-jyutping') || parsed.skip === true) continue;
      let previous = -1;
      const pendingIds = new Set(pending.map(line => line.i));
      if (parsed.lines.some(row => {
        if (!pendingIds.has(row?.i) || row.i <= previous) return true;
        previous = row.i;
        return false;
      })) continue;
      const answers = new Map(parsed.lines.map(row => [row.i, row]));
      for (const line of pending) {
        const row = answers.get(line.i);
        const readings = row && applyUnitReadings(line.units, row.readings, row.english_units);
        if (!readings) continue;
        lang = candidate;
        results.set(line.i, {
          text: readings.join(''),
          original_line_index: line.i,
          romanizationLanguage: lang,
          ...(structuredInput[line.i].chunk?.length ? { chunk: readings.map(text => ({ text })) } : {}),
        });
      }
      pending = pending.filter(line => !results.has(line.i));
    }
    if (pending.length) throw new RomanizationResponseError(this.providerName + ' romanization failed: incomplete or invalid unit readings.', { cause: lastError });
    return structuredInput.map((_, index) => results.get(index) || {});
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

  async callGeminiAPI(contents, schema, signal, unitOptions) {
    signal?.throwIfAborted();
    if (this.requestContent) return this.requestContent(contents, schema, signal, unitOptions);
    if (!this.settings.geminiApiKey) throw new Error('Gemini API Key is not provided');

    return fetchGeminiContent(this.settings.geminiApiKey, this.modelName, contents, {
      schema, signal, systemPrompt: unitOptions ? unitSystemPrompt() : undefined,
    });
  }

  prepareLyrics(structuredInput, targetScript = 'latin') {
    const lyricsForApi = [];
    const reconstructionPlan = [];
    const contentToApiIndexMap = new Map();

    structuredInput.forEach((line, originalIndex) => {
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

        if (line.chunk && line.chunk.length > 0) {
          apiLine.chunk = line.chunk;
        }

        lyricsForApi.push(apiLine);
        contentToApiIndexMap.set(contentKey, newApiIndex);
        reconstructionPlan.push({ type: 'api', apiIndex: newApiIndex, originalIndex });
      }
    });

    return { lyricsForApi, reconstructionPlan };
  }

  reconstructLyrics(romanizedApiLyrics, reconstructionPlan, hasAnyChunks) {
    const fullList = [];

    reconstructionPlan.forEach(planItem => {
      let reconstructedLine;

      if (planItem.type === 'latin') {
        reconstructedLine = {
          ...planItem.data,
          text: planItem.data.text,
          chunk: hasAnyChunks && planItem.data.chunk
            ? planItem.data.chunk.map(c => ({ ...c, text: c.text }))
            : undefined,
          original_line_index: planItem.originalIndex
        };
      } else {
        const apiResult = romanizedApiLyrics[planItem.apiIndex];
        reconstructedLine = {
          ...apiResult,
          original_line_index: planItem.originalIndex
        };
      }

      fullList[planItem.originalIndex] = reconstructedLine;
    });

    return fullList;
  }

  createInitialPrompt(lyricsForApi, hasAnyChunks, songInfo = {}, targetLang, targetScript = 'latin') {
    const { overrideGeminiRomanizePrompt, customGeminiRomanizePrompt } = this.settings;

    if (overrideGeminiRomanizePrompt && customGeminiRomanizePrompt) {
      const songContext = (songInfo.title && songInfo.artist)
        ? `\n# SONG CONTEXT\n- Title: ${songInfo.title}\n- Artist: ${songInfo.artist}\n`
        : '';
      return songContext + customGeminiRomanizePrompt
        + `\n\n# TARGET SCRIPT\n${targetScript}\n\n# INPUT DATA TO TRANSLITERATE\n${JSON.stringify(lyricsForApi, null, 2)}`;
    }

    return createRomanizationPrompt(lyricsForApi, hasAnyChunks, songInfo, targetLang, targetScript);
  }
}
