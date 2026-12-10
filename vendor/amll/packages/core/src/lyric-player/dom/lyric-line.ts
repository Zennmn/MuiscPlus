import type { LyricLine, LyricWord } from "#interfaces";
import { LyricLineRenderMode } from "#lyric/base/consts.ts";
import { LyricLineBase } from "#lyric/base/line.ts";
import styles from "#styles/lyric-player.module.css";
import { clampPositive } from "#utils/clamp.ts";
import { isCJK } from "#utils/is-cjk.ts";
import { startsRtl } from "#utils/lyric-alignment.ts";
import {
	appendTextWithAutospace,
	getLyricTextRects,
	getMeasurementContext,
	getVisualSweepBands,
	LineBalancer,
} from "#utils/line-balancer.ts";
import { chunkAndSplitLyricWords } from "#utils/lyric-split-words.ts";
import {
	getTextAutospaceOffsets,
	needsTextAutospace,
	textGraphemes,
} from "#utils/text-autospace.ts";
import { Duration } from "#utils/time.ts";
import type { DomLyricPlayer } from ".";
import {
	createEmphasizeAnimation,
	createFloatAnimation,
	createLineMaskAnimator,
	type LineMaskAnimator,
} from "./animation/index.ts";
import type { MaskTarget, MaskTargetWord, SweepPosition } from "./animation/mask/types.ts";
import { timeRubySegments } from "./animation/mask/utils.ts";
import { LineBrightness } from "./line-brightness.ts";

// 标点不属于“文字”。只按文字对齐时，首尾标点都要从参考宽度里剔除，
// 句读、括号、！？：； 与省略号一视同仁。
const LEADING_PUNCTUATION_RE =
	/^[\u2025\u2026\u3001\u3002\u300C-\u3011\u3014\u3017\uFF01\uFF08\uFF09\uFF0C\uFF0E\uFF1A\uFF1B\uFF1F\uFF3B\uFF3D\uFF5B\uFF5D]+/;
const TRAILING_PUNCTUATION_RE =
	/[\u2025\u2026\u3001\u3002\u300C-\u3011\u3014\u3017\uFF01\uFF08\uFF09\uFF0C\uFF0E\uFF1A\uFF1B\uFF1F\uFF3B\uFF3D\uFF5B\uFF5D]+$/;

/**
 * 只取出首尾标点。整段都是标点时没有“文字”，两侧都不参与计算，
 * 否则同一个符号会同时被首、尾两条规则命中。
 */
function edgePunctuation(text: string): { leading: string; trailing: string } {
	if (!/[\p{L}\p{N}]/u.test(text)) return { leading: "", trailing: "" };
	return {
		leading: text.match(LEADING_PUNCTUATION_RE)?.[0] ?? "",
		trailing: text.match(TRAILING_PUNCTUATION_RE)?.[0] ?? "",
	};
}

/**
 * 用元素当前的字体测量文字和标点的推进宽度。
 */
function measureTextWidth(
	style: CSSStyleDeclaration,
	text: string,
): number {
	if (!text) return 0;
	const ctx = getMeasurementContext();
	if (!ctx) return 0;
	ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
	if ("letterSpacing" in ctx) {
		ctx.letterSpacing =
			style.letterSpacing !== "normal" ? style.letterSpacing : "0px";
	}
	if ("wordSpacing" in ctx) {
		ctx.wordSpacing = style.wordSpacing !== "normal" ? style.wordSpacing : "0px";
	}
	return ctx.measureText(text).width;
}

interface RealWord extends LyricWord {
	mainElement: HTMLSpanElement;
	maskElement: HTMLSpanElement;
	subElements: HTMLSpanElement[];
	elementAnimations: Animation[];
	rubyElement?: HTMLSpanElement;
	romanElement?: HTMLSpanElement;
	readingElement?: HTMLSpanElement;
	shouldEmphasize: boolean;
}

export class LyricLineEl extends LyricLineBase {
	private readonly element: HTMLElement = document.createElement("div");
	private readonly bodyElement = document.createElement("div");
	private splittedWords: RealWord[] = [];
	private detachedReading?: HTMLDivElement;
	private readingWords: { word: LyricWord; element: HTMLSpanElement }[] = [];
	private inlineReading = false;
	private layoutKey = "";
	private readonly rtl: boolean;
	private readonly mixedDirection: boolean;
	readonly alignRight: boolean;
	// 标记是否已经构建了行内的实际 DOM（单词与动画等）
	private built = false;
	private enableTextAutospace = false;

