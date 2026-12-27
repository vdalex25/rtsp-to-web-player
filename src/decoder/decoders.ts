import {HEVCDecoder} from '@hevcjs/core/decoder';
import createHevcModule from 'hevc-decode-glue';
import hevcWasm from 'hevc-decode-wasm';
import createAv1Module from 'av1-decode-glue';
import av1Wasm from 'av1-decode-wasm';

import type {Sample, VideoTrack} from './fmp4-demuxer';
import type {DecodedFrame} from './messages';

export type Picture = Omit<DecodedFrame, 'backlog' | 'decodeTime' | 'fullRange' | 'epoch'>;

export interface SoftwareDecoder {
	decode(sample: Sample): Picture[];
	/** End of stream: the pictures still held for reordering. */
	flush(): Picture[];
	destroy(): void;
}

/** Parameter sets from hvcC in Annex B form, and the NAL length size of samples. */
function parseHvcC(config: Uint8Array): {lengthSize: number; parameterSets: Uint8Array} {
	const lengthSize = (config[21] & 3) + 1;
	const out: number[] = [];
	let p = 23;
	for (let i = 0; i < config[22]; i++) {
		const count = (config[p + 1] << 8) | config[p + 2];
		p += 3;
		for (let k = 0; k < count; k++) {
			const size = (config[p] << 8) | config[p + 1];
			out.push(0, 0, 0, 1, ...config.subarray(p + 2, p + 2 + size));
			p += 2 + size;
		}
	}
	return {lengthSize, parameterSets: new Uint8Array(out)};
}

function toAnnexB(data: Uint8Array, lengthSize: number): Uint8Array {
	const nals: Uint8Array[] = [];
	let total = 0;
	for (let p = 0; p + lengthSize <= data.length; ) {
		let size = 0;
		for (let i = 0; i < lengthSize; i++) size = size * 256 + data[p++];
		if (size === 0) continue;
		if (p + size > data.length) break;
		nals.push(data.subarray(p, p + size));
		total += 4 + size;
		p += size;
	}
	const out = new Uint8Array(total);
	let o = 0;
	for (const nal of nals) {
		out[o + 3] = 1;
		out.set(nal, o + 4);
		o += 4 + nal.length;
	}
	return out;
}

async function createHevcDecoder(track: VideoTrack, baseUrl: string): Promise<SoftwareDecoder> {
	(globalThis as {HEVCDecoderModule?: unknown}).HEVCDecoderModule = createHevcModule;
	const decoder = await HEVCDecoder.create({wasmBinaryUrl: new URL(hevcWasm, baseUrl).href});
	const {lengthSize, parameterSets} = parseHvcC(track.config);
	if (parameterSets.length) decoder.feed(parameterSets);

	// Pictures come out in display order without timestamps, so each takes the
	// smallest pending one.
	const pending: number[] = [];
	const toPictures = (frames: ReturnType<typeof decoder.drain>, fallbackPts: number): Picture[] => {
		// Pictures that are never shown must not shift the timestamps.
		pending.splice(0, decoder.takeSuppressedPictures().length);
		return frames.map(frame => ({
			pts: pending.shift() ?? fallbackPts,
			width: frame.width,
			height: frame.height,
			chromaWidth: frame.chromaWidth,
			chromaHeight: frame.chromaHeight,
			bitDepth: frame.bitDepth,
			y: frame.y,
			u: frame.cb,
			v: frame.cr,
		}));
	};
	return {
		decode({data, pts}) {
			pending.push(pts);
			pending.sort((a, b) => a - b);
			let frames;
			try {
				decoder.feed(toAnnexB(data, lengthSize));
				frames = decoder.drain();
			} catch (e) {
				// A sample that failed shows no picture: its timestamp must not go to the next one.
				pending.splice(pending.indexOf(pts), 1);
				throw e;
			}
			return toPictures(frames, pts);
		},
		flush() {
			const last = pending[pending.length - 1] ?? 0;
			return toPictures(decoder.flush(), last);
		},
		destroy: () => decoder.destroy(),
	};
}

/** Copies a plane without row padding. */
function packPlane({bytes, stride}: {bytes: Uint8Array; stride: number}, width: number, height: number) {
	if (stride === width) return bytes.slice(0, width * height);
	const out = new Uint8Array(width * height);
	for (let y = 0; y < height; y++) {
		out.set(bytes.subarray(y * stride, y * stride + width), y * width);
	}
	return out;
}

async function createAv1Decoder(track: VideoTrack, baseUrl: string): Promise<SoftwareDecoder> {
	let message = '';
	const module = await createAv1Module({
		locateFile: () => new URL(av1Wasm, baseUrl).href,
		// dav1d errors are only printed, to either stream.
		print: text => (message = text),
		printErr: text => (message = text),
		// Crop overrides from a container; none here, but the glue reads the object.
		videoFormat: {cropWidth: -1, cropHeight: -1},
	});
	module.init(() => {});
	const takeFrame = () => {
		const frame = module.frameBuffer;
		module.frameBuffer = null;
		return frame;
	};
	// Sequence header from av1C, needed when samples do not repeat it.
	let header: Uint8Array | null = track.config.subarray(4);
	return {
		decode({data, pts}) {
			let unit = data;
			if (header?.length) {
				unit = new Uint8Array(header.length + data.length);
				unit.set(header);
				unit.set(data, header.length);
			}
			header = null;
			message = '';
			let ok = true;
			// Runs synchronously; the result is 0 when dav1d rejects the data.
			module.processFrame(unit, result => (ok = Boolean(result)));
			const frame = takeFrame();
			if (!ok) throw new Error(message || 'AV1 decoding failed');
			if (!frame) return [];
			const {cropWidth: width, cropHeight: height} = frame.format;
			const chromaWidth = (width + 1) >> 1;
			const chromaHeight = (height + 1) >> 1;
			const picture: Picture = {
				pts,
				width,
				height,
				chromaWidth,
				chromaHeight,
				bitDepth: 8,
				y: packPlane(frame.y, width, height),
				u: packPlane(frame.u, chromaWidth, chromaHeight),
				v: packPlane(frame.v, chromaWidth, chromaHeight),
			};
			module.recycleFrame(frame);
			return [picture];
		},
		// dav1d here outputs every picture as soon as it is decoded.
		flush: () => [],
		// The worker drops the module, its memory goes with it.
		destroy() {},
	};
}

export function createSoftwareDecoder(track: VideoTrack, baseUrl: string): Promise<SoftwareDecoder> {
	return track.codec === 'hevc' ? createHevcDecoder(track, baseUrl) : createAv1Decoder(track, baseUrl);
}
