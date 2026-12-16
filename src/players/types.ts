import type { RTSPtoWEBPlayerOptions } from '../../types/rtsp-to-web-player';

export interface PlayerContext {
  video: HTMLVideoElement;
  options: Required<RTSPtoWEBPlayerOptions>;
  showOverlay: (text?: string) => void;
  hideOverlay: () => void;
  debugLogger: (...args: unknown[]) => void;
  /** Called when player should be fully destroyed (e.g. WebRTC signaling closed) */
  onDestroy?: () => void;
}

export interface PlayerController {
  destroy: () => void;
}
