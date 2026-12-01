import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { encryptJson } from '../security/crypto.js';
import { encounterPeopleInclude } from '../dtos/encounters.dto.js';
import { profileInclude } from '../dtos/patients.dto.js';
import { rxInclude } from '../models/clinical.model.js';

/** Data access for the clinical side: the queue, case notes, prescriptions, calls and patient records. */
export const clinicalRepository = {
  doctorProfile: (userId: string) => prisma.doctorProfile.findUnique({ where: { userId } }),
  user: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
  encounter: (id: string) => prisma.encounter.findUniqueOrThrow({ where: { id } }),

  waitingHandoffs: (hospitalIds: string[]) =>
    prisma.handoff.findMany({
      where: { status: { in: ['PENDING', 'ESCALATED'] }, OR: [{ targetHospitalId: null }, { targetHospitalId: { in: hospitalIds } }] },
      include: { encounter: { include: { patient: { include: { patientProfile: { select: { dateOfBirth: true, sex: true } } } } } } },
      // Most severe first (the enum is declared RED, ORANGE, YELLOW, GREEN), then earliest deadline, so emergencies
      // always make the cut when more than 100 cases are waiting. Without an order, a new emergency could be left out
      // of every doctor's queue.
      orderBy: [{ triageLevel: 'asc' }, { slaDeadline: 'asc' }],
      take: 100,
    }),

  latestSummary: (encounterId: string) => prisma.clinicalSummary.findFirst({ where: { encounterId }, orderBy: { createdAt: 'desc' } }),
  countSummaries: (encounterId: string) => prisma.clinicalSummary.count({ where: { encounterId } }),
  triageHistory: (encounterId: string) => prisma.triageAssessment.findMany({ where: { encounterId }, orderBy: { createdAt: 'asc' } }),
  saveApprovedSummary: (encounterId: string, content: unknown, doctorId: string) =>
    prisma.clinicalSummary.create({ data: { encounterId, contentEnc: encryptJson(content), modelVersion: 'doctor', approvedById: doctorId, approvedAt: new Date() } }),
  overrideTriage: (encounterId: string, level: 'RED' | 'ORANGE' | 'YELLOW' | 'GREEN', rationale: string, doctorId: string) =>
    prisma.$transaction([
      prisma.triageAssessment.create({ data: { encounterId, level, redFlags: [], rationale, source: 'doctor', modelVersion: doctorId } }),
      prisma.encounter.update({ where: { id: encounterId }, data: { triageLevel: level } }),
    ]),

  createPrescription: (data: { encounterId: string; doctorId: string; patientId: string; notes?: string; items: Prisma.PrescriptionItemCreateWithoutPrescriptionInput[] }) =>
    prisma.prescription.create({ data: { ...data, items: { create: data.items } }, include: rxInclude }),
  prescriptionsForEncounter: (encounterId: string) => prisma.prescription.findMany({ where: { encounterId }, include: rxInclude, orderBy: { issuedAt: 'desc' } }),
  prescriptionsFor: (where: Prisma.PrescriptionWhereInput, take = 100) => prisma.prescription.findMany({ where, include: rxInclude, orderBy: { issuedAt: 'desc' }, take }),
  prescriptionForPdf: (id: string) =>
    prisma.prescription.findUnique({ where: { id }, include: { items: true, doctor: { include: { doctorProfile: true } }, patient: true, encounter: { include: { hospital: true } } } }),
  revokePrescription: (id: string, doctorId: string) => prisma.prescription.updateMany({ where: { id, doctorId, revokedAt: null }, data: { revokedAt: new Date() } }),

  createCall: (data: { encounterId: string; roomName: string; type: 'AUDIO' | 'VIDEO'; startedById: string }) => prisma.call.create({ data }),
  callWithEncounter: (id: string) => prisma.call.findUnique({ where: { id }, include: { encounter: true } }),
  markCallAnswered: (id: string) => prisma.call.update({ where: { id }, data: { answeredAt: new Date() } }),
  markCallEnded: (id: string) => prisma.call.update({ where: { id }, data: { endedAt: new Date() } }),
  updateCall: (id: string, data: Prisma.CallUncheckedUpdateInput) => prisma.call.update({ where: { id }, data }),
  callByRecording: (recordingEgressId: string) => prisma.call.findUnique({ where: { recordingEgressId }, include: { encounter: true } }),

  /** Patients reachable through any of the given routes (each one is a lawful basis; see policies). */
  patientsReachable: (filter: Prisma.UserWhereInput, consentHospitals: string[]) =>
    prisma.user.findMany({
      where: { role: 'PATIENT', status: { not: 'DEACTIVATED' }, ...filter },
      include: {
        patientProfile: { select: { dateOfBirth: true, sex: true } },
        patientEncounters: { orderBy: { createdAt: 'desc' }, select: { doctorId: true, hospitalId: true, status: true, closedAt: true, createdAt: true, triageLevel: true } },
        consentsGiven: { where: { hospitalId: { in: consentHospitals }, scope: 'FULL_RECORD', revokedAt: null }, select: { id: true } },
      },
      take: 200,
    }),

  patientWithProfile: (id: string) => prisma.user.findFirst({ where: { id, role: 'PATIENT' }, include: { patientProfile: { include: profileInclude } } }),
  patientHistory: (patientId: string) =>
    Promise.all([
      prisma.encounter.findMany({
        where: { patientId },
        include: { ...encounterPeopleInclude, summaries: { orderBy: { createdAt: 'desc' }, take: 1 }, triages: { orderBy: { createdAt: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.prescription.findMany({ where: { patientId }, include: rxInclude, orderBy: { issuedAt: 'desc' }, take: 50 }),
      prisma.appointment.findMany({ where: { patientId }, include: { doctor: { select: { firstName: true, lastName: true } } }, orderBy: { startsAt: 'desc' }, take: 20 }),
    ]),
};
