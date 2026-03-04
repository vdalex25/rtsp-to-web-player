import Hls from 'hls.js/dist/hls.light.min.js';
import type { PlayerContext, PlayerController } from './types';

export function initHlsPlayer(ctx: PlayerContext, source: string): PlayerController {
  const { video, options, showOverlay, debugLogger } = ctx;

  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = source;
    return {
      destroy() {
        video.removeAttribute('src');
        video.load();
      },
    };
  }

  if (!Hls.isSupported()) {
    console.warn('UNSUPPORTED MEDIA SOURCE');
    return { destroy() {} };
  }

  const hls = new Hls(options.hlsjsconfig);
  hls.on(Hls.Events.ERROR, (_event: string, data: unknown) => {
    const err = data as {
      error?: { name: string };
      mimeType?: string;
      details?: string;
      reason?: string;
    };
    if (err?.error?.name === 'NotSupportedError') {
      showOverlay(
        `Your browser does not support this codec: ${err?.mimeType}. Please use a modern browser.`
      );
      console.warn('No decoders for requested formats: ' + err?.mimeType);
    }
    if (err?.details === 'levelEmptyError') {
      showOverlay(
        `Playlist is empty! It looks like there is no archive for the requested time period. `
      );
      console.warn(err?.reason);
    }
  });
  hls.loadSource(source);
  hls.attachMedia(video);

  return {
    destroy() {
      hls.destroy();
      video.removeAttribute('src');
      video.load();
    },
  };
}
