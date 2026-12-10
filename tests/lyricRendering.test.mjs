import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { convertLyrics } from '../ui/applemusic-player/lyricsAdapter.mjs';
import { LyricPlaybackClock } from '../ui/applemusic-player/lyricPlaybackClock.mjs';

const core = fileURLToPath(new URL('../vendor/amll/packages/core/src/', import.meta.url));
const { outputFiles: [bundle] } = await build({
  stdin: {
    resolveDir: core,
    contents: [
      'export { LyricLineEl } from "./lyric-player/dom/lyric-line.ts";',
      'export { createLineMaskAnimator } from "./lyric-player/dom/animation/mask/index.ts";',
      'export { createMaskSweeps, positionAtTime, timeRubySegments } from "./lyric-player/dom/animation/mask/utils.ts";',
      'export { getVisualSweepBands } from "./utils/line-balancer.ts";',
      'export { chunkAndSplitLyricWords } from "./utils/lyric-split-words.ts";',
    ].join('\n'),
  },
  alias: { '#utils': core + 'utils', '#lyric': core + 'lyric-player', '#styles': core + 'styles' },
  plugins: [{
    name: 'css-module-class-names',
    setup(builder) {
      builder.onResolve({ filter: /\.module\.css$/ }, ({ path }) => ({ path, namespace: 'css-names' }));
      builder.onLoad({ filter: /.*/, namespace: 'css-names' }, () => ({
        contents: 'export default new Proxy({}, { get: (_, name) => name });',
      }));
    },
  }],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const {
  LyricLineEl, createLineMaskAnimator, createMaskSweeps, positionAtTime,
  timeRubySegments, getVisualSweepBands, chunkAndSplitLyricWords,
} = await import('data:text/javascript;base64,' + Buffer.from(
  bundle.text + '\n//# sourceURL=lyric-rendering-fixture.mjs',
).toString('base64'));

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function target(width, { rtl = false, feather = 10, bands = [rect(0, 0, width, 10)] } = {}) {
  const element = {
    style: { removeProperty() {} },
    animate(frames) {
      this.frames = frames;
      return {
        pause() {}, play() {}, cancel() {},
        updatePlaybackRate: rate => { this.rate = rate; },
      };
    },
  };
  return { element, width, rtl, feather, bands };
}

test('adjacent readings share a feathered cursor that holds in an authored pause', () => {
  const first = target(20), second = target(30);
  const words = [
    { startTime: 100, endTime: 300, reading: first },
    { startTime: 500, endTime: 800, reading: second },
  ];
  const { layers } = createMaskSweeps(words);
  const firstPath = layers.get(first)[0].path, secondPath = layers.get(second)[0].path;
  assert.equal(positionAtTime(firstPath, 300), -5);
  assert.equal(positionAtTime(secondPath, 300), -35);
  assert.equal(positionAtTime(firstPath, 450), -5);
  assert.equal(positionAtTime(secondPath, 450), -35);
  assert.equal(positionAtTime(firstPath, 550), 0);
  assert.ok(positionAtTime(secondPath, 550) > -35);
  assert.equal(positionAtTime(secondPath, 800), 0);

  const context = { lineStartTime: 0, lineEndTime: 1000, supportMaskImage: true };
  const web = createLineMaskAnimator(words, context);
  web.apply();
  assert.deepEqual(second.element.frames.find(({ offset }) => offset === 0.5),
    { offset: 0.5, maskPosition: '-35px 0px' });
  web.setPlaybackRate(1.08);
  assert.equal(second.element.rate, 1.08);
  web.dispose();
  const calc = createLineMaskAnimator(words, { ...context, supportMaskImage: false });
  calc.apply();
  assert.match(second.element.style.maskPosition, /--amll-player-time\) - 500\)/);
  assert.equal(second.element.style.maskPosition, second.element.style.webkitMaskPosition);
});

test('Ruby and the base word have independent sweep times with width-weighted untimed Ruby', () => {
  const body = target(40), ruby = target(80);
  const segments = timeRubySegments([
    { width: 10, startTime: 100, endTime: 200 },
    { width: 10 },
    { width: 30 },
    { width: 30, startTime: 600, endTime: 900 },
  ], 100, 1000);
  assert.deepEqual(segments.map(({ startTime, endTime }) => [startTime, endTime]),
    [[100, 200], [200, 300], [300, 600], [600, 900]]);
  const word = { startTime: 100, endTime: 1000, body, rubyReading: { target: ruby, segments } };
  const { layers, getSweepTimes } = createMaskSweeps([word]);
  assert.equal(positionAtTime(layers.get(ruby)[0].path, 600), -35);
  assert.equal(positionAtTime(layers.get(ruby)[0].path, 900), 0);
  assert.equal(positionAtTime(layers.get(body)[0].path, 1000), 0);
  const positions = [{ x: 20, y: 5 }];
  assert.deepEqual(getSweepTimes(word, positions),
    createMaskSweeps([{ ...word, rubyReading: undefined }]).getSweepTimes(word, positions));
});

