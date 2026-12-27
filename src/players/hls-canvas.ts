import type {PlayerContext, PlayerController, VodControls} from './types';
import {canDecodeInSoftware, createCanvasPlayback, type CanvasPlayback} from '../decoder/canvas-playback';
import {Fmp4Demuxer} from '../decoder/fmp4-demuxer';
import {createCanvasControls, type CanvasControls} from './canvas-controls';
import {probeMp4} from '../utils/mp4-utils';
import {
	parseMasterPlaylist,
	parseMediaPlaylist,
	videoCodecOf,
	type HlsMediaPlaylist,
	type HlsResource,
	type HlsVariant,
} from '../utils/hls-playlist';

/** Seconds of the recording downloaded ahead of the playhead. */
const FORWARD_BUFFER = 30;
const RETRIES = 3;
const RETRY_DELAY = 1000;
/** Highest variant chosen by default: software decoding of more is too slow on most devices. */
const MAX_HEIGHT = 1080;

function canPlayNatively(video: HTMLVideoElement, codec: string): boolean {
	const mime = `video/mp4; codecs="${codec}"`;
	const w = window as unknown as {ManagedMediaSource?: {isTypeSupported?: (t: string) => boolean}};
	return (
		(typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime)) ||
		Boolean(w.ManagedMediaSource?.isTypeSupported?.(mime)) ||
		// Safari plays HLS itself.
		(video.canPlayType('application/vnd.apple.mpegurl') !== '' && video.canPlayType(mime) === 'probably')
	);
}

async function fetchBytes(resource: HlsResource, signal?: AbortSignal): Promise<ArrayBuffer> {
	const headers: Record<string, string> = {};
	if (resource.range) {
		const {offset, length} = resource.range;
		headers.Range = `bytes=${offset}-${offset + length - 1}`;
	}
	const response = await fetch(resource.uri, {headers, signal});
	if (!response.ok) throw new Error(`${resource.uri}: ${response.status}`);
	return response.arrayBuffer();
}

async function fetchText(url: string, signal?: AbortSignal): Promise<{text: string; url: string}> {
	const response = await fetch(url, {signal});
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	return {text: await response.text(), url: response.url || url};
}

/** Prefers the largest picture up to MAX_HEIGHT, then the smallest above it. */
function chooseVariant(variants: HlsVariant[]): HlsVariant {
	const fitting = variants.filter(v => !v.height || v.height <= MAX_HEIGHT);
	const pool = fitting.length ? fitting : variants;
	return pool.reduce((best, v) => {
		if (!fitting.length) return v.height < best.height ? v : best;
		return v.height > best.height || (v.height === best.height && v.bandwidth > best.bandwidth) ? v : best;
	});
}

/**
 * Finds a recording to decode in software: fMP4 H.265 (or AV1) that the
 * browser cannot play, or any such one with softwareDecoder: 'force'.
 * Returns null when hls.js or the browser should play the source.
 */
async function probe(ctx: PlayerContext, source: string, signal: AbortSignal): Promise<HlsMediaPlaylist | null> {
	const {options, video, debugLogger} = ctx;
	const force = options.softwareDecoder === 'force';
	const needsCanvas = (codec: string | null) =>
		!!codec && canDecodeInSoftware(codec) && (force || !canPlayNatively(video, codec));

	let {text, url} = await fetchText(source, signal);
	const variants = parseMasterPlaylist(text, url);
	if (variants) {
		if (!variants.length) return null;
		const declared = variants.filter(v => videoCodecOf(v.codecs));
		let candidates = variants;
		if (declared.length) {
			const playable = declared.some(v => !needsCanvas(videoCodecOf(v.codecs)));
			if (playable && !force) return null;
			candidates = declared.filter(v => needsCanvas(videoCodecOf(v.codecs)));
			if (!candidates.length) return null;
		}
		const variant = chooseVariant(candidates);
		debugLogger('[hls-canvas] variant', variant);
		({text, url} = await fetchText(variant.uri, signal));
	}

	const playlist = parseMediaPlaylist(text, url);
	const init = playlist.segments[0]?.init;
	if (!playlist.complete || playlist.encrypted || !init) {
		debugLogger('[hls-canvas] not a plain fMP4 recording', {
			complete: playlist.complete,
			encrypted: playlist.encrypted,
			fmp4: !!init,
		});
		return null;
	}
	const initProbe = probeMp4(await fetchBytes(init, signal));
	const codec = videoCodecOf(initProbe.kind === 'init' ? (initProbe.codecs ?? null) : null);
	return needsCanvas(codec) ? playlist : null;
}

