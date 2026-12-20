import type { PlayerContext, PlayerController } from './types';
import {probeMp4, listTopBoxes, listTracks, inspectFtyp, hasBoxInMoov, toHexDump, patchInitSegmentTkhd, readTkhdDimensions} from '../utils/mp4-utils';

import {canDecodeInSoftware, createCanvasPlayback, type CanvasPlayback} from '../decoder/canvas-playback';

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

/** Seconds of already played media to keep behind the playhead. */
const BACK_BUFFER = 10;
/**
 * Same, when the buffer is full. remove() also drops frames up to the next
 * keyframe, so this must stay longer than a typical GOP.
 */
const BACK_BUFFER_MIN = 5;
/** Memory cap for packets waiting for buffer space, e.g. during a long pause. */
const MAX_QUEUE_BYTES = 100 * 1024 * 1024;

interface Packet {
  bytes: ArrayBuffer;
  /** Set for init segments: the type the SourceBuffer must have from here on. */
  mimeCodec?: string;
}

export function initMsePlayer(ctx: PlayerContext, source: string): PlayerController {
  const { video, options, showOverlay, debugLogger } = ctx;
  const hidden = getDocumentHidden();

  let MSE: MediaSource | null = getMediaSource(video);
  let MSESourceBuffer: SourceBuffer | null = null;
  let streamController: ReadableStreamDefaultController<Packet> | null = null;
  const packetStream = new ReadableStream<Packet>({
    start(controller) {
      streamController = controller;
    },
  });
  const streamReader = packetStream.getReader();
  let currentMimeCodec: string | null = null;
  let webSocket: WebSocket | null = null;
  const appendQueue: Packet[] = [];
  let queuedBytes = 0;
  let canvasPlayback: CanvasPlayback | null = null;

  const objectUrl = URL.createObjectURL(MSE);
  video.src = objectUrl;

  function tryClearBuffer(backBuffer = BACK_BUFFER): boolean {
    if (!MSESourceBuffer || MSESourceBuffer.updating) return false;
    try {
      const buffered = MSESourceBuffer.buffered;
      if (buffered.length > 0) {
        const start = buffered.start(0);
        const end = video.currentTime - backBuffer;
        if (end > start) {
          MSESourceBuffer.remove(start, end);
          return true;
        }
      }
    } catch (e) {
      debugLogger('Error clearing buffer:', e);
    }
    return false;
  }

  function processQueue(): void {
    if (!MSESourceBuffer || MSESourceBuffer.updating) return;
    if (tryClearBuffer()) return;
    if (appendQueue.length === 0) return;
    const packet = appendQueue.shift()!;
    const { bytes, mimeCodec } = packet;
    queuedBytes -= bytes.byteLength;
    try {
      if (mimeCodec && mimeCodec !== currentMimeCodec) {
        try {
          MSESourceBuffer.changeType(mimeCodec);
          currentMimeCodec = mimeCodec;
        } catch (e) {
          debugLogger('MSE: changeType failed', e);
          failPlayback(`Failed to switch codec: ${mimeCodec}`);
          return;
        }
      }
      MSESourceBuffer.appendBuffer(bytes);
    } catch (err) {
      if ((err as DOMException)?.name === 'QuotaExceededError') {
        // Keep the packet; retried on updateend, or on timeupdate once there is
        // played media to remove.
        appendQueue.unshift(packet);
        queuedBytes += bytes.byteLength;
        tryClearBuffer(BACK_BUFFER_MIN);
      } else {
        debugLogger(err);
      }
    }
  }

  /** Drops the oldest waiting media when over the cap, never init segments. */
  function limitQueue(): void {
    let dropped = 0;
    for (let i = 0; queuedBytes > MAX_QUEUE_BYTES && i < appendQueue.length; ) {
      if (appendQueue[i].mimeCodec) {
        i += 1;
        continue;
      }
      queuedBytes -= appendQueue.splice(i, 1)[0].bytes.byteLength;
      dropped += 1;
    }
    if (dropped) debugLogger('MSE: queue overflow, dropped packets:', dropped);
  }

  async function readerLoop(): Promise<void> {
    try {
      while (true) {
        const { value, done } = await streamReader.read();
        if (done || value == null) return;
        appendQueue.push(value);
        queuedBytes += value.bytes.byteLength;
        limitQueue();
        processQueue();
      }
    } catch (err) {
      debugLogger(err);
    }
  }

  function onSourceBufferUpdateEnd(): void {
    processQueue();
  }

  /**
   * Stops playback on an error that reconnecting cannot fix. onWsClose is not
   * called on purpose: clients reconnect from it and would loop forever.
   */
  function failPlayback(message: string): void {
    showOverlay(message);
    appendQueue.length = 0;
    queuedBytes = 0;
    if (webSocket) {
      webSocket.onmessage = null;
      webSocket.onclose = null;
      webSocket.close(1000);
      webSocket = null;
    }
  }

  /** The codec must, or is asked to, be decoded in software. */
  function needsCanvas(codec: string | null | undefined): boolean {
    if (!options.softwareDecoder || !canDecodeInSoftware(codec)) return false;
    return options.softwareDecoder === 'force' || !isMseTypeSupported(`video/mp4; codecs="${codec}"`);
  }

  /** Returns false if the canvas cannot be used. */
  function startCanvasPlayback(): boolean {
    try {
      canvasPlayback = createCanvasPlayback(ctx, {
        isLive: true,
        onError: (message) => {
          canvasPlayback = null;
          failPlayback(`Failed to decode video: ${message}`);
        },
      });
      return true;
    } catch (e) {
      debugLogger('MSE: software decoder is not available', e);
      return false;
    }
  }

  function openSourceBuffer(mimeCodec: string): boolean {
    try {
      MSESourceBuffer = MSE!.addSourceBuffer(mimeCodec);
    } catch (e) {
      debugLogger('MSE: addSourceBuffer failed', e);
      failPlayback('Failed to initialize video playback.');
      return false;
    }
    currentMimeCodec = mimeCodec;
    MSESourceBuffer.mode = 'segments';
    try {
      MSE!.duration = Infinity;
    } catch (e) {
      /* Firefox may reject on empty MediaSource */
      debugLogger('MSE: set duration failed', e);
    }
    MSESourceBuffer.addEventListener('updateend', onSourceBufferUpdateEnd);
    MSESourceBuffer.addEventListener('error', (e) => {
      debugLogger('MSE: SourceBuffer error', e);
    });
    void readerLoop();
    return true;
  }

  function readPacket(packet: Packet): void {
    if (video.buffered.length > 0 && video.currentTime > 0) {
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
    streamController?.enqueue(packet);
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
				if (canvasPlayback) {
					if (!(data instanceof ArrayBuffer)) return;
					const probe = probeMp4(data);
					const native =
						probe.kind === 'init' &&
						!!probe.codecs &&
						!needsCanvas(probe.codecs) &&
						isMseTypeSupported(`video/mp4; codecs="${probe.codecs}"`);
					if (!native) {
						canvasPlayback.push(data);
						return;
					}
					// The stream switched to a codec the browser plays itself.
					debugLogger('MSE: codec changed to', probe.codecs, 'leaving the software decoder');
					canvasPlayback.destroy();
					canvasPlayback = null;
				}
				if (data instanceof ArrayBuffer) {
					const probeResult = probeMp4(data);
					switch (probeResult.kind) {
						case 'init': {
							const codec = probeResult.codecs;
							const tkhdBefore = readTkhdDimensions(data);
							const patched = patchInitSegmentTkhd(data);
							const tkhdAfter = readTkhdDimensions(patched);
							debugLogger('init segment', {
								probeResult,
								byteLength: data.byteLength,
								firstBoxes: listTopBoxes(data),
								tracks: listTracks(data),
								ftyp: inspectFtyp(data),
								hasMvex: hasBoxInMoov(data, 'mvex'),
								tkhdBefore,
								tkhdAfter,
								tkhdPatched: patched !== data,
								hex: toHexDump(data, 690),
							});
              if (MSE) {
                const mimeCodec = `video/mp4; codecs="${codec}"`;
                const supported = !!codec && isMseTypeSupported(mimeCodec);
                if (needsCanvas(codec)) {
                  debugLogger('MSE: decoding in software', mimeCodec);
                  if (startCanvasPlayback()) {
                    canvasPlayback!.push(data);
                    return;
                  }
                }
                if (!supported) {
                  debugLogger('MSE: unsupported codec', mimeCodec);
                  failPlayback(
                    `Your browser does not support this codec: ${codec ?? 'unknown'}. Please use a modern browser.`
                  );
                  return;
                }
                // A repeated init segment reuses the SourceBuffer; a codec change
                // is applied in processQueue, after the packets queued before it.
                if (!MSESourceBuffer && !openSourceBuffer(mimeCodec)) return;
                readPacket({ bytes: patched, mimeCodec });
              }

							break;
						}
						case 'media':
							readPacket({ bytes: data });
							break;
						default:
							console.warn('unsupported kind', probeResult);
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
  video.addEventListener('timeupdate', processQueue);

  return {
    getCanvasPlayback: () => canvasPlayback,
    destroy() {
      canvasPlayback?.destroy();
      canvasPlayback = null;
      video.removeEventListener('timeupdate', processQueue);
      if (webSocket) {
        webSocket.onerror = null;
        webSocket.onopen = null;
        webSocket.onmessage = null;
        webSocket.onclose = null;
        webSocket.close(1000);
        webSocket = null;
      }
      streamController?.close();
      streamController = null;
      void streamReader.cancel();
      currentMimeCodec = null;
      appendQueue.length = 0;
      queuedBytes = 0;
      MSESourceBuffer = null;
      MSE = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.removeAttribute('src');
      video.load();
    },
  };
}
