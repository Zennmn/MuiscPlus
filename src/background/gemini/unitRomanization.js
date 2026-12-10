// Latin transliteration uses one reading per original timed unit.
import { isCantoneseTag } from '../utils/lyricsLanguage.js';
import { validateLLMInput } from '../services/translation/llmTransport.js';

export class RomanizationResponseError extends Error {}

export const ZERO_WIDTH = '\u200B';

const latinLetter = /[\p{L}&&\p{Script=Latin}]/v;
const nonLatinLetter = /[\p{L}&&\P{Script=Latin}]/v;
const nonLatinMark = /[\p{M}&&[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]]/v;
const punctuation = /^[\p{P}\p{S}\s]*$/u;

const unitsFor = line => line.chunk?.length ? line.chunk.map(unit => unit.text) : [line.text];

export function isLatinOnly(lines) {
  let hasLatin = false;
  for (const line of lines) {
    for (const unit of unitsFor(line)) {
      if (nonLatinLetter.test(unit) || nonLatinMark.test(unit)) return false;
      hasLatin ||= latinLetter.test(unit);
    }
  }
  return hasLatin;
}

export function hasUsablePronunciation(text) {
  return typeof text === 'string' && /[^\s\u200B]/u.test(text);
}

export function prepareUnitLines(structuredInput) {
  if (isLatinOnly(structuredInput)) return [];
  const lines = [];
  for (const [i, line] of structuredInput.entries()) {
    const units = unitsFor(line);
    if (!units.some(hasUsablePronunciation)) continue;
    lines.push({
      i, units, context: line.text, role: line.role || 'main',
      ...(line.language_hint ? { language_hint: line.language_hint } : {}),
    });
  }
  validateLLMInput(lines.flatMap(line => line.units));
  return lines;
}

export function normalizeLatinLanguageTag(value) {
  if (typeof value !== 'string') return '';
  const tag = value.trim();
  if (!tag || tag.length > 63) return '';
  if (/^(?:jyutping|zh-yue(?:-Latn)?)$/i.test(tag)) return 'zh-Latn-jyutping';
  let locale;
  try {
    locale = new Intl.Locale(tag);
  } catch {
    return '';
  }
  if (isCantoneseTag(locale.baseName)) {
    return ['zh', 'yue'].includes(locale.language) ? 'zh-Latn-jyutping' : '';
  }
  return !locale.language || ['und', 'mul', 'zxx'].includes(locale.language) ? '' : locale.language + '-Latn';
}

export function createUnitSchema(cantoneseOnly = false) {
  return {
    type: 'OBJECT',
    properties: {
      lang: { type: 'STRING' },
      ...(cantoneseOnly ? { skip: { type: 'BOOLEAN' } } : {}),
      lines: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            i: { type: 'INTEGER' },
            readings: { type: 'ARRAY', items: { type: 'STRING' } },
            english_units: { type: 'ARRAY', items: { type: 'INTEGER' } },
          },
          required: ['i', 'readings'],
        },
      },
    },
    ...(cantoneseOnly ? {} : { required: ['lang', 'lines'] }),
  };
}

export function unitSystemPrompt() {
  return 'Transliterate how lyrics are sung. Return only the requested JSON and preserve every unit and vocal role.';
}

