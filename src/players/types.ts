import type { RTSPtoWEBPlayerOptions } from '../../types/rtsp-to-web-player';
import type { CanvasPlayback } from '../decoder/canvas-playback';

export interface PlayerContext {
  video: HTMLVideoElement;
  options: Required<RTSPtoWEBPlayerOptions>;
  showOverlay: (text?: string) => void;
  hideOverlay: () => void;
  debugLogger: (...args: unknown[]) => void;
  /** True after player.pause(). */
  isPaused?: () => boolean;
  /** The player's own methods, so that player.paused follows the canvas controls. */
  play?: () => Promise<void>;
  pause?: () => void;
  toggleFullscreen?: () => Promise<void>;
  /** Called when player should be fully destroyed (e.g. WebRTC signaling closed) */
  onDestroy?: () => void;
}

export interface PlayerController {
  destroy: () => void;
  /** Set when video is decoded in software and shown on a canvas. */
  getCanvasPlayback?: () => CanvasPlayback | null;
  /** Set when a recording plays on a canvas: the player handles pause and seeking itself. */
  getVod?: () => VodControls | null;
}

export interface VodControls {
  setPaused(paused: boolean): void;
  /** Seconds from the start of the recording. */
  seek(time: number): void;
  readonly currentTime: number;
  readonly duration: number;
}
