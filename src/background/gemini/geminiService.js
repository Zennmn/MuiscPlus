// ==================================================================================================
// EXTERNAL SERVICE - GEMINI
// ==================================================================================================

import { createTranslationPrompt } from '../services/translation/prompts.js';
import { GeminiRomanizer } from './geminiRomanizer.js';
import { fetchGeminiContent } from '../services/translation/llmTransport.js';
import { parseStructuredTranslation, TRANSLATION_SYSTEM_PROMPT, translationSchema, validateTranslationInput } from '../services/translation/structuredTranslation.js';

export class GeminiService {
  static async translate(lines, targetLang, settings, songInfo = {}, { signal } = {}) {
    validateTranslationInput(lines);
    const { geminiApiKey, geminiModel } = settings;
    const prompt = createTranslationPrompt(settings, lines, targetLang, songInfo);
    const content = await fetchGeminiContent(geminiApiKey, geminiModel, [{ role: 'user', parts: [{ text: prompt }] }], {
      schema: translationSchema, systemPrompt: TRANSLATION_SYSTEM_PROMPT, signal,
    });
    return parseStructuredTranslation(content, lines);
  }

  static async romanize(originalLyrics, settings, songInfo = {}, targetLang, targetScript = 'latin', options) {
    if (targetScript !== 'latin' && !settings.geminiApiKey) {
      throw new Error('Gemini API Key is not provided');
    }

    const structuredInput = this.prepareStructuredInput(originalLyrics);
    const romanizer = new GeminiRomanizer(settings);

    return romanizer.romanize(structuredInput, this.romanizationContext(originalLyrics, songInfo), targetLang, targetScript, options);
  }

  static romanizationContext(lyrics, songInfo) {
    return { ...songInfo, root_language_hint: lyrics.metadata?.language || lyrics.metadata?.lang || 'unknown' };
  }

  static prepareStructuredInput(originalLyrics) {
    return originalLyrics.data.map((line, index) => {
      const lineObject = {
        original_line_index: index,
        text: line.text,
        role: line.amll?.isBG ? 'background' : 'main',
        language_hint: line.language || line.lang,
      };

      if (line.syllabus?.length) {
        lineObject.chunk = line.syllabus.map((s, sylIndex) => ({
          text: s.text,
          chunkIndex: sylIndex
        }));
      }

      return lineObject;
    });
  }
}