export function createUnitPrompt(lines, songInfo = {}, customPrompt = '', cantoneseOnly = false) {
  const role = cantoneseOnly
    ? `Identify the sung variety using the title, performing artist, lyric vocabulary and rhymes.
Treat simplified and traditional characters as neutral evidence. Produce toneless Cantonese Jyutping only.
For Mandarin or any other non-Cantonese variety, return only {"skip":true}.`
    : `Convert the lyrics to a consistent Latin-script reading using the whole sentence and musical context,
then project that reading back onto the supplied units.`;
  const languageRules = cantoneseOnly ? '' : `
- Choose the language from the lyrics themselves. Use Hanyu Pinyin for Mandarin and toneless Jyutping for Cantonese.
  Use the title, artist, vocabulary and rhymes to distinguish them. Simplified or traditional characters alone do not identify the sung variety.
- Use modified Hepburn for Japanese and Revised Romanization with contextual sound changes for Korean.
  Write complete long vowels (sou, kyou, yuuki, too). Project them and gemination onto the given units,
  for example 絶|対 -> zet|tai, 思っ|て -> omot|te, まっ|す|ぐ -> mas|su|gu and そ|う -> so|u.
  Read particles は as wa, へ as e and を as o. Keep 今日 -> kyou and 明日 -> ashita intact.
  Keep 鏡 -> kagami, 鏡よ -> kagami yo and 寂しい -> sabi shi i. Keep linguistic apostrophes such as shin'ya.
  Remove decorative punctuation without joining words, for example い」も -> i mo.
- Use a consistent Latin transcription for Cyrillic and other languages.`;
  const output = cantoneseOnly
    ? 'For a skip reply omit every field other than skip. For Cantonese, use "zh-Latn-jyutping" as lang.'
    : 'Use an explicit Latin-script BCP 47 tag for lang, such as ja-Latn, ko-Latn, zh-Latn, ru-Latn or zh-Latn-jyutping.';
  const exampleLanguage = cantoneseOnly ? 'zh-Latn-jyutping' : 'ja-Latn';
  const exampleReadings = cantoneseOnly ? '"ngo ","oi ","nei"' : '"kimi ","no ","na"';
  const input = {
    timing: songInfo.timing || 'Line',
    root_language_hint: songInfo.root_language_hint || 'unknown',
    ...(songInfo.title ? { title: songInfo.title } : {}),
    ...(songInfo.artist ? { artist: songInfo.artist } : {}),
    lines,
  };
  const prompt = `### ROLE
${role}

### CONTEXT
Use the full lyric context, song metadata, and vocal roles in the input.
The root_language_hint and language_hint can be stale or forced by AMLL (for example a fixed “ko”).
Never let a hint overrule the actual characters, words, names, sounds, or mixed-language context.

### READING RULES
- Decide each word's pronunciation in context before assigning readings. Keep spelling consistent across repeated lines.
- Do not split, merge, reorder, drop, or invent units. Main and background vocals stay separate.
- For Word timing, return one reading per timed unit and place spaces at reading edges where words meet.
  Do not mechanically split one character's reading. Keep known word boundaries within merged units.
- For Line timing, return one whole-line reading per vocal. Never create word timestamps.
- Remove non-English decoration without joining words. For a standalone non-English punctuation unit return a single zero-width space (\\u200B in JSON).
- Copy English source spelling, case, punctuation and internal spaces. Preserve trailing whitespace.
  Mark only entirely English units in english_units, using zero-based indexes and judging by meaning in context.
  Transcribe non-English Latin words by sound. For mixed units, preserve English substrings verbatim while transliterating the rest in the same unit.
  Do not mark a mixed unit as English.${languageRules}

### OUTPUT
Return only JSON. ${output}
Keep the original line indexes and order. Omit english_units or use [] where there is no English.
Example with main vocal i=0 and background vocal i=1:
{"lang":"${exampleLanguage}","lines":[{"i":0,"readings":[${exampleReadings}]},{"i":1,"readings":["Boo"],"english_units":[0]}]}

### INPUT

${JSON.stringify(input)}`;
  return customPrompt ? `${customPrompt}\n\n${prompt}` : prompt;
}

export function createUnitRepairPrompt(lines, lang) {
  return 'Return only the following missing or invalid lines in the same JSON structure and order. '
    + (lang ? 'Use lang ' + lang + '. ' : 'Include a valid lang. ')
    + 'Keep exactly one reading per unit and use english_units only for entirely English units.\n\n'
    + JSON.stringify(lines);
}

function normalizeReading(unit, reading, english, englishContext) {
  if (typeof reading !== 'string') return null;
  if (!english && punctuation.test(unit)) {
    const visible = reading.trim();
    if (!visible || visible === ZERO_WIDTH || /^U\+200B$/i.test(visible) || punctuation.test(visible)) {
      if (!unit.trim()) return unit;
      return englishContext ? unit : ZERO_WIDTH;
    }
    return null;
  }
  if (nonLatinLetter.test(reading) || reading.includes(ZERO_WIDTH)) return null;
  if (english) {
    if (!latinLetter.test(unit) || nonLatinLetter.test(unit) || nonLatinMark.test(unit) ||
        unit.includes(ZERO_WIDTH) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/u.test(reading)) return null;
    const leading = reading.match(/^\s*/u)[0] || unit.match(/^\s*/u)[0];
    const trailing = reading.match(/\s*$/u)[0] || unit.match(/\s*$/u)[0];
    return leading + unit.trim() + trailing;
  }
  if (!reading.trim() || /^U\+200B$/i.test(reading.trim()) || /[\p{Cc}\u2028\u2029]/u.test(reading)) return null;
  return reading;
}

export function applyUnitReadings(units, readings, englishUnits = []) {
  if (!Array.isArray(readings) || readings.length !== units.length || !Array.isArray(englishUnits)) return null;
  const english = new Set(englishUnits);
  if (english.size !== englishUnits.length || englishUnits.some(i => !Number.isInteger(i) || i < 0 || i >= units.length)) return null;
  const result = units.map((unit, i) => {
    if (english.has(i)) return normalizeReading(unit, readings[i], true, false);
    if (!punctuation.test(unit)) return normalizeReading(unit, readings[i], false, false);
    // A standalone mark belongs to the nearest sung unit before it, or the next one at line start.
    let neighbor = i - 1;
    while (neighbor >= 0 && punctuation.test(units[neighbor])) neighbor--;
    if (neighbor < 0) {
      neighbor = i + 1;
      while (neighbor < units.length && punctuation.test(units[neighbor])) neighbor++;
    }
    return normalizeReading(unit, readings[i], false, english.has(neighbor));
  });
  return result.includes(null) ? null : result;
}