test('a wrapped word hands the gradient between measured rows at the width-weighted boundary', () => {
  const bands = getVisualSweepBands([
    rect(6, 24, 30, 10),
    rect(45, 2, 39, 10), rect(4, 2, 41, 10),
  ], rect(0, 0, 90, 38));
  assert.deepEqual(bands, [
    { left: 4, width: 80, top: 0, height: 18 },
    { left: 6, width: 30, top: 18, height: 20 },
  ]);
  for (const rtl of [false, true]) {
    const body = target(90, { rtl, bands });
    const word = { startTime: 100, endTime: 1200, body };
    const { layers, getSweepTimes } = createMaskSweeps([word]);
    const boundary = rtl ? [4, 36] : [84, 6];
    assert.deepEqual(getSweepTimes(word, [{ x: boundary[0], y: 7 }, { x: boundary[1], y: 29 }]), [900, 900]);
    const first = layers.get(body)[0].path, second = layers.get(body)[1].path;
    assert.ok((positionAtTime(first, 500) - positionAtTime(first, 300)) * (rtl ? -1 : 1) > 0);
    assert.equal(positionAtTime(second, 300), positionAtTime(second, 500));
    assert.ok((positionAtTime(second, 1100) - positionAtTime(second, 950)) * (rtl ? -1 : 1) > 0);
  }
});

test('a mismatched visible reading stays on the whole word and hidden readings allow CJK splitting', () => {
  const word = { word: '  今日 明日  ', romanWord: 'kyou', startTime: 100, endTime: 500 };
  const split = (input, visible) => chunkAndSplitLyricWords([input], visible).flat();
  const kept = split(word, true);
  assert.deepEqual(kept.map(({ word }) => word), ['  ', '今日 明日', '  ']);
  assert.deepEqual(
    [kept[1].startTime, kept[1].endTime, kept[1].romanWord], [100, 500, 'kyou'],
  );
  assert.deepEqual(split(word, false).map(({ word }) => word.trim()).filter(Boolean), ['今', '日', '明', '日']);
  assert.deepEqual(split({ ...word, romanWord: 'kyou ashita' }, true)
    .filter(({ romanWord }) => romanWord).map(({ word, romanWord }) => [word, romanWord]),
    [['今日', 'kyou'], ['明日', 'ashita']]);
});

const font = {
  fontFamily: 'test', fontSize: '20px', fontWeight: '600', letterSpacing: 'normal', wordSpacing: 'normal',
  marginInlineStart: '0px', paddingLeft: '0px', paddingRight: '0px',
};

// Supply DOM primitives and controlled box sizes without performing a browser layout.
class Element {
  constructor(tagName) { this.tagName = tagName; }
  className = '';
  children = [];
  style = {};
  parentElement = null;
  isConnected = false;
  classList = {
    contains: name => this.className.split(' ').includes(name),
    add: (...names) => { this.className += ' ' + names.join(' '); },
    remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' '); },
    toggle: (name, enabled) => { if (enabled) this.classList.add(name); else this.classList.remove(name); },
  };
  dataset = {};
  get textContent() { return this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(value); }
  get childElementCount() { return this.children.length; }
  setAttribute(name, value) { this[name === 'class' ? 'className' : name] = value; }
  appendChild(child) { child.parentElement = this; this.children.push(child); }
  append(...children) {
    for (const child of children) this.appendChild(typeof child === 'string' ? { textContent: child } : child);
  }
  after(child) {
    child.parentElement = this.parentElement;
    this.parentElement.children.splice(this.parentElement.children.indexOf(this) + 1, 0, child);
  }
  remove() { this.parentElement.children = this.parentElement.children.filter(child => child !== this); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  querySelectorAll(selector) {
    return this.children.flatMap(child => child instanceof Element
      ? [...(child.classList.contains(selector.slice(1)) ? [child] : []), ...child.querySelectorAll(selector)]
      : []);
  }
  getBoundingClientRect() { return this.bounds ?? rect(0, 0, 60, 20); }
  animate() { return { pause() {}, cancel() {} }; }
}

