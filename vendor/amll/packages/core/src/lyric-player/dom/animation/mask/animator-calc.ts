import type { LineMaskAnimator, MaskTargetWord, SweepPosition } from "./types.ts";
import { applyMaskGeometry, clearMask, createMaskSweeps } from "./utils.ts";

/** CSS fallback driven by the same absolute-time sweep as the Web Animations path. */
export class CalcMaskAnimator implements LineMaskAnimator {
	private readonly sweep;

	constructor(words: readonly MaskTargetWord[]) {
		this.sweep = createMaskSweeps(words);
	}

	public apply(): void {
		for (const [target, layers] of this.sweep.layers) {
			applyMaskGeometry(target, layers);
			const maskPosition = layers.map(({ path, top }) => {
				const terms = [`${path[0].position}px`];
				for (let index = 1; index < path.length; index++) {
					const from = path[index - 1];
					const to = path[index];
					const delta = to.position - from.position;
					if (delta === 0) continue;
					const slope = Math.abs(delta) / (to.time - from.time);
					const travel = `clamp(0px, (var(--amll-player-time) - ${from.time}) * ${slope}px, ${Math.abs(delta)}px)`;
					terms.push(delta > 0 ? ` + ${travel}` : ` - ${travel}`);
				}
				return `calc(${terms.join("")}) ${top}px`;
			}).join(", ");
			target.element.style.maskPosition = maskPosition;
			target.element.style.webkitMaskPosition = maskPosition;
		}
	}

	public getSweepTimes(word: MaskTargetWord, positions: readonly SweepPosition[]) {
		return this.sweep.getSweepTimes(word, positions);
	}

	public setCurrentTime(): void {}
	public setPlaybackRate(): void {}
	public pause(): void {}
	public resume(): void {}

	public dispose(): void {
		for (const target of this.sweep.layers.keys()) clearMask(target);
	}
}
