import test from 'node:test';
import assert from 'node:assert/strict';
import { CustomLLMProvider, customLLMEndpoint, parseCustomHeaders } from '../src/background/services/translation/providers/CustomLLMProvider.js';
import { GeminiProvider } from '../src/background/services/translation/providers/GeminiProvider.js';
import { OpenRouterProvider } from '../src/background/services/translation/providers/OpenRouterProvider.js';
import { GeminiRomanizer } from '../src/background/gemini/geminiRomanizer.js';
import { applyUnitReadings, isLatinOnly, normalizeLatinLanguageTag, prepareUnitLines } from '../src/background/gemini/unitRomanization.js';
import { serializeLLMRequest } from '../src/background/services/translation/llmTransport.js';
import { createTranslationPrompt } from '../src/background/services/translation/prompts.js';
import { normalizeAppleLyricsOrder } from '../src/lib/appleLyricsSources.js';

globalThis.self = globalThis;
const { TranslationService } = await import('../src/background/core/translationService.js');
const { MessageHandler } = await import('../src/background/core/messageHandler.js');
const { SettingsManager } = await import('../src/background/storage/settings.js');
const { LyricsService } = await import('../src/background/core/lyricsService.js');
const { translationsDB } = await import('../src/background/storage/database.js');

const llmSettings = { customLLMBaseUrl: 'https://example.com', customLLMModel: 'example-model' };
const chatResponse = content => Response.json({ choices: [{ message: { content } }] });
const aiSettings = {
  ...llmSettings,
  geminiApiKey: 'test-key', geminiModel: 'gemini-test', geminiRomanizationModel: 'gemini-test',
  openRouterApiKey: 'test-key', openRouterModel: 'test/model',
};
const mixed = {
  metadata: { language: 'ko' },
  data: [
    { text: '夜Stay Baby !', language: 'ja', amll: { isBG: true },
      syllabus: [{ text: '夜Stay ' }, { text: 'Baby ' }, { text: '!' }] },
    { text: 'gracias' },
  ],
};

test('custom API address supports origin, versioned base and full Chat Completions endpoint', () => {
  assert.equal(customLLMEndpoint('https://example.com').href, 'https://example.com/v1/chat/completions');
  assert.equal(customLLMEndpoint('https://example.com/api/v1/').href, 'https://example.com/api/v1/chat/completions');
  assert.equal(customLLMEndpoint('http://localhost:1234/v1/chat/completions').href, 'http://localhost:1234/v1/chat/completions');
  assert.throws(() => customLLMEndpoint('https://key@example.com/v1'));
  assert.throws(() => customLLMEndpoint('file:///local'));
});

