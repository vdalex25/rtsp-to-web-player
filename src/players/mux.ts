import type {PlayerContext, PlayerController} from './types';
import {patchInitSegmentTkhd, probeMp4} from '../utils/mp4-utils';
import {
	canDecodeInSoftware,
	createCanvasPlayback,
	type CanvasPlayback,
} from '../decoder/canvas-playback';

export interface MuxSubscriptionOptions {
	stream: string;
	channel: string;
	id?: number;
	gop?: number;
	trackType?: '' | 'video' | 'audio';
	mode?: '' | 'nvr' | 'replay';
	start?: number;
	end?: number;
	scale?: number;
	speed?: number;
}

export type MuxCommandScope = 'session' | 'source';

export interface MuxSubscriber {
	onInit(codecs: string): void;
	onSegment(bytes: ArrayBuffer): void;
	onStarted?(): void;
	onStopped?(): void;
	/** The shared socket closed; the connection is dead and must be re-created. */
	onClose?(code: number, reason: string): void;
	onError?(message: string): void;
	onOnvif?(data: unknown): void;
}

interface OpenCommand {
	scope: MuxCommandScope;
	command: 'play' | 'pause' | 'resume' | 'stop' | 'seek';
	id: number;
	stream?: string;
	channel?: string;
	track_type?: string;
	gop?: number;
	mode?: string;
	start?: number;
	end?: number;
	scale?: number;
	speed?: number;
}

const connectionRegistry = new Map<string, MuxConnection>();

export class MuxConnection {
	private ws: WebSocket | null = null;
	private open = false;
	private closed = false;
	private subs = new Map<number, MuxSubscriber>();
	private pending: string[] = [];
	private refCount = 0;
	private nextAutoId = 1;
	private readonly url: string;
	private readonly registryKey: string | null;
	private readonly onLog: (...args: unknown[]) => void;

	constructor(url: string, opts: {registryKey?: string; debugLogger?: (...args: unknown[]) => void} = {}) {
		this.url = url;
		this.registryKey = opts.registryKey ?? null;
		this.onLog = opts.debugLogger ?? (() => undefined);
		this.connect();
	}

	acquire(): void {
		this.refCount += 1;
	}

	release(): void {
		this.refCount -= 1;
		if (this.refCount <= 0) {
			this.dispose();
		}
	}

	nextId(): number {
		while (this.subs.has(this.nextAutoId)) this.nextAutoId += 1;
		return this.nextAutoId++;
	}

	subscribe(id: number, sub: MuxSubscriber): void {
		this.subs.set(id, sub);
		if (this.closed) {
			// Deferred so the caller finishes its setup before handling the error.
			queueMicrotask(() => {
				if (this.subs.get(id) === sub) sub.onError?.('websocket is closed');
			});
		}
	}

	unsubscribe(id: number): void {
		this.subs.delete(id);
	}

	send(cmd: OpenCommand): void {
		if (this.closed) return;
		const payload = JSON.stringify(cmd);
		if (this.open && this.ws) {
			try {
				this.ws.send(payload);
			} catch (e) {
				this.onLog('[mux] send error', e);
			}
		} else {
			this.pending.push(payload);
		}
	}

	isOpen(): boolean {
		return this.open;
	}

	isClosed(): boolean {
		return this.closed;
	}

