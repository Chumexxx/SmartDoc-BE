import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { EgressClient, EgressStatus, EncodedFileOutput, EncodedFileType, S3Upload, WebhookReceiver } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { livekitConfigured } from './livekit.js';

/** What the webhook tells us about a recording that finished. */
export interface RecordingResult {
  egressId: string;
  ok: boolean;
  durationSec?: number;
  error?: string;
}

/**
 * Call recording. LiveKit records the room (audio-only for voice calls) to an S3-compatible bucket; when it finishes,
 * SmartDoc downloads the file, stores it encrypted like all other media, and deletes the bucket copy.
 * Behind an interface so tests (and environments without a bucket) don't touch LiveKit.
 */
export interface CallRecorder {
  readonly name: string;
  start(roomName: string, key: string, audioOnly: boolean): Promise<{ egressId: string }>;
  stop(egressId: string): Promise<void>;
  fetch(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
  /** Verify and parse a LiveKit webhook. Returns null for anything that isn't a finished recording. */
  parseWebhook(body: string, authHeader: string | undefined): Promise<RecordingResult | null>;
}

class NoRecorder implements CallRecorder {
  readonly name = 'none';
  async start(): Promise<{ egressId: string }> {
    throw new Error('Recording is not configured');
  }
  async stop() {}
  async fetch(): Promise<Buffer> {
    throw new Error('Recording is not configured');
  }
  async remove() {}
  async parseWebhook() {
    return null;
  }
}

const NS_PER_SECOND = 1_000_000_000n;

class LiveKitRecorder implements CallRecorder {
  readonly name = 'livekit';
  private egress = new EgressClient(env.LIVEKIT_URL.replace(/^ws/, 'http'), env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  private webhooks = new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  private s3 = new S3Client({
    region: env.RECORDING_S3_REGION,
    ...(env.RECORDING_S3_ENDPOINT ? { endpoint: env.RECORDING_S3_ENDPOINT, forcePathStyle: true } : {}),
    credentials: { accessKeyId: env.RECORDING_S3_ACCESS_KEY, secretAccessKey: env.RECORDING_S3_SECRET },
  });

  async start(roomName: string, key: string, audioOnly: boolean) {
    const output = new EncodedFileOutput({
      // MP4 (AAC audio) plays everywhere, including iPhones.
      fileType: EncodedFileType.MP4,
      filepath: key,
      disableManifest: true,
      output: {
        case: 's3',
        value: new S3Upload({
          bucket: env.RECORDING_S3_BUCKET,
          region: env.RECORDING_S3_REGION,
          endpoint: env.RECORDING_S3_ENDPOINT,
          accessKey: env.RECORDING_S3_ACCESS_KEY,
          secret: env.RECORDING_S3_SECRET,
          forcePathStyle: !!env.RECORDING_S3_ENDPOINT,
        }),
      },
    });
    const info = await this.egress.startRoomCompositeEgress(roomName, output, { audioOnly, layout: 'speaker' });
    return { egressId: info.egressId };
  }

  async stop(egressId: string) {
    await this.egress.stopEgress(egressId);
  }

  async fetch(key: string) {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: env.RECORDING_S3_BUCKET, Key: key }));
    if (!res.Body) throw new Error('Recording file is empty');
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async remove(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: env.RECORDING_S3_BUCKET, Key: key }));
  }

  async parseWebhook(body: string, authHeader: string | undefined) {
    const event = await this.webhooks.receive(body, authHeader); // throws if the signature is wrong
    if (event.event !== 'egress_ended' || !event.egressInfo) return null;
    const info = event.egressInfo;
    const file = info.fileResults[0];
    return {
      egressId: info.egressId,
      ok: info.status === EgressStatus.EGRESS_COMPLETE && !!file,
      durationSec: file ? Number(file.duration / NS_PER_SECOND) : undefined,
      error: info.error || undefined,
    };
  }
}

export const recordingConfigured = () => livekitConfigured() && !!(env.RECORDING_S3_BUCKET && env.RECORDING_S3_ACCESS_KEY && env.RECORDING_S3_SECRET);

let recorder: CallRecorder = recordingConfigured() ? new LiveKitRecorder() : new NoRecorder();
export const getRecorder = () => recorder;
export const setRecorder = (r: CallRecorder) => {
  recorder = r;
};