test('third-party LLM sends the configured model and key, and accepts fenced JSON', async () => {
  const original = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"translated_lyrics":["你好","晚安"]}\n```' } }] }));
  };
  try {
    const provider = new CustomLLMProvider({ customLLMBaseUrl: 'https://example.com/v1', customLLMApiKey: 'test-key', customLLMModel: 'my-model' });
    assert.deepEqual(await provider.translate(['Hello', 'Good night'], 'zh-CN'), ['你好', '晚安']);
    assert.equal(request.body.model, 'my-model');
    assert.equal(request.options.headers.Authorization, 'Bearer test-key');
    assert.equal(request.options.redirect, 'error');
    assert.equal(request.body.stream, false);
    assert.ok(!('response_format' in request.body));
  } finally { globalThis.fetch = original; }
});

test('third-party LLM rejects line mismatches and HTTP errors without exposing server bodies', async () => {
  const original = globalThis.fetch;
  const provider = new CustomLLMProvider({ customLLMBaseUrl: 'http://localhost:1234/v1', customLLMModel: 'local-model' });
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"translated_lyrics":[]}' } }] }));
    await assert.rejects(provider.translate(['Hello'], 'zh'), /line count/);
    globalThis.fetch = async () => new Response('private details', { status: 401 });
    await assert.rejects(provider.translate(['Hello'], 'zh'), { message: 'Third-party LLM HTTP 401' });
  } finally { globalThis.fetch = original; }
});

test('custom API authorization is checked before sending any request', async () => {
  const originalChrome = globalThis.chrome, originalFetch = globalThis.fetch;
  let called = false;
  globalThis.chrome = { permissions: { contains: async () => false } };
  globalThis.fetch = async () => { called = true; };
  try {
    await assert.rejects(new CustomLLMProvider({ customLLMBaseUrl: 'https://example.com', customLLMModel: 'test' }).translate(['Hi'], 'zh'), /Authorize/);
    assert.equal(called, false);
  } finally { globalThis.chrome = originalChrome; globalThis.fetch = originalFetch; }
});

test('source settings preserve chosen order, remove duplicates and keep Apple Music last', () => {
  assert.deepEqual(normalizeAppleLyricsOrder('amlyrics,applemusic,amll,amlyrics,unknown'), ['amlyrics','amll','applemusic']);
  assert.deepEqual(normalizeAppleLyricsOrder(''), ['applemusic']);
});

test('Latin requests skip whole Latin songs and enforce unit, character and UTF-8 body limits', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('No HTTP request expected'));
  const provider = new CustomLLMProvider(llmSettings);
  assert.equal(isLatinOnly([{ text: 'Cafe\u0301 ¡Sí!' }]), true);
  assert.equal(isLatinOnly([{ text: 'a\u093f' }]), false);
  assert.equal(isLatinOnly([{ text: '♪ 123...' }]), false);
  assert.deepEqual(await provider.romanize({ data: [{ text: 'Café !' }] }), []);
  await assert.rejects(provider.romanize({ data: [{ text: '夜'.repeat(4097) }] }), RangeError);
  assert.throws(() => prepareUnitLines([{ text: '夜', chunk: Array(4097).fill({ text: '夜' }) }]), RangeError);
  assert.throws(() => prepareUnitLines(Array(65).fill({ text: '夜'.repeat(4096) })), RangeError);
  assert.throws(() => serializeLLMRequest({ text: '夜'.repeat(175000) }), RangeError);
  assert.equal(fetch.mock.callCount(), 0);
});

test('custom LLM receives the whole mixed song and preserves original English spelling and spacing', async (t) => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.signal.aborted, false);
    assert.equal(new Headers(options.headers).get('x-client'), 'configured');
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^Transliterate how lyrics are sung\./);
    assert.doesNotMatch(messages[0].content, /english_units|READING RULES/);
    assert.match(messages[1].content, /### READING RULES[\s\S]+english_units/);
    assert.match(messages[1].content, /### CONTEXT[\s\S]+AMLL[\s\S]+Hepburn/);
    const input = JSON.parse(messages[1].content.split('### INPUT\n\n')[1]);
    assert.deepEqual(input, {
      timing: 'Word', root_language_hint: 'ko', title: 'Title',
      lines: [
        { i: 0, units: ['夜Stay ', 'Baby ', '!'], context: '夜Stay Baby !', role: 'background', language_hint: 'ja' },
        { i: 1, units: ['gracias'], context: 'gracias', role: 'main' },
      ],
    });
    const content = '<ThInK>draft\n{ignored}</tHiNk>\n```json\n'
      + JSON.stringify({ lang: 'JA-jp', lines: [
        { i: 0, readings: ['yoru Stay ', 'baby', ''], english_units: [1] },
        { i: 1, readings: ['grasias'] },
      ] }) + '\n```';
    return Response.json({ choices: [{ message: { content } }] });
  });
  const provider = new CustomLLMProvider({ ...llmSettings, customLLMHeaders: 'X-Client: configured' });
  const [line, spanish] = await provider.romanize(mixed, 'en', { title: 'Title' }, 'latin', { signal: controller.signal });
  assert.deepEqual(line.chunk.map(unit => unit.text), ['yoru Stay ', 'Baby ', '!']);
  assert.equal(line.romanizationLanguage, 'ja-Latn');
  assert.equal(spanish.text, 'grasias');
  assert.equal(fetch.mock.callCount(), 1);
});

