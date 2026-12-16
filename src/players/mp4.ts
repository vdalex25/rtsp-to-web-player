import type { PlayerContext, PlayerController } from './types';

export function initMp4Player(ctx: PlayerContext, source: string): PlayerController {
  const { video } = ctx;
  video.src = source;
  return {
    destroy() {
      video.removeAttribute('src');
      video.load();
    },
  };
}
