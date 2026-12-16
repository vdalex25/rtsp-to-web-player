export type BoxInfo = {
	type: string;
	size: number;
	start: number;
	end: number;
};

export type ProbeResult =
	| {kind: 'init'; topBox: string; codecs?: string; videoCodec?: string; audioCodec?: string}
	| {kind: 'media'; topBox: string}
	| {kind: 'unknown'; topBox?: string};

const readUint32 = (dv: DataView, off: number) => dv.getUint32(off, false);
const readUint16 = (dv: DataView, off: number) => dv.getUint16(off, false);
const readUint8 = (dv: DataView, off: number) => dv.getUint8(off);
// Быстрое чтение 4-символьного типа без промежуточных строк посимвольно
const readType = (dv: DataView, off: number) =>
	String.fromCharCode(
		dv.getUint8(off),
		dv.getUint8(off + 1),
		dv.getUint8(off + 2),
		dv.getUint8(off + 3),
	);

function readBoxHeader(dv: DataView, offset: number): BoxInfo | null {
	const len = dv.byteLength;
	if (offset + 8 > len) return null;

	let size = readUint32(dv, offset);
	const type = readType(dv, offset + 4);
	let hdr = 8;

	if (size === 1) {
		// large size (64-bit)
		if (offset + 16 > len) return null;
		const high = readUint32(dv, offset + 8) >>> 0;
		const low = readUint32(dv, offset + 12) >>> 0;
		// Безопасное сложение 64-битного размера в Number (точность до 2^53-1)
		size = high * 4294967296 + low;
		hdr = 16;
	} else if (size === 0) {
		size = len - offset;
	}

	const start = offset;
	const end = offset + size;
	if (size < hdr || end > len) return null;

	return {type, size, start, end};
}

export function probeMp4(buffer: ArrayBuffer): ProbeResult {
	const dv = new DataView(buffer);
	const top = readBoxHeader(dv, 0);
	if (!top) return {kind: 'unknown'};

	const topType = top.type;

	if (topType === 'moof' || topType === 'mdat') {
		return {kind: 'media', topBox: topType};
	}

	if (topType === 'ftyp') {
		const moov = findChildAfter(dv, top.end, 'moov');
		if (!moov) return {kind: 'init', topBox: topType};

		const {videoCodec, audioCodec} = extractCodecsFromMoov(dv, moov.start, moov.end);
		const codecs = [videoCodec, audioCodec].filter(Boolean).join(',');
		return {kind: 'init', topBox: topType, codecs: codecs || undefined, videoCodec, audioCodec};
	}

	if (topType === 'moov') {
		const {videoCodec, audioCodec} = extractCodecsFromMoov(dv, top.start, top.end);
		const codecs = [videoCodec, audioCodec].filter(Boolean).join(',');
		return {kind: 'init', topBox: topType, codecs: codecs || undefined, videoCodec, audioCodec};
	}

	return {kind: 'unknown', topBox: topType};
}

function findChildAfter(dv: DataView, offset: number, type: string): BoxInfo | null {
	const len = dv.byteLength;
	let cursor = offset;
	while (cursor + 8 <= len) {
		const box = readBoxHeader(dv, cursor);
		if (!box) break;
		if (box.type === type) return box;
		cursor = box.end;
	}
	return null;
}

function iterateBoxes(dv: DataView, start: number, end: number, cb: (box: BoxInfo) => void) {
	let offset = start;
	while (offset + 8 <= end) {
		const box = readBoxHeader(dv, offset);
		if (!box || box.end > end || box.size <= 0) break;
		cb(box);
		offset = box.end;
	}
}

function iterateChildBoxes(dv: DataView, parent: BoxInfo, cb: (box: BoxInfo) => void) {
	iterateBoxes(dv, parent.start + 8, parent.end, cb);
}

function findChildBoxInSampleEntry(
	dv: DataView,
	entry: BoxInfo,
	type: string,
	isVideo: boolean,
): BoxInfo | null {
	// sample entry header sizes:
	// video (avc1/hvc1/hev1): 8 (box hdr) + 78 bytes = 86 total before children
	// audio (mp4a): 8 (box hdr) + 28 bytes = 36 total before children
	const sampleHeaderSize = isVideo ? 86 : 36;
	let offset = entry.start + sampleHeaderSize;
	const end = entry.end;
	while (offset + 8 <= end) {
		const box = readBoxHeader(dv, offset);
		if (!box || box.end > end) break;
		if (box.type === type) return box;
		offset = box.end;
	}
	return null;
}