test('unit validation rejects false English labels and exhausts targeted repairs without leaking partial readings', async () => {
  assert.equal(applyUnitReadings(['夜Stay'], ['yoru Stay'], [0]), null);
  assert.equal(normalizeLatinLanguageTag('und'), '');
  assert.equal(normalizeLatinLanguageTag('YUE-Latn-HK'), 'zh-Latn-jyutping');
  for (const invalid of ['', '夜', 'U+200B', 'yo\u200bru', 'yo\u0007ru', 'yo\u2028ru']) {
    assert.equal(applyUnitReadings(['夜'], [invalid]), null);
  }
  for (const punctuation of ['', '\u200b', 'U+200B', '…']) {
    assert.deepEqual(applyUnitReadings(['夜', '…'], ['yoru', punctuation]), ['yoru', '\u200b']);
  }
  const attempts = [];
  const romanizer = new GeminiRomanizer({}, { requestContent: async (contents) => {
    attempts.push(contents);
    return JSON.stringify({ lang: 'ja', lines: [attempts.length === 1
      ? { i: 0, readings: ['yoru'] }
      : { i: 1, readings: ['て'] }] });
  } });
  await assert.rejects(romanizer.romanizeUnits([{ text: '夜' }, { text: 'て' }]), /incomplete or invalid unit readings/);
  assert.equal(attempts.length, 3);
  const repair = attempts[1][1].parts[0].text;
  assert.match(repair, /Use lang ja-Latn/);
  assert.deepEqual(JSON.parse(repair.split('\n\n')[1]).map(line => line.i), [1]);
});

test('Cantonese-only skip is cached independently and never falls back to Google or offline', async (t) => {
  const original = { type: 'Line', metadata: { language: 'zh' }, data: [{ text: '今夜月光落在街上' }] };
  const settings = { ...llmSettings, cacheStrategy: 'all', hideChinesePronunciation: true,
    romanizationProvider: 'customllm', geminiApiKey: 'available', openRouterApiKey: 'available' };
  t.mock.method(SettingsManager, 'getTranslationSettings', async () => ({ ...settings }));
  t.mock.method(LyricsService, 'getOrFetch', async () => ({ lyrics: original, version: 'ttml-1' }));
  const records = new Map();
  t.mock.method(translationsDB, 'get', async key => records.get(key));
  t.mock.method(translationsDB, 'touch', async () => {});
  t.mock.method(translationsDB, 'setCapped', async record => { records.set(record.key, record); return []; });
  const providers = [];
  const originalProvider = TranslationService.getProvider.bind(TranslationService);
  t.mock.method(TranslationService, 'getProvider', (name, config) => {
    providers.push(name);
    assert.equal(name, 'customllm');
    return originalProvider(name, config);
  });
  const response = content => Response.json({ choices: [{ message: { content } }] });
  let content = '{"skip":true}';
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const prompt = JSON.parse(options.body).messages[1].content;
    assert.match(prompt, /"artist":"Artist"/);
    if (settings.hideChinesePronunciation) {
      assert.match(prompt, /Cantonese Jyutping only/);
      assert.match(prompt, /"ngo ","oi ","nei"/);
      assert.match(prompt, /"timing":"Line"/);
      assert.doesNotMatch(prompt, /Hepburn|Revised Romanization|ja-Latn|ko-Latn/);
    }
    return response(content);
  });

  const song = { appleId: 'llm-romanization-test', artist: 'Artist' };
  assert.deepEqual((await TranslationService.getOrFetch(song, 'romanize', 'en')).data, []);
  assert.deepEqual((await TranslationService.getOrFetch(song, 'romanize', 'en')).data, []);
  assert.equal(providers.length, 1);
  assert.match([...records.keys()][0], /non-cantonese-skip$/);
  assert.deepEqual(await TranslationService.romanize({ ...original, metadata: { language: 'cmn' } }, settings), []);
  assert.equal(providers.length, 1);

  settings.hideChinesePronunciation = false;
  content = '{"lang":"zh-Latn","lines":[{"i":0,"readings":["jin ye yue guang luo zai jie shang"]}]}';
  const translated = await TranslationService.getOrFetch(song, 'romanize', 'en');
  assert.equal(translated.data[0].romanizationLanguage, 'zh-Latn');
  assert.equal(records.size, 2);

  content = '{"lang":"zh-Latn","lines":[{"i":0,"readings":["月光"]}]}';
  const placeholder = { ...original, data: [{ ...original.data[0], romanizedText: ' \u200b ',
    syllabus: [{ text: original.data[0].text, romanizedText: '\u200b' }] }] };
  await assert.rejects(TranslationService.romanize(placeholder, settings, song), /incomplete or invalid unit readings/);
  assert.deepEqual(providers, ['customllm', 'customllm', 'customllm']);
});