	private renderMode: LyricLineRenderMode = LyricLineRenderMode.SOLID;
	private maskAnimator?: LineMaskAnimator;
	/**
	 * 亮层与均匀副本
	 *
	 * 逐词遮罩的渐变停止点固定在 1 / 0.4，行的整体明暗由副本承担
	 */
	private readonly brightness: LineBrightness;
	/**
	 * 上次构建遮罩时全部输入的签名
	 *
	 * 输入未变时跳过重建流程，避免首次显示后触发的尺寸回调导致刚生成的遮罩被冗余销毁与重复构建
	 */
	private maskSignature = "";
	/** 上次接收到的行尺寸，用于在尺寸未变化时跳过冗余的二次测量 */
	private lastLineSize?: [number, number];

	private lastScaleNum = -1;

	private readonly lineHasRubyWords: boolean;
	private readonly lineHasRomanWords: boolean;

	/**
	 * 用于平衡换行、尽量减少各行长度差异的类
	 */
	private readonly balancer?: LineBalancer;

	constructor(
		private readonly lyricPlayer: DomLyricPlayer,
		private readonly lyricLine: LyricLine = {
			words: [],
			translatedLyric: "",
			romanLyric: "",
			startTime: 0,
			endTime: 0,
			isBG: false,
			isDuet: false,
		},
	) {
		super();
		this.lineHasRubyWords = this.lyricLine.words.some(
			(word) => (word.ruby?.length ?? 0) > 0,
		);
		this.lineHasRomanWords = this.lyricLine.words.some(
			(word) => !!word.romanWord?.replace(/\u200b/g, "").trim(),
		);
		this.element.setAttribute("class", styles.lyricLine);
		if (this.lyricLine.isBG) {
			this.element.classList.add(styles.lyricBgLine);
		}
		const displayedText = this.lyricLine.words.map((word) => word.word).join("");
		this.rtl = startsRtl(displayedText, this.lyricLine.sourceRtl);
		this.mixedDirection = [...displayedText.matchAll(/\p{L}/gu)].some(
			([letter]) => startsRtl(letter) !== this.rtl,
		);
		this.alignRight = (this.lyricLine.sourceRtl ?? this.rtl) !== this.lyricLine.isDuet;
		this.element.classList.toggle(styles.lyricRightAligned, this.alignRight);
		this.bodyElement.className = styles.lyricBody;
		this.bodyElement.dir = this.rtl ? "rtl" : "ltr";
		this.element.classList.toggle(
			styles.romanStartAligned,
			this.lyricPlayer.getInlinePronunciationAlignment() === "amll",
		);
		this.element.appendChild(document.createElement("div")); // 歌词行
		this.element.appendChild(document.createElement("div")); // 翻译行
		this.element.appendChild(document.createElement("div")); // 音译行
		const main = this.element.children[0] as HTMLDivElement;
		const trans = this.element.children[1] as HTMLDivElement;
		const roman = this.element.children[2] as HTMLDivElement;
		main.setAttribute("class", styles.lyricMainLine);
		main.appendChild(this.bodyElement);
		this.brightness = new LineBrightness(
			main,
			!this.lyricPlayer._getIsNonDynamic(),
		);
		trans.setAttribute("class", styles.lyricSubLine);
		roman.setAttribute("class", styles.lyricSubLine);
		if (LyricLineBase.wordSegmenter) {
			this.balancer = new LineBalancer(this.bodyElement, () => this.enableTextAutospace);
		}
		// 延迟构建具体行内容，进入可视区（含 overscan）时再构建
		this.rebuildStyle();
	}

	private isEnabled = false;
	async enable(
		maskAnimationTime: number = this.lyricPlayer.getCurrentTime(),
		shouldPlay: boolean = this.lyricPlayer.getIsPlaying(),
	): Promise<void> {
		this.isEnabled = true;
		this.element.classList.add(styles.active);
		const main = this.element.children[0] as HTMLDivElement;

		const relativeTime = clampPositive(
			maskAnimationTime - this.lyricLine.startTime,
		);

		for (const word of this.splittedWords) {
			for (const a of word.elementAnimations) {
				a.currentTime = relativeTime;
				a.playbackRate = this.lyricPlayer.getLyricPlaybackRate();

				const timing = a.effect?.getComputedTiming();
				const endTime =
					Number(timing?.delay ?? 0) + Number(timing?.duration ?? 0);
				if (shouldPlay && relativeTime < endTime) a.play();
				else a.pause();
			}
		}

		this.maskAnimator?.setPlaybackRate(this.lyricPlayer.getLyricPlaybackRate());
		this.maskAnimator?.setCurrentTime(relativeTime, shouldPlay);

		main.classList.add(styles.active);
	}

