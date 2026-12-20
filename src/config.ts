import type {RTSPtoWEBPlayerOptions} from '../types/rtsp-to-web-player';

export const defaultOptions: Required<RTSPtoWEBPlayerOptions> = {
	parentElement: null,
	source: null,
	controls: true,
	muted: true,
	autoplay: true,
	loop: false,
	hlsjsconfig: {},
	shakaconfig: {},
	playback: null,
	webrtcconfig: {
		iceServers: [
			{urls: ['stun:stun.l.google.com:19302']},
		],
		sdpSemantics: 'unified-plan',
		bundlePolicy: 'max-compat',
	} as RTCConfiguration,
	debug: false,
	mux: null,
	softwareDecoder: true,
	decoderPath: null,
	onResolutionChange: null,
	latency: null,
	onWsClose: null,
};
