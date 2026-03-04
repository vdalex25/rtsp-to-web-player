/**
 * ManagedMediaSource is a non-standard API (e.g. for embedded devices).
 * @see https://developer.mozilla.org/en-US/docs/Web/API/MediaSource
 */
interface ManagedMediaSource extends MediaSource {}

interface ManagedMediaSourceConstructor {
  new (): ManagedMediaSource;
  isTypeSupported(mimeCodec: string): boolean;
}

interface Window {
  ManagedMediaSource?: ManagedMediaSourceConstructor;
}

declare module 'hls.js/dist/hls.light.min.js' {
  const Hls: {
    isSupported(): boolean;
    Events: { ERROR: string };
    new (config?: Record<string, unknown>): {
      on(event: string, callback: (event: string, data: unknown) => void): void;
      loadSource(url: string): void;
      attachMedia(element: HTMLMediaElement): void;
      destroy(): void;
    };
  };
  export default Hls;
}
