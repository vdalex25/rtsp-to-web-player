import type { PlayerContext, PlayerController } from './types';
import {probeMp4} from '../utils/mp4-utils';

type DocumentHiddenKey = 'hidden' | 'msHidden' | 'webkitHidden';

function getDocumentHidden(): DocumentHiddenKey {
  if (typeof document.hidden !== 'undefined') return 'hidden';
  if (typeof (document as Document & { msHidden?: boolean }).msHidden !== 'undefined') return 'msHidden';
  if (typeof (document as Document & { webkitHidden?: boolean }).webkitHidden !== 'undefined')
    return 'webkitHidden';
  return 'hidden';
}

function getMediaSource(video: HTMLVideoElement): MediaSource {
  const w = typeof window !== 'undefined' ? (window as unknown as { ManagedMediaSource?: new () => MediaSource }) : null;
  if (w?.ManagedMediaSource) {
    video.disableRemotePlayback = true;
    return new w.ManagedMediaSource();
  }
  return new MediaSource();
}

function isMseTypeSupported(mimeCodec: string): boolean {
  if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mimeCodec)) return true;
  const w = typeof window !== 'undefined' ? (window as unknown as { ManagedMediaSource?: { isTypeSupported?: (t: string) => boolean } }) : null;
  return Boolean(w?.ManagedMediaSource?.isTypeSupported?.(mimeCodec));
}

export function initMsePlayer(ctx: PlayerContext, source: string): PlayerController {
  const { video, options, showOverlay, debugLogger } = ctx;
	console.log(video.attributes)
  const hidden = getDocumentHidden();

  let MSE: MediaSource | null = getMediaSource(video);
  let MSEStreamingStarted = false;
  let MSESourceBuffer: SourceBuffer | null = null;
  const turn: ArrayBuffer[] = [];
  let codec: string | null = null;
  let webSocket: WebSocket | null = null;

  const objectUrl = URL.createObjectURL(MSE);
  video.src = objectUrl;

  function pushPacket(): void {
    if (!MSESourceBuffer!.updating) {
      clearBuffer();
      if (turn.length > 0) {
        const packet = turn.shift()!;
        try {
          MSESourceBuffer!.appendBuffer(packet);
        } catch (err) {
          debugLogger(err);
        }
      } else {
        MSEStreamingStarted = false;
      }
    }
  }

  function clearBuffer(): void {
    if (MSESourceBuffer && !MSESourceBuffer.updating) {
      try {
        const buffered = MSESourceBuffer.buffered;
        if (buffered.length > 0) {
          const start = buffered.start(buffered.length - 1);
          const end = video.currentTime - 10;
          if (end > start) {
            MSESourceBuffer.remove(start, end);
          }
        }
      } catch (e) {
        debugLogger('Error clearing buffer:', e);
      }
    }
  }

  function readPacket(packet: ArrayBuffer): void {
    if (video.buffered && video.currentTime > 0) {
      if (typeof options.latency === 'function') {
        options.latency(
          video.buffered.length,
          video.buffered.end(video.buffered.length - 1),
          video.currentTime
        );
      }
      if (video.currentTime < video.buffered.start(video.buffered.length - 1)) {
        video.currentTime = video.buffered.end(video.buffered.length - 1);
      }
    }
    if (!MSEStreamingStarted) {
      try {
        MSESourceBuffer!.appendBuffer(packet);
        MSEStreamingStarted = true;
      } catch (e) {
        debugLogger(e);
      }
      return;
    }
    turn.push(packet);
    pushPacket();
  }

  function websocketEvents(): void {
    webSocket = new WebSocket(source);
    webSocket.binaryType = 'arraybuffer';
    webSocket.onclose = (e: CloseEvent) => {
      webSocket!.onmessage = null;
      if (typeof options.onWsClose === 'function') {
        options.onWsClose(e.code, e.reason);
      }
    };
    webSocket.onmessage = ({ data }: MessageEvent) => {
				if (data instanceof ArrayBuffer) {
					const probeResult = probeMp4(data);
					switch (probeResult.kind) {
						case 'init':
							codec = probeResult.codecs as string;
              if(MSE){
                MSESourceBuffer = MSE!.addSourceBuffer(`video/mp4; codecs="${codec}"`);
                if (MSESourceBuffer) {
                  MSESourceBuffer.mode = 'segments';
                  MSE.duration = Infinity;
                  MSESourceBuffer.addEventListener('updateend', pushPacket);
                }
                readPacket(data);
              }

							break;
						case 'media':
							readPacket(data as ArrayBuffer);
							break;
						default:
							//console.warn('unsupported kind', probeResult.kind);
							break;
					}
				}else{
					//framea or other data can be here
				}

      if (
        (document as Document & Record<DocumentHiddenKey, boolean>)[hidden] &&
        video.buffered.length
      ) {
        video.currentTime = video.buffered.end(video.buffered.length - 1) - 1;
      }
    };
  }

  function sourceOpenHandler(): void {
    websocketEvents();
  }

  MSE.addEventListener('sourceopen', sourceOpenHandler);

  return {
    destroy() {
      if (webSocket) {
        webSocket.onerror = null;
        webSocket.onopen = null;
        webSocket.onmessage = null;
        webSocket.onclose = null;
        webSocket.close(1000);
        webSocket = null;
      }
      turn.length = 0;
      codec = null;
      MSESourceBuffer = null;
      MSE = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.removeAttribute('src');
      video.load();
    },
  };
}
