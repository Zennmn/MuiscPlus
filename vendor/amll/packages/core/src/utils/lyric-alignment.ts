const RTL_LETTER = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\p{Script=Adlam}\p{Script=Nko}]/u;

export function startsRtl(text: string, fallback = false): boolean {
	const firstLetter = text.match(/\p{L}/u)?.[0];
	return firstLetter === undefined ? fallback : RTL_LETTER.test(firstLetter);
}

interface LyricVoice {
	id?: string;
	type?: string;
	text: string;
}

/** Each entry is a lead or standalone vocal. Backing vocals inherit their lead's side. */
export function alignLyricVoices(voices: readonly LyricVoice[]): boolean[] {
	const ids = voices.map(({ id, type }) =>
		id && !/\s/u.test(id) && type !== "group" ? id : undefined,
	);
	const singers = new Map<string, string | undefined>();
	for (const [index, id] of ids.entries()) {
		if (id && !singers.has(id)) singers.set(id, voices[index].type);
	}
	if (singers.size < 2) return ids.map(() => false);
	if (singers.size === 2) {
		const [[first, firstType], [second, secondType]] = [...singers];
		const opposite = firstType === "other" && secondType !== "other" ? first : second;
		return ids.map((id) => id === opposite);
	}

	let previous = -1;
	let opposite = false;
	return ids.map((id, index) => {
		if (!id) return false;
		if (previous < 0) opposite = voices[index].type === "other";
		else if (id !== ids[previous] &&
			startsRtl(voices[index].text) === startsRtl(voices[previous].text)) {
			opposite = !opposite;
		}
		previous = index;
		return opposite;
	});
}
