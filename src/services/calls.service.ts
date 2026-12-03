import { randomUUID } from 'node:crypto';
import type { Call, Encounter, User } from '@prisma/client';
import { badRequest, conflict, forbidden, notFound, unavailable } from '../errors/app-error.js';
import { isEncounterParticipant, loadAccessibleEncounter } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { createCallToken } from '../integrations/livekit.js';
import { getRecorder } from '../integrations/call-recorder.js';
import { putObject } from '../integrations/storage.js';
import { reportError } from '../integrations/sentry.js';
import { emitToUser } from '../realtime/socket.js';
import { logger } from '../utils/logger.js';
import { notify } from './notifications.service.js';
import { postMessage, systemMessage } from './messages.service.js';
import { clinicalRepository as repo } from '../repositories/clinical.repository.js';
import { encountersRepository } from '../repositories/encounters.repository.js';
import { SYSTEM, type RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
import { createMagicLink, reachable, sendToPatient } from './whatsapp-outbound.service.js';
import { whatsappRepository } from '../repositories/whatsapp.repository.js';

const displayName = (u: Pick<User, 'role' | 'firstName' | 'lastName'>) => (u.role === 'DOCTOR' ? `Dr ${u.firstName} ${u.lastName}` : u.firstName);

type CallWithEncounter = Call & { encounter: Encounter };

/** Where LiveKit writes a call's recording in the bucket (moved into encrypted storage once finished). */
const recordingKey = (callId: string) => `call-recordings/${callId}.mp4`;
const recordingAvailable = () => getRecorder().name !== 'none';

export const recordingState = (call: Call) => ({
  callId: call.id,
  available: recordingAvailable(),
  status: call.recordingStatus,
  requestedById: call.recordingRequestedById,
});

const participants = (call: CallWithEncounter) => [call.encounter.patientId, call.encounter.doctorId].filter((x): x is string => !!x);

function broadcastRecording(call: CallWithEncounter) {
  for (const id of participants(call)) emitToUser(id, 'call:recording', recordingState(call));
}

/** A call the signed-in user is in, and which is still going. */
async function liveCall(auth: AuthContext, callId: string) {
  const call = await repo.callWithEncounter(callId);
  if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
  if (call.endedAt) throw badRequest('This call has ended');
  return call;
}

const consentField = (call: CallWithEncounter, userId: string) => (call.encounter.patientId === userId ? 'patientConsentAt' : 'doctorConsentAt');

/** Voice and video calls (LiveKit) between the two people in an open consultation. */
export const callsService = {
  /** Start a call and ring the other participant (in-app and by high-priority push). */
  async start(auth: AuthContext, meta: RequestMeta, encounterId: string, type: 'AUDIO' | 'VIDEO') {
    const e = await loadAccessibleEncounter(auth, encounterId);
    if (!isEncounterParticipant(auth, e) || !e.doctorId) throw forbidden();
    if (e.status !== 'WITH_DOCTOR') throw badRequest('Calls are available once the doctor has joined');
    const me = await repo.user(auth.userId);
    const call = await repo.createCall({ encounterId: e.id, roomName: `enc_${e.id}_${randomUUID().slice(0, 8)}`, type, startedById: auth.userId });
    const creds = await createCallToken(call.roomName, auth.userId, displayName(me));
    const otherId = e.patientId === auth.userId ? e.doctorId : e.patientId;
    emitToUser(otherId, 'call:incoming', { callId: call.id, encounterId: e.id, type, from: { id: me.id, name: me.role === 'DOCTOR' ? `Dr ${me.lastName}` : me.firstName } });
    await notify([otherId], { type: 'call.incoming', title: `Incoming ${type === 'VIDEO' ? 'video' : 'voice'} call`, body: 'Tap to answer in SmartDoc.', data: { callId: call.id, encounterId: e.id, callType: type } }, { urgent: true });
    // Patients who only use WhatsApp can't get the in-app ring: send them a link that opens the call in their browser.
    if (e.channel === 'WHATSAPP' && otherId === e.patientId) {
      const relay = await whatsappRepository.encounterForRelay(e.id);
      if (relay && reachable(relay.patient)) {
        const link = await createMagicLink(e.patientId, `/app/calls/${call.id}`);
        await sendToPatient(relay.patient, { kind: 'text', body: `📞 ${displayName(me)} is calling you (${type === 'VIDEO' ? 'video' : 'voice'} call). Tap to join in your browser: ${link}` });
      }
    }
    await audit(meta, { action: 'call.start', resourceType: 'call', resourceId: call.id, patientId: e.patientId, metadata: { type } });
    return { callId: call.id, roomName: call.roomName, type: call.type, ...creds, recording: recordingState(call) };
  },

  async join(auth: AuthContext, meta: RequestMeta, callId: string) {
    const call = await liveCall(auth, callId);
    const me = await repo.user(auth.userId);
    if (!call.answeredAt && call.startedById !== auth.userId) await repo.markCallAnswered(call.id);
    const creds = await createCallToken(call.roomName, auth.userId, displayName(me));
    await audit(meta, { action: 'call.join', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return { callId: call.id, roomName: call.roomName, type: call.type, ...creds, recording: recordingState(call) };
  },

  /** End or decline. Leaves a note in the chat ("call ended, N min" or "missed call"), and stops any recording. */
  async end(auth: AuthContext, callId: string) {
    const call = await repo.callWithEncounter(callId);
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (!call.endedAt) {
      await repo.markCallEnded(call.id);
      if (call.recordingStatus === 'RECORDING') await stopActiveRecording(call);
      else if (call.recordingStatus === 'REQUESTED') await repo.updateCall(call.id, { recordingStatus: 'DECLINED' });
      const mins = call.answeredAt ? Math.max(1, Math.round((Date.now() - call.answeredAt.getTime()) / 60_000)) : 0;
      const kind = call.type === 'VIDEO' ? 'video' : 'voice';
      await systemMessage(call.encounterId, call.answeredAt ? `${kind === 'video' ? 'Video' : 'Voice'} call ended (${mins} min).` : `Missed ${kind} call.`);
    }
    for (const id of participants(call)) emitToUser(id, 'call:ended', { callId: call.id });
    return { ok: true as const };
  },

  /**
   * Ask to record the call. Asking counts as the asker's consent; recording starts only when the other person agrees
   * on their own screen. One recording per call.
   */
  async requestRecording(auth: AuthContext, meta: RequestMeta, callId: string) {
    if (!recordingAvailable()) throw unavailable('RECORDING_UNAVAILABLE', 'Call recording is not set up on this server');
    const call = await liveCall(auth, callId);
    if (!call.answeredAt) throw badRequest('You can ask to record once the call has been answered');
    if (call.recordingStatus === 'REQUESTED') throw conflict('Recording has already been requested. Waiting for an answer.');
    if (call.recordingStatus === 'RECORDING') throw conflict('This call is already being recorded');
    if (call.recordingStatus === 'PROCESSING' || call.recordingStatus === 'SAVED') throw conflict('This call has already been recorded');
    const now = new Date();
    const updated = await repo.updateCall(call.id, {
      recordingStatus: 'REQUESTED',
      recordingRequestedById: auth.userId,
      patientConsentAt: consentField(call, auth.userId) === 'patientConsentAt' ? now : null,
      doctorConsentAt: consentField(call, auth.userId) === 'doctorConsentAt' ? now : null,
    });
    broadcastRecording({ ...call, ...updated });
    await audit(meta, { action: 'call.recording.request', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return recordingState(updated);
  },

  /** The other person agrees (recording starts) or declines. */
  async respondToRecording(auth: AuthContext, meta: RequestMeta, callId: string, agree: boolean) {
    const call = await liveCall(auth, callId);
    if (call.recordingStatus !== 'REQUESTED') throw badRequest('There is no recording request to answer');
    if (call.recordingRequestedById === auth.userId) throw forbidden('Waiting for the other person to agree');

    if (!agree) {
      const updated = await repo.updateCall(call.id, { recordingStatus: 'DECLINED' });
      broadcastRecording({ ...call, ...updated });
      await audit(meta, { action: 'call.recording.decline', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
      return recordingState(updated);
    }

    await repo.updateCall(call.id, { [consentField(call, auth.userId)]: new Date() });
    let egressId: string;
    try {
      ({ egressId } = await getRecorder().start(call.roomName, recordingKey(call.id), call.type === 'AUDIO'));
    } catch (err) {
      logger.error({ err, callId: call.id }, 'Could not start call recording');
      reportError(err, { extra: { feature: 'call-recording' } });
      const failed = await repo.updateCall(call.id, { recordingStatus: 'FAILED' });
      broadcastRecording({ ...call, ...failed });
      throw unavailable('RECORDING_FAILED', 'Recording could not start. The call continues without it.');
    }
    const updated = await repo.updateCall(call.id, { recordingStatus: 'RECORDING', recordingEgressId: egressId, recordingStartedAt: new Date() });
    await systemMessage(call.encounterId, 'This call is being recorded. Both of you agreed, and either of you can stop the recording at any time.');
    broadcastRecording({ ...call, ...updated });
    await audit(meta, { action: 'call.recording.start', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return recordingState(updated);
  },

  /** Either person can stop the recording at any time. */
  async stopRecording(auth: AuthContext, meta: RequestMeta, callId: string) {
    const call = await repo.callWithEncounter(callId);
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (call.recordingStatus !== 'RECORDING') return recordingState(call);
    const updated = await stopActiveRecording(call);
    await audit(meta, { action: 'call.recording.stop', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return recordingState(updated);
  },

  /**
   * LiveKit webhook: a recording finished. Move the file into SmartDoc's encrypted storage, post it in the
   * consultation, and delete the copy in the bucket. Returns false if the webhook's signature is wrong.
   */
  async recordingWebhook(body: string, authHeader: string | undefined) {
    const result = await getRecorder()
      .parseWebhook(body, authHeader)
      .catch(() => undefined);
    if (result === undefined) return false;
    if (result) await saveRecording(result.egressId, result.ok, result.durationSec, result.error);
    return true;
  },
};

async function stopActiveRecording(call: CallWithEncounter) {
  if (call.recordingEgressId) {
    await getRecorder()
      .stop(call.recordingEgressId)
      .catch((err: unknown) => logger.warn({ err, callId: call.id }, 'Stopping the recording failed (it may already have ended)'));
  }
  const updated = await repo.updateCall(call.id, { recordingStatus: 'PROCESSING', recordingEndedAt: new Date() });
  await systemMessage(call.encounterId, 'Recording stopped. It will appear here once it has been saved.');
  broadcastRecording({ ...call, ...updated });
  return updated;
}

async function saveRecording(egressId: string, ok: boolean, durationSec: number | undefined, error: string | undefined) {
  const call = await repo.callByRecording(egressId);
  if (!call || call.recordingStatus === 'SAVED') return; // not ours, or a repeated webhook
  const key = recordingKey(call.id);
  const fail = async (reason: unknown) => {
    logger.error({ err: reason, callId: call.id }, 'Call recording could not be saved');
    reportError(reason instanceof Error ? reason : new Error(String(reason)), { extra: { feature: 'call-recording', callId: call.id } });
    const failed = await repo.updateCall(call.id, { recordingStatus: 'FAILED' });
    await systemMessage(call.encounterId, 'The call recording could not be saved.');
    broadcastRecording({ ...call, ...failed });
  };
  if (!ok) return fail(error ?? 'Recording did not complete');

  try {
    const data = await getRecorder().fetch(key);
    const video = call.type === 'VIDEO';
    const attachment = await encountersRepository.createAttachment({
      ownerId: call.startedById,
      encounterId: call.encounterId,
      storageKey: await putObject(data),
      mimeType: video ? 'video/mp4' : 'audio/mp4',
      sizeBytes: data.length,
      durationSec,
    });
    const mins = durationSec ? Math.max(1, Math.round(durationSec / 60)) : null;
    await postMessage({
      encounterId: call.encounterId,
      senderType: 'SYSTEM',
      type: video ? 'VIDEO' : 'VOICE_NOTE',
      text: `Recording of the ${video ? 'video' : 'voice'} call${mins ? ` (${mins} min)` : ''}`,
      attachmentId: attachment.id,
    });
    const saved = await repo.updateCall(call.id, { recordingStatus: 'SAVED', recordingAttachmentId: attachment.id });
    broadcastRecording({ ...call, ...saved });
    await audit(SYSTEM, { action: 'call.recording.saved', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId, metadata: { attachmentId: attachment.id } });
  } catch (err) {
    return fail(err);
  }
  // Only the encrypted copy is kept.
  await getRecorder()
    .remove(key)
    .catch((err: unknown) => logger.warn({ err, callId: call.id }, 'Could not delete the recording from the bucket'));
}