test('headers share validation and cache identity tracks effective headers without storing their values', async (t) => {
  for (const value of ['Host: example.com', 'TE: trailers', 'Bad Name: hi', 'X-Header: 世界', 'X-Header: a\u0007b', 'missing-colon']) {
    assert.throws(() => parseCustomHeaders(value), /Invalid custom LLM headers/);
  }
  const value = 'X-Region: old\r\nx-tag: test\r\nX-REGION: private-value';
  const fingerprint = await TranslationService.customHeadersFingerprint(value);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fingerprint, await TranslationService.customHeadersFingerprint('x-region: private-value\nX-TAG: test'));
  assert.notEqual(fingerprint, await TranslationService.customHeadersFingerprint('x-region: new'));
  const settings = { ...llmSettings, translationProvider: 'customllm', romanizationProvider: 'customllm', customLLMApiKey: 'key1',
    customLLMHeaders: value, customLLMHeadersFingerprint: fingerprint };
  for (const action of ['translate', 'romanize']) {
    const dimensions = TranslationService.cacheDimensions(settings, action);
    assert.equal(dimensions.customLLMHeadersFingerprint, fingerprint);
    assert.doesNotMatch(JSON.stringify(dimensions), /private-value|key1/);
    assert.deepEqual(dimensions, TranslationService.cacheDimensions({ ...settings, customLLMApiKey: 'key2' }, action));
  }
  const otherProvider = TranslationService.cacheDimensions({ ...settings, translationProvider: 'gemini' }, 'translate');
  assert.equal(otherProvider.customLLMHeadersFingerprint, undefined);
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(new Headers(options.headers).get('x-region'), 'private-value');
    return Response.json({ choices: [{ message: { content: '{"translated_lyrics":["你好"]}' } }] });
  });
  const provider = new CustomLLMProvider(settings);
  assert.deepEqual(await provider.translate(['Hello'], 'zh', {}, { useCustomHeaders: true }), ['你好']);
});