function extractCodecsFromMoov(
	dv: DataView,
	start: number,
	end: number,
): {videoCodec?: string; audioCodec?: string} {
	let videoCodec: string | undefined;
	let audioCodec: string | undefined;

	// moov -> trak -> mdia(hdlr=minf(stbl(stsd(entries...))))
	iterateBoxes(dv, start + 8, end, trak => {
		if (trak.type !== 'trak') return;

		let mediaType: 'video' | 'audio' | undefined;

		iterateChildBoxes(dv, trak, mdiaOr => {
			if (mdiaOr.type !== 'mdia') return;

			iterateChildBoxes(dv, mdiaOr, mdiaChild => {
				if (mdiaChild.type === 'hdlr' && mediaType === undefined) {
					// handler_type: version(1) + flags(3) + pre_defined(4) + handler_type(4)
					const handlerType = readType(dv, mdiaChild.start + 8 + 8);
					if (handlerType === 'vide') mediaType = 'video';
					else if (handlerType === 'soun') mediaType = 'audio';
				}
				if (mdiaChild.type !== 'minf') return;

				iterateChildBoxes(dv, mdiaChild, minfChild => {
					if (minfChild.type !== 'stbl') return;

					iterateChildBoxes(dv, minfChild, stblChild => {
						if (stblChild.type !== 'stsd') return;

						// stsd: version(1) flags(3) entry_count(4) entries...
						const stsdStart = stblChild.start + 8;
						const entryCount = readUint32(dv, stsdStart + 4);
						let cursor = stsdStart + 8;

						for (let i = 0; i < entryCount; i++) {
							const entry = readBoxHeader(dv, cursor);
							if (!entry) break;

							const stype = entry.type; // avc1/hvc1/hev1/mp4a/...
							if (mediaType === 'video' && !videoCodec) {
								if (stype === 'avc1') {
									const avcC = findChildBoxInSampleEntry(dv, entry, 'avcC', true);
									if (avcC) {
										const base = avcC.start + 8;
										const profile_idc = readUint8(dv, base + 1);
										const profile_compat = readUint8(dv, base + 2);
										const level_idc = readUint8(dv, base + 3);
										videoCodec = `avc1.${toHex(profile_idc).toUpperCase()}${toHex(profile_compat).toUpperCase()}${toHex(level_idc).toUpperCase()}`;
									} else {
										videoCodec = 'avc1';
									}
								} else if (stype === 'hvc1' || stype === 'hev1') {
									const hvcC = findChildBoxInSampleEntry(dv, entry, 'hvcC', true);
									if (hvcC) {
										const base = hvcC.start + 8;
										// general_profile_space(2b) + tier_flag(1b) + general_profile_idc(5b)
										const psti = readUint8(dv, base + 1);
										const general_profile_idc = psti & 0x1f;
										const tierFlag = (psti & 0x20) >>> 5; // 0: L, 1: H
										const general_profile_compatibility_flags =
											(readUint32(dv, base + 4) >>> 0) * 0x100 + (readUint8(dv, base + 8) >>> 0);
										// constraint_indicator_flags: 48 бит по байтам 9..14 (смещение от base)
										const c0 = readUint8(dv, base + 9);
										const c1 = readUint8(dv, base + 10);
										const c2 = readUint8(dv, base + 11);
										const c3 = readUint8(dv, base + 12);
										const c4 = readUint8(dv, base + 13);
										const c5 = readUint8(dv, base + 14);
										const general_level_idc = readUint8(dv, base + 12); // как и было

										const brand = stype; // hev1/hvc1

										// Формируем совместимость (compat) как 32+8 битов флагов (итого 40 бит),
										// в hex без разделителей, как в распространённой практике:
										// profile-compat(5 bytes hex) + constraint(6 bytes hex, с усечением нулей справа)
										const compatHex =
											toHex((general_profile_compatibility_flags >>> 32) & 0xff) +
											toHex((general_profile_compatibility_flags >>> 24) & 0xff) +
											toHex((general_profile_compatibility_flags >>> 16) & 0xff) +
											toHex((general_profile_compatibility_flags >>> 8) & 0xff) +
											toHex(general_profile_compatibility_flags & 0xff);

										// constraint hex (48 бит)
										let constraintHex =
											toHex(c0) + toHex(c1) + toHex(c2) + toHex(c3) + toHex(c4) + toHex(c5);
										// Опционально убрать хвостовые "00" по спецификации
										constraintHex = constraintHex.replace(/(00)+$/i, '');

										const tierStr = tierFlag ? 'H' : 'L';
										// Пример: hev1.1.6.L120.B0C0? (compat/constraint в hex)
										// Принятая форма: brand.1.<profile>.L|H<level>.<compat>.<constraint>
										videoCodec = constraintHex
											? `${brand}.1.${general_profile_idc}.${tierStr}${general_level_idc}.${compatHex}.${constraintHex}`
											: `${brand}.1.${general_profile_idc}.${tierStr}${general_level_idc}.${compatHex}`;
									} else {
										videoCodec = stype;
									}
								} else if (stype === 'av01') {
									const av1C = findChildBoxInSampleEntry(dv, entry, 'av1C', true);
									if (av1C) {
										const base = av1C.start + 8;
										// av1C layout: marker+version(1 byte), seq_profile(3b)+seq_level_idx_0(5b), seq_tier_0(1b)+high_bitdepth(1b)+twelve_bit(1b)+...
										const b1 = readUint8(dv, base + 1);
										const b2 = readUint8(dv, base + 2);
										const profile = (b1 >> 5) & 0x7;
										const level = b1 & 0x1f;
										const tier = (b2 >> 7) & 0x1 ? 'H' : 'M';
										const highBitdepth = (b2 >> 6) & 0x1;
										const twelveBit = (b2 >> 5) & 0x1;
										const bitDepth = highBitdepth ? (twelveBit ? 12 : 10) : 8;
										const ll = level.toString().padStart(2, '0');
										const dd = bitDepth.toString().padStart(2, '0');
										videoCodec = `av01.${profile}.${ll}${tier}.${dd}`;
									} else {
										videoCodec = 'av01';
									}
								}
							}

							if (mediaType === 'audio' && !audioCodec) {
								if (stype === 'mp4a') {
									const esds = findChildBoxInSampleEntry(dv, entry, 'esds', false);
									if (esds) {
										// ElementaryStreamDescriptor: упрощённый разбор для AAC-LC
										const oti = readUint8(dv, esds.start + 8 + 4);
										// 0x40 — MPEG-4 Audio; чаще AAC-LC => 40.2
										audioCodec = oti === 0x40 ? 'mp4a.40.2' : 'mp4a.40.2';
									} else {
										audioCodec = 'mp4a.40.2';
									}
								}
							}

							cursor = entry.end;
							if (videoCodec && audioCodec) break;
						}
					});
				});
			});
		});
	});

	return {videoCodec, audioCodec};
}

