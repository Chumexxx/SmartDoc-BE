import { randomUUID } from 'node:crypto';
import type { User } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { isEncounterParticipant, loadAccessibleEncounter } from '../../core/access/policies.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';
import { createCallToken } from '../../integrations/livekit.js';
import { emitToUser } from '../../realtime/socket.js';
import { notify } from '../notifications/notification.service.js';
import { systemMessage } from '../encounters/message.service.js';
import { clinicalRepository as repo } from './clinical.repository.js';

const displayName = (u: Pick<User, 'role' | 'firstName' | 'lastName'>) => (u.role === 'DOCTOR' ? `Dr ${u.firstName} ${u.lastName}` : u.firstName);

/** Voice and video calls (LiveKit) between the two people in an open consultation. */
export const callsService = {
  /** Start a call and ring the other participant (in-app and by high-priority push). */
  async start(auth: AuthContext, encounterId: string, type: 'AUDIO' | 'VIDEO') {
    const e = await loadAccessibleEncounter(auth, encounterId);
    if (!isEncounterParticipant(auth, e) || !e.doctorId) throw forbidden();
    if (e.status !== 'WITH_DOCTOR') throw badRequest('Calls are available once the doctor has joined');
    const me = await repo.user(auth.userId);
    const call = await repo.createCall({ encounterId: e.id, roomName: `enc_${e.id}_${randomUUID().slice(0, 8)}`, type, startedById: auth.userId });
    const creds = await createCallToken(call.roomName, auth.userId, displayName(me));
    const otherId = e.patientId === auth.userId ? e.doctorId : e.patientId;
    emitToUser(otherId, 'call:incoming', { callId: call.id, encounterId: e.id, type, from: { id: me.id, name: me.role === 'DOCTOR' ? `Dr ${me.lastName}` : me.firstName } });
    await notify([otherId], { type: 'call.incoming', title: `Incoming ${type === 'VIDEO' ? 'video' : 'voice'} call`, body: 'Tap to answer in SmartDoc.', data: { callId: call.id, encounterId: e.id, callType: type } }, { urgent: true });
    return { call, patientId: e.patientId, token: { callId: call.id, roomName: call.roomName, type: call.type, ...creds } };
  },

  async join(auth: AuthContext, callId: string) {
    const call = await repo.callWithEncounter(callId);
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (call.endedAt) throw badRequest('This call has ended');
    const me = await repo.user(auth.userId);
    if (!call.answeredAt && call.startedById !== auth.userId) await repo.markCallAnswered(call.id);
    const creds = await createCallToken(call.roomName, auth.userId, displayName(me));
    return { call, token: { callId: call.id, roomName: call.roomName, type: call.type, ...creds } };
  },

  /** End or decline. Leaves a note in the chat ("call ended, N min" or "missed call"). */
  async end(auth: AuthContext, callId: string) {
    const call = await repo.callWithEncounter(callId);
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (!call.endedAt) {
      await repo.markCallEnded(call.id);
      const mins = call.answeredAt ? Math.max(1, Math.round((Date.now() - call.answeredAt.getTime()) / 60_000)) : 0;
      const kind = call.type === 'VIDEO' ? 'video' : 'voice';
      await systemMessage(call.encounterId, call.answeredAt ? `${kind === 'video' ? 'Video' : 'Voice'} call ended (${mins} min).` : `Missed ${kind} call.`);
    }
    for (const id of [call.encounter.patientId, call.encounter.doctorId].filter((x): x is string => !!x)) emitToUser(id, 'call:ended', { callId: call.id });
  },
};
