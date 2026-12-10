import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldMachineTranslateLyrics, sourceTranslationData } from '../src/background/utils/lyricsLanguage.js';

globalThis.self = globalThis;
const { TranslationService } = await import('../src/background/core/translationService.js');
const { LyricsService } = await import('../src/background/core/lyricsService.js');
const { SettingsManager } = await import('../src/background/storage/settings.js');

const lyrics = (text, language) => ({ metadata: { language }, data: [{ text }] });
const nativeSong = { appleId: '123' };

test('Chinese simplified, traditional, Cantonese and Chinese songs with occasional English skip machine translation', () => {
  for (const value of [lyrics('晚风轻轻掠过海面'), lyrics('月光落在你的肩上 與你走過漫長黑夜 Love'), lyrics('只想一生跟你走', 'yue-Hant'), lyrics('Love love love 爱', 'zh-CN')]) {
    assert.equal(shouldMachineTranslateLyrics(value), false);
  }
  assert.equal(shouldMachineTranslateLyrics(lyrics('♪ 123 ...')), false);
});
test('English, Japanese, Korean and Han-only Japanese with metadata still allow translation', () => {
  for (const value of [lyrics('The evening breeze'), lyrics('夜に駆ける'), lyrics('月光 世界', 'ja'), lyrics('너와 함께 이 밤을 걸어'), lyrics('Привет мир')]) {
    assert.equal(shouldMachineTranslateLyrics(value), true);
  }
});
test('Chinese source translations are retained without creating duplicate original lines', () => {
  const original = { data: [{ text: '夜空', translation: { lang: 'en', text: 'Night sky' } }, { text: '晚风' }] };
  const data = sourceTranslationData(original);
  assert.equal(data[0].translatedText, 'Night sky');
  assert.equal(data[1].translatedText, undefined);
  assert.equal(original.data[0].translatedText, undefined);
});
test('Chinese lyrics bypass old machine caches and never construct a translation provider', async (t) => {
  const original = { ...lyrics('晚风轻轻掠过海面'), provider: 'applemusic' };
  t.mock.method(SettingsManager, 'getTranslationSettings', async () => ({ translationProvider: 'customllm' }));
  t.mock.method(LyricsService, 'getOrFetch', async () => ({ lyrics: original }));
  t.mock.method(TranslationService, 'getCached', () => assert.fail('Old machine cache must not be read'));
  t.mock.method(TranslationService, 'getProvider', () => assert.fail('Provider must not be used'));
  const result = await TranslationService.getOrFetch(nativeSong, 'translate', 'en');
  assert.equal(result.data[0].translatedText, undefined);
  assert.equal((await TranslationService.translate(original, 'en', {}, nativeSong))[0].translatedText, undefined);
});
test('foreign native lyrics without a translation track use the selected provider array protocol', async (t) => {
  const calls = [];
  const original = { provider: 'applemusic', metadata: { language: 'en' }, data: [{ text: '晚风' }, { text: 'Good night' }] };
  t.mock.method(TranslationService, 'getProvider', name => {
    assert.equal(name, 'deepl');
    return { translate: async (...args) => { calls.push(args); return ['晚安']; } };
  });
  const result = await TranslationService.translate(original, 'zh-CN', { translationProvider: 'deepl' }, nativeSong);
  assert.deepEqual(calls, [[['Good night'], 'zh-CN', nativeSong]]);
  assert.deepEqual(result.map(line => line.translatedText), [undefined, '晚安']);
});

test('foreign lyrics with a native translation retain it and leave gaps for any target language', async (t) => {
  const original = { provider: 'applemusic', metadata: { language: 'en' }, data: [
    { text: 'Hello', translation: { lang: 'zh-Hans', text: '你好' } }, { text: 'Good night' },
  ] };
  t.mock.method(TranslationService, 'getProvider', () => assert.fail('A source translation track is authoritative'));
  for (const targetLang of ['zh-CN', 'fr']) {
    const result = await TranslationService.translate(original, targetLang, { translationProvider: 'gemini' }, nativeSong);
    assert.deepEqual(result.map(line => line.translatedText), ['你好', undefined]);
  }
});