function toHex(v: number) {
	return v.toString(16).padStart(2, '0');
}

export function listTopBoxes(buffer: ArrayBuffer): string[] {
	const dv = new DataView(buffer);
	const out: string[] = [];
	let offset = 0;
	while (offset + 8 <= dv.byteLength) {
		const box = readBoxHeader(dv, offset);
		if (!box) break;
		out.push(`${box.type}(${box.size})`);
		offset = box.end;
	}
	return out;
}

export function readTkhdDimensions(
	buffer: ArrayBuffer,
): {trackId: number; handler: string; width: number; height: number}[] {
	const dv = new DataView(buffer);
	const out: {trackId: number; handler: string; width: number; height: number}[] = [];

	let moov: BoxInfo | null = null;
	let offset = 0;
	while (offset + 8 <= dv.byteLength) {
		const box = readBoxHeader(dv, offset);
		if (!box) break;
		if (box.type === 'moov') {
			moov = box;
			break;
		}
		offset = box.end;
	}
	if (!moov) return out;

	iterateBoxes(dv, moov.start + 8, moov.end, trak => {
		if (trak.type !== 'trak') return;
		let tkhd: BoxInfo | null = null;
		let handler = '';
		iterateChildBoxes(dv, trak, child => {
			if (child.type === 'tkhd') tkhd = child;
			if (child.type !== 'mdia') return;
			iterateChildBoxes(dv, child, mdiaChild => {
				if (mdiaChild.type === 'hdlr') {
					handler = readType(dv, mdiaChild.start + 8 + 8);
				}
			});
		});
		if (!tkhd) return;
		const tkhdBox = tkhd as BoxInfo;
		const version = readUint8(dv, tkhdBox.start + 8);
		// track_ID location: version(1) + flags(3) + creation_time + modification_time
		// v0: 4 + 4 + 4 = offset 12; v1: 4 + 8 + 8 = offset 20 (from tkhd.start+8)
		const trackIdOffset = tkhdBox.start + 8 + 4 + (version === 1 ? 16 : 8);
		const trackId = readUint32(dv, trackIdOffset);
		// width/height are always last 8 bytes of tkhd (16.16 fixed-point)
		const widthFx = readUint32(dv, tkhdBox.end - 8);
		const heightFx = readUint32(dv, tkhdBox.end - 4);
		out.push({
			trackId,
			handler,
			width: widthFx >>> 16,
			height: heightFx >>> 16,
		});
	});
	return out;
}