test('tab-scoped romanization aborts the previous HTTP request and handles explicit cancellation', async (t) => {
  const waiting = new Map();
  t.mock.method(globalThis, 'fetch', (_, { signal, body }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    const prompt = JSON.parse(body).messages[1].content;
    const { title } = JSON.parse(prompt.split('### INPUT\n\n')[1]);
    waiting.get(title).resolve(signal);
  }));
  t.mock.method(TranslationService, 'getOrFetch', (song, _, __, ___, signal) =>
    new CustomLLMProvider(llmSettings).romanize(mixed, 'en', song, 'latin', { signal }));

  function request(title, tabId, documentId) {
    const ready = Promise.withResolvers();
    waiting.set(title, ready);
    const reply = Promise.withResolvers();
    MessageHandler.handle({ type: 'TRANSLATE_LYRICS', action: 'romanize', songInfo: { title } }, { tab: { id: tabId }, documentId }, reply.resolve);
    return { started: ready.promise, reply: reply.promise };
  }
  const first = request('first', 1, 'old-document');
  const other = request('other', 2);
  const [firstSignal, otherSignal] = await Promise.all([first.started, other.started]);
  const next = request('next', 1, 'new-document');
  const nextSignal = await next.started;
  assert.equal(firstSignal.aborted, true);
  assert.equal(otherSignal.aborted, false);
  assert.deepEqual(await first.reply, { success: false, cancelled: true });
  const cancel = (tabId, documentId) => MessageHandler.handle({ type: 'CANCEL_ROMANIZATION' }, { tab: { id: tabId }, documentId }, () => {});
  cancel(1, 'old-document');
  assert.equal(nextSignal.aborted, false);
  cancel(1, 'new-document');
  cancel(2);
  assert.equal(nextSignal.aborted, true);
  assert.deepEqual(await next.reply, { success: false, cancelled: true });
  assert.deepEqual(await other.reply, { success: false, cancelled: true });
});

test('all AI translators map reordered main and background vocals back to their original lyric rows', async (t) => {
  const original = {
    provider: 'applemusic', metadata: { language: 'en' },
    data: [
      { text: '(Echo)', amll: { isBG: true } },
      { text: 'Stay', time: 1200, syllabus: [{ text: 'Stay', time: 1200 }] },
      { text: '♪', amll: { isBG: true } },
      { text: '(Come back)', amll: { isBG: true } },
      { text: '(Don’t go)', amll: { isBG: true } },
      { text: '月光', language: 'zh' },
      { text: '(Shine)', amll: { isBG: true } },
    ],
  };
  const input = { lines: [
    { id: 'L1', text: null, background: [{ id: 'L1.bg1', text: '(Echo)' }] },
    { id: 'L2', text: 'Stay', background: [
      { id: 'L2.bg2', text: '(Come back)' }, { id: 'L2.bg3', text: '(Don’t go)' },
    ] },
    { id: 'L3', text: null, background: [{ id: 'L3.bg1', text: '(Shine)' }] },
  ] };
  const answer = JSON.stringify({ lines: [
    { id: 'L3', translation: null, background: [{ id: 'L3.bg1', translation: '（ (照亮) ）' }] },
    { id: 'L2', translation: '留下来', background: [
      { id: 'L2.bg3', translation: '（别走）' }, { id: 'L2.bg2', translation: '(回来)' },
    ] },
    { id: 'L1', translation: null, background: [{ id: 'L1.bg1', translation: '回声' }] },
  ] });
  const content = '<ThInK>Draft\n{"lines":[]}</tHiNk>\nHere is the translation:\n'
    + '\x60\x60\x60json\n' + answer + '\n\x60\x60\x60\nDone.';
  const systemPrompt = 'Translate song lyrics. Return only the requested JSON and copy every vocal ID exactly.';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    const gemini = new URL(url).hostname === 'generativelanguage.googleapis.com';
    const prompt = gemini ? body.contents[0].parts[0].text : body.messages[1].content;
    assert.equal(gemini ? body.system_instruction.parts[0].text : body.messages[0].content, systemPrompt);
    assert.match(prompt, /^Use brief wording for zh-Hans-CN\./);
    assert.match(prompt, /信达雅[\s\S]+和声[\s\S]+不要使用逗号和句号/);
    assert.deepEqual(JSON.parse(prompt.split('### 原文\n')[1]), input);
    if (new URL(url).hostname === 'example.com') {
      assert.equal(new Headers(options.headers).get('x-client'), 'configured');
    }
    return gemini ? Response.json({ candidates: [{ content: { parts: [
      { thought: true, text: '{"lines":[]}' }, { text: content },
    ] } }] }) : chatResponse(content);
  });
  const old = structuredClone(original);
  for (const translationProvider of ['customllm', 'gemini', 'openrouter']) {
    const translated = await TranslationService.translate(original, 'zh-Hans-CN', {
      ...aiSettings, translationProvider, customLLMHeaders: 'X-Client: configured',
      overrideGeminiPrompt: true, customGeminiPrompt: 'Use brief wording for {targetLang}.',
    }, { appleId: 'structured-translation', title: 'Stay', artist: 'Artist' });
    assert.deepEqual(translated.map(line => line.translatedText),
      ['回声', '留下来', undefined, '回来', '别走', undefined, '照亮']);
    assert.deepEqual(translated.map(({ translatedText, ...row }) => row), original.data);
    assert.deepEqual(original, old);
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test('translation retains non-Simplified targets and Gemma receives its system instruction inline', async (t) => {
  const lines = [{ id: 'L1', text: 'Hello', background: [] }];
  for (const targetLang of ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-MO', 'fr']) {
    const prompt = createTranslationPrompt({}, lines, targetLang);
    assert.ok(prompt.includes('Translate the supplied song lyrics into ' + targetLang));
    assert.match(prompt, /without enclosing parentheses/);
  }
  for (const targetLang of ['zh', 'zh-CN', 'zh-Hans']) {
    assert.match(createTranslationPrompt({}, lines, targetLang), /翻译成简体中文/);
  }
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.system_instruction, undefined);
    assert.equal(body.generation_config.responseSchema, undefined);
    const prompt = body.contents[0].parts[0].text;
    assert.match(prompt, /^Translate song lyrics\. Return only the requested JSON and copy every vocal ID exactly\./);
    assert.match(prompt, /into fr\./);
    return Response.json({ candidates: [{ content: { parts: [
      { text: '{"lines":[{"id":"L1","translation":"Salut","background":[]}]}' },
    ] } }] });
  });
  const result = await new GeminiProvider({ ...aiSettings, geminiModel: 'gemma-test' }).translateStructured(lines, 'fr', {});
  assert.deepEqual([...result], [['L1', 'Salut']]);
});

