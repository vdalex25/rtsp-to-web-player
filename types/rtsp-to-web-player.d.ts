export interface RTSPtoWEBPlayerOptions {
  parentElement?: HTMLElement | null;
  source?: string | null;
  controls?: boolean;
  muted?: boolean;
  autoplay?: boolean;
  loop?: boolean;
  /** Options passed to Hls.js constructor */
  hlsjsconfig?: Record<string, unknown>;
  webrtcconfig?: RTCConfiguration;
  debug?: boolean | 'trace';
  onResolutionChange?: ((width: number, height: number) => void) | null;
  latency?: ((bufferedLength: number, bufferedEnd: number, currentTime: number) => void) | null;
  onWsClose?: ((code: number, reason: string) => void) | null;
}

export type PlayerType = 'hls' | 'mp4' | 'rtc' | 'ws' | 'ws-rtc' | null;

export interface UserState {
  paused: boolean;
}