/**
 * Some muxers emit fmp4 init with tkhd width/height = 0
 * while the correct dimensions live in the video sample entry (avc1/hvc1/...).
 * Chrome falls back to the sample entry; Firefox marks the track non-renderable
 * and fails with MEDIA_ERR_SRC_NOT_SUPPORTED ("Failed to open media").
 *
 * This function returns a NEW ArrayBuffer with tkhd width/height patched from
 * the video sample entry when they are zero. Returns the original buffer if no
 * patch is needed.
 */
export function patchInitSegmentTkhd(buffer: ArrayBuffer): ArrayBuffer {
	const dv = new DataView(buffer);

	// Locate moov
	let moov: BoxInfo | null = null;
	let offset = 0;
	while (offset + 8 <= dv.byteLength) {
		const box = readBoxHeader(dv, offset);
		if (!box) break;
		if (box.type === 'moov') {
			moov = box;
			break;
		}
		offset = box.end;
	}
	if (!moov) return buffer;

	type Fix = {widthOffset: number; heightOffset: number; width: number; height: number};
	const fixes: Fix[] = [];

	iterateBoxes(dv, moov.start + 8, moov.end, trak => {
		if (trak.type !== 'trak') return;

		let tkhd: BoxInfo | null = null;
		let sampleEntry: BoxInfo | null = null;
		let isVideo = false;

		iterateChildBoxes(dv, trak, child => {
			if (child.type === 'tkhd') tkhd = child;
			if (child.type !== 'mdia') return;
			iterateChildBoxes(dv, child, mdiaChild => {
				if (mdiaChild.type === 'hdlr') {
					const handlerType = readType(dv, mdiaChild.start + 8 + 8);
					if (handlerType === 'vide') isVideo = true;
				}
				if (mdiaChild.type !== 'minf') return;
				iterateChildBoxes(dv, mdiaChild, minfChild => {
					if (minfChild.type !== 'stbl') return;
					iterateChildBoxes(dv, minfChild, stblChild => {
						if (stblChild.type !== 'stsd') return;
						// stsd: version(1) flags(3) entry_count(4) entries...
						const firstEntryOffset = stblChild.start + 8 + 8;
						const entry = readBoxHeader(dv, firstEntryOffset);
						if (entry) sampleEntry = entry;
					});
				});
			});
		});

		if (!isVideo || !tkhd || !sampleEntry) return;

		const tkhdBox = tkhd as BoxInfo;
		const seBox = sampleEntry as BoxInfo;

		const widthOffset = tkhdBox.end - 8;
		const heightOffset = tkhdBox.end - 4;
		const currentWidth = readUint32(dv, widthOffset);
		const currentHeight = readUint32(dv, heightOffset);
		if (currentWidth !== 0 || currentHeight !== 0) return;

		// VisualSampleEntry layout:
		//   SampleEntry: 6 bytes reserved + 2 bytes data_reference_index = 8 bytes (after box header)
		//   pre_defined(2) + reserved(2) + pre_defined[3](12) = 16 bytes
		//   width(2), height(2) at offset 8 + 16 = 24 from sample entry data start
		const seWidth = readUint16(dv, seBox.start + 8 + 24);
		const seHeight = readUint16(dv, seBox.start + 8 + 26);
		if (seWidth === 0 || seHeight === 0) return;

		fixes.push({widthOffset, heightOffset, width: seWidth, height: seHeight});
	});

	if (fixes.length === 0) return buffer;

	// Clone buffer (do not mutate the original, may still be referenced)
	const out = new Uint8Array(buffer.byteLength);
	out.set(new Uint8Array(buffer));
	const outDv = new DataView(out.buffer);
	for (const fix of fixes) {
		// Store as 16.16 fixed-point
		outDv.setUint32(fix.widthOffset, fix.width << 16);
		outDv.setUint32(fix.heightOffset, fix.height << 16);
	}
	return out.buffer;
}

