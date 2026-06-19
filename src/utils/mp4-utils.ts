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
