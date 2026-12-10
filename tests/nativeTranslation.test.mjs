import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { convertLyrics } from '../ui/applemusic-player/lyricsAdapter.mjs';
globalThis.self = globalThis;
const { AppleMusicLyricsService } = await import('../src/background/services/appleMusicLyricsService.js');

const nativeTTML = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://itunes.apple.com/lyric-ttml-extensions" xml:lang="en" itunes:timing="Word"><head><metadata><itunes:iTunesMetadata><translations><translation xml:lang="zh-Hans-CN"><text for="L1">测试译文</text></translation></translations></itunes:iTunesMetadata></metadata></head><body><div><p itunes:key="L1" begin="1s" end="2s"><span begin="1s" end="2s">Test</span></p></div></body></tt>`;
const manager = readFileSync(new URL('../src/modules/lyrics/lyricsManager.js', import.meta.url), 'utf8');
const platform = readFileSync(new URL('../src/modules/applemusic/index.js', import.meta.url), 'utf8');
const functionSource = (source, name) => {
  const start = source.includes(`async function ${name}(`) ? source.indexOf(`async function ${name}(`) : source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};

async function renderNative(mode, translationResponse) {
  const lyrics = new AppleMusicLyricsService().parse(nativeTTML, 'applemusic');
  let rendered;
  const context = vm.createContext({
    currentSongInfo: { appleId: '1437948973' }, currentFetchMediaId: 'test', lastBaseLyrics: lyrics, lastTranslationResponse: translationResponse,
    lastRomanizationResponse: null, currentDisplayMode: mode, currentSettings: { wordByWord: true },
    lastKnownSongInfo: null, lastProcessedDisplayMode: 'none',
    getAppleMusicLyricsLanguage: () => 'en',
    renderFinalLyrics: (value, song, displayMode) => { rendered = { value, displayMode }; },
    LyricsPlusAPI: {},
  });
  vm.runInContext(['combineLyricsData', 'determineFinalDisplayMode', 'updateAndRenderCombinedLyrics'].map(name => functionSource(manager, name)).join('\n'), context);
  await context.updateAndRenderCombinedLyrics({ appleId: '1437948973' }, 'test');
  return { lyrics, rendered, amll: convertLyrics(rendered.value, { displayMode: rendered.displayMode }) };
}

test('Apple header translation reaches AMLL immediately without a machine translation response', async () => {
  const { lyrics, rendered, amll } = await renderNative('translate', null);
  assert.equal(lyrics.metadata.language, 'en');
  assert.equal(lyrics.data[0].translation.lang, 'zh-Hans-CN');
  assert.equal(rendered.displayMode, 'translate');
  assert.equal(amll[0].translatedLyric, '测试译文');
  assert.equal(amll[0].words[0].word, 'Test');
});

test('a failed translation service cannot hide native translation and the off mode still hides it', async () => {
  assert.equal((await renderNative('translate', { success: false })).amll[0].translatedLyric, '测试译文');
  assert.equal((await renderNative('none', null)).amll[0].translatedLyric, '');
});

test('Apple native language uses browser or explicit translation language independently of page language', () => {
  const context = vm.createContext({ currentSettings: {}, navigator: { language: 'zh-CN' }, document: { documentElement: { lang: 'en-US' } }, Intl });
  vm.runInContext(functionSource(platform, 'getAppleMusicLyricsLanguage'), context);
  assert.equal(context.getAppleMusicLyricsLanguage(), 'zh-Hans-CN');
  context.currentSettings.customTranslateTarget = 'zh-TW';
  assert.equal(context.getAppleMusicLyricsLanguage(), 'zh-Hant-TW');
  context.currentSettings.customTranslateTarget = 'en-US';
  assert.equal(context.getAppleMusicLyricsLanguage(), 'en-US');
});

test('Apple translation enrichment uses the Apple native target language', () => {
  const context = vm.createContext({ getAppleMusicLyricsLanguage: () => 'zh-Hans-CN' });
  vm.runInContext(functionSource(manager, 'getLyricsTargetLanguage'), context);
  assert.equal(context.getLyricsTargetLanguage({ appleId: '1437948973' }), 'zh-Hans-CN');
});

test('changing a translation setting retires only its request and pagehide cancels the remaining work', async () => {
  const events = new Map();
  const sent = [];
  const song = { appleId: 'lyrics-enrichment-test' };
  const context = vm.createContext({
    window: { addEventListener: (name, listener) => events.set(name, listener) },
    currentSettings: { isEnabled: true, translationProvider: 'customllm', romanizationProvider: 'gemini' },
    currentSongInfo: song,
    crypto: globalThis.crypto,
    clearTimeout() {},
    setTimeout() { return 1; },
    pBrowser: { runtime: { sendMessage(message) {
      const request = Promise.withResolvers();
      sent.push({ message, resolve: request.resolve });
      if (message.type === 'CANCEL_LYRICS_ENRICHMENT') request.resolve({ success: true });
      return request.promise;
    } } },
  });
  vm.runInContext(manager, context);
  vm.runInContext("lastBaseLyrics = { data: [] }; currentFetchMediaId = 'active';", context);
  context.fetchAdditionalData(song, 'both', 'zh', 'active');
  const [translation, romanization] = sent.map(entry => entry.message);
  assert.deepEqual([translation.action, romanization.action], ['translate', 'romanize']);
  events.get('YOUPLUS_SETTINGS_UPDATED')({ detail: { changedKeys: ['customLLMHeaders'] } });
  assert.equal(sent.length, 3);
  assert.equal(sent[2].message.type, 'CANCEL_LYRICS_ENRICHMENT');
  assert.equal(sent[2].message.action, 'translate');
  assert.equal(sent[2].message.requestId, translation.requestId);
  context.fetchAdditionalData(song, 'both', 'zh', 'active');
  const replacement = sent[3].message;
  assert.equal(replacement.action, 'translate');
  assert.notEqual(replacement.requestId, translation.requestId);
  sent[0].resolve({ success: true, translatedLyrics: { data: [{ translatedText: 'Stale reply' }] } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(vm.runInContext('lastTranslationResponse', context), null);

  events.get('pagehide')();
  assert.deepEqual(sent.slice(4).map(({ message }) => [message.type, message.action, message.requestId]), [
    ['CANCEL_LYRICS_ENRICHMENT', 'romanize', romanization.requestId],
    ['CANCEL_LYRICS_ENRICHMENT', 'translate', replacement.requestId],
  ]);
});
