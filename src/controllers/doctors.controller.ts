import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { doctorsService } from '../services/doctors.service.js';
import type { addSlots, doctorAvailability, listDoctors, myHospitals, removeSlot, resignHospital, setDuty, updateDoctorProfile } from '../dtos/doctors.dto.js';

export const doctorsController = {
  async setDuty({ auth, body, req }: CtxOf<typeof setDuty>): Promise<ResOf<typeof setDuty>> {
    const onDuty = await doctorsService.setDuty(auth.userId, body.onDuty);
    await audit(req, { action: onDuty ? 'doctor.duty.on' : 'doctor.duty.off', resourceType: 'doctor', resourceId: auth.userId });
    return { onDuty };
  },

  async updateProfile({ auth, body }: CtxOf<typeof updateDoctorProfile>): Promise<ResOf<typeof updateDoctorProfile>> {
    await doctorsService.updateProfile(auth.userId, body);
    return { ok: true };
  },

  async list({ query }: CtxOf<typeof listDoctors>): Promise<ResOf<typeof listDoctors>> {
    return (await doctorsService.directory(query)).map((d) => ({
      id: d.userId,
      firstName: d.user.firstName,
      lastName: d.user.lastName,
      specialty: d.specialty,
      languages: d.languages,
      hospitals: d.user.memberships.map((m) => m.hospital),
      onDuty: d.onDuty,
    }));
  },

  async availability({ params }: CtxOf<typeof doctorAvailability>): Promise<ResOf<typeof doctorAvailability>> {
    return (await doctorsService.availability(params.id)).map((s) => ({ id: s.id, startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString(), booked: s.booked }));
  },

  async addSlots({ auth, body }: CtxOf<typeof addSlots>): Promise<ResOf<typeof addSlots>> {
    return { created: await doctorsService.addSlots(auth.userId, body.slots) };
  },

  removeSlot: ({ auth, params }: CtxOf<typeof removeSlot>) => doctorsService.removeSlot(auth.userId, params.id),

  async myHospitals({ auth }: CtxOf<typeof myHospitals>): Promise<ResOf<typeof myHospitals>> {
    return (await doctorsService.myHospitals(auth.userId)).map((m) => ({
      hospitalId: m.hospitalId,
      name: m.hospital.name,
      city: m.hospital.city,
      state: m.hospital.state,
      active: m.active,
      joinedAt: m.joinedAt.toISOString(),
      endedAt: m.endedAt?.toISOString() ?? null,
      endedBy: m.endedBy,
      endReason: m.endReason,
      openConsultations: m.openConsultations,
    }));
  },

  async resign({ auth, params, body, req }: CtxOf<typeof resignHospital>): Promise<ResOf<typeof resignHospital>> {
    const r = await doctorsService.resign(auth.userId, params.hospitalId, body.reason);
    await audit(req, { action: 'doctor.hospital.resign', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { requeued: r.requeued } });
    return { ok: true, requeued: r.requeued };
  },
};
