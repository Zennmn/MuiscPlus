const CHINESE_LANGUAGES = new Set(['zh', 'zho', 'chi', 'cmn', 'yue', 'wuu', 'nan', 'hak', 'hsn', 'gan']);
const JAPANESE_KOREAN_LANGUAGES = new Set(['ja', 'jpn', 'ko', 'kor']);
const KANA_HANGUL = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const normalizeLanguage = value => {
  const language = String(value || '').trim().toLowerCase().split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(language) && !['und', 'mul', 'zxx'].includes(language) ? language : '';
};

export function isChineseLanguage(language) {
  return CHINESE_LANGUAGES.has(normalizeLanguage(language));
}

const languageTag = value => String(value || '').trim().toLowerCase().replace(/_/g, '-');

export function isCantoneseTag(value) {
  const tag = languageTag(value);
  return /^yue(?:-|$)|^zh-yue(?:-|$)|(?:^|-)jyutping(?:-|$)/.test(tag);
}

export function hasJyutping(readings) {
  const syllablePattern = /^(?:(?:ng|gw|kw|[bpmfdtnlgkhwzcsj])?(?:aa(?:ng|[iumnptk])?|a(?:ng|[iumnptk])|e(?:ng|[imptk])?|i(?:ng|[umnptk])?|o(?:ng|[eiumnptk])?|u(?:ng|[intk])?|oe(?:ng|[tk])?|eo[int]|yu[nt]?)|m|ng)$/;
  const distinctive = /^(?:(?:gw|kw)[a-z]+|[bpmfdtnlgkhwzcsj]?(?:oeng|oek|eo[int]|yut))$/;
  const shared = /^(?:ng[a-z]+|[bpmfdtnlgkhwzcsj]?(?:aa.*|oi|oet?))$/;
  const unnumbered = new Set();
  const numbered = new Set();
  for (const [, syllable, tone] of readings.toLowerCase().matchAll(/(?<![\p{L}\p{N}])([a-z]+)([1-6])?(?![\p{L}\p{N}])/gu)) {
    if (!syllablePattern.test(syllable)) continue;
    if (!tone) {
      if (distinctive.test(syllable)) return true;
      if (shared.test(syllable)) unnumbered.add(syllable);
    } else {
      const checked = /[ptk]$/.test(syllable);
      if (checked && !'136'.includes(tone)) continue;
      if (distinctive.test(syllable) || shared.test(syllable)) return true;
      if (checked || tone === '6') numbered.add(syllable);
    }
  }
  return unnumbered.size >= 2 || numbered.size >= 2;
}

const isPinyinTag = tag => /^cmn(?:-|$)|(?:^|-)pinyin(?:-|$)/.test(languageTag(tag));

export function pronunciationText(line) {
  return [line.romanizedText, ...(line.syllabus || []).flatMap(word =>
    [word.romanizedText, ...(word.amllWord?.ruby || []).map(ruby => ruby.word)])].filter(Boolean).join(' ');
}

export function chinesePronunciationPolicy(lyrics, songInfo = {}) {
  const context = getLyricsLanguageContext(lyrics, songInfo);
  const language = languageTag(lyrics.metadata?.language || lyrics.metadata?.lang || songInfo.language);
  const readings = lyrics.data.map(pronunciationText).join(' ');
  const hasReadings = /[^\s\u200B]/u.test(readings);
  if (isCantoneseTag(language) || lyrics.data.some(line => isCantoneseTag(line.language || line.lang))) {
    return hasReadings ? 'standard' : 'cantonese-only';
  }
  const text = lyrics.data.map(line => line.text || '').join(' ');
  if (!isChineseLanguage(context.language) &&
      ((context.language && context.language !== 'ko') || context.hasJapaneseOrKorean ||
       !isChineseLyricLine({ text }, { ...context, language: '' }))) {
    return 'standard';
  }

  const explicitPinyin = lyrics.data.some(line => isPinyinTag(line.romanizationLanguage));
  const hasCantonese = lyrics.data.some(line => isCantoneseTag(line.romanizationLanguage) &&
    /[^\s\u200B]/u.test(pronunciationText(line)));
  const unlabeled = lyrics.data.filter(line => !isPinyinTag(line.romanizationLanguage)).map(pronunciationText).join(' ');
  if (hasCantonese || hasJyutping(unlabeled)) return 'standard';

  const explicit = /^(?:cmn|wuu|nan|hak|hsn|gan|lzh)(?:-|$)|^zh-(?:hans|cn|sg)(?:-|$)/.test(language);
  return explicit || explicitPinyin || hasReadings ? 'hidden' : 'cantonese-only';
}

