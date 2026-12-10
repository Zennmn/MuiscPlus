// ==================================================================================================
// TRANSLATION SERVICE
// ==================================================================================================

import { state } from '../storage/state.js';
import { translationsDB } from '../storage/database.js';
import { SettingsManager } from '../storage/settings.js';
import { CONFIG, PROVIDERS } from '../constants.js';
import { Utilities } from '../utils/utilities.js';
import { canMachineTranslateLyrics, sourceTranslationData, isChineseLanguage, getLyricsLanguageContext, isChineseLyricLine, chinesePronunciationPolicy } from '../utils/lyricsLanguage.js';
import { LyricsService } from './lyricsService.js';

import { GoogleProvider } from '../services/translation/providers/GoogleProvider.js';
import { GeminiProvider } from '../services/translation/providers/GeminiProvider.js';
import { OpenRouterProvider } from '../services/translation/providers/OpenRouterProvider.js';
import { DeepLProvider } from '../services/translation/providers/DeepLProvider.js';
import { DeepLKeylessProvider } from '../services/translation/providers/DeepLKeylessProvider.js';
import { OfflineRomanizationProvider } from '../services/translation/providers/OfflineRomanizationProvider.js';
import { CustomLLMProvider, buildLLMThinkingParameters, parseCustomHeaders } from '../services/translation/providers/CustomLLMProvider.js';
import { prepareTranslationLines } from '../services/translation/structuredTranslation.js';

import { hasUsablePronunciation, RomanizationResponseError } from '../gemini/unitRomanization.js';

const LLM_PROVIDERS = new Set(['customllm', PROVIDERS.GEMINI, PROVIDERS.OPENROUTER]);

export class TranslationService {
  // Version 7 adds vocal IDs to translations and updates the romanization prompt.
  static cacheSchemaVersion = 7;
  static cacheEpoch = 0;
  static cacheMutationQueue = Promise.resolve();

  static queueCacheMutation(operation) {
    const run = this.cacheMutationQueue.then(operation, operation);
    this.cacheMutationQueue = run.catch(() => {});
    return run;
  }

  static async resetCache(target, operation) {
    this.cacheEpoch++;
    await this.queueCacheMutation(async () => {
      try {
        await operation();
      } finally {
        state.clear(target);
      }
    });
  }

  static cacheDimensions(settings, action, targetScript = settings.transliterationTargetScript || 'latin') {
    const translation = action === 'translate';
    const provider = translation ? settings.translationProvider || PROVIDERS.GOOGLE
      : settings.romanizationProvider || PROVIDERS.OFFLINE;
    const candidates = translation ? [provider]
      : this.resolveRomanizationProviders(settings, targetScript, settings.cantoneseOnly);
    const dimensions = {
      schema: this.cacheSchemaVersion,
      action,
      provider,
    };
    if (!translation) {
      dimensions.candidates = candidates;
      dimensions.hideChinesePronunciation = settings.hideChinesePronunciation === true;
      dimensions.cantoneseOnly = settings.cantoneseOnly === true;
    }
    if (candidates.some(name => LLM_PROVIDERS.has(name))) {
      dimensions.prompt = translation
        ? (settings.overrideGeminiPrompt && settings.customGeminiPrompt) || ''
        : (settings.overrideGeminiRomanizePrompt && settings.customGeminiRomanizePrompt) || '';
    }
    if (candidates.includes(PROVIDERS.GEMINI)) {
      dimensions.geminiModel = translation ? settings.geminiModel : settings.geminiRomanizationModel;
      dimensions.geminiCredential = !!settings.geminiApiKey;
    }
    if (candidates.includes(PROVIDERS.OPENROUTER)) {
      dimensions.openRouterModel = settings.openRouterModel;
      dimensions.openRouterCredential = !!settings.openRouterApiKey;
      if (translation || targetScript === 'latin') dimensions.openRouterThinking = buildLLMThinkingParameters(settings, 'openrouter');
    }
    if (candidates.includes('customllm')) {
      dimensions.customLLMBaseUrl = settings.customLLMBaseUrl?.trim();
      dimensions.customLLMModel = settings.customLLMModel?.trim();
      dimensions.customCredential = !!settings.customLLMApiKey?.trim();
      dimensions.customLLMHeadersFingerprint = settings.customLLMHeadersFingerprint || '';
      dimensions.customLLMThinking = buildLLMThinkingParameters(settings);
    }
    if (provider === PROVIDERS.DEEPL) dimensions.deeplCredential = !!settings.deeplApiKey;
    return dimensions;
  }