	private connect(): void {
		let ws: WebSocket;
		try {
			ws = new WebSocket(this.url);
		} catch (e) {
			this.onLog('[mux] ws construct error', e);
			this.closed = true;
			return;
		}
		ws.binaryType = 'arraybuffer';
		this.ws = ws;

		ws.onopen = () => {
			this.open = true;
			for (const p of this.pending) {
				try {
					ws.send(p);
				} catch (e) {
					this.onLog('[mux] flush error', e);
				}
			}
			this.pending = [];
		};
		ws.onmessage = (ev: MessageEvent) => this.onMessage(ev);
		ws.onerror = (e: Event) => {
			this.onLog('[mux] ws error', e);
			this.notifyAllError('websocket error');
		};
		ws.onclose = (e: CloseEvent) => {
			this.open = false;
			this.closed = true;
			this.ws = null;
			this.pending = [];
			// Unregister first: onClose handlers may call load() to reconnect,
			// and that must create a new connection instead of reusing this one.
			this.unregister();
			// Iterate a copy: handlers may unsubscribe players, including other ones.
			for (const [id, sub] of [...this.subs]) {
				if (this.subs.get(id) !== sub) continue;
				sub.onStopped?.();
				sub.onClose?.(e.code, e.reason);
			}
		};
	}

	private onMessage(ev: MessageEvent): void {
		if (typeof ev.data === 'string') {
			let msg: {type?: string; id?: number; codecs?: string; error?: string; data?: unknown};
			try {
				msg = JSON.parse(ev.data);
			} catch {
				return;
			}
			if (typeof msg.id !== 'number') return;
			const sub = this.subs.get(msg.id);
			if (!sub) return;
			switch (msg.type) {
				case 'init':
					if (typeof msg.codecs === 'string') sub.onInit(msg.codecs);
					break;
				case 'started':
					sub.onStarted?.();
					break;
				case 'stopped':
					sub.onStopped?.();
					break;
				case 'error':
					sub.onError?.(msg.error ?? 'unknown error');
					break;
				case 'onvif':
					sub.onOnvif?.(msg.data);
					break;
				default:
					break;
			}
			return;
		}

		const buf = ev.data as ArrayBuffer;
		if (!buf || buf.byteLength < 4) return;
		const id = new DataView(buf).getUint32(0, false);
		const sub = this.subs.get(id);
		if (!sub) return;
		sub.onSegment(buf.slice(4));
	}

	private notifyAllError(msg: string): void {
		for (const sub of [...this.subs.values()]) sub.onError?.(msg);
	}

	private unregister(): void {
		if (this.registryKey && connectionRegistry.get(this.registryKey) === this) {
			connectionRegistry.delete(this.registryKey);
		}
	}

	private dispose(): void {
		if (this.ws) {
			try {
				this.ws.onopen = null;
				this.ws.onmessage = null;
				this.ws.onerror = null;
				this.ws.onclose = null;
				this.ws.close(1000);
			} catch (e) {
				this.onLog('[mux] close error', e);
			}
			this.ws = null;
		}
		this.open = false;
		this.closed = true;
		this.subs.clear();
		this.pending = [];
		this.unregister();
	}
}

export function getOrCreateMuxConnection(
	url: string,
	debugLogger?: (...args: unknown[]) => void,
): MuxConnection {
	let conn = connectionRegistry.get(url);
	if (!conn) {
		conn = new MuxConnection(url, {registryKey: url, debugLogger});
		if (!conn.isClosed()) connectionRegistry.set(url, conn);
	}
	return conn;
}

function getMediaSource(video: HTMLVideoElement): MediaSource {
	const w =
		typeof window !== 'undefined'
			? (window as unknown as {ManagedMediaSource?: new () => MediaSource})
			: null;
	if (w?.ManagedMediaSource) {
		video.disableRemotePlayback = true;
		return new w.ManagedMediaSource();
	}
	return new MediaSource();
}

function isMseTypeSupported(mimeCodec: string): boolean {
	if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mimeCodec)) return true;
	const w =
		typeof window !== 'undefined'
			? (window as unknown as {
					ManagedMediaSource?: {isTypeSupported?: (t: string) => boolean};
				})
			: null;
	return Boolean(w?.ManagedMediaSource?.isTypeSupported?.(mimeCodec));
}

export interface MuxPlayerController extends PlayerController {
	readonly id: number;
	readonly connection: MuxConnection;
	pauseTile(): void;
	resumeTile(): void;
	sourcePause(): void;
	sourceSeek(range: {start: number; end: number; scale?: number; speed?: number}): void;
	sourcePlay(range: {start: number; end: number; scale?: number; speed?: number}): void;
}

