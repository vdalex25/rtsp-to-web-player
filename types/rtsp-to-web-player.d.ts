export interface MuxSubscriptionOptions {
  /** Stream UUID on the server. */
  stream: string;
  /** Channel UUID on the server. */
  channel: string;
  /** Subscription id used to tag frames. Auto-assigned if omitted. */
  id?: number;
  /** fMP4 GOP size (segment size). Server default is 5. */
  gop?: number;
  /** Track filter: "" for all, "video", or "audio". */
  trackType?: '' | 'video' | 'audio';
  /** "" for live, "nvr" or "replay" for recorded playback. */
  mode?: '' | 'nvr' | 'replay';
  /** Replay: unix seconds (UTC). */
  start?: number;
  /** Replay: unix seconds (UTC); 0 = up to live edge. */
  end?: number;
  /** Replay rate/direction: 1 normal, 2 = 2x, -1 reverse. */
  scale?: number;
  /** Replay delivery rate; 0 = omit. */
  speed?: number;
}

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
  /**
   * Multiplexed MSE playback config. When set together with a ws://|wss:// source,
   * the player subscribes to `/v1/streams/ws` sharing one socket per URL across
   * every RTSPtoWEBPlayer instance built with the same source URL.
   */
  mux?: MuxSubscriptionOptions | null;
  /**
   * Decode H.265 and AV1 from WebSocket in WASM and show them on a canvas.
   * true: only when the browser cannot play the codec; 'force': always, for testing.
   */
  softwareDecoder?: boolean | 'force';
  /** URL of the directory with RTSPtoWEBPlayer.decoder.js and *.wasm. Default: next to the player. */
  decoderPath?: string | null;
  onResolutionChange?: ((width: number, height: number) => void) | null;
  latency?: ((bufferedLength: number, bufferedEnd: number, currentTime: number) => void) | null;
  onWsClose?: ((code: number, reason: string) => void) | null;
}

export type PlayerType = 'hls' | 'mp4' | 'rtc' | 'ws' | 'ws-rtc' | 'ws-mux' | null;

export interface UserState {
  paused: boolean;
}
