import type { CtxOf } from '../models/handler-context.model.js';
import { careService as svc } from '../services/care.service.js';
import type { answerFollowUp, cancelFollowUp, encounterFollowUps, markDoseTaken, myFollowUps, myMedicines, scheduleFollowUp, setReminders } from '../dtos/care.dto.js';

/** Follow-up care: medicine reminders and check-ins. */
export const careController = {
  medicines: ({ auth }: CtxOf<typeof myMedicines>) => svc.myMedicines(auth.userId),
  taken: ({ auth, params }: CtxOf<typeof markDoseTaken>) => svc.markTaken(auth.userId, params.id),
  setReminders: ({ auth, params, body }: CtxOf<typeof setReminders>) => svc.setRemindersEnabled(auth.userId, params.id, body.enabled),
  myFollowUps: ({ auth }: CtxOf<typeof myFollowUps>) => svc.waitingFollowUps(auth.userId),
  answer: ({ auth, meta, params, body }: CtxOf<typeof answerFollowUp>) => svc.respondToFollowUp(meta, auth.userId, params.id, body.feeling, body.note, body.channel),
  schedule: ({ auth, meta, params, body }: CtxOf<typeof scheduleFollowUp>) => svc.scheduleFollowUp(auth, meta, params.id, body),
  forEncounter: ({ auth, params }: CtxOf<typeof encounterFollowUps>) => svc.followUpsForEncounter(auth, params.id),
  cancel: ({ auth, meta, params }: CtxOf<typeof cancelFollowUp>) => svc.cancelFollowUp(auth, meta, params.id),
};