	disable(): void {
		this.isEnabled = false;
		this.element.classList.remove(styles.active);
		this.setRenderMode(LyricLineRenderMode.SOLID);

		const main = this.element.children[0] as HTMLDivElement;

		for (const word of this.splittedWords) {
			for (const a of word.elementAnimations) {
				if (
					a.id === "float-word" ||
					a.id.includes("emphasize-word-float-only")
				) {
					a.playbackRate = -1;
					a.play();
				}
			}
		}

		this.maskAnimator?.pause();
		main.classList.remove(styles.active);
	}

	setPlaybackRate(rate: number): void {
		if (!this.isEnabled) return;
		this.maskAnimator?.setPlaybackRate(rate);
		for (const { elementAnimations } of this.splittedWords) {
			for (const animation of elementAnimations) {
				if (
					animation.playState === "finished" ||
					animation.playState === "paused" ||
					animation.playState === "idle" ||
					animation.pending
				) {
					continue;
				}
				const timing = animation.effect?.getComputedTiming();
				if (timing) {
					const endTime = Number(timing.delay ?? 0) + Number(timing.duration ?? 0);
					if (Number.isFinite(endTime) && Number(animation.currentTime) >= endTime) continue;
				}
				const current = animation.playbackRate ?? 1;
				if (current !== rate && (rate === 1 || Math.abs(current - rate) >= 0.01)) {
					animation.updatePlaybackRate(rate);
				}
			}
		}
	}

	setInlinePronunciationAlignment(startAligned: boolean): void {
		this.element.classList.toggle(styles.romanStartAligned, startAligned);
		if (this.built && this.inlineReading && !this.detachedReading) this.updateMaskImageSync();
	}

	async resume(): Promise<void> {
		if (!this.isEnabled) return;
		const rate = this.lyricPlayer.getLyricPlaybackRate?.() ?? 1;
		for (const word of this.splittedWords) {
			for (const a of word.elementAnimations) {
				const timing = a.effect?.getComputedTiming();
				const endTime = Number(timing?.delay ?? 0) + Number(timing?.duration ?? 0);
				if (a.playState !== "finished" && Number(a.currentTime) < endTime) {
					if ((a.playbackRate ?? rate) !== rate) a.playbackRate = rate;
					a.play();
				}
			}
		}
		this.maskAnimator?.resume();
	}

	async pause(): Promise<void> {
		if (!this.isEnabled) return;
		for (const word of this.splittedWords) {
			for (const a of word.elementAnimations) {
				a.pause();
			}
		}
		this.maskAnimator?.pause();
	}

	getLine(): LyricLine {
		return this.lyricLine;
	}
	// private _hide = true;

	show(): void {
		if (!this.built) {
			this.rebuildElement();
			this.built = true;
		} else if (!this.maskAnimator) {
			// 遮罩曾随元素重建而释放，重新进入渲染范围时需重新构建
			this.updateMaskImageSync();
		}
		this.brightness.sync();
	}

	/** 离开渲染范围时释放副本，避免不可见元素继续持有镜像动画 */
	hide(): void {
		this.brightness.deactivate();
	}

	private rebuildStyle(): void {
		const style = this.element.style;
		const currentScale = this.lineTransforms.scale.getCurrentPosition() / 100;

		if (Math.abs(currentScale - this.lastScaleNum) >= 0.0001) {
			this.lastScaleNum = currentScale;
			style.transform = `scale(${currentScale.toFixed(3)})`;
		}
	}

	override rebuildElement(): void {
		this.enableTextAutospace = this.lyricPlayer.getEnableTextAutospace();
		this.disposeElements();
		const trans = this.element.children[1] as HTMLDivElement;
		const roman = this.element.children[2] as HTMLDivElement;
		trans.textContent = this.lyricLine.translatedLyric;
		trans.dir = startsRtl(this.lyricLine.translatedLyric) ? "rtl" : "ltr";
		roman.textContent = this.lyricLine.romanLyric;
		roman.dir = startsRtl(this.lyricLine.romanLyric) ? "rtl" : "ltr";
		if (this.lyricPlayer._getIsNonDynamic()) {
			appendTextWithAutospace(
				this.bodyElement,
				this.lyricLine.words.map((word) => word.word).join(""),
				false,
				this.enableTextAutospace,
			);
		}
		if (this.element.isConnected) this.updateMaskImageSync();
	}

