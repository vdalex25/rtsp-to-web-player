/** Decoded picture. 8-bit planes are Uint8Array or Uint16Array, others Uint16Array. */
export interface DecodedFrame {
	pts: number;
	width: number;
	height: number;
	chromaWidth: number;
	chromaHeight: number;
	bitDepth: number;
	fullRange: boolean | null;
	y: Uint8Array | Uint16Array;
	u: Uint8Array | Uint16Array;
	v: Uint8Array | Uint16Array;
	/** Encoded samples still waiting in the worker. */
	backlog: number;
	/** Time spent on decoding, ms. */
	decodeTime: number;
}

export type DecoderRequest =
	| {type: 'init'; baseUrl: string; isLive: boolean}
	| {type: 'data'; bytes: ArrayBuffer}
	/** A frame was shown or dropped, so one more may be decoded. */
	| {type: 'release'; count: number}
	/** Jump to the newest keyframe. */
	| {type: 'skip'}
	| {type: 'pause'; paused: boolean};

export type DecoderResponse =
	| {type: 'frame'; frame: DecodedFrame}
	| {type: 'log'; message: string}
	/** Recordings: too much data waits for decoding, or there is room again. */
	| {type: 'queue'; full: boolean}
	| {type: 'error'; message: string};