export function getLyricsLanguageContext(lyrics, songInfo = {}) {
  const lines = lyrics?.data || [];
  return {
    language: normalizeLanguage(lyrics?.metadata?.language) || normalizeLanguage(lyrics?.metadata?.lang) || normalizeLanguage(songInfo.language),
    // Include the entire song so a Japanese line containing only kanji is protected.
    hasJapaneseOrKorean: lines.some(line => KANA_HANGUL.test(line.text || '') ||
      JAPANESE_KOREAN_LANGUAGES.has(normalizeLanguage(line.language || line.lang))),
  };
}

export function isChineseLyricLine(line, context = {}) {
  const text = line.text || '';
  if (!/\p{Script=Han}/u.test(text) || KANA_HANGUL.test(text)) return false;
  const language = normalizeLanguage(line.language || line.lang);
  if (language) return CHINESE_LANGUAGES.has(language);
  if (context.hasJapaneseOrKorean || JAPANESE_KOREAN_LANGUAGES.has(context.language)) return false;
  const letters = (text.match(/\p{L}/gu) || []).length;
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  return han >= letters / 2;
}

/** Decide from the original lyrics, never the page language or translated text. */
export function shouldMachineTranslateLyrics(lyrics, songInfo = {}) {
  const sourceLines = lyrics?.data || [];
  const text = sourceLines.map(line => line.text || '').join('\n');
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return false;
  const context = getLyricsLanguageContext(lyrics, songInfo);
  const { language } = context;
  if (CHINESE_LANGUAGES.has(language)) return false;
  if (language || context.hasJapaneseOrKorean) return true;

  // Count repeated choruses once, and don't give separate background vocals another vote.
  const mainLines = sourceLines.filter(line => !line.amll?.isBG);
  const uniqueLines = new Map();
  for (const line of mainLines.length ? mainLines : sourceLines) {
    const key = (line.text || '').normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, '').toLowerCase();
    if (/\p{L}/u.test(key) && !uniqueLines.has(key)) uniqueLines.set(key, line);
  }
  const lines = [...uniqueLines.values()];
  if (!lines.length) return false;
  const chineseLines = lines.filter(line => isChineseLyricLine(line, context)).length;
  const uniqueText = lines.map(line => line.text || '').join('\n');
  const hanCount = (uniqueText.match(/\p{Script=Han}/gu) || []).length;
  const letterCount = (uniqueText.match(/\p{L}/gu) || []).length;
  return !(chineseLines > lines.length / 2 || hanCount >= letterCount / 2);
}

/** Apple Music only requests machine translation for native lyrics without a translation track. */
export function canMachineTranslateLyrics(lyrics, songInfo = {}) {
  const provider = lyrics?.provider || lyrics?.metadata?.provider;
  if (!songInfo.appleId || provider !== 'applemusic') return false;
  // Any source translation track is authoritative, regardless of language or completeness.
  if (lyrics?.data?.some(line => line.translation != null || line.translatedText)) return false;
  return shouldMachineTranslateLyrics(lyrics, songInfo);
}

/** Keep only source-supplied translations; don't echo the original as a translation. */
export function sourceTranslationData(lyrics) {
  return lyrics.data.map(line => ({
    ...line,
    translatedText: (typeof line.translation === 'string' ? line.translation : line.translation?.text) || line.translatedText || undefined,
  }));
}