	private layoutDynamicWords(width: number, style: CSSStyleDeclaration): void {
		const key = [
			width, style.fontFamily, style.fontSize, style.fontWeight,
			style.letterSpacing, style.wordSpacing,
		].join("|");
		if (key === this.layoutKey) return;
		this.layoutKey = key;
		const keepWhole = new Set(this.lyricLine.words.filter(({ word }) => {
			const text = word.trim();
			return /[\r\n]/.test(text) || measureTextWidth(style, text) > width;
		}));

		this.buildDynamicWords(this.lineHasRomanWords, keepWhole);
		if (!this.lineHasRomanWords) return;

		this.bodyElement.classList.add(styles.measureNaturalWidth);
		const tooWide = [...this.bodyElement.querySelectorAll(`.${styles.emphasizeWrapper}`)]
			.some((column) => {
				const margin = Number.parseFloat(getComputedStyle(column).marginInlineStart) || 0;
				return column.getBoundingClientRect().width + margin > width + 0.5;
			});
		this.bodyElement.classList.remove(styles.measureNaturalWidth);
		const hasInternalBreak = this.splittedWords.some((word) =>
			/[\r\n]/.test(word.word) || /[\r\n]/.test(word.romanWord?.trim() ?? ""),
		);
		if (!tooWide && !hasInternalBreak) return;

		this.buildDynamicWords(false, keepWhole);
		const row = document.createElement("div");
		row.className = styles.timedReadingLine;
		let readingText = "";
		for (const word of this.lyricLine.words) {
			const reading = word.romanWord?.trim();
			if (!reading?.replace(/\u200b/g, "").trim()) continue;
			if (readingText) row.append(" ");
			readingText += reading;
			const element = document.createElement("span");
			element.className = styles.timedReadingWord;
			element.dir = startsRtl(reading) ? "rtl" : "ltr";
			element.textContent = reading;
			row.appendChild(element);
			this.readingWords.push({ word, element });
		}
		row.dir = startsRtl(readingText) ? "rtl" : "ltr";
		this.detachedReading = row;
		this.bodyElement.after(row);
	}

	private buildDynamicWords(showReading: boolean, keepWhole: ReadonlySet<LyricWord>): void {
		this.clearWords();
		this.inlineReading = showReading;
		let previousText = "";
		for (const chunk of chunkAndSplitLyricWords(this.lyricLine.words, showReading, keepWhole)) {
			previousText = this.buildWord(chunk, this.bodyElement, previousText);
		}
	}

	private getRubyCharCount(word: LyricWord) {
		return (word.ruby ?? []).reduce(
			(total, ruby) => total + ruby.word.length,
			0,
		);
	}

	private getRubySegments(word: LyricWord) {
		return (word.ruby ?? []).filter(
			(ruby) => (ruby?.word?.trim().length ?? 0) > 0,
		);
	}

