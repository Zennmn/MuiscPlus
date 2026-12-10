import type {
	LineMaskAnimator,
	MaskContext,
	MaskTargetWord,
	SweepPosition,
} from "./types.ts";
import { applyMaskGeometry, clearMask, createMaskSweeps, positionAtTime } from "./utils.ts";

export class WebMaskAnimator implements LineMaskAnimator {
	private readonly animations: Animation[] = [];
	private readonly sweep;
	private readonly duration: number;
	private rate = 1;

	constructor(words: readonly MaskTargetWord[], private readonly context: MaskContext) {
		this.sweep = createMaskSweeps(words);
		this.duration = Math.max(1, context.lineEndTime - context.lineStartTime);
	}

	public apply(): void {
		const start = this.context.lineStartTime;
		const end = start + this.duration;
		for (const [target, layers] of this.sweep.layers) {
			applyMaskGeometry(target, layers);
			const times = new Set([start, end]);
			for (const layer of layers) {
				for (const { time } of layer.path) {
					if (time > start && time < end) times.add(time);
				}
			}
			const frames = [...times].sort((a, b) => a - b).map((time) => ({
				offset: (time - start) / this.duration,
				maskPosition: layers.map(({ path, top }) =>
					`${positionAtTime(path, time)}px ${top}px`,
				).join(", "),
			}));
			const animation = target.element.animate(frames, { duration: this.duration, fill: "both" });
			animation.pause();
			this.animations.push(animation);
		}
	}

	public getSweepTimes(word: MaskTargetWord, positions: readonly SweepPosition[]) {
		return this.sweep.getSweepTimes(word, positions);
	}

	public setCurrentTime(timeRelative: number, isPlaying: boolean): void {
		const time = Math.min(this.duration, Math.max(0, timeRelative));
		for (const animation of this.animations) {
			animation.currentTime = time;
			animation.playbackRate = this.rate;
			if (isPlaying && time < this.duration) animation.play();
			else animation.pause();
		}
	}

	public setPlaybackRate(rate: number): void {
		this.rate = rate;
		for (const animation of this.animations) {
			if (
				animation.playState === "finished" ||
				animation.playState === "paused" ||
				animation.playState === "idle" ||
				animation.pending ||
				Number(animation.currentTime) >= this.duration
			) {
				continue;
			}
			const current = animation.playbackRate ?? 1;
			if (current !== rate && (rate === 1 || Math.abs(current - rate) >= 0.01)) {
				animation.updatePlaybackRate(rate);
			}
		}
	}

	public pause(): void {
		for (const animation of this.animations) animation.pause();
	}

	public resume(): void {
		for (const animation of this.animations) {
			if (animation.playState !== "finished" && Number(animation.currentTime) < this.duration) {
				if ((animation.playbackRate ?? this.rate) !== this.rate) animation.playbackRate = this.rate;
				animation.play();
			}
		}
	}

	public dispose(): void {
		for (const animation of this.animations) animation.cancel();
		this.animations.length = 0;
		for (const target of this.sweep.layers.keys()) clearMask(target);
	}
}
