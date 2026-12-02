/**
 * WhatsApp message templates. Meta only allows templates outside the 24-hour window after a patient's last message,
 * and each must be created and approved in WhatsApp Manager with exactly these names, languages and parameters.
 * The README lists the wording to submit.
 */
export const WA_TEMPLATES = {
  /** {{1}} first name, {{2}} who wrote (e.g. "Dr Bello" or "SmartDoc"). Utility. */
  newMessage: 'smartdoc_new_message',
  /** {{1}} first name, {{2}} medicine and dose. Utility. */
  doseReminder: 'smartdoc_dose_reminder',
  /** {{1}} first name, {{2}} doctor's name. Utility. */
  followUp: 'smartdoc_follow_up',
  /** {{1}} the code (and the copy-code button). Authentication. */
  signInCode: 'smartdoc_sign_in_code',
} as const;

/** Language the templates were approved in. */
export const WA_TEMPLATE_LANGUAGE = 'en';

/** Patients can reply freely for this long after their last message; after that only templates can reach them. */
export const WA_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Interactive button ids (what comes back when the patient taps one). */
export const WA_BUTTONS = {
  consentYes: 'consent_yes',
  consentNo: 'consent_no',
  taken: 'dose_taken',
  better: 'follow_up_better',
  same: 'follow_up_same',
  worse: 'follow_up_worse',
} as const;

/** Words patients can send (any case). */
export const WA_COMMANDS = {
  stop: ['STOP', 'UNSUBSCRIBE'],
  start: ['START'],
  help: ['HELP', 'MENU'],
  newChat: ['NEW', 'NEW CHAT', 'RESTART'],
  link: ['LINK', 'APP', 'LOGIN', 'SIGN IN'],
  taken: ['TAKEN', 'DONE', 'I TOOK IT'],
  better: ['BETTER', 'I AM BETTER', "I'M BETTER"],
  same: ['SAME', 'THE SAME', 'NO CHANGE'],
  worse: ['WORSE', 'I AM WORSE', "I'M WORSE"],
  agree: ['YES', 'I AGREE', 'AGREE', 'OK', 'OKAY'],
} as const;

export const WA_TEXT = {
  consent: (name: string) =>
    `Hello ${name}, welcome to SmartDoc. 👋\n\nI'm a health assistant. I'll ask about how you feel, tell you how urgent it is, and connect you with a verified doctor when you need one. I'm not a doctor and I don't diagnose.\n\nTo help you I need to keep what you tell me about your health, privately and encrypted, under the Nigeria Data Protection Act. Read how: {privacy}\n\nDo you agree?`,
  welcome:
    'Thank you. Tell me how you feel. You can type or send a voice note, in English, Pidgin, Yorùbá, Hausa or Igbo.\n\nIf this is an emergency, call 112 or go to the nearest hospital now.',
  declined: 'No problem. Nothing has been saved about your health. Send "YES" any time if you change your mind. In an emergency, call 112.',
  help: 'Here is what you can send:\n• Describe how you feel (text or voice note)\n• NEW: start a new consultation\n• LINK: get a link to open SmartDoc in your browser or app\n• TAKEN: you took your medicine\n• STOP: no more messages from SmartDoc here\n\nIn an emergency, call 112.',
  stopped: "You won't get SmartDoc messages here any more. Send START to turn them back on. Your records are kept in your account.",
  started: "Welcome back. You'll get SmartDoc messages here again.",
  staffNumber: 'This number belongs to a SmartDoc staff account. WhatsApp chat is for patients: please use the SmartDoc app or website.',
  inactive: 'This SmartDoc account is not active. Please contact support at smartdoc.ng/contact.',
  unsupported: 'I can read text messages, voice notes, photos and videos. Please describe how you feel.',
  newChat: 'Starting a new consultation. Tell me how you feel.',
  nothingToConfirm: "I couldn't find a medicine reminder to mark as taken.",
  taken: 'Thank you. I’ve noted that you took it. 💊',
  noFollowUp: "Thanks. There's no check-in waiting for an answer right now. Tell me how you feel and I'll help.",
  link: (url: string) => `Open SmartDoc to see your consultations, prescriptions and records (link works once, for 15 minutes):\n${url}`,
} as const;

export const normalizeCommand = (text: string) => text.trim().toUpperCase().replace(/[.!]+$/, '');
export const isCommand = (text: string, words: readonly string[]) => words.includes(normalizeCommand(text));