	private createWord(
		word: LyricWord,
		shouldEmphasize: boolean,
		floatWord: LyricWord = word,
	): RealWord {
		const mainElement = document.createElement("span");
		mainElement.className = styles.timedWord;
		const maskElement = document.createElement("span");
		maskElement.className = styles.romanMainMask;
		const subElements: HTMLSpanElement[] = [];
		const displayWord = word.word.trim();
		const reading = word.romanWord?.trim() ?? "";
		mainElement.dir = startsRtl(displayWord, this.rtl) ? "rtl" : "ltr";
		maskElement.dir = mainElement.dir;
		let rubyElement: HTMLSpanElement | undefined;
		let romanElement: HTMLSpanElement | undefined;
		let readingElement: HTMLSpanElement | undefined;

		if (this.lineHasRubyWords) {
			const body = document.createElement("span");
			body.className = styles.wordWithRuby;
			rubyElement = document.createElement("span");
			rubyElement.className = styles.rubyWord;
			const rubyParts = this.getRubySegments(word);
			rubyElement.dir = startsRtl(rubyParts.map(({ word }) => word).join("")) ? "rtl" : "ltr";
			for (const part of rubyParts) {
				const element = document.createElement("span");
				element.textContent = part.word;
				rubyElement.appendChild(element);
			}
			body.append(rubyElement, maskElement);
			mainElement.appendChild(body);
		} else {
			mainElement.appendChild(maskElement);
		}

		const sweepFloat = !shouldEmphasize && this.inlineReading &&
			reading.length > 0 && displayWord.length > 1 && isCJK(displayWord.replace(/\s/g, ""));
		if (shouldEmphasize || sweepFloat) {
			if (shouldEmphasize) mainElement.classList.add(styles.emphasize);
			const offsets = new Set(
				this.enableTextAutospace ? getTextAutospaceOffsets(displayWord) : [],
			);
			for (const { segment, index } of textGraphemes(displayWord)) {
				if (!segment.trim()) {
					maskElement.append(segment);
					continue;
				}
				const char = document.createElement("span");
				char.className = styles.wordCharacter;
				char.textContent = segment;
				if (offsets.has(index)) char.classList.add(styles.textAutospaceBefore);
				subElements.push(char);
				maskElement.appendChild(char);
			}
		} else {
			appendTextWithAutospace(maskElement, displayWord, false, this.enableTextAutospace);
		}

		if (this.inlineReading) {
			mainElement.classList.add(styles.romanCentered);
			romanElement = document.createElement("span");
			romanElement.className = styles.romanWord;
			if (reading && reading !== "\u200B") {
				readingElement = document.createElement("span");
				readingElement.dir = startsRtl(reading) ? "rtl" : "ltr";
				readingElement.textContent = reading;
				romanElement.appendChild(readingElement);
			} else {
				romanElement.textContent = "\u00A0";
			}
			mainElement.appendChild(romanElement);
		}

		return {
			...word,
			mainElement,
			maskElement,
			subElements,
			rubyElement,
			romanElement,
			readingElement,
			shouldEmphasize,
			elementAnimations: shouldEmphasize || sweepFloat ? [] : [
				createFloatAnimation(maskElement, {
					word: floatWord,
					lineStartTime: this.lyricLine.startTime,
					isBG: this.lyricLine.isBG,
				}),
			],
		};
	}

	private buildWord(
		input: LyricWord | LyricWord[],
		main: HTMLDivElement,
		previousText: string,
	): string {
		const chunk = Array.isArray(input) ? input : [input];
		if (chunk.length === 0) return previousText;

		const isPureSpace = chunk.every((w) => !w.word.trim());
		if (isPureSpace) {
			const textContent = chunk.map((w) => w.word).join("");
			main.appendChild(document.createTextNode(textContent));
			return textContent;
		}

		const merged = chunk.reduce(
			(a, b) => {
				a.endTime = Math.max(a.endTime, b.endTime);
				a.startTime = Math.min(a.startTime, b.startTime);
				a.word += b.word;
				return a;
			},
			{
				word: "",
				romanWord: "",
				startTime: Number.POSITIVE_INFINITY,
				endTime: Number.NEGATIVE_INFINITY,
				wordType: "normal",
				obscene: false,
			} as LyricWord,
		);

		// 带音译的 CJK 词不会在 chunkAndSplitLyricWords 里拆成单字，
		// 整词时长会虚高并误触发辉光；此时按单字平均时长还原判定。
		const shouldEmphasize = (word: LyricWord) => {
			const text = word.word.trim();
			if (
				text.length > 1 &&
				isCJK(text) &&
				(word.romanWord?.trim().length ?? 0) > 0
			) {
				return (word.endTime - word.startTime) / text.length >= 1000;
			}
			return LyricLineBase.shouldEmphasize(word);
		};

		// Keep joining RTL scripts in one text run.
		const rtl = startsRtl(merged.word, this.rtl);
		const emp = !rtl && (chunk.some(shouldEmphasize) ||
			(!isCJK(merged.word) && LyricLineBase.shouldEmphasize(merged)));

		const wrapperWordEl = document.createElement("span");
		wrapperWordEl.classList.add(styles.emphasizeWrapper);
		wrapperWordEl.dir = rtl ? "rtl" : "ltr";
		wrapperWordEl.dataset.lyricText = chunk.map(({ word }) => word.trim() || word).join("");
		if (
			this.enableTextAutospace &&
			needsTextAutospace(previousText, merged.word)
		) {
			wrapperWordEl.classList.add(styles.textAutospaceBefore);
		}

		const characterElements: HTMLElement[] = [];
		let previousWord = "";

		for (const word of chunk) {
			if (!word.word.trim()) {
				wrapperWordEl.appendChild(document.createTextNode(word.word));
				previousWord = word.word;
				continue;
			}

			const realWord = this.createWord(word, emp, emp ? merged : word);
			if (
				this.enableTextAutospace &&
				needsTextAutospace(previousWord, word.word)
			) {
				realWord.mainElement.classList.add(styles.textAutospaceBefore);
			}
			previousWord = word.word;

			if (emp) {
				characterElements.push(...realWord.subElements);
			}

			this.splittedWords.push(realWord);
			wrapperWordEl.appendChild(realWord.mainElement);
		}

		if (emp && this.splittedWords.length > 0) {
			const lastWordOfChunk = this.splittedWords[this.splittedWords.length - 1];
			const rubyCharCount = chunk.reduce(
				(total, word) => total + this.getRubyCharCount(word),
				0,
			);

			const lineWords = this.lyricLine.words;
			const isLastWord =
				lineWords.length > 0 &&
				merged.word.includes(lineWords[lineWords.length - 1].word);

			lastWordOfChunk.elementAnimations.push(
				...createEmphasizeAnimation({
					word: merged,
					characterElements: characterElements,
					duration: merged.endTime - merged.startTime,
					delay: merged.startTime - this.lyricLine.startTime,
					rubyCharCount: rubyCharCount,
					isBG: this.lyricLine.isBG,
					isLastWord: isLastWord,
				}),
			);
		}

		if (this.mixedDirection && /\p{L}/u.test(merged.word)) {
			const run = document.createElement("span");
			run.className = rtl ? styles.rtlRun : styles.ltrRun;
			run.dataset.lyricText = wrapperWordEl.dataset.lyricText;
			run.appendChild(wrapperWordEl);
			main.appendChild(run);
		} else {
			main.appendChild(wrapperWordEl);
		}
		return merged.word;
	}