test('AI request or validation failure leaves the lyrics and cache alone without falling back to Google', async (t) => {
  const original = { provider: 'applemusic', metadata: { language: 'en' }, data: [
    { text: 'First' }, { text: '晚风', language: 'zh' },
    { text: 'Echo', amll: { isBG: true } },
    { text: 'Again', amll: { isBG: true } },
  ] };
  let answer, failedHttp;
  const settings = { ...aiSettings, cacheStrategy: 'bounded' };
  t.mock.method(SettingsManager, 'getTranslationSettings', async () => ({ ...settings }));
  t.mock.method(LyricsService, 'getOrFetch', async () => ({ lyrics: original, version: 'original' }));
  t.mock.method(translationsDB, 'touch', async () => undefined);
  t.mock.method(translationsDB, 'setCapped', async () => assert.fail('A failed translation cannot be cached'));
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const host = new URL(url).hostname;
    assert.ok(['example.com', 'openrouter.ai', 'generativelanguage.googleapis.com'].includes(host), host);
    if (failedHttp) return new Response('private provider response', { status: 503 });
    return host === 'generativelanguage.googleapis.com'
      ? Response.json({ candidates: [{ content: { parts: [{ text: answer }] } }] })
      : chatResponse(answer);
  });
  const first = { id: 'L1', translation: '第一句', background: [] };
  const echo = { id: 'L2.bg1', translation: '回声' };
  const again = { id: 'L2.bg2', translation: '又一遍' };
  const second = { id: 'L2', translation: null, background: [echo, again] };
  const invalid = [
    [[first, second], /JSON object/],
    [{ lines: [first] }, /line count/],
    [{ lines: [first, first] }, /vocal ID/],
    [{ lines: [first, { ...second, translation: '不应翻译' }] }, /return null/],
    [{ lines: [first, { ...second, background: [echo, echo] }] }, /vocal ID/],
    [{ lines: [first, { ...second, background: [echo, { ...again, id: 'L1.bg2' }] }] }, /vocal ID/],
    [{ lines: [first, { ...second, background: [echo, { ...again, translation: '（再来（一次））' }] }] }, /parentheses/],
    [{ lines: [first, { ...second, background: [echo, { ...again, translation: '（ ）' }] }] }, /empty/],
  ];
  const song = { appleId: 'invalid-structured-translation' };
  for (const translationProvider of ['customllm', 'gemini', 'openrouter']) {
    settings.translationProvider = translationProvider;
    // Each provider must reject an incomplete reply as well as its own HTTP failure.
    answer = JSON.stringify({ lines: [first] });
    await assert.rejects(TranslationService.getOrFetch(song, 'translate', 'zh-Hans'), /line count/);
    failedHttp = true;
    await assert.rejects(TranslationService.getOrFetch(song, 'translate', 'zh-Hans'), /HTTP 503$/);
    failedHttp = false;
  }
  for (const [badAnswer, error] of invalid) {
    answer = JSON.stringify(badAnswer);
    await assert.rejects(TranslationService.getOrFetch(song, 'translate', 'zh-Hans'), error);
  }
  assert.equal(fetch.mock.callCount(), 6 + invalid.length);
  assert.ok(original.data.every(line => !('translatedText' in line)));
});