  static configurationFingerprint(settings, action, targetScript) {
    const value = JSON.stringify(this.cacheDimensions(settings, action, targetScript));
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ code, 0x85ebca6b);
    }
    return `cfg-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
  }

  static createCacheKey(songInfo, action, targetLang, targetScript, settings = {}) {
    const baseLyricsCacheKey = LyricsService.createCacheKey(songInfo);
    const config = this.configurationFingerprint(settings, action, targetScript);
    const target = action === 'translate' ? targetLang : `${targetLang} - ${targetScript}`;
    return `${baseLyricsCacheKey} - ${action} - ${target} - ${config}`;
  }

  static async getOrFetch(songInfo, action, targetLang, forceReload = false, signal) {
    signal?.throwIfAborted();
    const cacheEpoch = this.cacheEpoch;
    const settings = await SettingsManager.getTranslationSettings();
    const cacheEnabled = settings.cacheStrategy !== 'none';
    const actualTargetLang = (settings.customTranslateTarget && settings.customTranslateTarget !== 'auto')
      ? settings.customTranslateTarget
      : (targetLang || 'en');

    const targetScript = settings.transliterationTargetScript || 'latin';

    signal?.throwIfAborted();
    const { lyrics: originalLyrics, version: originalVersion } =
      await LyricsService.getOrFetch(songInfo, forceReload);
    signal?.throwIfAborted();

    if (Utilities.isEmptyLyrics(originalLyrics)) {
      throw new Error('Original lyrics not found or empty');
    }

    // Apply eligibility before reading either the completed or the negative cache.
    if (action === 'translate' && !canMachineTranslateLyrics(originalLyrics, songInfo)) {
      return { ...originalLyrics, data: sourceTranslationData(originalLyrics) };
    }

    const policy = action === 'romanize' && settings.hideChinesePronunciation
      ? chinesePronunciationPolicy(originalLyrics, songInfo) : 'standard';
    if (policy === 'hidden') return { ...originalLyrics, data: [] };
    if (policy === 'cantonese-only') settings.cantoneseOnly = true;
    const selectedProvider = action === 'translate' ? settings.translationProvider : settings.romanizationProvider;
    if (selectedProvider === 'customllm') {
      settings.customLLMHeadersFingerprint = await this.customHeadersFingerprint(settings.customLLMHeaders);
      signal?.throwIfAborted();
    }
    const translatedKey = this.createCacheKey(
      songInfo,
      action,
      actualTargetLang,
      targetScript,
      settings
    );

    if (!cacheEnabled) {
      this.cacheEpoch++;
      state.deleteCached(translatedKey);
      await this.queueCacheMutation(() => translationsDB.delete(translatedKey));
    }

    const skipKey = translatedKey + ' - non-cantonese-skip';

    if (cacheEnabled && !forceReload) {
      const cached = await this.getCached(translatedKey, originalVersion, cacheEpoch)
        || (policy === 'cantonese-only' && await this.getCached(skipKey, originalVersion, cacheEpoch));
      signal?.throwIfAborted();
      if (cached) return cached;
    }

    signal?.throwIfAborted();
    const translatedData = await this.performTranslation(
      originalLyrics,
      action,
      actualTargetLang,
      settings,
      songInfo,
      targetScript,
      { signal, policy }
    );
    signal?.throwIfAborted();
    const cacheKey = translatedData === null ? skipKey : translatedKey;
    const finalTranslatedLyrics = { ...originalLyrics, data: translatedData ?? [] };

    if (cacheEnabled) {
      await this.queueCacheMutation(async () => {
        if (cacheEpoch !== this.cacheEpoch) return;
        const current = await SettingsManager.getTranslationSettings();
        if (current.cacheStrategy === 'none' || signal?.aborted) return;
        const timestamp = Date.now();
        const record = {
          key: cacheKey,
          translatedLyrics: finalTranslatedLyrics,
          originalVersion,
          lastAccessedAt: timestamp,
          timestamp
        };

        if (forceReload && policy === 'cantonese-only') {
          const staleKey = cacheKey === skipKey ? translatedKey : skipKey;
          await translationsDB.delete(staleKey);
          state.deleteCached(staleKey);
          if (signal?.aborted) return;
        }
        const evicted = await translationsDB.setCapped(record, CONFIG.CACHE_MAX_ENTRIES);
        for (const key of evicted) state.deleteCached(key);
        if (cacheEpoch === this.cacheEpoch) {
          if (signal?.aborted) return;
          state.setCached(cacheKey, {
            translatedLyrics: finalTranslatedLyrics,
            originalVersion,
            lastAccessedAt: timestamp,
            timestamp
          });
        }
      });
    }

    signal?.throwIfAborted();
    return finalTranslatedLyrics;
  }

  static async customHeadersFingerprint(value) {
    const headers = [...parseCustomHeaders(value)].sort(([a], [b]) => a.localeCompare(b, 'en'));
    if (!headers.length) return '';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(headers)));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  static async getCached(key, originalVersion, expectedEpoch = this.cacheEpoch) {
    if (expectedEpoch !== this.cacheEpoch) return null;

    // Check memory
    const cached = state.getCached(key);
    if (cached) {
      if (cached.originalVersion === originalVersion) {
        await this.queueCacheMutation(async () => {
          if (expectedEpoch === this.cacheEpoch) await translationsDB.touch(key);
        });
        if (expectedEpoch !== this.cacheEpoch) return null;
        return cached.translatedLyrics;
      }
      state.deleteCached(key);
    }

    const dbCached = await translationsDB.touch(key);
    if (dbCached) {
      if (expectedEpoch !== this.cacheEpoch) return null;
      if (dbCached.originalVersion !== originalVersion) return null;
      state.setCached(key, {
        translatedLyrics: dbCached.translatedLyrics,
        originalVersion: dbCached.originalVersion,
        lastAccessedAt: dbCached.lastAccessedAt,
        timestamp: dbCached.timestamp
      });
      return dbCached.translatedLyrics;
    }

    return null;
  }

  static getProvider(providerName, settings) {
    switch (providerName) {
      case 'customllm':
        return new CustomLLMProvider(settings);
      case PROVIDERS.GEMINI:
        return new GeminiProvider(settings);
      case PROVIDERS.OPENROUTER:
        return new OpenRouterProvider(settings);
      case PROVIDERS.DEEPL:
        return new DeepLProvider(settings);
      case PROVIDERS.DEEPL_KEYLESS:
        return new DeepLKeylessProvider(settings);
      case PROVIDERS.OFFLINE:
        return new OfflineRomanizationProvider(settings);
      case PROVIDERS.GOOGLE:
      default:
        return new GoogleProvider(settings);
    }
  }

  static async performTranslation(originalLyrics, action, targetLang, settings, songInfo = {}, targetScript = 'latin', options) {
    if (action === 'translate') {
      return this.translate(originalLyrics, targetLang, settings, songInfo, options);
    } else if (action === 'romanize') {
      return this.romanize(originalLyrics, settings, songInfo, targetLang, targetScript, options);
    }

    return originalLyrics.data;
  }

  static async translate(originalLyrics, targetLang, settings, songInfo = {}, { signal } = {}) {
    signal?.throwIfAborted();
    if (!canMachineTranslateLyrics(originalLyrics, songInfo)) return sourceTranslationData(originalLyrics);

    const chineseTarget = isChineseLanguage(targetLang);
    const languageContext = getLyricsLanguageContext(originalLyrics, songInfo);
    const indicesToTranslate = [];
    const finalTranslations = new Array(originalLyrics.data.length).fill(null);

    // The eligibility check above already excludes any source translation track.
    originalLyrics.data.forEach((line, index) => {
      if (/\p{L}/u.test(line.text || '') && !(chineseTarget && isChineseLyricLine(line, languageContext))) {
        indicesToTranslate.push(index);
      }
    });

    if (indicesToTranslate.length) {
      const providerName = settings.translationProvider || PROVIDERS.GOOGLE;
      const provider = this.getProvider(providerName, settings);
      if (typeof provider.translateStructured === 'function') {
        const { lines, indicesById } = prepareTranslationLines(originalLyrics.data, indicesToTranslate);
        const language = originalLyrics.metadata?.language || originalLyrics.metadata?.lang || songInfo.language;
        const translations = await provider.translateStructured(lines, targetLang, { ...songInfo, language }, { signal });
        for (const [id, text] of translations) finalTranslations[indicesById.get(id)] = text;
      } else {
        const texts = indicesToTranslate.map(index => originalLyrics.data[index].text);
        let translations;
        try {
          translations = await provider.translate(texts, targetLang, songInfo);
        } catch (error) {
          signal?.throwIfAborted();
          if (LLM_PROVIDERS.has(providerName) || providerName === PROVIDERS.GOOGLE) throw error;
          console.warn(`Translation with ${providerName} failed, falling back to Google:`, error);
          translations = await new GoogleProvider(settings).translate(texts, targetLang, songInfo);
        }
        translations.forEach((text, index) => { finalTranslations[indicesToTranslate[index]] = text; });
      }
    }

    signal?.throwIfAborted();
    return originalLyrics.data.map((line, index) => ({
      ...line,
      translatedText: finalTranslations[index] || undefined
    }));
  }

  /** Offline and Google are eligible only for standard Latin romanization. */
  static resolveRomanizationProviders(settings, targetScript, cantoneseOnly = false) {
    const candidates = [];
    const push = (name) => {
      if (name && !candidates.includes(name)) candidates.push(name);
    };

    const selected = settings.romanizationProvider || PROVIDERS.OFFLINE;
    if (selected === 'customllm') return [selected];
    if (cantoneseOnly || (targetScript && targetScript !== 'latin')) {
      if (LLM_PROVIDERS.has(selected)) push(selected);
      if (settings.geminiApiKey) push(PROVIDERS.GEMINI);
      if (settings.openRouterApiKey) push(PROVIDERS.OPENROUTER);
    } else {
      push(selected);
      push(PROVIDERS.OFFLINE);
      push(PROVIDERS.GOOGLE);
    }

    return candidates;
  }

  static async romanize(originalLyrics, settings, songInfo = {}, targetLang, targetScript = 'latin', { signal, policy } = {}) {
    signal?.throwIfAborted();
    policy ??= settings.hideChinesePronunciation ? chinesePronunciationPolicy(originalLyrics, songInfo) : 'standard';
    if (policy === 'hidden') return [];
    const cantoneseOnly = policy === 'cantonese-only';
    if (cantoneseOnly && targetScript !== 'latin') return [];
    if (targetScript === 'latin' && !cantoneseOnly) {
      const hasPrebuilt = originalLyrics.data.some(line =>
        hasUsablePronunciation(line.romanizedText) || line.syllabus?.some(syl => hasUsablePronunciation(syl.romanizedText))
      );

      if (hasPrebuilt) {
        console.log("Using prebuilt romanization");
        return originalLyrics.data.map(line => {
          const words = line.syllabus || [];
          const hasWordRomanization = words.some(syl => hasUsablePronunciation(syl.romanizedText));
          const rowReading = hasUsablePronunciation(line.romanizedText) ? line.romanizedText : '';
          return {
            text: rowReading || (hasWordRomanization ? words.map(syl => syl.romanizedText || syl.text).join('') : ''),
            ...(line.romanizationLanguage ? { romanizationLanguage: line.romanizationLanguage } : {}),
            ...(hasWordRomanization ? { chunk: words.map(syl => ({ text: syl.romanizedText || syl.text })) } : {}),
          };
        });
      }
    }

    const candidates = this.resolveRomanizationProviders(settings, targetScript, cantoneseOnly);
    if (cantoneseOnly && !candidates.length) return [];
    let lastError = null;

    for (const providerName of candidates) {
      try {
        const provider = this.getProvider(providerName, settings);
        return await provider.romanize(originalLyrics, targetLang, songInfo, targetScript, { signal, cantoneseOnly });
      } catch (error) {
        signal?.throwIfAborted();
        if (cantoneseOnly || settings.romanizationProvider === 'customllm' ||
            error instanceof RangeError || error instanceof RomanizationResponseError || error.name === 'TimeoutError') throw error;
        lastError = error;
        console.warn(`Romanization with ${providerName} failed, trying next available provider:`, error.message);
      }
    }

    if (lastError) throw lastError;
    throw new Error(
      targetScript !== 'latin'
        ? `Transliteration into "${targetScript}" script requires an AI provider (Gemini, OpenRouter, or a third-party LLM). Configure it in the settings.`
        : 'Romanization failed: no provider available.'
    );
  }
}