	override onLineSizeChange(size: [number, number]): void {
		if (
			this.maskAnimator &&
			this.lastLineSize &&
			this.lastLineSize[0] === size[0] &&
			this.lastLineSize[1] === size[1]
		) {
			return;
		}

		const isInitialObservation =
			!this.lastLineSize && Boolean(this.maskAnimator);
		this.lastLineSize = [size[0], size[1]];

		if (isInitialObservation) {
			return;
		}

		this.updateMaskImageSync();
	}
	private measureMaskTarget(element: HTMLElement, range: Range): MaskTarget | undefined {
		const rects = getLyricTextRects(element, range);
		if (!rects.length) return undefined;
		const box = element.getBoundingClientRect();
		if (box.width <= 0 || box.height <= 0) return undefined;
		return {
			element,
			width: box.width,
			feather: rects[0].height * this.lyricPlayer.getWordFadeWidth(),
			rtl: element.closest("[dir]")?.getAttribute("dir") === "rtl",
			bands: getVisualSweepBands(rects, box),
		};
	}

	private measureWord(word: RealWord, range: Range): MaskTargetWord {
		const body = this.measureMaskTarget(word.maskElement, range);
		const reading = word.readingElement && this.measureMaskTarget(word.readingElement, range);
		const rubyElement = word.rubyElement;
		const ruby = rubyElement && this.measureMaskTarget(rubyElement, range);
		let rubyReading: MaskTargetWord["rubyReading"];
		if (ruby && rubyElement) {
			const parts = this.getRubySegments(word).map((part, index) => {
				const rects = getLyricTextRects(rubyElement.children[index] as HTMLElement, range);
				return { ...part, width: rects.reduce((width, rect) => width + rect.width, 0) };
			}).filter(({ width }) => width > 0);
			if (parts.length) {
				const segments = timeRubySegments(parts, word.startTime, word.endTime);
				// The full annotation includes spacing between its measured parts.
				const width = ruby.bands.reduce((sum, band) => sum + band.width, 0);
				const partWidth = segments.reduce((sum, segment) => sum + segment.width, 0);
				rubyReading = { target: ruby, segments: segments.map((segment) => ({
					...segment, width: segment.width / partWidth * width,
				})) };
			}
		}
		return { startTime: word.startTime, endTime: word.endTime, body, reading, rubyReading };
	}

