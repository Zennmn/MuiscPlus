import type { LineMaskAnimator, MaskContext, MaskTargetWord } from "./types.ts";
import { generateFadeGradient } from "./utils.ts";

/**
 * 使用 CSS calc() 表达式为行内所有单词应用逐词点亮的遮罩样式
 *
 * 运行环境不支持 Web Animations 驱动 mask-position 时的回退方案，
 * 依赖播放器在每帧更新 `--amll-player-time` CSS 变量来驱动遮罩移动，
 * 因此无需外部调度任何动画
 */
export class CalcMaskAnimator implements LineMaskAnimator {
	constructor(
		private readonly words: ReadonlyArray<MaskTargetWord>,
		private readonly context: MaskContext,
	) {}

	public apply(): void {
		for (const word of this.words) {
			const {
				maskElement: wordEl,
				width: textWidth,
				maskWidth,
				textLeft,
				height,
				startTime,
				endTime,
			} = word;

			const fadeWidth = height * this.context.wordFadeWidth;
			const duration = Math.max(Math.abs(endTime - startTime), 1);
			const startPos = textLeft - maskWidth - fadeWidth / 2;
			const minOffset = -maskWidth - fadeWidth;
			const widths = word.characterWidths ?? [textWidth];
			const segmentDuration = duration / widths.length;
			const movement = widths.map((width, i) => {
				const start = startTime + i * segmentDuration;
				const travel = `(var(--amll-player-time) - ${start}) * ${width / segmentDuration}px`;
				if (widths.length === 1) return travel;
				if (i === 0) return `min(${width}px, ${travel})`;
				if (i === widths.length - 1) return `max(0px, ${travel})`;
				return `clamp(0px, ${travel}, ${width}px)`;
			}).join(" + ");
			const maskPos = `clamp(${minOffset}px, ${startPos}px + ${movement}, 0px) 0px`;

			this.applyMask(wordEl, maskWidth, fadeWidth, maskPos);

			if (word.reading && word.reading.width > 0) {
				const { element, width, height } = word.reading;
				const fade = height * this.context.wordFadeWidth;
				const travel = width + fade;
				const readingDuration = endTime - startTime || 1;
				const readingStart = endTime - readingDuration;
				const readingPosition = `clamp(${-travel}px, (var(--amll-player-time) - ${readingStart}) * ${travel / readingDuration}px - ${travel}px, 0px) 0px`;
				this.applyMask(element, width, fade, readingPosition);
			}
		}
	}

	private applyMask(element: HTMLElement, width: number, fadeWidth: number, position: string): void {
		const [maskImage, totalAspect] = generateFadeGradient(fadeWidth / width);
		const maskSize = `${totalAspect * 100}% 100%`;
		Object.assign(element.style, {
			maskImage,
			webkitMaskImage: maskImage,
			maskRepeat: "no-repeat",
			webkitMaskRepeat: "no-repeat",
			maskSize,
			webkitMaskSize: maskSize,
			maskPosition: position,
			webkitMaskPosition: position,
		});
	}

	public getSweepTimes(
		word: MaskTargetWord,
		positions: readonly number[],
	): (number | undefined)[] {
		const { startTime, endTime, width, textLeft } = word;
		const widths = word.characterWidths ?? [width];
		const duration = Math.max(Math.abs(endTime - startTime), 1) / widths.length;
		return positions.map((x) => {
			if (!Number.isFinite(x)) return undefined;
			let distance = x - textLeft;
			for (const [index, segmentWidth] of widths.entries()) {
				if (segmentWidth > 0 && (distance <= segmentWidth || index === widths.length - 1)) {
					return startTime + (index + distance / segmentWidth) * duration;
				}
				distance -= segmentWidth;
			}
			return undefined;
		});
	}

	public setCurrentTime(_timeRelative: number, _isPlaying: boolean): void {}
	public pause(): void {}
	public resume(): void {}

	public dispose(): void {
		for (const word of this.words) {
			for (const property of ["mask", "-webkit-mask"]) {
				word.maskElement.style.removeProperty(property);
				word.reading?.element.style.removeProperty(property);
			}
		}
	}
}
