import type { AuthContext } from '../middleware/auth.middleware.js';
import { forbidden, notFound } from '../errors/app-error.js';
import { activeHospitalIds, canAccessEncounter } from '../security/policies.js';
import { filesRepository as repo } from '../repositories/files.repository.js';
import { getObject, signFileUrl, verifyFileSignature } from '../integrations/storage.js';

const isAdmin = (auth: AuthContext) => auth.role === 'ADMIN' || auth.role === 'SUPER_ADMIN';

/**
 * Who may open a file:
 *  - consultation media: whoever may see that consultation;
 *  - hospital documents: the hospital's members, and SmartDoc admins reviewing accreditation;
 *  - support attachments: the requester and SmartDoc support staff;
 *  - anything not yet attached: only the person who uploaded it.
 */
async function canAccess(auth: AuthContext, attachmentId: string) {
  const a = await repo.findWithOwners(attachmentId);
  if (!a) return null;
  if (a.supportMessage) return a.supportMessage.ticket.userId === auth.userId || isAdmin(auth) ? a : null;
  if (a.encounter && (await canAccessEncounter(auth, a.encounter))) return a;
  if (a.hospitalId && (isAdmin(auth) || (await activeHospitalIds(auth.userId)).includes(a.hospitalId))) return a;
  if (!a.encounter && !a.hospitalId && a.ownerId === auth.userId) return a;
  return null;
}

export const filesService = {
  async signedUrl(auth: AuthContext, attachmentId: string) {
    const a = await canAccess(auth, attachmentId);
    if (!a) throw notFound('File');
    return signFileUrl(a.id, auth.userId);
  },

  /** Resolve a signed link: returns the decrypted bytes and who downloaded them (for the audit trail). */
  async download(attachmentId: string, link: { u: string; exp: number; sig: string }) {
    if (!verifyFileSignature(attachmentId, link.u, link.exp, link.sig)) throw forbidden('This link has expired');
    const a = await repo.findWithPatient(attachmentId);
    if (!a) throw notFound('File');
    const actor = await repo.roleOf(link.u);
    return { attachment: a, data: await getObject(a.storageKey), actor: actor ? { userId: link.u, role: actor.role } : null };
  },
};
