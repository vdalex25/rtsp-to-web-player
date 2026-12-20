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
  /** Called when player should be fully destroyed (e.g. WebRTC signaling closed) */
  onDestroy?: () => void;
}

export interface PlayerController {
  destroy: () => void;
  /** Set when video is decoded in software and shown on a canvas. */
  getCanvasPlayback?: () => CanvasPlayback | null;
}
