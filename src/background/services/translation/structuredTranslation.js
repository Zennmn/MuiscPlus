import { cleanLLMJson, validateLLMInput } from './llmTransport.js';

export const TRANSLATION_SYSTEM_PROMPT = 'Translate song lyrics. Return only the requested JSON and copy every vocal ID exactly.';

const vocalSchema = {
  type: 'OBJECT',
  properties: { id: { type: 'STRING' }, translation: { type: 'STRING' } },
  required: ['id', 'translation'],
};

export const translationSchema = {
  type: 'OBJECT',
  properties: {
    lines: {
      type: 'ARRAY',
      items: {
        ...vocalSchema,
        properties: {
          ...vocalSchema.properties,
          translation: { type: 'STRING', nullable: true },
          background: { type: 'ARRAY', items: vocalSchema },
        },
        required: ['id', 'translation', 'background'],
      },
    },
  },
  required: ['lines'],
};

export function prepareTranslationLines(data, indicesToTranslate) {
  const pending = new Set(indicesToTranslate);
  const lines = [];
  const indicesById = new Map();
  let group;
  let backgroundCount = 0;
  for (const [index, line] of data.entries()) {
    const background = line.amll?.isBG;
    if (!group || !background) {
      group = { id: `L${lines.length + 1}`, text: null, background: [] };
      lines.push(group);
      backgroundCount = 0;
    }
    const id = background ? `${group.id}.bg${++backgroundCount}` : group.id;
    if (!pending.has(index)) continue;
    if (background) group.background.push({ id, text: line.text });
    else group.text = line.text;
    indicesById.set(id, index);
  }
  return { lines: lines.filter(line => line.text !== null || line.background.length), indicesById };
}

export function validateTranslationInput(lines) {
  validateLLMInput(lines.flatMap(({ text, background }) => [text, ...background.map(vocal => vocal.text)]).filter(text => text !== null));
}

export function parseTranslationJson(content) {
  let parsed;
  try {
    parsed = JSON.parse(cleanLLMJson(content));
  } catch {
    throw new Error('The LLM did not return valid translation JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The LLM must return a translation JSON object.');
  }
  return parsed;
}

function matchVocalIds(rows, sources) {
  if (!Array.isArray(rows) || rows.length !== sources.length) {
    throw new Error('The LLM translation line count does not match the input.');
  }
  const expected = new Map(sources.map(source => [source.id, source]));
  return rows.map(row => {
    const source = expected.get(row?.id);
    if (!source) throw new Error('The LLM returned an unexpected or repeated vocal ID.');
    expected.delete(row.id);
    return [row, source];
  });
}

function nonblankTranslation(value) {
  if (typeof value !== 'string' || !/[^\s\u200B]/u.test(value)) throw new Error('The LLM returned an empty or invalid vocal translation.');
  return value.trim();
}

function backgroundTranslation(value) {
  let text = nonblankTranslation(value);
  while ((text.startsWith('(') && text.endsWith(')')) || (text.startsWith('（') && text.endsWith('）'))) {
    text = text.slice(1, -1).trim();
  }
  if (/[()（）]/u.test(text)) throw new Error('The LLM returned a background translation with internal parentheses.');
  return nonblankTranslation(text);
}

export function parseStructuredTranslation(content, lines) {
  const answer = parseTranslationJson(content);
  const translations = new Map();
  for (const [row, source] of matchVocalIds(answer.lines, lines)) {
    if (source.text !== null) translations.set(row.id, nonblankTranslation(row.translation));
    else if (row.translation !== null) throw new Error('The LLM must return null for a main vocal without text.');
    for (const [vocal] of matchVocalIds(row.background, source.background)) {
      translations.set(vocal.id, backgroundTranslation(vocal.translation));
    }
  }
  return translations;
}