export function inspectFtyp(buffer: ArrayBuffer): {majorBrand: string; minorVersion: number; compatibleBrands: string[]} | null {
	const dv = new DataView(buffer);
	const top = readBoxHeader(dv, 0);
	if (!top || top.type !== 'ftyp') return null;
	const start = top.start + 8;
	if (start + 8 > top.end) return null;
	const majorBrand = readType(dv, start);
	const minorVersion = readUint32(dv, start + 4);
	const compatibleBrands: string[] = [];
	let off = start + 8;
	while (off + 4 <= top.end) {
		compatibleBrands.push(readType(dv, off));
		off += 4;
	}
	return {majorBrand, minorVersion, compatibleBrands};
}

export function hasBoxInMoov(buffer: ArrayBuffer, type: string): boolean {
	const dv = new DataView(buffer);
	let offset = 0;
	let moov: BoxInfo | null = null;
	while (offset + 8 <= dv.byteLength) {
		const box = readBoxHeader(dv, offset);
		if (!box) break;
		if (box.type === 'moov') {
			moov = box;
			break;
		}
		offset = box.end;
	}
	if (!moov) return false;
	let found = false;
	iterateBoxes(dv, moov.start + 8, moov.end, box => {
		if (box.type === type) found = true;
	});
	return found;
}

export function toHexDump(buffer: ArrayBuffer, maxBytes = 256): string {
	const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, maxBytes));
	const hex: string[] = [];
	for (let i = 0; i < b.length; i++) hex.push(b[i].toString(16).padStart(2, '0'));
	return hex.join(' ');
}

export function listTracks(
	buffer: ArrayBuffer,
): {handler: string; sampleEntry: string}[] {
	const dv = new DataView(buffer);
	const tracks: {handler: string; sampleEntry: string}[] = [];

	// Find moov (top-level or after ftyp)
	let moov: BoxInfo | null = null;
	let offset = 0;
	while (offset + 8 <= dv.byteLength) {
		const box = readBoxHeader(dv, offset);
		if (!box) break;
		if (box.type === 'moov') {
			moov = box;
			break;
		}
		offset = box.end;
	}
	if (!moov) return tracks;

	iterateBoxes(dv, moov.start + 8, moov.end, trak => {
		if (trak.type !== 'trak') return;
		let handler = '';
		let sampleEntry = '';
		iterateChildBoxes(dv, trak, mdia => {
			if (mdia.type !== 'mdia') return;
			iterateChildBoxes(dv, mdia, mdiaChild => {
				if (mdiaChild.type === 'hdlr') {
					handler = readType(dv, mdiaChild.start + 8 + 8);
				}
				if (mdiaChild.type !== 'minf') return;
				iterateChildBoxes(dv, mdiaChild, minfChild => {
					if (minfChild.type !== 'stbl') return;
					iterateChildBoxes(dv, minfChild, stblChild => {
						if (stblChild.type !== 'stsd') return;
						const stsdStart = stblChild.start + 8;
						const entryCount = readUint32(dv, stsdStart + 4);
						let cursor = stsdStart + 8;
						for (let i = 0; i < entryCount; i++) {
							const entry = readBoxHeader(dv, cursor);
							if (!entry) break;
							if (!sampleEntry) sampleEntry = entry.type;
							cursor = entry.end;
						}
					});
				});
			});
		});
		if (handler || sampleEntry) tracks.push({handler, sampleEntry});
	});

	return tracks;
}
