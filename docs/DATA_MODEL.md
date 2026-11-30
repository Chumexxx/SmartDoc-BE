# How hospitals, doctors and patients relate

Everyone has one **User** account with one of five roles: **SUPER_ADMIN, ADMIN, HOSPITAL, DOCTOR, PATIENT**. Manager vs staff inside a hospital is not a separate role; it is the person's membership at that hospital, so one person can even manage one hospital and be staff at another. Relationships between people are separate records, and those records decide whose data they can see.

```mermaid
erDiagram
  User ||--o| PatientProfile : "if role = PATIENT"
  User ||--o| DoctorProfile : "if role = DOCTOR"
  User ||--o{ HospitalMembership : "belongs to"
  Hospital ||--o{ HospitalMembership : "has members (ADMIN / STAFF / DOCTOR)"
  Hospital ||--o{ Invite : "invites doctors & staff"
  User ||--o{ Consent : "patient grants"
  Hospital ||--o{ Consent : "is granted"
  PatientProfile }o--o| Hospital : "preferred hospital"
  User ||--o{ Encounter : "patient has consultations"
  User ||--o{ Encounter : "doctor is assigned"
  Hospital ||--o{ Encounter : "case routed to"
  Encounter ||--o{ Message : "chat, voice notes, photos, videos"
  Encounter ||--o{ TriageAssessment : "triage history"
  Encounter ||--o{ Handoff : "waiting for a doctor"
  Encounter ||--o{ ClinicalSummary : "handover notes"
  Encounter ||--o{ Prescription : "issued in"
  Encounter ||--o{ Call : "voice / video"
  Encounter ||--o{ Payment : "consultation fee"
  User ||--o{ Appointment : "patient / doctor"
  User ||--o{ AuditLog : "every action"
```

## The people

| Role | Who | How they get an account |
|---|---|---|
| `PATIENT` | Anyone seeking care | Self sign-up (consent to data processing required) |
| `HOSPITAL` | Anyone who works for a hospital and is not a doctor: managers (run the account, invite people, verify doctors, set fees, read the hospital audit trail) and staff (nurses, front desk, records: monitor cases and consenting patients) | Registers the hospital (becomes its first manager; the hospital stays unverified until SmartDoc approves it), or is invited by a manager as manager or staff |
| `DOCTOR` | Clinician | Invited by a hospital admin; gives an MDCN licence number, which the hospital or SmartDoc verifies |
| `ADMIN` | SmartDoc operations | Promoted from an existing user by the super admin |
| `SUPER_ADMIN` | SmartDoc owner (exactly one) | Seeded from the server CLI only |

## Hospital ↔ doctors and staff: **membership**

- A `HospitalMembership` links a user to a hospital as `ADMIN`, `STAFF` or `DOCTOR`. A doctor can belong to more than one hospital.
- Deactivating a membership signs the person out and takes them off duty.
- A doctor sees patients only once their licence is **VERIFIED**. They receive new cases only while **on duty**.

## Hospital ↔ patients: **consent** (the patient decides)

A hospital never sees a patient just because the patient exists. The patient grants a `Consent` to a specific hospital:

- `ENCOUNTERS_ONLY`: the hospital can see the consultations that were routed to it.
- `FULL_RECORD`: the hospital's doctors and staff can also open the patient's full record (profile, history, all consultations, prescriptions).

The patient can withdraw consent at any time, and access stops immediately. A patient can also set a **preferred hospital**, which receives their non-emergency cases first.

## Doctor ↔ patient: **the consultation (Encounter)**

- A patient starts an `Encounter` with the AI assistant. When triage says they need a doctor, a `Handoff` is created:
  - Non-emergency cases go first to the preferred hospital, if the patient consented to it.
  - Otherwise they go to the national pool of verified, on-duty doctors.
  - Emergencies (RED) always go to the national pool.
- When a doctor accepts, they become the encounter's `doctorId`. That makes them the **treating doctor** for this patient.

## Who can pull a patient's record

Access is checked on every request, and the reason (the basis) is written to the audit log:

| Basis | Who | What they can open |
|---|---|---|
| `SELF` | The patient | Everything about themselves |
| `TREATING_DOCTOR` | A verified doctor assigned to one of the patient's consultations, while it is open and for `CARE_ACCESS_DAYS` (default 30) after it closes | The **entire** history from every hospital and doctor, including other consultations (read-only) |
| `CARE_TEAM` | Verified doctors who are active members of a hospital where the patient has an open or recently closed consultation | Same as the treating doctor, so colleagues can cover and advise. Ends when the window ends or the doctor leaves the hospital |
| `PENDING_CASE` | A verified doctor eligible to take the patient's waiting case | Full record, so they can decide whether to accept |
| `HOSPITAL_CONSENT` | Doctors and staff of a hospital holding the patient's `FULL_RECORD` consent | Full record, with no time limit, until the patient withdraws consent |

Platform admins and the super admin have **no clinical access**. They manage accounts and verification only.

## Admin hierarchy

```
SUPER_ADMIN ──promotes / demotes──▶ ADMIN ──manages──▶ patients, doctors, staff, hospitals
     ▲                                     ✗ cannot create admins
     └── cannot be suspended, reset or deleted through the API by anyone
```

## Audit trail

- Every sign-in, record view, change and admin action is an `AuditLog` row: who, their role, what, whose record, when, IP and device.
- A database trigger stops anyone from editing or deleting rows.
- Each row also stores a hash of the previous row's hash plus itself. If someone with direct database access disables the trigger and alters history, `GET /admin/audit/verify` shows exactly where.
- Patients see every access to their own record under **Profile → Privacy**.
