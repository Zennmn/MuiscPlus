import { Converter } from 'opencc-js/t2cn';
import { chinesePronunciationPolicy, isChineseLanguage, isChineseLyricLine, isCantoneseTag, hasJyutping, pronunciationText, getLyricsLanguageContext, shouldMachineTranslateLyrics } from '../../src/background/utils/lyricsLanguage.js';

let converter;
const simplify = value => {
  converter ||= Converter({ from: 'tw', to: 'cn' });
  return converter(value);
};
const chineseLanguages = new Set(['zh', 'zho', 'chi', 'cmn', 'yue', 'wuu', 'nan', 'hak', 'hsn', 'gan']);
const hasHan = value => /\p{Script=Han}/u.test(value);
const isChineseText = (value, lang = '') => {
  if (typeof value !== 'string' || !hasHan(value)) return false;
  const language = String(lang).toLowerCase().split(/[-_]/)[0];
  if (language && !['und', 'mul', 'zxx'].includes(language)) return chineseLanguages.has(language);
  return !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value);
};
const comparable = value => value.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, '').toLowerCase();
const normalizedText = value => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

export function isDuplicatePronunciation(original, reading) {
  if (!reading) return false;
  const source = normalizedText(original);
  const annotation = normalizedText(reading);
  return !!annotation && (source === annotation ||
    (/\p{Script=Latin}/u.test(source) && !/[\p{L}&&\P{Script=Latin}]/v.test(source) &&
      source.replaceAll(' ', '') === annotation.replaceAll(' ', '')));
}

function simplifySyllables(syllables) {
  const original = syllables.map(s => s.text || '').join('');
  const converted = [...simplify(original)];
  // Convert with whole-line context, then keep each original timing boundary.
  if (converted.length === [...original].length) {
    let offset = 0;
    return syllables.map(s => {
      const length = [...(s.text || '')].length;
      const text = converted.slice(offset, offset += length).join('');
      return { ...s, text };
    });
  }
  return syllables.map(s => ({ ...s, text: simplify(s.text || '') }));
}

/** Display-only conversion: preserve cached source lyrics and every timing value. */
export function normalizeChineseLyrics(lyrics, settings = {}) {
  if (!Array.isArray(lyrics?.data)) return lyrics;
  const context = getLyricsLanguageContext(lyrics);
  const hidePronunciation = settings.hideChinesePronunciation &&
    chinesePronunciationPolicy(lyrics) === 'hidden';
  const rootLanguage = lyrics.metadata?.language || lyrics.metadata?.lang;
  const chineseSong = !shouldMachineTranslateLyrics(lyrics) && lyrics.data.some(line => hasHan(line.text || ''));
  return { ...lyrics, data: lyrics.data.map(line => {
    const result = { ...line };
    if (chineseSong) {
      result.text = simplify(line.text || '');
      if (Array.isArray(line.syllabus)) result.syllabus = simplifySyllables(line.syllabus);
    }
    const pinyin = /(?:^|[-_])(?:cmn|pinyin)(?:[-_]|$)/i.test(line.romanizationLanguage || '');
    const isCantonese = isCantoneseTag(line.romanizationLanguage) || isCantoneseTag(line.language) ||
      (!pinyin && (isCantoneseTag(rootLanguage) || hasJyutping(pronunciationText(line))));
    const chinese = line.language ? isChineseLanguage(line.language)
      : isChineseLanguage(context.language) || isChineseLyricLine(line, {
        ...context, language: context.language === 'ko' ? '' : context.language
      });
    if (!isCantonese && chinese && (hidePronunciation || (settings.hideChinesePronunciation && pinyin))) {
      delete result.romanizedText;
      if (result.syllabus) result.syllabus = result.syllabus.map(({ romanizedText, ...word }) => {
        if (word.amllWord?.ruby?.length) word.amllWord = { ...word.amllWord, ruby: undefined };
        return word;
      });
    } else if (settings.hidePhoneticDup) {
      if (isDuplicatePronunciation(result.text || '', result.romanizedText)) delete result.romanizedText;
      if (result.syllabus) {
        // Compare complete voices so shared words in mixed-language readings stay aligned.
        const lead = result.syllabus.filter(word => !word.isBackground);
        const backing = result.syllabus.filter(word => word.isBackground);
        const duplicates = (words, original) => isDuplicatePronunciation(
          original || words.map(word => word.text).join(''), words.map(word => word.romanizedText).join('')
        );
        const duplicateLead = duplicates(lead, backing.length ? '' : result.text);
        const duplicateBacking = duplicates(backing);
        result.syllabus = result.syllabus.map(word => {
          if (!word.romanizedText || !(word.isBackground ? duplicateBacking : duplicateLead)) return word;
          const { romanizedText, ...original } = word;
          return original;
        });
      }
    }
    const language = line.translation?.lang || '';
    const normalizeTranslation = value => isChineseText(value, language) ? simplify(value) : value;
    const duplicate = (value, originalValue) => typeof value === 'string' && (
      normalizedText(originalValue) === normalizedText(line.text || '') ||
      normalizedText(value) === normalizedText(result.text || '') ||
      (chineseSong && hasHan(result.text) && comparable(value) === comparable(result.text))
    );
    if (typeof line.translatedText === 'string') {
      result.translatedText = normalizeTranslation(line.translatedText);
      if (duplicate(result.translatedText, line.translatedText)) delete result.translatedText;
    }
    if (typeof line.translation === 'string') {
      result.translation = normalizeTranslation(line.translation);
      if (duplicate(result.translation, line.translation)) delete result.translation;
    } else if (line.translation?.text) {
      result.translation = { ...line.translation, text: normalizeTranslation(line.translation.text) };
      if (duplicate(result.translation.text, line.translation.text)) delete result.translation;
    }
    return result;
  }) };
}