function withLine(words, callback, { isDuet = false, alignment = 'centered', sourceRtl, getPlaybackRate = () => 1, createAnimation } = {}) {
  const doc = globalThis.document, computedStyle = globalThis.getComputedStyle;
  const origAnimate = Element.prototype.animate;
  if (createAnimation) {
    Element.prototype.animate = function (frames, options) { return createAnimation(this, frames, options); };
  }
  globalThis.document = {
    createElement: tag => tag === 'canvas'
      ? { getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }) }
      : new Element(tag),
    createTextNode: textContent => ({ textContent }),
  };
  globalThis.getComputedStyle = () => font;
  const player = {
    _getIsNonDynamic: () => false, getEnableTextAutospace: () => false,
    getWordFadeWidth: () => 0.5, getInlinePronunciationAlignment: () => alignment,
    getLyricPlaybackRate: getPlaybackRate, getCurrentTime: () => 0, getIsPlaying: () => true,
    supportMaskImage: true,
  };
  try {
    const line = new LyricLineEl(player, {
      words, startTime: 0, endTime: 900, isBG: false, isDuet, sourceRtl, translatedLyric: '', romanLyric: '',
    });
    callback(line, player);
  } finally {
    Element.prototype.animate = origAnimate;
    globalThis.document = doc;
    globalThis.getComputedStyle = computedStyle;
  }
}

test('pronunciation overflow detaches a timed row without reserving space in the body', () => {
  const original = [{ word: '空 ', romanWord: 'sora', startTime: 100, endTime: 300 },
    { word: '光', romanWord: 'hikari', startTime: 500, endTime: 800 }];
  withLine(original, (line) => {
    const root = line.getElement();
    line.layoutDynamicWords(45, font);
    assert.equal(root.querySelectorAll('.romanWord').length, 0);
    assert.equal(root.querySelectorAll('.lyricBody')[0].textContent, '空 光');
    assert.equal(root.querySelectorAll('.timedReadingLine')[0].textContent, 'sora hikari');
    assert.deepEqual(line.readingWords.map(({ word }) => [word.startTime, word.endTime]), [[100, 300], [500, 800]]);
    line.layoutDynamicWords(105, font);
    assert.equal(root.querySelectorAll('.timedReadingLine').length, 0);
    assert.equal(root.querySelectorAll('.romanWord').length, 2);
  });
});

