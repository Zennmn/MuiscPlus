import type {
	MaskTarget,
	MaskTargetWord,
	SweepBand,
	SweepPosition,
	SweepSegment,
} from "./types.ts";

interface SweepPoint {
	time: number;
	position: number;
}

interface SweepLayer {
	top: number;
	height: number;
	path: SweepPoint[];
}

interface SweepEntry {
	target: MaskTarget;
	segments: readonly SweepSegment[];
}

const bright = "rgb(0 0 0 / var(--bright-mask-alpha, 1))";
const dark = "rgb(0 0 0 / var(--dark-mask-alpha, 1))";

function generateFadeGradient(target: MaskTarget): string {
	const halfFade = target.feather / maskWidth(target) * 50;
	return `linear-gradient(to ${target.rtl ? "left" : "right"}, ${bright} ${50 - halfFade}%, ${dark} ${50 + halfFade}%)`;
}

function maskWidth(target: MaskTarget): number {
	return 2 * target.width + target.feather;
}

function buildSweep(
	segments: readonly SweepSegment[],
	startPadding: number,
	endPadding: number,
): SweepPoint[] {
	let time = segments[0].startTime;
	let position = 0;
	const path = [{ time, position: -startPadding }];
	for (const [index, segment] of segments.entries()) {
		if (segment.startTime > time) {
			time = segment.startTime;
			path.push({ time, position });
		}
		time = Math.max(time + 0.01, segment.endTime);
		position += segment.width;
		path.push({
			time,
			position: position + (index === segments.length - 1 ? endPadding : 0),
		});
	}
	return path;
}

function timeAtPosition(from: SweepPoint, to: SweepPoint, position: number): number {
	return from.time + (to.time - from.time) *
		(position - from.position) / (to.position - from.position);
}

export function positionAtTime(path: readonly SweepPoint[], time: number): number {
	for (let i = 1; i < path.length; i++) {
		const to = path[i];
		if (time > to.time) continue;
		const from = path[i - 1];
		const progress = Math.max(0, (time - from.time) / (to.time - from.time));
		return from.position + (to.position - from.position) * progress;
	}
	return path[path.length - 1].position;
}

function projectSweep(
	path: readonly SweepPoint[],
	distance: number,
	target: MaskTarget,
	band: SweepBand,
): SweepPoint[] {
	const bandStart = target.rtl ? target.width - band.left - band.width : band.left;
	const origin = distance - bandStart;
	const halfFeather = target.feather / 2;
	const lower = distance - halfFeather;
	const upper = distance + band.width + halfFeather;
	const projected: SweepPoint[] = [];

	const append = (time: number, distance: number) => {
		const position = Math.min(upper, Math.max(lower, distance)) - origin;
		const x = target.rtl ? target.width - position : position;
		const last = projected[projected.length - 1];
		const point = { time, position: x - maskWidth(target) / 2 };
		if (last?.position === point.position && projected.at(-2)?.position === point.position) {
			projected[projected.length - 1] = point;
		} else {
			projected.push(point);
		}
	};
	append(path[0].time, path[0].position);
	for (let i = 1; i < path.length; i++) {
		const from = path[i - 1];
		const to = path[i];
		for (const edge of [lower, upper]) {
			if (from.position < edge && to.position > edge) {
				append(timeAtPosition(from, to, edge), edge);
			}
		}
		append(to.time, to.position);
	}
	return projected;
}

