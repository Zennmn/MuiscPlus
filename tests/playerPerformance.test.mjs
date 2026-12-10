import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { atom, createStore } from 'jotai/vanilla';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const prebuilt = read('vendor/amll/packages/react-full/src/components/PrebuiltLyricPlayer/index.tsx');
const main = read('ui/applemusic-player/main.jsx');

test('lyric time subscription forwards 144/240Hz samples directly and cleans up on unmount', () => {
  const block = prebuilt.slice(prebuilt.indexOf('const PrebuiltCoreLyricPlayer:'), prebuilt.indexOf('const PrebuiltVolumeControl:'));
  assert.doesNotMatch(block, /useAtomValue\((?:musicPlayingPositionAtom|lyricClockSampleAtom)\)/);
  const start = block.indexOf('\tuseLayoutEffect(() => {');
  const end = block.indexOf('\n\t}, [store, lyricTimeOffsetMs]);', start);
  assert.ok(start >= 0 && end > start);
  const subscription = block.slice(start, end + '\n\t}, [store, lyricTimeOffsetMs]);'.length);
  for (const rate of [144, 240]) {
    const store = createStore();
    const musicPlayingPositionAtom = atom(0), musicPlayingAtom = atom(true);
    const lyricSeekPositionAtom = atom(null), lyricPlaybackReadyAtom = atom(true);
    const lyricClockSampleAtom = atom({ position: 0, rate: 1, seek: false });
    let cleanup, effectCount = 0;
    class DomLyricPlayer {
      calls = [];
      playing = true;
      getIsPlaying() { return this.playing; }
      pause() { this.playing = false; }
      resume() { this.playing = true; }
      setEnableAutoSeekDetection(value) { this.detectSeek = value; }
      setLyricPlaybackRate(value) { this.rate = value; }
      setCurrentTime(time, seek) { this.calls.push({ time, seek }); }
    }
    const player = new DomLyricPlayer();
    const ref = { current: { lyricPlayer: player } };
    const context = vm.createContext({ store, amllPlayerRef: ref, lyricTimeOffsetMs: 50, DomLyricPlayer,
      musicPlayingPositionAtom, musicPlayingAtom, lyricSeekPositionAtom, lyricPlaybackReadyAtom, lyricClockSampleAtom,
      useLayoutEffect(effect) { effectCount++; cleanup = effect(); },
    });
    vm.runInContext(subscription, context);
    player.calls.length = 0;
    for (let i = 1; i <= rate; i++) {
      const position = i * 1000 / rate;
      store.set(lyricClockSampleAtom, { position, rate: 1.03, seek: false });
      store.set(musicPlayingPositionAtom, position + 30);
    }
    assert.equal(effectCount, 1);
    assert.deepEqual(player.calls, Array.from({ length: rate }, (_, i) => ({
      time: Math.max(0, Math.round((i + 1) * 1000 / rate - 50)), seek: false,
    })));
    assert.equal(player.rate, 1.03);
    assert.equal(player.detectSeek, false);
    store.set(lyricClockSampleAtom, { position: 120000, rate: 1, seek: true });
    assert.deepEqual(player.calls.at(-1), { time: 119950, seek: true });
    store.set(lyricSeekPositionAtom, 1000);
    store.set(lyricClockSampleAtom, { position: 125000, rate: 1, seek: false });
    assert.deepEqual(player.calls.at(-1), { time: 950, seek: true }, 'the preview holds until seek confirmation');
    assert.equal(player.playing, false);
    store.set(lyricClockSampleAtom, { position: 1100, rate: 1, seek: true });
    store.set(lyricSeekPositionAtom, null);
    assert.deepEqual(player.calls.at(-1), { time: 1050, seek: true });
    assert.equal(player.playing, true);
    const replacement = new DomLyricPlayer();
    ref.current = { lyricPlayer: replacement };
    store.set(lyricClockSampleAtom, null);
    store.set(musicPlayingPositionAtom, 2000);
    assert.deepEqual(replacement.calls.at(-1), { time: 1950, seek: false }, 'legacy time still reaches a replaced core');
    assert.equal(replacement.detectSeek, true);
    const updates = replacement.calls.length;
    cleanup();
    store.set(lyricClockSampleAtom, { position: 3000, rate: 1, seek: false });
    store.set(musicPlayingPositionAtom, 3000);
    assert.equal(replacement.calls.length, updates);
  }
});

