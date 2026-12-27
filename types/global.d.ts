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

/** Software decoders; the aliases are defined in webpack.config.js. */
declare module '@hevcjs/core/decoder' {
  interface HEVCFrame {
    y: Uint16Array;
    cb: Uint16Array;
    cr: Uint16Array;
    width: number;
    height: number;
    chromaWidth: number;
    chromaHeight: number;
    bitDepth: number;
  }
  export class HEVCDecoder {
    static create(options?: { wasmBinaryUrl?: string }): Promise<HEVCDecoder>;
    feed(data: Uint8Array): void;
    drain(): HEVCFrame[];
    flush(): HEVCFrame[];
    takeSuppressedPictures(): unknown[];
    destroy(): void;
  }
}

declare module 'hevc-decode-glue' {
  const createModule: (options?: Record<string, unknown>) => Promise<unknown>;
  export default createModule;
}

/** dav1d from ogv.js. */
declare module 'av1-decode-glue' {
  interface Plane {
    bytes: Uint8Array;
    stride: number;
  }
  interface Frame {
    format: { cropWidth: number; cropHeight: number };
    y: Plane;
    u: Plane;
    v: Plane;
  }
  interface Av1Module {
    frameBuffer: Frame | null;
    init(callback: () => void): void;
    processFrame(data: Uint8Array, callback: (ok: number) => void): void;
    recycleFrame(frame: Frame): void;
  }
  const createModule: (options: {
    locateFile: () => string;
    print: (text: string) => void;
    printErr: (text: string) => void;
    videoFormat: { cropWidth: number; cropHeight: number };
  }) => Promise<Av1Module>;
  export default createModule;
}

declare module 'hevc-decode-wasm' {
  const url: string;
  export default url;
}

declare module 'av1-decode-wasm' {
  const url: string;
  export default url;
}
