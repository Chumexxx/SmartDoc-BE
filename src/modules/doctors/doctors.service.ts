import type { Prisma } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { hospitalIdsWhere } from '../../core/access/policies.js';
import { endMembership } from '../hospitals/membership.service.js';
import { doctorsRepository as repo } from './doctors.repository.js';

const SLOT_MIN = 15;
const SLOT_MAX = 120;

/** Doctors' own working life: duty, profile, bookable slots, and the hospitals they work at. */
export const doctorsService = {
  async setDuty(userId: string, onDuty: boolean) {
    const doc = await repo.findProfile(userId);
    if (!doc) throw notFound('Doctor profile');
    if (onDuty && doc.verificationStatus !== 'VERIFIED') throw forbidden('Your licence must be verified before you can go on duty');
    if (onDuty && !(await hospitalIdsWhere(userId, ['DOCTOR'])).length) throw forbidden('You must be an active member of a hospital');
    return (await repo.setDuty(userId, onDuty)).onDuty;
  },

  updateProfile: (userId: string, data: Prisma.DoctorProfileUpdateInput) => repo.updateProfile(userId, data),

  directory: (filter: { hospitalId?: string; specialty?: string }) => repo.listVerified(filter),

  /** Open slots in the next 30 days, each flagged if already booked. */
  async availability(doctorId: string) {
    const now = new Date();
    const until = new Date(Date.now() + 30 * 86400_000);
    const [slots, appts] = await Promise.all([repo.slotsBetween(doctorId, now, until), repo.bookedBetween(doctorId, now, until)]);
    return slots.map((s) => ({ ...s, booked: appts.some((a) => a.startsAt < s.endsAt && a.endsAt > s.startsAt) }));
  },

  async addSlots(doctorId: string, input: { startsAt: string; endsAt: string }[]) {
    const slots = input.map((s) => ({ startsAt: new Date(s.startsAt), endsAt: new Date(s.endsAt) }));
    for (const s of slots) {
      const mins = (s.endsAt.getTime() - s.startsAt.getTime()) / 60_000;
      if (mins < SLOT_MIN || mins > SLOT_MAX) throw badRequest(`Each slot must be between ${SLOT_MIN} and ${SLOT_MAX} minutes`);
      if (s.startsAt < new Date()) throw badRequest('Slots must be in the future');
    }
    const existing = await repo.futureSlots(doctorId);
    const all = [...existing.map((e) => ({ startsAt: e.startsAt, endsAt: e.endsAt })), ...slots].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    for (let i = 1; i < all.length; i++) if (all[i]!.startsAt < all[i - 1]!.endsAt) throw badRequest('Slots overlap');
    return (await repo.createSlots(doctorId, slots)).count;
  },

  async removeSlot(doctorId: string, id: string) {
    if (!(await repo.deleteSlot(doctorId, id)).count) throw notFound('Slot');
  },

  async myHospitals(doctorId: string) {
    const [rows, open] = await Promise.all([repo.memberships(doctorId), repo.openConsultationsByHospital(doctorId)]);
    return rows.map((m) => ({ ...m, openConsultations: m.active ? (open.find((o) => o.hospitalId === m.hospitalId)?._count ?? 0) : 0 }));
  },

  resign: (doctorId: string, hospitalId: string, reason?: string) => endMembership({ hospitalId, userId: doctorId, by: 'DOCTOR', actorId: doctorId, reason: reason ?? null }),
};
