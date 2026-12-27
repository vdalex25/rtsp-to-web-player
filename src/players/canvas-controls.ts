/** Play/pause, time, seek bar and fullscreen over a canvas, where <video> controls do not work. */

const ICONS = {
	play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
	pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
	fullscreen:
		'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 14H5v5h5v-2H7zm-2-4h2V7h3V5H5zm12 7h-3v2h5v-5h-2zM14 5v2h3v3h2V5z"/></svg>',
};
/** Controls hide after this long without pointer movement while playing, ms. */
const HIDE_DELAY = 2500;

export interface ControlsState {
	paused: boolean;
	/** Seconds. */
	currentTime: number;
	duration: number;
}

export interface CanvasControls {
	update(state: ControlsState): void;
	destroy(): void;
}

function formatTime(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function createCanvasControls(
	container: HTMLElement,
	handlers: {
		togglePlay: () => void;
		seek: (time: number) => void;
		toggleFullscreen: () => void;
	},
): CanvasControls {
	const bar = document.createElement('div');
	bar.className = 'RTSPtoWEBPlayer-controls';

	const play = document.createElement('button');
	play.type = 'button';
	play.className = 'RTSPtoWEBPlayer-control';

	const time = document.createElement('span');
	time.className = 'RTSPtoWEBPlayer-time';

	const seek = document.createElement('input');
	seek.type = 'range';
	seek.className = 'RTSPtoWEBPlayer-seek';
	seek.min = '0';
	seek.step = 'any';
	seek.setAttribute('aria-label', 'Seek');

	const fullscreen = document.createElement('button');
	fullscreen.type = 'button';
	fullscreen.className = 'RTSPtoWEBPlayer-control';
	fullscreen.setAttribute('aria-label', 'Fullscreen');
	fullscreen.innerHTML = ICONS.fullscreen;

	bar.append(play, time, seek, fullscreen);
	container.append(bar);

	let state: ControlsState = {paused: true, currentTime: 0, duration: 0};
	let dragging = false;
	let hideTimer = 0;
	let shownPaused: boolean | null = null;

	const render = () => {
		if (shownPaused !== state.paused) {
			shownPaused = state.paused;
			play.innerHTML = state.paused ? ICONS.play : ICONS.pause;
			play.setAttribute('aria-label', state.paused ? 'Play' : 'Pause');
		}
		const current = dragging ? Number(seek.value) : state.currentTime;
		time.textContent = `${formatTime(current)} / ${formatTime(state.duration)}`;
		seek.max = String(state.duration || 0);
		if (!dragging) seek.value = String(state.currentTime);
		seek.style.setProperty('--progress', `${state.duration ? (current / state.duration) * 100 : 0}%`);
	};

	const show = () => {
		bar.classList.remove('RTSPtoWEBPlayer-controls--hidden');
		clearTimeout(hideTimer);
		if (!state.paused) {
			hideTimer = window.setTimeout(() => {
				if (!state.paused && !dragging) bar.classList.add('RTSPtoWEBPlayer-controls--hidden');
			}, HIDE_DELAY);
		}
	};

	const onPointer = () => show();
	const onClick = (event: MouseEvent) => {
		// A click on the picture toggles playback, as on <video>.
		if ((event.target as Element).classList.contains('RTSPtoWEBPlayer-canvas')) {
			handlers.togglePlay();
		}
	};
	container.addEventListener('pointermove', onPointer);
	container.addEventListener('pointerdown', onPointer);
	container.addEventListener('click', onClick);

	play.addEventListener('click', () => handlers.togglePlay());
	fullscreen.addEventListener('click', () => handlers.toggleFullscreen());
	seek.addEventListener('input', () => {
		dragging = true;
		render();
	});
	seek.addEventListener('change', () => {
		dragging = false;
		handlers.seek(Number(seek.value));
		show();
	});

	return {
		update(next) {
			const pausedChanged = next.paused !== state.paused;
			state = next;
			render();
			if (pausedChanged) show();
		},
		destroy() {
			clearTimeout(hideTimer);
			container.removeEventListener('pointermove', onPointer);
			container.removeEventListener('pointerdown', onPointer);
			container.removeEventListener('click', onClick);
			bar.remove();
		},
	};
}
