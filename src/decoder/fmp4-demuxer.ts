export type SoftwareCodec = 'hevc' | 'av1';

export interface VideoTrack {
	id: number;
	timescale: number;
	codec: SoftwareCodec;
	/** Payload of hvcC / av1C. */
	config: Uint8Array;
	/** From the colr box; null when the stream does not declare it. */
	fullRange: boolean | null;
	defaultDuration: number;
	defaultSize: number;
	defaultFlags: number;
}

export interface Sample {
	data: Uint8Array;
	/** Presentation time, ms. */
	pts: number;
	isKey: boolean;
}

interface Box {
	type: string;
	start: number;
	/** Start of the payload. */
	body: number;
	end: number;
}

const SAMPLE_IS_NON_SYNC = 0x10000;
/** Box header and fixed fields of VisualSampleEntry. */
const VISUAL_SAMPLE_ENTRY_SIZE = 86;

function readBoxes(dv: DataView, start: number, end: number): Box[] {
	const boxes: Box[] = [];
	let offset = start;
	while (offset + 8 <= end) {
		let size = dv.getUint32(offset);
		let header = 8;
		if (size === 1) {
			if (offset + 16 > end) break;
			size = dv.getUint32(offset + 8) * 4294967296 + dv.getUint32(offset + 12);
			header = 16;
		} else if (size === 0) {
			size = end - offset;
		}
		if (size < header || offset + size > end) break;
		const type = String.fromCharCode(
			dv.getUint8(offset + 4),
			dv.getUint8(offset + 5),
			dv.getUint8(offset + 6),
			dv.getUint8(offset + 7),
		);
		boxes.push({type, start: offset, body: offset + header, end: offset + size});
		offset += size;
	}
	return boxes;
}

function find(dv: DataView, parent: Box, ...path: string[]): Box | undefined {
	let box: Box | undefined = parent;
	for (const type of path) {
		if (!box) return undefined;
		box = readBoxes(dv, box.body, box.end).find(child => child.type === type);
	}
	return box;
}

/** Extracts H.265 / AV1 samples of the first such track from fMP4 messages. */
export class Fmp4Demuxer {
	track: VideoTrack | null = null;
	/** moof waiting for its mdat when they come in separate messages. */
	private pendingMoof: Uint8Array | null = null;

	/** Forgets a partial fragment, e.g. after a seek. */
	reset(): void {
		this.pendingMoof = null;
	}

	/** Returns samples; `isInit` is true when the message (re)configured the track. */
	push(message: Uint8Array): {isInit: boolean; samples: Sample[]} {
		let bytes = message;
		if (this.pendingMoof) {
			bytes = new Uint8Array(this.pendingMoof.length + message.length);
			bytes.set(this.pendingMoof);
			bytes.set(message, this.pendingMoof.length);
			this.pendingMoof = null;
		}
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const boxes = readBoxes(dv, 0, bytes.length);
		const samples: Sample[] = [];
		let isInit = false;

		boxes.forEach((box, i) => {
			if (box.type === 'moov') {
				this.track = this.parseTrack(bytes, dv, box);
				isInit = true;
			} else if (box.type === 'moof' && this.track) {
				if (boxes.slice(i + 1).some(next => next.type === 'mdat')) {
					this.parseFragment(bytes, dv, box, this.track, samples);
				} else {
					this.pendingMoof = bytes.slice(box.start);
				}
			}
		});
		return {isInit, samples};
	}

