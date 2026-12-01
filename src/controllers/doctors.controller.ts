import type { CtxOf } from '../models/handler-context.model.js';
import { doctorsService as svc } from '../services/doctors.service.js';
import type { addSlots, doctorAvailability, listDoctors, myHospitals, removeSlot, resignHospital, setDuty, updateDoctorProfile } from '../dtos/doctors.dto.js';

export const doctorsController = {
  setDuty: ({ auth, meta, body }: CtxOf<typeof setDuty>) => svc.setDuty(meta, auth.userId, body.onDuty),
  updateProfile: ({ auth, body }: CtxOf<typeof updateDoctorProfile>) => svc.updateProfile(auth.userId, body),
  list: ({ query }: CtxOf<typeof listDoctors>) => svc.directory(query),
  availability: ({ params }: CtxOf<typeof doctorAvailability>) => svc.availability(params.id),
  addSlots: ({ auth, body }: CtxOf<typeof addSlots>) => svc.addSlots(auth.userId, body.slots),
  removeSlot: ({ auth, params }: CtxOf<typeof removeSlot>) => svc.removeSlot(auth.userId, params.id),
  myHospitals: ({ auth }: CtxOf<typeof myHospitals>) => svc.myHospitals(auth.userId),
  resign: ({ auth, meta, params, body }: CtxOf<typeof resignHospital>) => svc.resign(meta, auth.userId, params.hospitalId, body.reason),
};
