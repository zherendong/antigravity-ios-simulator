// H.264 decoding with WebCodecs: a decoder per stream (a foldable streams each of its screens).

import type { FoldScreen } from '../shared/types.js';
import { showToast } from './dom.js';
import { snapshot } from './session.js';
import { drawLastFrame, keepFrame, notePaintedFrame, shownFrame } from './frames.js';
import type { FrameKey } from './frames.js';
import { startTransport, transportGen, ws } from './transport.js';
import { paintModelFace } from './fold.js';
import { isScreenFrozen } from './inspect.js';

// H.264 live video (WebCodecs). Image frames remain for the MCP polling fallback and hosts without WebCodecs.
export let h264Supported = false;

/**
 * An H.264 stream and its decoder: the device's screen, or one of a foldable's two (the server streams both, so a
 * screen lighting up during a fold shows at once).
 */
interface VideoChannel { gen: number; udid: string; screen?: FoldScreen; config: VideoDecoderConfig; decoder: VideoDecoder | null; needsKey: boolean }

export const videoChannels = new Map<FrameKey, VideoChannel>();

let videoErrorTimes: number[] = [];

// --- H.264 video (WebCodecs) ---
/** Whether this pane can decode H.264, found out once as it starts. */
export async function initVideoSupport() {
  h264Supported = await detectH264();
}

async function detectH264(): Promise<boolean> {
  try {
    if (typeof VideoDecoder === 'undefined') return false;
    // High profile level 5.2: what the helper produces for a full-size phone screen at up to 120 fps.
    const res = await VideoDecoder.isConfigSupported({ codec: 'avc1.640034', optimizeForLatency: true });
    return Boolean(res.supported);
  } catch {
    return false;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function closeVideoDecoders() {
  for (const channel of videoChannels.values()) {
    try { channel.decoder?.close(); } catch {}
  }
  videoChannels.clear();
}

/** Ask the server for a keyframe of one stream (a foldable screen's), or of all, e.g. after a decoder lost sync. */
export function requestKeyframe(screen?: FoldScreen) {
  if (videoChannels.size > 0 && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'request_keyframe', ...(screen ? { screen } : {}) }));
  }
}

export function configureVideo(gen: number, msg: any) {
  const screen: FoldScreen | undefined = msg.screen === 'cover' || msg.screen === 'inner' ? msg.screen : undefined;
  const key: FrameKey = screen ?? 'main';
  try { videoChannels.get(key)?.decoder?.close(); } catch {}
  const channel: VideoChannel = {
    gen,
    udid: String(msg.udid),
    screen,
    config: {
      codec: String(msg.codec),
      description: base64ToBytes(String(msg.description)),
      codedWidth: Number(msg.width),
      codedHeight: Number(msg.height),
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    },
    decoder: null,
    needsKey: true,
  };
  videoChannels.set(key, channel);
  createVideoDecoder(channel);
}

function createVideoDecoder(channel: VideoChannel) {
  const decoder = new VideoDecoder({
    output: (frame) => paintVideoFrame(channel, frame),
    error: () => {
      if (channel.decoder !== decoder) return;
      channel.decoder = null;
      const now = Date.now();
      videoErrorTimes = [...videoErrorTimes.filter((t) => now - t < 10_000), now];
      if (videoErrorTimes.length >= 3) {
        // Keeps failing: reconnect without H.264 so the server sends image frames instead.
        h264Supported = false;
        showToast('Video decoding failed; switching to image frames');
        startTransport();
        return;
      }
      createVideoDecoder(channel);
      requestKeyframe(channel.screen);
    },
  });
  decoder.configure(channel.config);
  channel.decoder = decoder;
  channel.needsKey = true;
}

export function decodeVideoChunk(gen: number, udid: string, screen: FoldScreen | undefined, key: boolean, timestamp: number, data: Uint8Array) {
  const channel = videoChannels.get(screen ?? 'main');
  const decoder = channel?.decoder;
  if (!channel || !decoder || channel.gen !== gen || channel.udid !== udid) return;
  if (channel.needsKey && !key) return;
  if (!key && decoder.decodeQueueSize > 6) {
    // Decoder is behind: skip to the next keyframe rather than show ever-older frames.
    channel.needsKey = true;
    requestKeyframe(channel.screen);
    return;
  }
  channel.needsKey = false;
  decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
}

function paintVideoFrame(channel: VideoChannel, frame: VideoFrame) {
  let kept = false;
  try {
    // While Inspect/Annotate freeze the picture, keep decoding (so the decoder stays in sync) but do not paint.
    if (channel.gen !== transportGen || (snapshot?.activeUdid && channel.udid !== snapshot.activeUdid) || isScreenFrozen()) return;
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    keepFrame(channel.screen ?? 'main', { source: frame, sourceWidth: width, sourceHeight: height, turn: 0 });
    kept = true;
    if (shownFrame()?.source !== frame) {
      // The other screen of a foldable: its face of the model shows it (a screen lighting up during a fold).
      if (channel.screen) paintModelFace(channel.screen);
      return;
    }
    notePaintedFrame(channel.udid, width, height);  // may resize the screen box first
    drawLastFrame();
  } finally {
    if (!kept) frame.close();
  }
}