/** Earliest and latest presentation time (ms) of a segment. */
function ptsRange(init: ArrayBuffer, segment: ArrayBuffer): {min: number; max: number} | null {
	const demuxer = new Fmp4Demuxer();
	demuxer.push(new Uint8Array(init));
	const {samples} = demuxer.push(new Uint8Array(segment));
	if (!samples.length) return null;
	let min = Infinity;
	let max = -Infinity;
	for (const {pts} of samples) {
		min = Math.min(min, pts);
		max = Math.max(max, pts);
	}
	return {min, max};
}

const delay = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener('abort', () => {
			clearTimeout(timer);
			reject(new DOMException('Aborted', 'AbortError'));
		});
	});

/** Plays a recording on a canvas: downloads segments around the playhead and decodes them in software. */
function createVodPlayback(ctx: PlayerContext, playlist: HlsMediaPlaylist): PlayerController {
	const {options, video, debugLogger} = ctx;
	const {segments, duration} = playlist;

	let paused = !options.autoplay || !!ctx.isPaused?.();
	let ended = false;
	let destroyed = false;
	let currentTime = 0;
	/** Shown as the position until the first picture after a seek. */
	let seekingTo: number | null = null;
	let nextIndex = 0;
	let needSeek = false;
	let loading = false;
	let queueFull = false;
	let generation = 0;
	/** A segment could not be loaded: shown when playback reaches it. */
	let failure: string | null = null;
	let abort = new AbortController();
	const initCache = new Map<string, Promise<ArrayBuffer>>();
	/** The init segment the worker has now. */
	let sentInit: string | null = null;
	/** pts range of each segment given to the decoder, to turn pts into the recording's time. */
	let timeline: {start: number; min: number; max: number}[] = [];

	const canvas: CanvasPlayback = createCanvasPlayback(ctx, {
		isLive: false,
		onError: message => {
			destroyed = true;
			abort.abort();
			controls.destroy();
			ctx.showOverlay(`Failed to decode video: ${message}`);
		},
		onQueueFull: full => {
			queueFull = full;
			if (!full) void pump();
		},
		onTime: pts => {
			currentTime = toTime(pts);
			seekingTo = null;
			update();
			void pump();
		},
		onEnded: () => {
			if (failure) {
				ctx.showOverlay(`Failed to load the recording: ${failure}`);
				if (ctx.pause) ctx.pause();
				else setPaused(true);
				return;
			}
			ended = true;
			currentTime = duration;
			// Through the player, so that player.paused follows.
			if (ctx.pause) ctx.pause();
			else setPaused(true);
		},
	});

	const controls: CanvasControls = createCanvasControls(video.parentElement ?? document.body, {
		togglePlay: () => {
			if (paused) void (ctx.play ? ctx.play() : setPaused(false));
			else if (ctx.pause) ctx.pause();
			else setPaused(true);
		},
		seek: time => seek(time),
		toggleFullscreen: () => void ctx.toggleFullscreen?.().catch(e => debugLogger('[hls-canvas] fullscreen', e)),
	});

	function update(): void {
		controls.update({paused, currentTime: seekingTo ?? currentTime, duration});
	}

	function toTime(pts: number): number {
		// Segments are in display order; a discontinuity may restart timestamps.
		const index = timeline.findIndex(t => pts >= t.min - 1 && pts <= t.max + 100);
		if (index > 0) timeline.splice(0, index);
		const t = timeline[0];
		if (!t) return currentTime;
		return Math.min(duration, t.start + (pts - t.min) / 1000);
	}

	function indexAt(time: number): number {
		const index = segments.findIndex(s => time < s.start + s.duration);
		return index < 0 ? segments.length - 1 : index;
	}

	/** Shared by all segments; not aborted by a seek, which would leave a failed promise in the cache. */
	function loadInit(init: HlsResource): Promise<ArrayBuffer> {
		const key = JSON.stringify(init);
		let cached = initCache.get(key);
		if (!cached) {
			cached = fetchBytes(init);
			initCache.set(key, cached);
			cached.catch(() => initCache.delete(key));
		}
		return cached;
	}

	async function fetchSegment(index: number, signal: AbortSignal) {
		const segment = segments[index];
		for (let attempt = 1; ; attempt++) {
			try {
				const [init, data] = await Promise.all([loadInit(segment.init!), fetchBytes(segment, signal)]);
				return {init, data};
			} catch (e) {
				if (signal.aborted || attempt >= RETRIES) throw e;
				debugLogger('[hls-canvas] retry', segment.uri, e);
				await delay(RETRY_DELAY * attempt, signal);
			}
		}
	}

	/** Downloads the next segment if the playhead needs it; repeats until enough is loaded. */
	async function pump(): Promise<void> {
		if (destroyed || loading || queueFull || failure || nextIndex >= segments.length) return;
		const position = seekingTo ?? currentTime;
		if (!needSeek && segments[nextIndex].start > position + FORWARD_BUFFER) return;

		loading = true;
		const current = generation;
		const {signal} = abort;
		try {
			const segment = segments[nextIndex];
			const {init, data} = await fetchSegment(nextIndex, signal);
			if (current !== generation || destroyed) return;
			const range = ptsRange(init, data) ?? {min: 0, max: 0};
			if (needSeek) {
				needSeek = false;
				const target = seekingTo ?? segment.start;
				canvas.seek(range.min + Math.max(0, target - segment.start) * 1000);
				sentInit = null;
			}
			const initKey = JSON.stringify(segment.init);
			if (sentInit !== initKey) {
				// push() hands the buffer to the worker; the cache keeps its own.
				canvas.push(init.slice(0));
				sentInit = initKey;
			}
			timeline.push({start: segment.start, ...range});
			canvas.push(data);
			nextIndex += 1;
			if (nextIndex >= segments.length) canvas.endOfStream();
		} catch (e) {
			if (signal.aborted || current !== generation) return;
			debugLogger('[hls-canvas] segment failed', e);
			// Play what is loaded; a seek tries again.
			failure = (e as Error).message;
			canvas.endOfStream();
			return;
		} finally {
			if (current === generation) loading = false;
		}
		void pump();
	}

	function seek(time: number): void {
		if (destroyed) return;
		const target = Math.min(Math.max(0, time), duration);
		generation += 1;
		abort.abort();
		abort = new AbortController();
		loading = false;
		ended = false;
		failure = null;
		seekingTo = target;
		timeline = [];
		nextIndex = indexAt(target);
		needSeek = true;
		ctx.hideOverlay();
		update();
		void pump();
	}

	function setPaused(value: boolean): void {
		if (destroyed) return;
		if (!value && ended) seek(0);
		// Resuming at a segment that failed: load it again.
		else if (!value && failure) seek(currentTime);
		paused = value;
		canvas.setPaused(value);
		update();
	}

	canvas.setPaused(paused);
	seek(0);
	// Without autoplay the recording waits paused; player.paused must say so.
	if (paused) ctx.pause?.();

	const vod: VodControls = {
		setPaused,
		seek,
		get currentTime() {
			return seekingTo ?? currentTime;
		},
		get duration() {
			return duration;
		},
	};

	return {
		getCanvasPlayback: () => (destroyed ? null : canvas),
		getVod: () => (destroyed ? null : vod),
		destroy() {
			destroyed = true;
			abort.abort();
			canvas.destroy();
			controls.destroy();
		},
	};
}

