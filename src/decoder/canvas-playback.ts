import type {PlayerContext} from '../players/types';
import type {DecodedFrame, DecoderRequest, DecoderResponse} from './messages';
import {YuvRenderer} from './yuv-renderer';

/** Directory this script was loaded from; the decoder files are next to it. */
declare const __webpack_public_path__: string;

const WORKER_FILE = 'RTSPtoWEBPlayer.decoder.js';
/** Delay of the first frame, ms: covers uneven decoding time. */
const START_DELAY = 100;
/** Frames later than this mean the data arrives late: shift the clock. */
const MAX_LATE = 100;
/** Live: lag after which a decoder that cannot keep up skips to a keyframe. */
const MAX_LAG = 1000;

export interface CanvasPlayback {
	push(bytes: ArrayBuffer): void;
	setPaused(paused: boolean): void;
	/** Canvas with the current picture, ready for reading pixels. */
	capture(): HTMLCanvasElement;
	destroy(): void;
}

/** H.265 and 8-bit AV1 have a software decoder. */
export function canDecodeInSoftware(codecs: string | null | undefined): boolean {
	return typeof WebAssembly === 'object' && /\b(hvc1|hev1|av01\.0\.\w+\.08)\b/.test(codecs ?? '');
}

/** Workers must be same-origin, while the player may be loaded from a CDN. */
async function createWorker(url: string): Promise<Worker> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	const blobUrl = URL.createObjectURL(new Blob([await response.text()], {type: 'text/javascript'}));
	try {
		return new Worker(blobUrl);
	} finally {
		URL.revokeObjectURL(blobUrl);
	}
}

/** Decodes fMP4 in a worker and shows it on a canvas placed over the video. */
export function createCanvasPlayback(
	ctx: PlayerContext,
	{
		isLive,
		onError,
		onQueueFull,
	}: {
		isLive: boolean;
		onError: (message: string) => void;
		/** Recordings: the decoder queue is full (true) or has room again (false). */
		onQueueFull?: (full: boolean) => void;
	},
): CanvasPlayback {
	const {video, options, debugLogger} = ctx;
	const canvas = document.createElement('canvas');
	canvas.className = 'RTSPtoWEBPlayer-canvas';
	const renderer = new YuvRenderer(canvas);
	video.after(canvas);

	let worker: Worker | null = null;
	let destroyed = false;
	// The player may have been paused before the stream turned out to need a canvas.
	let userPaused = ctx.isPaused?.() ?? false;
	let outbox: ArrayBuffer[] = [];
	let frames: DecodedFrame[] = [];
	/** performance.now() at which pts 0 is shown; null until playback starts. */
	let origin: number | null = null;
	let skipRequested = false;
	let newestPts = 0;
	let size = '';
	let raf = 0;

	const send = (message: DecoderRequest, transfer: Transferable[] = []) =>
		worker?.postMessage(message, transfer);

	function fail(message: string): void {
		if (destroyed) return;
		debugLogger('[decoder] failed', message);
		destroy();
		onError(message);
	}

	function show(frame: DecodedFrame): void {
		renderer.draw(frame);
		const newSize = `${frame.width}x${frame.height}`;
		if (newSize !== size) {
			size = newSize;
			debugLogger('[decoder] playing', size, `${frame.decodeTime.toFixed(1)} ms per frame`);
			options.onResolutionChange?.(frame.width, frame.height);
		}
		options.latency?.(1, newestPts / 1000, frame.pts / 1000);
	}

	function tick(now: number): void {
		raf = requestAnimationFrame(tick);
		if (frames.length === 0) return;
		const first = frames[0].pts;
		// Start, a gap in timestamps, or a jump back.
		if (origin === null || first - (now - origin) > MAX_LAG) origin = now + START_DELAY - first;

		const position = now - origin;
		let due = 0;
		while (due < frames.length && frames[due].pts <= position) due += 1;
		if (due === 0) return;
		const frame = frames[due - 1];
		frames = frames.slice(due);
		send({type: 'release', count: due});
		show(frame);

		const late = position - frame.pts;
		if (frames.length || late < MAX_LATE) return;
		if (frame.backlog === 0 || !isLive) {
			// Data comes late, or a recording is heavier than real time: wait for it.
			origin += late;
		} else if (late > MAX_LAG && !skipRequested) {
			skipRequested = true;
			origin = null;
			send({type: 'skip'});
		}
	}

	function onFrame(frame: DecodedFrame): void {
		skipRequested = false;
		newestPts = frame.pts;
		// Timestamps restarted, e.g. after a seek: the old frames are obsolete.
		const last = frames[frames.length - 1];
		if (last && frame.pts < last.pts) {
			send({type: 'release', count: frames.length});
			frames = [];
			origin = null;
		}
		frames.push(frame);
	}

	function updatePause(): void {
		const paused = userPaused || document.hidden;
		send({type: 'pause', paused});
		cancelAnimationFrame(raf);
		origin = null;
		if (paused) {
			if (isLive && frames.length) {
				send({type: 'release', count: frames.length});
				frames = [];
			}
		} else {
			raf = requestAnimationFrame(tick);
		}
	}

	function destroy(): void {
		if (destroyed) return;
		destroyed = true;
		cancelAnimationFrame(raf);
		document.removeEventListener('visibilitychange', updatePause);
		worker?.terminate();
		worker = null;
		frames = [];
		outbox = [];
		renderer.destroy();
		canvas.remove();
	}

	async function start(): Promise<void> {
		// A directory given without the trailing slash would lose its last segment.
		const directory = options.decoderPath ? options.decoderPath.replace(/\/*$/, '/') : __webpack_public_path__;
		const baseUrl = new URL(directory, location.href).href;
		const created = await createWorker(new URL(WORKER_FILE, baseUrl).href);
		if (destroyed) return created.terminate();
		worker = created;
		worker.onmessage = ({data}: MessageEvent<DecoderResponse>) => {
			if (data.type === 'frame') onFrame(data.frame);
			else if (data.type === 'log') debugLogger('[decoder]', data.message);
			else if (data.type === 'queue') onQueueFull?.(data.full);
			else fail(data.message);
		};
		worker.onerror = event => fail(event.message || 'worker error');
		send({type: 'init', baseUrl, isLive});
		updatePause();
		for (const bytes of outbox) send({type: 'data', bytes}, [bytes]);
		outbox = [];
	}

	document.addEventListener('visibilitychange', updatePause);
	start().catch((e: Error) => fail(`cannot load the decoder: ${e.message}`));

	return {
		push(bytes) {
			if (destroyed) return;
			if (worker) send({type: 'data', bytes}, [bytes]);
			else outbox.push(bytes);
		},
		setPaused(paused) {
			userPaused = paused;
			updatePause();
		},
		capture() {
			renderer.redraw();
			return canvas;
		},
		destroy,
	};
}
