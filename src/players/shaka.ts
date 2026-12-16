import shaka from 'shaka-player';
import type { PlayerContext, PlayerController } from './types';
import { fixNonMonotonicTsTimestamps } from '../utils/ts-utils';

export function initShakaPlayer(ctx: PlayerContext, source: string): PlayerController {
  const { video, options, showOverlay, debugLogger } = ctx;

  shaka.polyfill.installAll();

  if (!shaka.Player.isBrowserSupported()) {
    showOverlay('Shaka Player is not supported in this browser.');
    return { destroy() {} };
  }

  const player = new shaka.Player();
  player.attach(video);

  const { mimeType, ...shakaConfig } = options.shakaconfig ?? {};
  if (Object.keys(shakaConfig).length) {
    player.configure(shakaConfig as shaka.extern.PlayerConfiguration);
  }

  let emptyPlaylistDetected = false;

  player.getNetworkingEngine()!.registerResponseFilter((type, response) => {
    if (type === shaka.net.NetworkingEngine.RequestType.SEGMENT) {
      // Shaka's TS transmuxer turns backwards DTS jumps into ~13h sample
      // durations, so make TS timestamps monotonic before it sees them.
      const raw = response.data;
      const bytes = ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw);
      const fixed = fixNonMonotonicTsTimestamps(bytes);
      if (fixed) {
        debugLogger(`[shaka] fixed ${fixed} non-monotonic TS timestamps in ${response.uri}`);
      }
      return;
    }

    if (type === shaka.net.NetworkingEngine.RequestType.MANIFEST) {
      const text = new TextDecoder().decode(response.data as ArrayBuffer);
      const isHLS = text.trimStart().startsWith('#EXTM3U');
      const isMasterPlaylist = text.includes('#EXT-X-STREAM-INF');
      const hasSegments = text.includes('#EXTINF');

      if (isHLS && !isMasterPlaylist && !hasSegments) {
        emptyPlaylistDetected = true;
        showOverlay(
          `Playlist is empty! It looks like there is no archive for the requested time period. `
        );
      }
    }
  });

  player.addEventListener('error', (event: unknown) => {
    if (emptyPlaylistDetected) return;
    const err = (event as { detail?: { code?: number; message?: string; data?: unknown[] } }).detail;
    debugLogger('[shaka error]', err);

    if (err?.code === shaka.util.Error.Code.CONTENT_UNSUPPORTED_BY_BROWSER) {
      const mimeType = Array.isArray(err.data) ? (err.data[0] as string | undefined) : undefined;
      showOverlay(
        `Your browser does not support this codec${mimeType ? `: ${mimeType}` : ''}. Please use a modern browser.`
      );
      return;
    }

    showOverlay(`Playback error: ${err?.message ?? err?.code ?? 'Unknown error'}`);
  });

  player
    .load(source, undefined, mimeType as string | undefined)
    .catch((err: unknown) => {
      if (emptyPlaylistDetected) return;
      const e = err as { message?: string; code?: number };
      debugLogger('[shaka load error]', e);
      showOverlay(`Failed to load source: ${e?.message ?? e?.code ?? 'Unknown error'}`);
    });

  return {
    destroy() {
      player.destroy();
      video.removeAttribute('src');
      video.load();
    },
  };
}