test('translation validates vocal and byte limits before issuing an LLM request', async (t) => {
  const provider = new CustomLLMProvider(llmSettings);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('An oversized request must not be sent'));
  const groups = texts => texts.map((text, index) => ({ id: 'L' + index, text, background: [] }));
  await assert.rejects(provider.translateStructured(groups(['a'.repeat(4097)]), 'fr'), /4096 characters/);
  await assert.rejects(provider.translateStructured([
    { id: 'L1', text: null, background: groups(Array(4097).fill('aaa')) },
  ], 'fr'), /input exceeds/);
  await assert.rejects(provider.translateStructured(groups(Array(65).fill('a'.repeat(4096))), 'fr'), /input exceeds/);
  await assert.rejects(provider.translateStructured(groups(Array(45).fill('夜'.repeat(4096))), 'fr'), /512 KiB/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('both AI actions use a 300s deadline and stop reading a response over 1 MiB', async (t) => {
  let cancelled = 0;
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  t.mock.method(globalThis, 'fetch', async () => {
    let chunks = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        const chunk = new Uint8Array(chunks++ < 2 ? 512 * 1024 : 1).fill(32);
        controller.enqueue(chunk);
      },
      cancel() { cancelled++; },
    }));
  });
  const lines = [{ id: 'L1', text: 'Hello', background: [] }];
  for (const Provider of [CustomLLMProvider, GeminiProvider, OpenRouterProvider]) {
    const client = new Provider(aiSettings);
    await assert.rejects(client.translateStructured(lines, 'fr', {}), /response exceeds 1 MiB/);
    await assert.rejects(client.romanize({ data: [{ text: '夜' }] }, 'en', {}, 'latin'), /response exceeds 1 MiB/);
  }
  assert.equal(cancelled, 6);
  assert.ok(timeouts.length >= 6 && timeouts.every(ms => ms === 300_000));
});