	private parseTrack(bytes: Uint8Array, dv: DataView, moov: Box): VideoTrack | null {
		for (const trak of readBoxes(dv, moov.body, moov.end)) {
			if (trak.type !== 'trak') continue;
			const tkhd = find(dv, trak, 'tkhd');
			const mdhd = find(dv, trak, 'mdia', 'mdhd');
			const stsd = find(dv, trak, 'mdia', 'minf', 'stbl', 'stsd');
			if (!tkhd || !mdhd || !stsd) continue;

			const entry = readBoxes(dv, stsd.body + 8, stsd.end)[0];
			if (!entry) continue;
			const codec: SoftwareCodec | null =
				entry.type === 'hvc1' || entry.type === 'hev1'
					? 'hevc'
					: entry.type === 'av01'
						? 'av1'
						: null;
			if (!codec) continue;
			const children = readBoxes(dv, entry.start + VISUAL_SAMPLE_ENTRY_SIZE, entry.end);
			const config = children.find(box => box.type === (codec === 'hevc' ? 'hvcC' : 'av1C'));
			if (!config) continue;

			const id = dv.getUint32(tkhd.body + (dv.getUint8(tkhd.body) === 1 ? 20 : 12));
			const track: VideoTrack = {
				id,
				codec,
				timescale: dv.getUint32(mdhd.body + (dv.getUint8(mdhd.body) === 1 ? 20 : 12)) || 1,
				config: bytes.slice(config.body, config.end),
				fullRange: null,
				defaultDuration: 0,
				defaultSize: 0,
				defaultFlags: 0,
			};
			const colr = children.find(box => box.type === 'colr');
			// colr: type(4) primaries(2) transfer(2) matrix(2) full_range(1 bit)
			if (colr && colr.end - colr.body >= 11 && dv.getUint32(colr.body) === 0x6e636c78 /* nclx */) {
				track.fullRange = (dv.getUint8(colr.body + 10) & 0x80) !== 0;
			}
			const mvex = find(dv, moov, 'mvex');
			for (const trex of mvex ? readBoxes(dv, mvex.body, mvex.end) : []) {
				if (trex.type !== 'trex' || dv.getUint32(trex.body + 4) !== id) continue;
				track.defaultDuration = dv.getUint32(trex.body + 12);
				track.defaultSize = dv.getUint32(trex.body + 16);
				track.defaultFlags = dv.getUint32(trex.body + 20);
			}
			return track;
		}
		return null;
	}

	private parseFragment(
		bytes: Uint8Array,
		dv: DataView,
		moof: Box,
		track: VideoTrack,
		out: Sample[],
	): void {
		for (const traf of readBoxes(dv, moof.body, moof.end)) {
			if (traf.type !== 'traf') continue;
			const boxes = readBoxes(dv, traf.body, traf.end);
			const tfhd = boxes.find(box => box.type === 'tfhd');
			if (!tfhd || dv.getUint32(tfhd.body + 4) !== track.id) continue;

			const tfhdFlags = dv.getUint32(tfhd.body) & 0xffffff;
			let p = tfhd.body + 8;
			// base_data_offset is a file position, which a live stream does not have:
			// sample data is addressed from the start of moof.
			if (tfhdFlags & 0x01) p += 8;
			if (tfhdFlags & 0x02) p += 4;
			let {defaultDuration, defaultSize, defaultFlags} = track;
			if (tfhdFlags & 0x08) (defaultDuration = dv.getUint32(p)), (p += 4);
			if (tfhdFlags & 0x10) (defaultSize = dv.getUint32(p)), (p += 4);
			if (tfhdFlags & 0x20) defaultFlags = dv.getUint32(p);

			let dts = 0;
			const tfdt = boxes.find(box => box.type === 'tfdt');
			if (tfdt) {
				dts = dv.getUint32(tfdt.body + 4);
				if (dv.getUint8(tfdt.body) === 1) dts = dts * 4294967296 + dv.getUint32(tfdt.body + 8);
			}

			const mdat = readBoxes(dv, moof.end, bytes.length).find(box => box.type === 'mdat');
			let data = mdat ? mdat.body : moof.end;
			for (const trun of boxes) {
				if (trun.type !== 'trun') continue;
				const version = dv.getUint8(trun.body);
				const flags = dv.getUint32(trun.body) & 0xffffff;
				const count = dv.getUint32(trun.body + 4);
				let q = trun.body + 8;
				if (flags & 0x01) (data = moof.start + dv.getInt32(q)), (q += 4);
				let firstFlags: number | null = null;
				if (flags & 0x04) (firstFlags = dv.getUint32(q)), (q += 4);

				for (let i = 0; i < count; i++) {
					let duration = defaultDuration;
					let size = defaultSize;
					let sampleFlags = i === 0 && firstFlags !== null ? firstFlags : defaultFlags;
					let offset = 0;
					if (flags & 0x100) (duration = dv.getUint32(q)), (q += 4);
					if (flags & 0x200) (size = dv.getUint32(q)), (q += 4);
					if (flags & 0x400) (sampleFlags = dv.getUint32(q)), (q += 4);
					if (flags & 0x800) {
						offset = version === 0 ? dv.getUint32(q) : dv.getInt32(q);
						q += 4;
					}
					if (data < 0 || data + size > bytes.length) return;
					out.push({
						data: bytes.subarray(data, data + size),
						pts: ((dts + offset) * 1000) / track.timescale,
						isKey: (sampleFlags & SAMPLE_IS_NON_SYNC) === 0,
					});
					data += size;
					dts += duration;
				}
			}
		}
	}
}