/**
 * HLS with a software decoder for recordings in codecs the browser cannot
 * play; any other source goes to `startNative` (hls.js, Shaka or Safari).
 */
export function initHlsWithSoftwareDecoder(
	ctx: PlayerContext,
	source: string,
	startNative: () => PlayerController,
): PlayerController {
	if (!ctx.options.softwareDecoder || typeof WebAssembly !== 'object') return startNative();

	let inner: PlayerController | null = null;
	let destroyed = false;
	const abort = new AbortController();

	probe(ctx, source, abort.signal)
		.catch(e => {
			ctx.debugLogger('[hls-canvas] probe failed, using the native player', e);
			return null;
		})
		.then(playlist => {
			if (destroyed) return;
			if (playlist) {
				try {
					inner = createVodPlayback(ctx, playlist);
					return;
				} catch (e) {
					// No WebGL2: the native player shows its own error if it cannot play either.
					ctx.debugLogger('[hls-canvas] software decoder is not available', e);
				}
			}
			inner = startNative();
		});

	return {
		getCanvasPlayback: () => inner?.getCanvasPlayback?.() ?? null,
		getVod: () => inner?.getVod?.() ?? null,
		destroy() {
			destroyed = true;
			abort.abort();
			inner?.destroy();
			inner = null;
		},
	};
}
