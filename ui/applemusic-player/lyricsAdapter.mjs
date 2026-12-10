import { isDuplicatePronunciation, normalizeChineseLyrics } from './chineseLyrics.mjs';
import { alignLyricVoices, startsRtl } from '../../vendor/amll/packages/core/src/utils/lyric-alignment.ts';

const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const text = (value) => typeof value === 'string' ? value : '';

// YouLy+ uses seconds for lines and milliseconds for syllables. AMLL uses ms everywhere.
export function convertLyrics(lyrics, settings = {}) {
  if (!lyrics || lyrics.type === 'None' || !Array.isArray(lyrics.data)) return [];
  lyrics = normalizeChineseLyrics(lyrics, settings);
  const lines = [];
  // Re-evaluate cached TTML as well as non-TTML input so the same singer rules
  // apply even when a cached parser result predates them.
  const syllableText = syllables => syllables.map(word => text(word.text)).join('');
  const leadText = line => text(line.text) || syllableText(Array.isArray(line.syllabus) ? line.syllabus : []);
  const leads = lyrics.data.filter(line => !line.amll?.isBG && leadText(line).trim());
  const duetSides = alignLyricVoices(leads.map(line => {
    const id = line.element?.singer;
    const type = lyrics.metadata?.agents?.[id]?.type || line.element?.singerType || line.element?.type;
    return {
      id: typeof id === 'string' ? id : undefined,
      type: type === 'group' || id === 'v1000' || id === 'group' ? 'group' : line.amll ? type : undefined,
      text: leadText(line),
    };
  }));
  const sideByLead = new Map(leads.map((line, index) => [line, duetSides[index]]));
  let leadOpposite = false;
  const romanAsMain = settings.largerTextMode === 'romanization';
  const showRoman = settings.displayMode === 'romanize' || settings.displayMode === 'both';
  const showTranslation = settings.displayMode === 'translate' || settings.displayMode === 'both';
  const primary = (item) => text(romanAsMain ? item.romanizedText || item.text : item.text);
  const secondary = (item) => item.romanizedText ? text(romanAsMain ? item.text : item.romanizedText) : '';
  const sourceDirection = original => romanAsMain ? { sourceRtl: startsRtl(original) } : {};

  for (const line of lyrics.data) {
    const syllables = Array.isArray(line.syllabus) ? line.syllabus : [];
    const start = Math.max(0, Math.round(finite(line.startTime, finite(syllables[0]?.time) / 1000) * 1000));
    const end = Math.max(start, Math.round(finite(line.endTime, start / 1000 + finite(line.duration)) * 1000));
    if (!line.amll?.isBG) leadOpposite = sideByLead.get(line) ?? false;
    const isDuet = leadOpposite;
    const translatedLyric = showTranslation ? text(line.translatedText || line.translation?.text || line.translation) : '';
    const romanLyric = showRoman ? secondary(line) || (line.amll ? '' : syllables.map(secondary).join('')) : '';
    const base = { startTime: start, endTime: end, translatedLyric, romanLyric, isDuet, isBG: line.amll?.isBG || false,
      ...sourceDirection(leadText(line)) };

    if (lyrics.type !== 'Word' || settings.wordByWord === false || !syllables.length) {
      const word = primary(line);
      if (word.trim()) lines.push({ ...base,
        romanLyric: romanLyric || (showRoman ? syllables.map(secondary).join('') : ''),
        words: [{ word, startTime: start, endTime: end }],
      });
      continue;
    }

    const mainSyllables = syllables.filter(s => !s.isBackground);
    const toWords = (parts, background = false) => parts.map(s => {
      const startTime = Math.max(0, Math.round(finite(s.time, start)));
      const endTime = startTime + Math.max(0, Math.round(finite(s.duration)));
      const word = background ? primary(s).replace(/[()]/g, '') : primary(s);
      let romanWord = showRoman ? secondary(s) : '';
      if (settings.hidePhoneticDup && isDuplicatePronunciation(word, romanWord)) romanWord = '';
      return { ...s.amllWord, word, startTime, endTime, romanWord };
    }).filter(w => w.word.length > 0);

    if (line.amll) {
      // AMLL already separated background vocals and computed their exact time range.
      // Preserve its flags, punctuation, translation and romanization without re-splitting.
      const words = toWords(mainSyllables);
      if (words.length) lines.push({ ...base, words, hasWordTiming: true });
      continue;
    }
    const backgroundSyllables = syllables.filter(s => s.isBackground);
    const main = toWords(mainSyllables);
    const background = toWords(backgroundSyllables, true);
    const withTiming = (words, isBG, parts) => ({
      ...base, words, isBG, hasWordTiming: true, ...sourceDirection(syllableText(parts)),
      startTime: Math.min(start, ...words.map(w => w.startTime)),
      endTime: Math.max(end, ...words.map(w => w.endTime)),
      ...(isBG ? { translatedLyric: '', romanLyric: '' } : {}),
    });
    if (main.length) lines.push(withTiming(main, false, mainSyllables));
    if (background.length) lines.push(withTiming(background, main.length > 0, backgroundSyllables));
  }
  return lines;
}

export function getPlainLyrics(lyrics, settings = {}) {
  lyrics = normalizeChineseLyrics(lyrics, settings);
  return (lyrics?.data || []).map(line => ({
    text: text(settings.largerTextMode === 'romanization' ? line.romanizedText || line.text : line.text),
    translation: ['translate', 'both'].includes(settings.displayMode) ? text(line.translatedText || line.translation?.text || line.translation) : '',
    romanization: ['romanize', 'both'].includes(settings.displayMode) ? text(line.romanizedText) : '',
  }));
}

export function lyricPosition(positionSeconds, latencySeconds = 0, offsetMs = 0) {
  return Math.max(0, Math.round(finite(positionSeconds) * 1000 - finite(latencySeconds) * 1000 - finite(offsetMs)));
}

export function seekPosition(positionMs, latencySeconds = 0, offsetMs = 0) {
  return Math.max(0, (finite(positionMs) + finite(latencySeconds) * 1000 + finite(offsetMs)) / 1000);
}