test('time labels subscribe to formatted text instead of re-rendering on every progress update', () => {
  const block = prebuilt.slice(prebuilt.indexOf('const TimeLabel:'), prebuilt.indexOf('const TotalDurationLabel:'));
  assert.match(block, /React\.memo/);
  const start = block.indexOf('\tconst labelAtom =');
  const end = block.indexOf('\n\tconst time =', start);
  for (const isRemaining of [false, true]) {
    const store = createStore(), musicPlayingPositionAtom = atom(0), musicDurationAtom = atom(200000);
    const context = vm.createContext({ atom, isRemaining, musicPlayingPositionAtom, musicDurationAtom,
      useMemo: build => build(), toDuration: seconds => String(Math.floor(seconds)),
    });
    vm.runInContext(`${block.slice(start, end)}\nglobalThis.label = labelAtom;`, context);
    let notifications = 0;
    const unsubscribe = store.sub(context.label, () => { notifications++; });
    for (let i = 1; i <= 240; i++) store.set(musicPlayingPositionAtom, i * 1000 / 240);
    assert.equal(notifications, 1);
    assert.equal(store.get(context.label), isRemaining ? '-199' : '1');
    unsubscribe();
  }
});

test('unchanged player UI patches do not cause redundant store notifications', () => {
  const start = main.indexOf('  const patchView =');
  const end = main.indexOf('\n  const zh =', start);
  const store = createStore(), viewAtom = atom({ connected: true, animated: true, displayMode: 'both' });
  let notifications = 0;
  const unsubscribe = store.sub(viewAtom, () => { notifications++; });
  const context = vm.createContext({ store, viewAtom });
  vm.runInContext(`${main.slice(start, end)}\nglobalThis.patch = patchView;`, context);
  for (let i = 0; i < 1000; i++) context.patch({ animated: true, displayMode: 'both' });
  assert.equal(notifications, 0);
  context.patch({ animated: false });
  assert.equal(notifications, 1);
  unsubscribe();
});

test('control snapshots update playback state without reapplying settings or converting lyrics', () => {
  const start = main.indexOf('    updatePlayback(state) {');
  const end = main.indexOf('\n    },', start);
  const store = createStore();
  const data = Object.fromEntries(['musicPlayingAtom', 'musicDurationAtom', 'musicVolumeAtom'].map(key => [key, atom(0)]));
  const controls = Object.fromEntries(['isShuffleActiveAtom', 'repeatModeAtom', 'isShuffleEnabledAtom', 'isRepeatEnabledAtom'].map(key => [key, atom(false)]));
  const viewAtom = atom({ connected: true }), samples = [];
  const context = vm.createContext({ destroyed: false, playback: {}, store, data, controls, viewAtom,
    diagnostics: { finish() {} },
    updateTick: value => samples.push(value), patchView() { throw new Error('unchanged connection should not patch UI'); },
    applySettings() { throw new Error('settings must stay out of the playback hot path'); },
  });
  const api = vm.runInContext(`({${main.slice(start, end)}\n}})`, context);
  for (let i = 0; i < 240; i++) api.updatePlayback({ currentTime: i / 240, isPlaying: true, duration: 200, volume: 0.7, repeat: 'off' });
  assert.equal(samples.length, 240);
  assert.equal(store.get(data.musicPlayingAtom), true);
  assert.equal(store.get(data.musicVolumeAtom), 0.7);
});
