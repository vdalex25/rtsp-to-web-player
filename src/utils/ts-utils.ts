/**
 * MPEG-TS timestamp sanitizer.
 *
 * Some NVR/camera recordings contain PES packets whose DTS jumps backwards
 * inside a segment. Shaka's TS transmuxer computes sample duration as
 * `nextDts - dts`, so a backwards jump produces a negative duration that is
 * written into the MP4 `trun` box as uint32 (~2^32 ticks ≈ 13.3 hours),
 * blowing up the buffered range and the media duration.
 *
 * This utility rewrites PTS/DTS in place so that DTS is strictly increasing
 * per elementary stream (PID). Frames after a backwards jump are shifted
 * forward so they follow the previous frame with the last known frame delta.
 */

const TS_PACKET_SIZE = 188;
const SYNC_BYTE = 0x47;
const MAX_TS = 8589934592; // 2^33
const HALF_TS = 4294967296; // 2^32

interface PidState {
  lastDts: number;
  lastDelta: number;
  offset: number;
}

function readTimestamp(d: Uint8Array, o: number): number {
  return (
    (d[o] & 0x0e) * 536870912 + // << 29
    d[o + 1] * 4194304 + // << 22
    (d[o + 2] & 0xfe) * 16384 + // << 14
    d[o + 3] * 128 + // << 7
    (d[o + 4] & 0xfe) / 2
  );
}

function writeTimestamp(d: Uint8Array, o: number, value: number): void {
  const v = ((value % MAX_TS) + MAX_TS) % MAX_TS;
  const prefix = d[o] & 0xf0; // keep '0010'/'0011'/'0001' marker bits
  const hi = Math.floor(v / 1073741824); // bits 32..30
  const mid = Math.floor(v / 32768) & 0x7fff; // bits 29..15
  const lo = v % 32768; // bits 14..0
  d[o] = prefix | (hi << 1) | 0x01;
  d[o + 1] = mid >> 7;
  d[o + 2] = ((mid & 0x7f) << 1) | 0x01;
  d[o + 3] = lo >> 7;
  d[o + 4] = ((lo & 0x7f) << 1) | 0x01;
}

/** Signed difference a - b on the 33-bit PTS/DTS clock. */
function tsDiff(a: number, b: number): number {
  let diff = (a - b) % MAX_TS;
  if (diff > HALF_TS) diff -= MAX_TS;
  else if (diff < -HALF_TS) diff += MAX_TS;
  return diff;
}

export function isMpegTs(data: Uint8Array): boolean {
  return (
    data.length >= TS_PACKET_SIZE * 2 &&
    data[0] === SYNC_BYTE &&
    data[TS_PACKET_SIZE] === SYNC_BYTE
  );
}

/**
 * Makes DTS strictly monotonic per PID by modifying the buffer in place.
 * Returns the number of PES packets whose timestamps were adjusted.
 */
export function fixNonMonotonicTsTimestamps(data: Uint8Array): number {
  if (!isMpegTs(data)) return 0;

  const states = new Map<number, PidState>();
  let fixed = 0;

  for (let p = 0; p + TS_PACKET_SIZE <= data.length; p += TS_PACKET_SIZE) {
    if (data[p] !== SYNC_BYTE) break;

    const payloadUnitStart = (data[p + 1] & 0x40) !== 0;
    if (!payloadUnitStart) continue;

    const pid = ((data[p + 1] & 0x1f) << 8) | data[p + 2];
    const afc = (data[p + 3] >> 4) & 0x03;
    if (!(afc & 0x01)) continue; // no payload

    let o = p + 4;
    if (afc & 0x02) o += 1 + data[p + 4];

    const end = p + TS_PACKET_SIZE;
    // PES header with PTS+DTS needs 19 bytes
    if (o + 14 > end) continue;
    if (data[o] !== 0 || data[o + 1] !== 0 || data[o + 2] !== 1) continue;

    const streamId = data[o + 3];
    const isAudio = streamId >= 0xc0 && streamId <= 0xdf;
    const isVideo = streamId >= 0xe0 && streamId <= 0xef;
    if (!isAudio && !isVideo) continue;

    const ptsDtsFlags = data[o + 7] >> 6;
    if (!(ptsDtsFlags & 0x02)) continue; // no PTS

    const ptsOff = o + 9;
    const hasDts = ptsDtsFlags === 0x03;
    const dtsOff = o + 14;
    if (hasDts && dtsOff + 5 > end) continue;

    const pts = readTimestamp(data, ptsOff);
    const dts = hasDts ? readTimestamp(data, dtsOff) : pts;

    let state = states.get(pid);
    if (!state) {
      states.set(pid, { lastDts: dts, lastDelta: 0, offset: 0 });
      continue;
    }

    let newDts = dts + state.offset;
    const delta = tsDiff(newDts, state.lastDts);

    if (delta < 0) {
      // DTS went backwards: shift this and following frames
      // so that they continue right after the previous frame.
      const step = state.lastDelta > 0 ? state.lastDelta : isVideo ? 3600 : 1920;
      const shift = step - delta;
      state.offset += shift;
      newDts += shift;
      writeTimestamp(data, ptsOff, pts + state.offset);
      if (hasDts) writeTimestamp(data, dtsOff, dts + state.offset);
      fixed++;
    } else {
      if (state.offset !== 0) {
        writeTimestamp(data, ptsOff, pts + state.offset);
        if (hasDts) writeTimestamp(data, dtsOff, dts + state.offset);
        fixed++;
      }
      if (delta > 0) state.lastDelta = delta;
    }

    state.lastDts = newDts;
  }

  return fixed;
}