test('alignment switches in place, and each Ruby mask stays paired with its centered base', () => {
  withLine([{ word: '鏡', romanWord: 'kagami', startTime: 0, endTime: 900, ruby: [{ word: 'かがみ' }] }], line => {
    const root = line.getElement();
    line.layoutDynamicWords(120, font);
    const ruby = root.querySelectorAll('.rubyWord')[0];
    const body = root.querySelectorAll('.romanMainMask')[0];
    assert.equal(ruby.parentElement, body.parentElement);
    assert.equal(ruby.parentElement.classList.contains('wordWithRuby'), true);
    line.setInlinePronunciationAlignment(true);
    assert.equal(root.classList.contains('romanStartAligned'), true);
    assert.equal(root.querySelectorAll('.rubyWord')[0], ruby);
    line.setInlinePronunciationAlignment(false);
    assert.equal(root.classList.contains('romanStartAligned'), false);
    assert.equal(root.querySelectorAll('.romanMainMask')[0], body);
  });
  const css = readFileSync(new URL('../vendor/amll/packages/core/src/styles/lyric-player.module.css', import.meta.url), 'utf8');
  assert.match(css, /\.wordWithRuby,\s*\.romanCentered\s*\{[^}]*justify-items:\s*center/);
  assert.match(css, /\.romanStartAligned \.romanCentered\s*\{[^}]*& > \.romanMainMask\s*\{/);
});

test('opposite alignment changes the physical edge while keeping the mixed lyric direction', () => {
  const words = [{ word: '「123 שלום\nagain」', startTime: 0, endTime: 900 }];
  for (const isDuet of [false, true]) {
    withLine(words, (line) => {
      const root = line.getElement();
      assert.equal(root.querySelectorAll('.lyricBody')[0].dir, 'rtl');
      assert.equal(root.classList.contains('lyricRightAligned'), !isDuet);
    }, { isDuet });
  }
});

test('promoting a Latin reading keeps the original lyric alignment and the reading direction', () => {
  const [line] = convertLyrics({ type: 'Line', data: [{
    text: 'שלום', romanizedText: 'shalom', startTime: 0, endTime: 0.9,
  }] }, { displayMode: 'both', largerTextMode: 'romanization' });
  assert.equal(line.words[0].word, 'shalom');
  withLine(line.words, (rendered) => {
    assert.equal(rendered.getElement().querySelectorAll('.lyricBody')[0].dir, 'ltr');
    assert.equal(rendered.alignRight, true);
  }, line);
});

test('lyric clock slews through small offsets, holds pause and accepts a forward jump', () => {
  const clock = new LyricPlaybackClock();
  const sync = (time, now, options) => clock.sync(time, now, { playing: true, ...options });
  sync(1000, 0);
  assert.deepEqual(sync(1106, 100), { position: 1100, rate: 1, seek: false });
  assert.deepEqual(sync(1230, 200), { position: 1200, rate: 1.06, seek: false });
  assert.deepEqual(sync(1150, 300), { position: 1306, rate: 0.88, seek: false });
  assert.deepEqual(sync(1150, 400, { playing: false, revisionChanged: true }),
    { position: 1394, rate: 1, seek: false });
  assert.equal(sync(1360, 500).position, 1394);
  assert.deepEqual(sync(2200, 600), { position: 2200, rate: 1, seek: true });
});

test('lyric clock rejects a single backward sample and confirms a sustained same-revision change', () => {
  const clock = new LyricPlaybackClock();
  const sync = (time, now, options = {}) => clock.sync(time, now, { playing: true, ...options });
  sync(3000, 0);
  assert.deepEqual(sync(2400, 20), { position: 3020, rate: 1, seek: false });
  assert.deepEqual(sync(3050, 50), { position: 3050, rate: 1, seek: false });
  assert.equal(sync(2300, 70).position, 3070);
  assert.equal(sync(2449, 219).position, 3219);
  assert.deepEqual(sync(2450, 220), { position: 2450, rate: 1, seek: true });
  assert.deepEqual(sync(500, 221, { explicitSeek: true }), { position: 500, rate: 1, seek: true });
});

test('setPlaybackRate skips finished, paused and pending animations and syncs resumed rate', () => {
  const created = [];
  let rate = 1;
  withLine([
    { word: '一', startTime: 0, endTime: 200 },
    { word: '二', startTime: 300, endTime: 600 },
  ], (line) => {
    line.layoutDynamicWords(200, font);
    const [first, second] = created;
    line.enable(1500, true);
    first.playState = 'finished';
    first.currentTime = 1000;
    first.updates.length = 0;
    second.playState = 'running';
    second.currentTime = 500;
    second.pending = true;
    second.updates.length = 0;

    line.setPlaybackRate(1.08);
    assert.deepEqual(first.updates, []);
    assert.deepEqual(second.updates, []);

    second.pending = false;
    line.setPlaybackRate(1.005);
    assert.deepEqual(second.updates, []);
    line.setPlaybackRate(1.08);
    assert.deepEqual(second.updates, [1.08]);

    second.playState = 'paused';
    rate = 1.04;
    line.setPlaybackRate(rate);
    assert.deepEqual(second.updates, [1.08]);
    line.resume();
    assert.equal(second.playbackRate, 1.04);
    assert.equal(second.played > 0, true);
  }, {
    getPlaybackRate: () => rate,
    createAnimation(_el, _frames, options) {
      const anim = {
        id: options?.id || '',
        playState: 'paused',
        pending: false,
        currentTime: 0,
        playbackRate: 1,
        played: 0,
        updates: [],
        effect: { getComputedTiming: () => ({ delay: options?.delay ?? 0, duration: options?.duration ?? 0 }) },
        play() { this.played++; this.playState = 'running'; },
        pause() { this.playState = 'paused'; },
        cancel() {},
        updatePlaybackRate(next) { this.updates.push(next); this.playbackRate = next; },
      };
      if (options?.id === 'float-word') created.push(anim);
      return anim;
    },
  });
});

test('WebMaskAnimator skips pending or finished animations until ready', () => {
  let anim;
  const word = {
    startTime: 0, endTime: 1000,
    reading: {
      element: {
        style: { removeProperty() {} },
        animate() {
          anim = {
            playState: 'running', pending: true, currentTime: 200, playbackRate: 1,
            updates: [],
            pause() { this.playState = 'paused'; },
            play() { this.playState = 'running'; },
            cancel() {},
            updatePlaybackRate(next) { this.updates.push(next); this.playbackRate = next; },
          };
          return anim;
        },
      },
      width: 40, rtl: false, feather: 10, bands: [rect(0, 0, 40, 10)],
    },
  };
  const animator = createLineMaskAnimator([word], { lineStartTime: 0, lineEndTime: 1000, supportMaskImage: true });
  animator.apply();
  animator.setCurrentTime(200, true);
  animator.setPlaybackRate(1.08);
  assert.deepEqual(anim.updates, []);
  anim.pending = false;
  animator.setPlaybackRate(1.08);
  assert.deepEqual(anim.updates, [1.08]);
  anim.playState = 'finished';
  animator.setPlaybackRate(0.92);
  assert.deepEqual(anim.updates, [1.08]);
});