test('translation caches by effective provider, action and custom header fingerprint', async (t) => {
  const song = { appleId: 'structured-header-cache' };
  const original = { provider: 'applemusic', metadata: { language: 'en' }, data: [{ text: 'Hello' }] };
  const settings = {
    ...aiSettings, translationProvider: 'customllm', romanizationProvider: 'gemini',
    cacheStrategy: 'bounded', customLLMHeaders: 'X-Region: private-one', customLLMApiKey: 'key1',
  };
  t.mock.method(SettingsManager, 'getTranslationSettings', async () => ({ ...settings }));
  t.mock.method(LyricsService, 'getOrFetch', async () => ({ lyrics: original, version: 'original' }));
  const records = new Map();
  t.mock.method(translationsDB, 'touch', async key => records.get(key));
  t.mock.method(translationsDB, 'setCapped', async record => { records.set(record.key, record); return []; });
  const fetch = t.mock.method(globalThis, 'fetch', async (_, options) => {
    const region = new Headers(options.headers).get('x-region');
    const translation = region === 'private-one' ? 'Bonjour' : 'Salut';
    return chatResponse(JSON.stringify({ lines: [{ id: 'L1', translation, background: [] }] }));
  });
  const translate = () => TranslationService.getOrFetch(song, 'translate', 'fr');
  assert.equal((await translate()).data[0].translatedText, 'Bonjour');
  Object.assign(settings, {
    customLLMApiKey: 'key2', geminiRomanizationModel: 'another-romanizer',
    transliterationTargetScript: 'arabic', geminiModel: 'another-translator', openRouterModel: 'another-router',
  });
  assert.equal((await translate()).data[0].translatedText, 'Bonjour');
  assert.equal(fetch.mock.callCount(), 1);
  settings.customLLMHeaders = 'X-Region: private-two';
  assert.equal((await translate()).data[0].translatedText, 'Salut');
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(records.size, 2);
  assert.doesNotMatch(JSON.stringify([...records]), /private-(one|two)|key[12]/);

  settings.translationProvider = 'gemini';
  const geminiConfig = TranslationService.configurationFingerprint(settings, 'translate');
  settings.geminiRomanizationModel = 'changed-romanizer';
  settings.customLLMModel = 'inactive-model';
  assert.equal(TranslationService.configurationFingerprint(settings, 'translate'), geminiConfig);
  settings.geminiModel = 'changed-translator';
  assert.notEqual(TranslationService.configurationFingerprint(settings, 'translate'), geminiConfig);
});

test('the current translation and romanization have separate cancellation slots in a tab', async (t) => {
  const pending = new Map();
  const provider = new CustomLLMProvider(llmSettings);
  const lines = [{ id: 'L1', text: 'Hello', background: [] }];
  const started = [];
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    started.shift().resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  t.mock.method(TranslationService, 'getOrFetch', (songInfo, action, _, __, signal) => {
    started.push(pending.get(songInfo.title));
    return action === 'translate'
      ? provider.translateStructured(lines, 'zh', songInfo, { signal })
      : provider.romanize(mixed, 'en', songInfo, 'latin', { signal });
  });
  const sender = { tab: { id: 3 }, documentId: 'current-document' };
  async function request(action, requestId) {
    const ready = Promise.withResolvers();
    const reply = Promise.withResolvers();
    pending.set(requestId, ready);
    MessageHandler.handle({ type: 'TRANSLATE_LYRICS', action, requestId, songInfo: { title: requestId } }, sender, reply.resolve);
    return { signal: await ready.promise, reply: reply.promise };
  }
  const cancel = (action, requestId) => MessageHandler.handle(
    { type: 'CANCEL_LYRICS_ENRICHMENT', action, requestId }, sender, () => {},
  );
  const old = await request('translate', 'old');
  const reading = await request('romanize', 'reading');
  const next = await request('translate', 'next');
  assert.equal(old.signal.aborted, true);
  assert.deepEqual(await old.reply, { success: false, cancelled: true });
  cancel('translate', 'old');
  assert.equal(next.signal.aborted, false);
  assert.equal(reading.signal.aborted, false);
  cancel('translate', 'next');
  assert.equal(next.signal.aborted, true);
  assert.equal(reading.signal.aborted, false);
  cancel('romanize', 'reading');
  assert.deepEqual(await next.reply, { success: false, cancelled: true });
  assert.deepEqual(await reading.reply, { success: false, cancelled: true });
});
