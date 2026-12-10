
import { TranslationProvider } from '../TranslationProvider.js';
import { GeminiService } from '../../../gemini/geminiService.js';

export class GeminiProvider extends TranslationProvider {
    async translateStructured(lines, targetLang, songInfo, options) {
        if (!this.settings.geminiApiKey) {
            throw new Error('Gemini API Key is missing. Please set it in Settings.');
        }
        return GeminiService.translate(lines, targetLang, this.settings, songInfo, options);
    }

    async romanize(originalLyrics, targetLang, songInfo = {}, targetScript, options) {
        if (!this.settings.geminiApiKey) {
            throw new Error('Gemini API Key is missing. Please set it in Settings.');
        }
        return GeminiService.romanize(originalLyrics, this.settings, songInfo, targetLang, targetScript, options);
    }
}
