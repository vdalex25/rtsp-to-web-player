import 'webrtc-adapter';
import './rtsp-to-web-player.css';

import type {RTSPtoWEBPlayerOptions, PlayerType, UserState} from '../types/rtsp-to-web-player';

import {defaultOptions} from './config';
import {createDebugLogger} from './utils/debug-logger';
import {
	initHlsPlayer,
	initHlsWithSoftwareDecoder,
	initMp4Player,
	initMsePlayer,
	initMsePlayerMux,
	initShakaPlayer,
	initWebRtcPlayer,
	MuxConnection,
	getOrCreateMuxConnection,
	type MuxPlayerController,
	type PlayerController,
	type PlayerContext,
} from './players';

export default class RTSPtoWEBPlayer {
	static readonly MuxConnection = MuxConnection;
	static readonly getOrCreateMuxConnection = getOrCreateMuxConnection;

	currentPlayerType: PlayerType = null;
	user_state: UserState = {paused: false};
	options: Required<RTSPtoWEBPlayerOptions> = {...defaultOptions};
	overlay: HTMLDivElement = document.createElement('div');
	paused = false;

	video!: HTMLVideoElement;
	player!: HTMLDivElement;
	private currentPlayer: PlayerController | null = null;
	debugLogger = createDebugLogger(false);

	constructor(options: RTSPtoWEBPlayerOptions = {}) {
		this.options = {...defaultOptions, ...options} as Required<RTSPtoWEBPlayerOptions>;
		this.debugLogger = createDebugLogger(this.options.debug);
		this.createElements();
		if (this.options.parentElement) {
			this.attachTo(this.options.parentElement);
		}
	}

	private getContext(): PlayerContext {
		return {
			video: this.video,
			options: this.options,
			showOverlay: this.showOverlay,
			hideOverlay: this.hideOverlay,
			debugLogger: this.debugLogger,
			isPaused: () => this.paused,
			play: this.play,
			pause: this.pause,
			toggleFullscreen: this.toggleFullscreen,
			onDestroy: () => this.destroy(),
		};
	}

	createElements = (): void => {
		this.video = document.createElement('video');
		this.video.setAttribute('playsinline', '');
		this.video.muted = this.options.muted;
		this.video.controls = this.options.controls;
		this.video.autoplay = this.options.autoplay;
		this.video.loop = this.options.loop;
		this.addVideoListeners();

		this.player = document.createElement('div');
		this.player.classList.add('RTSPtoWEBPlayer');
		this.player.append(this.video);

		this.overlay.classList.add('RTSPtoWEBPlayer-overlay', 'display-n');
		this.player.append(this.overlay);
	};

	attachTo = (element: HTMLElement): void => {
		this.options.parentElement = element;
		this.options.parentElement.innerHTML = '';
		this.options.parentElement.append(this.player);
		if (this.options.source) {
			this.load(this.options.source);
		}
	};

	load = (source: string): void => {
		this.hideOverlay();
		this.options.source = source;
		this.destroy();
		this.paused = false;

		const sourceType = new URL(source);
		const ctx = this.getContext();

		if (sourceType.protocol === 'http:' || sourceType.protocol === 'https:') {
			if (source.indexOf('m3u8') !== -1) {
				this.currentPlayerType = 'hls';
				this.currentPlayer = initHlsWithSoftwareDecoder(ctx, source, () =>
					this.options.playback === 'shaka' ? initShakaPlayer(ctx, source) : initHlsPlayer(ctx, source),
				);
			} else if (source.indexOf('.mp4') !== -1) {
				this.currentPlayerType = 'mp4';
				this.currentPlayer = initMp4Player(ctx, source);
			} else {
				this.currentPlayerType = 'rtc';
				this.currentPlayer = initWebRtcPlayer(ctx, source, {user_state: this.user_state});
			}
		} else if (sourceType.protocol === 'ws:' || sourceType.protocol === 'wss:') {
			if (source.indexOf('webrtc') !== -1) {
				this.currentPlayerType = 'ws-rtc';
				this.currentPlayer = initWebRtcPlayer(ctx, source, {user_state: this.user_state});
			} else if (this.options.mux) {
				this.currentPlayerType = 'ws-mux';
				this.currentPlayer = initMsePlayerMux(ctx, source, this.options.mux);
			} else {
				this.currentPlayerType = 'ws';
				this.currentPlayer = initMsePlayer(ctx, source);
			}
		} else {
			this.currentPlayerType = null;
		}
	};

	destroy = (): void => {
		if (this.currentPlayer) {
			this.currentPlayer.destroy();
			this.currentPlayer = null;
		}
		this.currentPlayerType = null;
		this.video.pause();
		this.video.removeAttribute('src');
		this.video.load();
	};

