import {createSoftwareDecoder, type SoftwareDecoder} from './decoders';
import {Fmp4Demuxer, type Sample, type VideoTrack} from './fmp4-demuxer';
import type {DecodedFrame, DecoderRequest, DecoderResponse} from './messages';

const scope = self as unknown as {
	onmessage: ((event: MessageEvent<DecoderRequest>) => void) | null;
	postMessage(message: DecoderResponse, transfer?: Transferable[]): void;
};

/** Decoded frames waiting on the page; 1080p takes about 6 MB each. */
const MAX_FRAMES_AHEAD = 6;
const MAX_QUEUE_BYTES = 100 * 1024 * 1024;
/** Consecutive failures after which the stream is considered undecodable. */
const MAX_ERRORS = 50;

type Job = {sample: Sample} | {track: VideoTrack} | {eos: true};

const demuxer = new Fmp4Demuxer();
let jobs: Job[] = [];
let queuedBytes = 0;
let framesAhead = 0;
let baseUrl = '';
let isLive = true;
let paused = false;
let busy = false;
let failed = false;
let errors = 0;
let needKey = true;
let decoder: SoftwareDecoder | null = null;
let track: VideoTrack | null = null;
/** Track of the newest init segment, decoded or still queued. */
let lastTrack: VideoTrack | null = null;
let queueFull = false;
let epoch = 0;

const log = (message: string) => scope.postMessage({type: 'log', message});

function fail(message: string): void {
	failed = true;
	jobs = [];
	scope.postMessage({type: 'error', message});
}

/** Drops everything before the newest keyframe. Returns false if there is none. */
function skipToLastKey(): boolean {
	let last = -1;
	jobs.forEach((job, i) => {
		if ('sample' in job && job.sample.isKey) last = i;
	});
	if (last <= 0) return false;
	const config = jobs.slice(0, last).filter(job => 'track' in job).slice(-1);
	jobs = [...config, ...jobs.slice(last)];
	queuedBytes = jobs.reduce((sum, job) => sum + ('sample' in job ? job.sample.data.length : 0), 0);
	return true;
}

function sameDecoderConfig(a: VideoTrack, b: VideoTrack): boolean {
	return (
		a.codec === b.codec &&
		a.fullRange === b.fullRange &&
		a.config.length === b.config.length &&
		a.config.every((byte, i) => byte === b.config[i])
	);
}

/** Recordings are never dropped: the page asks the server to wait instead. */
function updateQueueFull(): void {
	if (isLive) return;
	const full = queueFull ? queuedBytes > MAX_QUEUE_BYTES / 2 : queuedBytes > MAX_QUEUE_BYTES;
	if (full === queueFull) return;
	queueFull = full;
	scope.postMessage({type: 'queue', full});
}

function emit(frame: DecodedFrame): void {
	framesAhead += 1;
	const buffers = new Set([frame.y.buffer, frame.u.buffer, frame.v.buffer] as ArrayBuffer[]);
	scope.postMessage({type: 'frame', frame}, [...buffers]);
}

async function runJob(job: Job): Promise<void> {
	if ('eos' in job) {
		let pictures: ReturnType<SoftwareDecoder['flush']> = [];
		try {
			pictures = decoder?.flush() ?? [];
		} catch (e) {
			log(`flush error: ${(e as Error).message}`);
		}
		for (const picture of pictures) {
			emit({...picture, fullRange: track!.fullRange, backlog: 0, decodeTime: 0, epoch});
		}
		scope.postMessage({type: 'ended', epoch});
		return;
	}
	if ('track' in job) {
		decoder?.destroy();
		decoder = null;
		track = job.track;
		needKey = true;
		decoder = await createSoftwareDecoder(track, baseUrl);
		return;
	}
	const {sample} = job;
	queuedBytes -= sample.data.length;
	updateQueueFull();
	if (!decoder || (needKey && !sample.isKey)) return;
	needKey = false;
	const started = performance.now();
	try {
		const pictures = decoder.decode(sample);
		const decodeTime = performance.now() - started;
		errors = 0;
		for (const picture of pictures) {
			emit({...picture, fullRange: track!.fullRange, backlog: jobs.length, decodeTime, epoch});
		}
	} catch (e) {
		errors += 1;
		log(`decode error: ${(e as Error).message}`);
		// A trap leaves the WASM instance unusable.
		if (e instanceof WebAssembly.RuntimeError || errors >= MAX_ERRORS) throw e;
		needKey = true;
	}
}

async function run(): Promise<void> {
	if (busy) return;
	busy = true;
	try {
		while (jobs.length && !paused && !failed && framesAhead < MAX_FRAMES_AHEAD) {
			await runJob(jobs.shift()!);
			// Let messages in: release, skip and new data.
			await new Promise(resolve => setTimeout(resolve, 0));
		}
	} catch (e) {
		fail((e as Error).message || String(e));
	}
	busy = false;
}

scope.onmessage = ({data: message}) => {
	if (failed) return;
	switch (message.type) {
		case 'init':
			baseUrl = message.baseUrl;
			isLive = message.isLive;
			break;
		case 'data': {
			const {isInit, samples} = demuxer.push(new Uint8Array(message.bytes));
			if (isInit) {
				if (!demuxer.track) return fail('no H.265 or AV1 video track');
				// Servers may repeat the init segment; keep the decoder and its reordered pictures.
				if (!lastTrack || !sameDecoderConfig(lastTrack, demuxer.track)) jobs.push({track: demuxer.track});
				lastTrack = demuxer.track;
			}
			for (const sample of samples) {
				jobs.push({sample});
				queuedBytes += sample.data.length;
			}
			if (isLive && (paused || queuedBytes > MAX_QUEUE_BYTES)) skipToLastKey();
			updateQueueFull();
			break;
		}
		case 'release':
			framesAhead -= message.count;
			break;
		case 'skip':
			if (skipToLastKey()) log('decoder is too slow, skipped to the newest keyframe');
			break;
		case 'pause':
			paused = message.paused;
			break;
		case 'seek':
			// The decoder may hold pictures of the old position: start a new one.
			epoch = message.epoch;
			jobs = lastTrack ? [{track: lastTrack}] : [];
			queuedBytes = 0;
			framesAhead = 0;
			needKey = true;
			decoder?.destroy();
			decoder = null;
			demuxer.reset();
			updateQueueFull();
			break;
		case 'eos':
			jobs.push({eos: true});
			break;
	}
	void run();
};