/** Seconds of already played media to keep behind the playhead. */
const BACK_BUFFER = 10;
/**
 * Same, when the buffer is full. remove() also drops frames up to the next
 * keyframe, so this must stay longer than a typical GOP.
 */
const BACK_BUFFER_MIN = 5;
/** Remove played media in chunks of at least this many seconds. */
const TRIM_STEP = 5;
/** Live: how far a hidden tab may fall behind before jumping to the edge. */
const MAX_HIDDEN_LAG = 3;
/** Live: cap for segments waiting to be appended. */
const MAX_QUEUE = 60;
const QUEUE_AFTER_DROP = 30;

interface QueuedSegment {
	bytes: ArrayBuffer;
	isInit: boolean;
	/** Init segments: codecs found in the segment itself. */
	codecs?: string;
}

export function initMsePlayerMux(
	ctx: PlayerContext,
	url: string,
	mux: MuxSubscriptionOptions,
): MuxPlayerController {
	const {video, options, debugLogger} = ctx;
	const conn = getOrCreateMuxConnection(url, debugLogger);
	conn.acquire();

	const id = mux.id ?? conn.nextId();
	let MSE: MediaSource | null = getMediaSource(video);
	let sb: SourceBuffer | null = null;
	/** Type the SourceBuffer currently expects. */
	let sbMime = '';
	const queue: QueuedSegment[] = [];
	const isLive = !mux.mode;
	let stopped = false;
	let canvasPlayback: CanvasPlayback | null = null;
	/** Codecs from the server that MSE rejects; settled when the init segment arrives. */
	let rejectedCodecs: string | null = null;
	let undecodable = false;
	let objectUrl: string | null = URL.createObjectURL(MSE);
	video.src = objectUrl;

	/**
	 * Removes media that has already been played. Returns true if a removal was
	 * started: the SourceBuffer is busy then, and `updateend` resumes flush().
	 */
	function trim(hard = false): boolean {
		if (!sb || sb.updating || sb.buffered.length === 0) return false;
		try {
			const start = sb.buffered.start(0);
			const end = video.currentTime - (hard ? BACK_BUFFER_MIN : BACK_BUFFER);
			if (end - start <= (hard ? 0 : TRIM_STEP)) return false;
			sb.remove(start, end);
			return true;
		} catch (e) {
			debugLogger('[mux] trim error', e);
			return false;
		}
	}

	/** Live only: drops the oldest waiting media, never the init segment. */
	function limitQueue(): void {
		if (!isLive || queue.length <= MAX_QUEUE) return;
		const firstKept = queue.length - QUEUE_AFTER_DROP;
		const kept = queue.filter((segment, i) => segment.isInit || i >= firstKept);
		debugLogger('[mux] queue overflow, dropped segments:', queue.length - kept.length);
		queue.splice(0, queue.length, ...kept);
	}

	function flush(): void {
		limitQueue();
		if (!sb || sb.updating || queue.length === 0) return;
		if (trim()) return;
		const segment = queue.shift()!;
		changeTypeFor(segment);
		try {
			sb.appendBuffer(segment.bytes);
		} catch (e) {
			if ((e as DOMException)?.name === 'QuotaExceededError') {
				// Keep the segment; retried on updateend, or on timeupdate once
				// there is played media to remove.
				queue.unshift(segment);
				trim(true);
			} else {
				debugLogger('[mux] appendBuffer error', e);
			}
		}
	}

	/** An init segment with another codec, e.g. after a switch from the canvas. */
	function changeTypeFor(segment: QueuedSegment): void {
		if (!sb || !segment.isInit || !segment.codecs) return;
		const mime = `video/mp4; codecs="${segment.codecs}"`;
		if (mime === sbMime || !sb.changeType || !isMseTypeSupported(mime)) return;
		try {
			sb.changeType(mime);
			sbMime = mime;
		} catch (e) {
			debugLogger('[mux] changeType error', e);
		}
	}

	/** Moves the playhead into the buffer when it cannot get there by playing. */
	function syncPlayhead(): void {
		const {buffered} = video;
		if (buffered.length === 0) return;
		if (!isLive) {
			// Recordings may start at a non-zero timestamp.
			if (video.currentTime < buffered.start(0)) video.currentTime = buffered.start(0);
			return;
		}
		const start = buffered.start(buffered.length - 1);
		const end = buffered.end(buffered.length - 1);
		const isLate = document.hidden && end - video.currentTime > MAX_HIDDEN_LAG;
		if (video.currentTime < start || isLate) {
			video.currentTime = Math.max(start, end - 1);
		}
	}

	function reportLatency(): void {
		if (typeof options.latency !== 'function') return;
		if (!video.buffered || video.buffered.length === 0) return;
		options.latency(
			video.buffered.length,
			video.buffered.end(video.buffered.length - 1),
			video.currentTime,
		);
	}

	function openSourceBuffer(mime: string): void {
		const attach = () => {
			if (!MSE || sb) return;
			try {
				sb = MSE.addSourceBuffer(mime);
				sbMime = mime;
				sb.mode = 'segments';
				try {
					MSE.duration = Infinity;
				} catch (_) {
					/* MSE may reject on some browsers */
				}
				sb.addEventListener('updateend', () => {
					if (stopped) return;
					syncPlayhead();
					reportLatency();
					flush();
				});
				flush();
			} catch (e) {
				debugLogger('[mux] addSourceBuffer error', e);
			}
		};
		if (!MSE) return;
		if (MSE.readyState === 'open') attach();
		else MSE.addEventListener('sourceopen', attach, {once: true});
	}

	function startCanvasPlayback(): boolean {
		try {
			canvasPlayback = createCanvasPlayback(ctx, {
				isLive,
				onError: message => {
					canvasPlayback = null;
					stopDecoding(`Failed to decode video: ${message}`);
				},
				// A paused recording keeps arriving: let the server wait.
				onQueueFull: full => conn.send({scope: 'session', command: full ? 'pause' : 'resume', id}),
			});
			return true;
		} catch (e) {
			debugLogger('[mux] software decoder is not available', e);
			return false;
		}
	}

	/** MSE rejected the codecs from the server: decide by the init segment itself. */
	function resolveRejectedCodecs(): void {
		let initIndex = -1;
		queue.forEach((segment, i) => {
			if (segment.isInit) initIndex = i;
		});
		if (rejectedCodecs === null || initIndex < 0) return;
		const codecs = queue[initIndex].codecs || rejectedCodecs;
		rejectedCodecs = null;
		const mime = `video/mp4; codecs="${codecs}"`;
		const supported = isMseTypeSupported(mime);
		const canDecode = !!options.softwareDecoder && canDecodeInSoftware(codecs);
		if (canDecode && (!supported || options.softwareDecoder === 'force') && startCanvasPlayback()) {
			// Media before the init segment belongs to the previous codec.
			const segments = queue.splice(initIndex);
			if (!sb) queue.length = 0;
			for (const {bytes} of segments) canvasPlayback!.push(bytes);
			return;
		}
		if (supported) {
			openSourceBuffer(mime);
			return;
		}
		stopDecoding(`Your browser does not support this codec: ${codecs}. Please use a modern browser.`);
	}

	/** The stream cannot be shown: free the server and the queue. */
	function stopDecoding(message: string): void {
		undecodable = true;
		queue.length = 0;
		conn.send({scope: 'session', command: 'stop', id});
		ctx.showOverlay(message);
	}

	const subscriber: MuxSubscriber = {
		onInit(codecs: string) {
			if (stopped) return;
			const mime = `video/mp4; codecs="${codecs}"`;
			const canDecode = !!options.softwareDecoder && canDecodeInSoftware(codecs);
			const force = canDecode && options.softwareDecoder === 'force';
			if (isMseTypeSupported(mime) && !force) {
				if (canvasPlayback) {
					// Switched to a codec the browser plays itself.
					debugLogger('[mux] codec changed to', codecs, 'leaving the software decoder');
					canvasPlayback.destroy();
					canvasPlayback = null;
				}
				openSourceBuffer(mime);
				return;
			}
			// The decoder in the worker follows codec changes by itself.
			if (canvasPlayback && canDecode) return;
			canvasPlayback?.destroy();
			canvasPlayback = null;
			debugLogger('[mux] codec not played natively', mime);
			// Settled when the init segment arrives.
			rejectedCodecs = codecs;
			resolveRejectedCodecs();
		},
		onSegment(bytes: ArrayBuffer) {
			if (stopped || undecodable) return;
			if (canvasPlayback) {
				canvasPlayback.push(bytes);
				return;
			}
			const probe = probeMp4(bytes);
			const isInit = probe.kind === 'init';
			queue.push({
				bytes: isInit ? patchInitSegmentTkhd(bytes) : bytes,
				isInit,
				codecs: probe.kind === 'init' ? probe.codecs : undefined,
			});
			if (isInit) resolveRejectedCodecs();
			flush();
		},
		onStopped() {
			debugLogger('[mux] subscription stopped', id);
		},
		onClose(code: number, reason: string) {
			debugLogger('[mux] socket closed', id, code, reason);
			if (typeof options.onWsClose === 'function') options.onWsClose(code, reason);
		},
		onError(msg: string) {
			debugLogger('[mux] server error', id, msg);
			ctx.showOverlay(msg);
		},
	};

	video.addEventListener('timeupdate', flush);
	conn.subscribe(id, subscriber);
	conn.send({
		scope: 'session',
		command: 'play',
		id,
		stream: mux.stream,
		channel: mux.channel,
		track_type: mux.trackType ?? '',
		gop: mux.gop ?? 5,
		mode: mux.mode ?? '',
		start: mux.start ?? 0,
		end: mux.end ?? 0,
		scale: mux.scale ?? 1,
		speed: mux.speed ?? 0,
	});

	function destroy(): void {
		if (stopped) return;
		stopped = true;
		video.removeEventListener('timeupdate', flush);
		try {
			conn.send({scope: 'session', command: 'stop', id});
		} catch (_) {
			/* ignore */
		}
		conn.unsubscribe(id);
		canvasPlayback?.destroy();
		canvasPlayback = null;
		if (sb && MSE && MSE.readyState === 'open') {
			try {
				MSE.removeSourceBuffer(sb);
			} catch (e) {
				debugLogger('[mux] removeSourceBuffer error', e);
			}
		}
		sb = null;
		MSE = null;
		queue.length = 0;
		if (objectUrl) {
			try {
				URL.revokeObjectURL(objectUrl);
			} catch (_) {
				/* noop */
			}
			objectUrl = null;
		}
		video.removeAttribute('src');
		video.load();
		conn.release();
	}

	return {
		id,
		connection: conn,
		getCanvasPlayback: () => canvasPlayback,
		destroy,
		pauseTile() {
			conn.send({scope: 'session', command: 'pause', id});
		},
		resumeTile() {
			conn.send({scope: 'session', command: 'resume', id});
		},
		sourcePause() {
			conn.send({scope: 'source', command: 'pause', id});
		},
		sourceSeek(range) {
			conn.send({
				scope: 'source',
				command: 'seek',
				id,
				start: range.start,
				end: range.end,
				scale: range.scale ?? 1,
				speed: range.speed ?? 0,
			});
		},
		sourcePlay(range) {
			conn.send({
				scope: 'source',
				command: 'play',
				id,
				start: range.start,
				end: range.end,
				scale: range.scale ?? 1,
				speed: range.speed ?? 0,
			});
		},
	};
}
