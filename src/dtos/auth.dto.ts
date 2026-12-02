import { z } from 'zod';
import { languageEnum, meDto } from './users.dto.js';
import { passwordSchema } from './common.dto.js';

const ok = z.object({ ok: z.literal(true) });
export const emailField = z.email().max(254).transform((v) => v.toLowerCase().trim());
export const nigerianPhone = z
  .string()
  .trim()
  .regex(/^\+?[0-9]{10,15}$/, 'Enter a valid phone number')
  .transform((v) => (v.startsWith('0') && v.length === 11 ? `+234${v.slice(1)}` : v.startsWith('+') ? v : `+${v}`));
const name = z.string().trim().min(1).max(100);
const sixDigits = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');
const inviteToken = z.object({ token: z.string().min(20).max(200) });

export const sessionResponse = z.object({
  accessToken: z.string(),
  expiresIn: z.number(),
  /** Only returned to native clients. Web clients receive it as an httpOnly cookie instead. */
  refreshToken: z.string().optional(),
  mfaSetupRequired: z.boolean(),
  user: meDto,
});
const registeredResponse = z.object({ email: z.string(), message: z.string() });

/** A second factor: an authenticator code or a one-time recovery code (exactly one). */
export const secondFactor = z
  .object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code').optional(), recoveryCode: z.string().trim().min(10).max(20).optional() })
  .refine((v) => !!v.code !== !!v.recoveryCode, 'Enter an authenticator code or a recovery code');
/** Re-authentication for sensitive changes: the password AND a second factor. */
export const reauth = z.object({ password: z.string().min(1).max(128), code: z.string().trim().optional(), recoveryCode: z.string().trim().optional() });
export type Reauth = z.output<typeof reauth>;

// ─── Contracts ─────────────────────────────────────────────────────────────

export const registerPatient = {
  body: z.object({
    email: emailField,
    password: passwordSchema,
    firstName: name,
    lastName: name,
    phone: nigerianPhone.optional(),
    preferredLanguage: languageEnum.default('en'),
    /** NDPA 2023: explicit consent to processing of health data is required to register. */
    acceptDataProcessing: z.literal(true, { error: 'You must accept the privacy notice to continue' }),
  }),
  response: registeredResponse,
};
export const registerHospital = {
  body: z.object({
    hospital: z.object({
      /** The facility's code in the national Health Facility Registry (find it with GET /facilities). */
      facilityCode: z.string().trim().min(2).max(60),
      email: emailField,
      phone: nigerianPhone.optional(),
      address: z.string().trim().max(300).optional(),
      website: z.url().max(255).optional(),
      description: z.string().trim().max(2000).optional(),
      specialties: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
      emergencyServices: z.boolean().default(false),
      bedCapacity: z.number().int().min(0).max(100000).optional(),
      accreditation: z.string().trim().max(255).optional(),
    }),
    admin: z.object({ email: emailField, password: passwordSchema, firstName: name, lastName: name, phone: nigerianPhone.optional() }),
    acceptTerms: z.literal(true, { error: 'You must accept the terms to continue' }),
  }),
  response: registeredResponse,
};
export type HospitalRegistration = z.output<typeof registerHospital.body>['hospital'];
export const verifyEmail = { body: z.object({ email: emailField, code: sixDigits }), response: ok };
export const resendVerification = { body: z.object({ email: emailField }), response: ok };

export const login = {
  body: z.object({ email: emailField, password: z.string().min(1).max(128) }),
  response: z.union([sessionResponse.extend({ mfaRequired: z.literal(false) }), z.object({ mfaRequired: z.literal(true), mfaToken: z.string() })]),
};
export const loginMfa = { body: z.object({ mfaToken: z.string() }).and(secondFactor), response: sessionResponse.extend({ recoveryCodesLeft: z.number().nullable() }) };

export const mfaStatus = { response: z.object({ enabled: z.boolean(), enabledAt: z.string().nullable(), required: z.boolean(), recommended: z.boolean(), recoveryCodesLeft: z.number() }) };
export const mfaSetup = { response: z.object({ otpauthUrl: z.string(), secret: z.string() }) };
export const mfaEnable = { body: z.object({ code: z.string().regex(/^\d{6}$/) }), response: sessionResponse.extend({ recoveryCodes: z.array(z.string()) }) };
export const mfaRecoveryCodes = { body: reauth, response: z.object({ recoveryCodes: z.array(z.string()) }) };
export const mfaChangeStart = { body: reauth, response: z.object({ otpauthUrl: z.string(), secret: z.string() }) };
export const mfaChangeConfirm = { body: z.object({ code: z.string().regex(/^\d{6}$/) }), response: ok };
export const mfaDisable = { body: reauth, response: ok };

export const refresh = { body: z.object({ refreshToken: z.string().optional() }), response: sessionResponse };
export const logout = { response: ok };

export const forgotPassword = { body: z.object({ email: emailField }), response: ok };
export const resetPassword = { body: z.object({ email: emailField, code: z.string().regex(/^\d{6}$/), newPassword: passwordSchema }), response: ok };
export const changePassword = { body: z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema }), response: ok };

export const inviteInfo = {
  params: inviteToken,
  response: z.object({
    email: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    role: z.enum(['ADMIN', 'DOCTOR']),
    hospitalName: z.string(),
    /** The invitee already has a SmartDoc account: they sign in and join instead of creating one */
    accountExists: z.boolean(),
  }),
};
export const acceptInvite = {
  params: inviteToken,
  body: z.object({
    password: passwordSchema,
    phone: nigerianPhone.optional(),
    // Required for doctors: checked by the hospital or SmartDoc before the doctor can see patients.
    mdcnLicenseNumber: z.string().trim().min(3).max(40).optional(),
    specialty: z.string().trim().max(100).optional(),
    acceptTerms: z.literal(true),
  }),
  response: ok,
};
export const joinInvite = { params: inviteToken, response: z.object({ ok: z.literal(true), hospitalId: z.string(), hospitalName: z.string() }) };

// ─── Other ways to sign in (patients) ─────────────────────────────────────
const signInResult = login.response;
export const phoneStart = { body: z.object({ phone: nigerianPhone }).strict(), response: z.object({ message: z.string() }) };
export const phoneVerify = { body: z.object({ phone: nigerianPhone, code: sixDigits }).strict(), response: signInResult };
export const magicLink = { body: z.object({ token: z.string().min(20).max(200) }).strict(), response: signInResult };
export const providerParam = z.object({ provider: z.enum(['google', 'apple']) });
export const socialSignIn = {
  params: providerParam,
  body: z
    .object({
      idToken: z.string().min(20).max(5000),
      /** Needed the first time (a new account). If missing, the API answers 400 TERMS_REQUIRED. */
      acceptTerms: z.boolean().optional(),
      /** Apple gives the app the name only once, on first sign-in. */
      firstName: name.optional(),
      lastName: name.optional(),
      preferredLanguage: languageEnum.optional(),
    })
    .strict(),
  response: signInResult,
};
export const linkSocial = { params: providerParam, body: z.object({ idToken: z.string().min(20).max(5000) }).strict(), response: meDto };
export const signInOptions = { response: z.object({ google: z.boolean(), apple: z.boolean(), phone: z.boolean(), whatsappNumber: z.string().nullable() }) };