/** Project a continuous, width-based sweep onto each visual band of each word. */
export function createMaskSweeps(words: readonly MaskTargetWord[]) {
	const layers = new Map<MaskTarget, SweepLayer[]>();

	const addTrack = (entries: readonly SweepEntry[]) => {
		if (entries.length === 0) return;
		const first = entries[0].target;
		const last = entries[entries.length - 1].target;
		const path = buildSweep(entries.flatMap(({ segments }) => segments), first.feather / 2, last.feather / 2);

		let distance = 0;
		for (const { target } of entries) {
			layers.set(target, target.bands.map((band) => {
				const bandPath = projectSweep(path, distance, target, band);
				distance += band.width;
				return { top: band.top, height: band.height, path: bandPath };
			}));
		}
	};

	const timedTarget = (target: MaskTarget, word: MaskTargetWord): SweepEntry => {
		const totalWidth = target.bands.reduce((total, band) => total + band.width, 0);
		const duration = word.endTime - word.startTime;
		let offset = 0;
		const segments = target.bands.map(({ width }) => {
			const startTime = word.startTime + duration * offset / totalWidth;
			offset += width;
			return { startTime, endTime: word.startTime + duration * offset / totalWidth, width };
		});
		return { target, segments };
	};
	addTrack(words.flatMap((word) => word.body ? [timedTarget(word.body, word)] : []));
	addTrack(words.flatMap((word) => word.reading ? [timedTarget(word.reading, word)] : []));
	for (const { rubyReading } of words) {
		if (rubyReading) addTrack([{ target: rubyReading.target, segments: rubyReading.segments }]);
	}

	return {
		layers,
		getSweepTimes(word: MaskTargetWord, positions: readonly SweepPosition[]) {
			const body = word.body;
			const bodyLayers = body ? layers.get(body) : undefined;
			return positions.map(({ x, y }) => {
				if (!body || !bodyLayers) return undefined;
				const layer = bodyLayers.find(({ top, height }) => y >= top && y <= top + height);
				if (!layer) return undefined;
				const position = x - maskWidth(body) / 2;
				for (let i = 1; i < layer.path.length; i++) {
					const from = layer.path[i - 1];
					const to = layer.path[i];
					if (from.position !== to.position &&
						position >= Math.min(from.position, to.position) &&
						position <= Math.max(from.position, to.position)) {
						return timeAtPosition(from, to, position);
					}
				}
				return undefined;
			});
		},
	};
}

export function applyMaskGeometry(target: MaskTarget, layers: readonly SweepLayer[]): void {
	const image = generateFadeGradient(target);
	const maskImage = layers.map(() => image).join(", ");
	const maskSize = layers.map(({ height }) => `${maskWidth(target)}px ${height}px`).join(", ");
	Object.assign(target.element.style, {
		maskImage,
		maskSize,
		maskRepeat: "no-repeat",
		webkitMaskImage: maskImage,
		webkitMaskSize: maskSize,
		webkitMaskRepeat: "no-repeat",
	});
}

export function clearMask(target: MaskTarget): void {
	target.element.style.removeProperty("mask");
	target.element.style.removeProperty("-webkit-mask");
}

/** Untimed annotation runs share the gap between adjacent authored timing anchors. */
export function timeRubySegments(
	parts: readonly { width: number; startTime?: number; endTime?: number }[],
	startTime: number,
	endTime: number,
): SweepSegment[] {
	let time = startTime;
	let index = 0;
	const result: SweepSegment[] = [];
	for (let next = 0; next <= parts.length; next++) {
		const anchor = parts[next];
		if (anchor && (anchor.startTime === undefined || anchor.endTime === undefined ||
			anchor.endTime <= anchor.startTime)) continue;
		const limit = Math.min(endTime, Math.max(time, anchor?.startTime ?? endTime));
		const untimed = parts.slice(index, next);
		const width = untimed.reduce((total, part) => total + part.width, 0);
		let offset = 0;
		for (const part of untimed) {
			const from = time + offset * (limit - time) / width;
			offset += part.width;
			result.push({ width: part.width, startTime: from, endTime: time + offset * (limit - time) / width });
		}
		if (anchor) {
			time = Math.min(endTime, Math.max(limit, anchor.endTime!));
			result.push({ width: anchor.width, startTime: limit, endTime: time });
			index = next + 1;
		}
	}
	return result;
}
