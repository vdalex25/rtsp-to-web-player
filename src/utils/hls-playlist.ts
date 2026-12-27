/** Minimal HLS playlist parsing for recordings played on a canvas. */

export interface ByteRange {
	offset: number;
	length: number;
}

export interface HlsResource {
	uri: string;
	range: ByteRange | null;
}

export interface HlsVariant {
	uri: string;
	bandwidth: number;
	/** CODECS attribute, or null when the playlist does not declare it. */
	codecs: string | null;
	height: number;
}

export interface HlsSegment extends HlsResource {
	/** Position in the recording, seconds. */
	start: number;
	duration: number;
	/** Initialization section (EXT-X-MAP) of this segment, null for MPEG-TS. */
	init: HlsResource | null;
}

export interface HlsMediaPlaylist {
	segments: HlsSegment[];
	duration: number;
	/** EXT-X-ENDLIST or a VOD playlist type: no segments will be added. */
	complete: boolean;
	encrypted: boolean;
}

/** Attribute list: KEY=value,KEY="quoted, value". */
export function parseAttributes(text: string): Record<string, string> {
	const attributes: Record<string, string> = {};
	const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		attributes[match[1]] = match[2].replace(/^"|"$/g, '');
	}
	return attributes;
}

const resolve = (uri: string, base: string) => new URL(uri, base).href;

/** "length[@offset]"; without an offset the range follows the previous one. */
function parseByteRange(text: string, previousEnd: number): ByteRange {
	const [length, offset] = text.split('@').map(Number);
	return {length, offset: Number.isFinite(offset) ? offset : previousEnd};
}

function lines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
}

/** Variants of a master playlist, or null if this is a media playlist. */
export function parseMasterPlaylist(text: string, base: string): HlsVariant[] | null {
	if (!text.includes('#EXT-X-STREAM-INF')) return null;
	const variants: HlsVariant[] = [];
	let pending: Record<string, string> | null = null;
	for (const line of lines(text)) {
		if (line.startsWith('#EXT-X-STREAM-INF:')) {
			pending = parseAttributes(line.slice(18));
		} else if (pending && !line.startsWith('#')) {
			const [, height = '0'] = (pending.RESOLUTION ?? '').split('x');
			variants.push({
				uri: resolve(line, base),
				bandwidth: Number(pending.BANDWIDTH) || 0,
				codecs: pending.CODECS || null,
				height: Number(height) || 0,
			});
			pending = null;
		}
	}
	return variants;
}

export function parseMediaPlaylist(text: string, base: string): HlsMediaPlaylist {
	const segments: HlsSegment[] = [];
	let init: HlsResource | null = null;
	let duration = 0;
	let segmentDuration = 0;
	let range: ByteRange | null = null;
	let rangeEnd = 0;
	let complete = false;
	let encrypted = false;

	for (const line of lines(text)) {
		if (line.startsWith('#EXTINF:')) {
			segmentDuration = parseFloat(line.slice(8)) || 0;
		} else if (line.startsWith('#EXT-X-BYTERANGE:')) {
			range = parseByteRange(line.slice(17), rangeEnd);
		} else if (line.startsWith('#EXT-X-MAP:')) {
			const attributes = parseAttributes(line.slice(11));
			init = {
				uri: resolve(attributes.URI, base),
				range: attributes.BYTERANGE ? parseByteRange(attributes.BYTERANGE, 0) : null,
			};
		} else if (line.startsWith('#EXT-X-KEY:')) {
			encrypted = parseAttributes(line.slice(11)).METHOD !== 'NONE';
		} else if (line === '#EXT-X-ENDLIST' || line === '#EXT-X-PLAYLIST-TYPE:VOD') {
			complete = true;
		} else if (!line.startsWith('#')) {
			segments.push({uri: resolve(line, base), range, start: duration, duration: segmentDuration, init});
			if (range) rangeEnd = range.offset + range.length;
			duration += segmentDuration;
			segmentDuration = 0;
			range = null;
		}
	}
	return {segments, duration, complete, encrypted};
}

/** The video codec from a CODECS attribute such as "hvc1.1.6.L120.90,mp4a.40.2". */
export function videoCodecOf(codecs: string | null): string | null {
	return (
		codecs
			?.split(',')
			.map(codec => codec.trim())
			.find(codec => /^(hvc1|hev1|av01|avc1|avc3|vp09|vp8|vp9|dvh1|dvhe)\b/.test(codec)) ?? null
	);
}
