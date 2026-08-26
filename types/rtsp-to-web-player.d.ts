export interface RTSPtoWEBPlayerOptions {
  parentElement?: HTMLElement | null;
  source?: string | null;
  controls?: boolean;
  muted?: boolean;
  autoplay?: boolean;
  loop?: boolean;
  /** Options passed to Hls.js constructor */
  hlsjsconfig?: Record<string, unknown>;
  /** Options passed to Shaka Player. Use playback: 'shaka' to activate. */
  shakaconfig?: { mimeType?: string; [key: string]: unknown };
  webrtcconfig?: RTCConfiguration;
  debug?: boolean | 'trace';
  /** Force a specific HLS playback engine. 'shaka' uses Shaka Player instead of hls.js */
  playback?: 'shaka' | null;
  onResolutionChange?: ((width: number, height: number) => void) | null;
  latency?: ((bufferedLength: number, bufferedEnd: number, currentTime: number) => void) | null;
  onWsClose?: ((code: number, reason: string) => void) | null;
}

export type PlayerType = 'hls' | 'mp4' | 'rtc' | 'ws' | 'ws-rtc' | null;

export interface UserState {
  paused: boolean;
}