	private alignRomanWords(range: Range): void {
		const startAligned = this.lyricPlayer.getInlinePronunciationAlignment() === "amll";
		for (const word of this.splittedWords) {
			const roman = word.romanElement;
			if (!roman || !word.readingElement) continue;
			roman.style.left = "";

			if (startAligned) {
				const rects = getLyricTextRects(word.readingElement, range);
				if (!rects.length) continue;
				const column = word.mainElement.getBoundingClientRect();
				const offset = word.mainElement.dir === "rtl"
					? column.right - Math.max(...rects.map(({ right }) => right))
					: column.left - Math.min(...rects.map(({ left }) => left));
				roman.style.left = `${offset}px`;
				continue;
			}

			const textEdges = edgePunctuation(word.word.trim());
			const reading = word.readingElement.textContent ?? "";
			const readingEdges = edgePunctuation(reading);
			const textStyle = getComputedStyle(word.maskElement);
			const romanStyle = getComputedStyle(roman);
			const shift =
				(measureTextWidth(textStyle, textEdges.leading) -
					measureTextWidth(textStyle, textEdges.trailing) -
					measureTextWidth(romanStyle, readingEdges.leading) +
					measureTextWidth(romanStyle, readingEdges.trailing)) / 2;
			const room = Math.max(0, (roman.clientWidth -
				Number.parseFloat(romanStyle.paddingLeft) -
				Number.parseFloat(romanStyle.paddingRight) -
				measureTextWidth(romanStyle, reading)) / 2);
			const direction = word.mainElement.dir === "rtl" ? -1 : 1;
			const offset = direction * Math.sign(shift) * Math.min(Math.abs(shift), room);
			if (offset) roman.style.left = `${offset}px`;
		}
	}

	updateMaskImageSync(): boolean {
		if (!this.element.isConnected) {
			this.invalidateMask();
			return false;
		}

		const nonDynamic = this.lyricPlayer._getIsNonDynamic();
		const main = this.element.children[0] as HTMLDivElement;
		const range = document.createRange();
		const targets: MaskTargetWord[] = [];
		const lifts: { word: RealWord; target: MaskTargetWord; positions: SweepPosition[] }[] = [];
		const bgWrapper = this.lyricLine.isBG && this.element.parentElement?.classList.contains(styles.bgWrapper)
			? this.element.parentElement : undefined;
		const transform = bgWrapper?.style.transform ?? "";
		this.element.classList.add(styles.sweepMeasure);
		if (bgWrapper) bgWrapper.style.transform = "none";
		try {
			const style = getComputedStyle(this.bodyElement);
			const width = this.balancer?.getContainerWidth(style) ?? this.bodyElement.clientWidth;
			if (width <= 0 && !nonDynamic) {
				this.invalidateMask();
				return false;
			}

			if (!nonDynamic) this.layoutDynamicWords(width, style);
			if (this.balancer && LyricLineBase.wordSegmenter) {
				this.balancer.balanceLineBreaks(
					nonDynamic,
					this.splittedWords.length > 0,
					LyricLineBase.wordSegmenter,
					style,
				);
			}
			this.alignRomanWords(range);

			for (const word of this.splittedWords) {
				const target = this.measureWord(word, range);
				targets.push(target);
				const body = target.body;
				if (!word.shouldEmphasize && word.subElements.length && body) {
					const box = word.maskElement.getBoundingClientRect();
					const positions = word.subElements.map((char) => {
						const [rect] = getLyricTextRects(char, range);
						return rect ? {
							x: (body.rtl ? rect.right : rect.left) - box.left,
							y: (rect.top + rect.bottom) / 2 - box.top,
						} : { x: NaN, y: NaN };
					});
					lifts.push({ word, target, positions });
				}
			}
			for (const { word, element } of this.readingWords) {
				const reading = this.measureMaskTarget(element, range);
				targets.push({ startTime: word.startTime, endTime: word.endTime, reading });
			}
			this.brightness.captureGeometry(getComputedStyle(main));
		} finally {
			if (bgWrapper) bgWrapper.style.transform = transform;
			this.element.classList.remove(styles.sweepMeasure);
		}

		const geometry = (target?: MaskTarget) => target &&
			[target.width, target.feather, target.rtl, target.bands];
		const signature = JSON.stringify([
			this.inlineReading && this.lyricPlayer.getInlinePronunciationAlignment(),
			targets.map(({ body, reading, rubyReading }) =>
				[geometry(body), geometry(reading), geometry(rubyReading?.target), rubyReading?.segments]),
			lifts.map(({ positions }) => positions),
		], (_key, value) => typeof value === "number" ? Math.round(value * 100) / 100 : value);
		if (this.maskAnimator && signature === this.maskSignature) return false;
		this.maskSignature = signature;

		this.maskAnimator?.dispose();
		this.maskAnimator = createLineMaskAnimator(targets, {
			lineStartTime: this.lyricLine.startTime,
			lineEndTime: Math.max(this.lyricLine.endTime, ...targets.map(({ endTime }) => endTime)),
			supportMaskImage: this.lyricPlayer.supportMaskImage,
		});
		this.maskAnimator.apply();

		for (const { word, target, positions } of lifts) {
			const times = this.maskAnimator.getSweepTimes(target, positions);
			const duration = (word.endTime - word.startTime) / positions.length;
			for (const animation of word.elementAnimations) animation.cancel();
			word.elementAnimations = word.subElements.map((char, index) => {
				const startTime = times[index] ?? word.startTime + index * duration;
				return createFloatAnimation(char, {
					word: { startTime, endTime: startTime + duration },
					lineStartTime: this.lyricLine.startTime,
					isBG: this.lyricLine.isBG,
				});
			});
		}
		this.brightness.sync(true);

		if (this.isEnabled) this.enable();
		return true;
	}

