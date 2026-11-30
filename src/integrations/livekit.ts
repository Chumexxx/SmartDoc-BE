import { AccessToken } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { AppError } from '../core/errors/app-error.js';

export const livekitConfigured = () => !!(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET);

/**
 * Room tokens are only minted for the two participants of an encounter (checked by the caller) and
 * expire after 2 hours. Participants can publish audio/video but not change room permissions.
 */
export async function createCallToken(roomName: string, identity: string, displayName: string) {
  if (!livekitConfigured()) throw new AppError(503, 'CALLS_UNAVAILABLE', 'Calls are not configured on this server yet');
  const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, { identity, name: displayName, ttl: '2h' });
  at.addGrant({ room: roomName, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true, roomCreate: false, roomAdmin: false });
  return { url: env.LIVEKIT_URL, token: await at.toJwt() };
}