	addVideoListeners = (): void => {
		this.video.addEventListener('error', (e: Event) => {
			const err = this.video.error;
			this.debugLogger('[ video listener ]', e, err ? {code: err.code, message: err.message} : null);
			this.destroy();
		});

		this.video.addEventListener('play', () => {
			this.paused = false;
		});

		this.video.addEventListener('pause', () => {
			this.paused = true;
		});

		this.video.addEventListener('resize', () => {
			if (typeof this.options.onResolutionChange === 'function') {
				this.options.onResolutionChange(this.video.videoWidth, this.video.videoHeight);
			}
		});

		this.video.addEventListener('progress', () => {
			if (this.currentPlayerType === 'ws' && this.video.buffered.length > 0) {
				if (this.video.currentTime < this.video.buffered.start(this.video.buffered.length - 1)) {
					this.video.currentTime = this.video.buffered.end(this.video.buffered.length - 1) - 1;
				}
			}
		});

		this.video.addEventListener('canplay', () => {
			if (this.video.paused && this.options.autoplay) {
				this.video.play();
			}
		});
	};

	getMuxController = (): MuxPlayerController | null => {
		if (this.currentPlayerType !== 'ws-mux') return null;
		return this.currentPlayer as MuxPlayerController;
	};

	/** Pauses playback, also when video is shown on a canvas. */
	pause = (): void => {
		const vod = this.currentPlayer?.getVod?.();
		const canvasPlayback = this.currentPlayer?.getCanvasPlayback?.();
		if (vod) vod.setPaused(true);
		else if (canvasPlayback) canvasPlayback.setPaused(true);
		else this.video.pause();
		this.paused = true;
	};

	/** Resumes playback. A live stream on a canvas continues from the newest keyframe. */
	play = async (): Promise<void> => {
		const vod = this.currentPlayer?.getVod?.();
		const canvasPlayback = this.currentPlayer?.getCanvasPlayback?.();
		this.paused = false;
		if (vod) vod.setPaused(false);
		else if (canvasPlayback) canvasPlayback.setPaused(false);
		else await this.video.play();
	};

	/** Playback position, seconds. For a recording on a canvas, from its start. */
	get currentTime(): number {
		return this.currentPlayer?.getVod?.()?.currentTime ?? this.video.currentTime;
	}

	/** Length of the recording, seconds; Infinity or NaN for live streams. */
	get duration(): number {
		return this.currentPlayer?.getVod?.()?.duration ?? this.video.duration;
	}

	/** Moves the playback position of a recording, seconds. */
	seek = (time: number): void => {
		const vod = this.currentPlayer?.getVod?.();
		if (vod) vod.seek(time);
		else this.video.currentTime = time;
	};

	/** True while the player, with a canvas if there is one, fills the screen. */
	get isFullscreen(): boolean {
		const doc = document as Document & {webkitFullscreenElement?: Element | null};
		return (document.fullscreenElement ?? doc.webkitFullscreenElement) === this.player;
	}

	/** Shows the player on the whole screen. Must be called from a user action, such as a click. */
	enterFullscreen = async (): Promise<void> => {
		if (this.isFullscreen) return;
		const player = this.player as HTMLDivElement & {webkitRequestFullscreen?: () => void};
		if (player.requestFullscreen) return player.requestFullscreen();
		if (player.webkitRequestFullscreen) return player.webkitRequestFullscreen();
		// iPhone: only a video element can go full screen, so the canvas cannot.
		const video = this.video as HTMLVideoElement & {webkitEnterFullscreen?: () => void};
		if (!this.currentPlayer?.getCanvasPlayback?.() && video.webkitEnterFullscreen) {
			return video.webkitEnterFullscreen();
		}
		throw new Error('Fullscreen is not supported');
	};

	exitFullscreen = async (): Promise<void> => {
		if (!this.isFullscreen) return;
		const doc = document as Document & {webkitExitFullscreen?: () => void};
		if (document.exitFullscreen) return document.exitFullscreen();
		doc.webkitExitFullscreen?.();
	};

	toggleFullscreen = (): Promise<void> =>
		this.isFullscreen ? this.exitFullscreen() : this.enterFullscreen();

	getImageBase64 = (): string => {
		const source = this.currentPlayer?.getCanvasPlayback?.()?.capture();
		const canvas = document.createElement('canvas');
		canvas.width = source?.width ?? this.video.videoWidth;
		canvas.height = source?.height ?? this.video.videoHeight;
		canvas.getContext('2d')!.drawImage(source ?? this.video, 0, 0, canvas.width, canvas.height);
		const dataURL = canvas.toDataURL();
		canvas.remove();
		return dataURL;
	};

	showOverlay = (text = ''): void => {
		if (text !== '') {
			this.overlay.textContent = text;
			this.overlay.classList.remove('display-n');
		}
	};

	hideOverlay = (): void => {
		this.overlay.classList.add('display-n');
	};
}