	getElement(): HTMLElement {
		return this.element;
	}

	private setRenderMode(mode: LyricLineRenderMode): void {
		if (this.renderMode === mode) return;

		// 当从高亮态（GRADIENT）退出时，记录退出高亮的绝对时刻，以确保后续淡出过渡能够完整播放
		if (this.renderMode === LyricLineRenderMode.GRADIENT) {
			this.brightness.markHighlightExited();
		}

		this.renderMode = mode;
		this.element.classList.toggle(
			styles.gradientMask,
			mode === LyricLineRenderMode.GRADIENT,
		);
	}

	override setTransform(
		scale: number = this.scale,
		opacity: number = this.opacity,
		blur = 0,
		delay: Duration = Duration.ZERO,
		mode: LyricLineRenderMode = LyricLineRenderMode.SOLID,
		inBrightnessWindow = true,
	): void {
		super.setTransform(scale, opacity, blur, delay);

		const isColdActivation =
			this.renderMode !== LyricLineRenderMode.GRADIENT &&
			mode === LyricLineRenderMode.GRADIENT &&
			!this.brightness.isReady;

		this.setRenderMode(mode);
		this.top = 0;
		this.scale = scale;
		this.delay = delay;

		// 同步当前行在亮度活跃窗口中的状态
		this.brightness.setInWindow(inBrightnessWindow);

		if (isColdActivation) {
			this.brightness.playActivationTransition();
		}

		if (this.lyricPlayer.getEnableSpring()) {
			this.lineTransforms.scale.setTargetPosition(scale);
		} else {
			this.lineTransforms.scale.setPosition(scale);
		}
	}

	update(delta: Duration = Duration.ZERO): void {
		if (!this.lyricPlayer.getEnableSpring()) return;

		const scaleMoving = !this.lineTransforms.scale.arrived();
		this.lineTransforms.scale.update(delta);

		if (scaleMoving) {
			this.isUiDirty = true;
		}
	}

	override commitChanges(): void {
		if (this.isUiDirty) {
			this.rebuildStyle();
			this.isUiDirty = false;
		}
	}

	/** @internal */
	_getDebugTargetPos(): string {
		return `[位移: ${this.top}; 缩放: ${this.scale}; 延时: ${this.delay}]`;
	}

	/**
	 * 将当前遮罩标记为失效，使其在下次进入渲染范围时由 {@link show} 重建
	 *
	 * 用于影响遮罩几何的配置在行未挂载时发生变更的场景，
	 * 此时无法立刻测量出有效几何信息，只能待元素重新回到文档后重建。
	 */
	private invalidateMask(): void {
		this.maskAnimator?.dispose();
		this.maskAnimator = undefined;
		this.maskSignature = "";
		this.lastLineSize = undefined;
	}

	private clearWords(): void {
		this.invalidateMask();
		this.balancer?.reset();
		for (const word of this.splittedWords) {
			for (const animation of word.elementAnimations) animation.cancel();
		}
		this.splittedWords = [];
		this.readingWords = [];
		this.bodyElement.replaceChildren();
		this.detachedReading?.remove();
		this.detachedReading = undefined;
	}

	private disposeElements(): void {
		this.brightness.deactivate();
		this.clearWords();
		this.layoutKey = "";
	}
	override dispose(): void {
		this.brightness.dispose();
		this.disposeElements();
		this.element.remove();
	}
}
