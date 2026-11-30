import type { HelpAudience, SupportCategory } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/**
 * Starter help-centre content and saved replies. `seedHelpContent` only creates what's missing (matched by slug /
 * title), so edits made by admins in the console are never overwritten. Have clinical and legal reviewers check
 * these before launch.
 */
type Article = { slug: string; title: string; summary: string; category: string; audiences: HelpAudience[]; featured?: boolean; body: string };

export const HELP_ARTICLES: Article[] = [
  {
    slug: 'what-is-smartdoc',
    title: 'What is SmartDoc?',
    summary: 'An AI health assistant that takes your history, tells you how urgent it is, and connects you to a real doctor when you need one.',
    category: 'getting-started',
    audiences: ['EVERYONE'],
    featured: true,
    body: `SmartDoc helps you get the right care, fast.

1. **Tell the assistant how you feel**, in English, Pidgin, Yorùbá, Hausa or Igbo, by typing or sending a voice note.
2. **It asks the questions a doctor would**, then tells you how urgent your situation is.
3. **If you need a doctor, it connects you to one.** Doctors on SmartDoc are licensed by the MDCN and work with verified hospitals.

SmartDoc is not an emergency service. If you are in danger or seriously unwell, call **112** or go to the nearest emergency department.`,
  },
  {
    slug: 'create-an-account',
    title: 'Creating your account',
    summary: 'Sign up with your email, confirm the 6-digit code, and add your medical profile.',
    category: 'getting-started',
    audiences: ['PATIENT'],
    body: `1. Open SmartDoc and choose **Create account**.
2. Enter your name, email and a password, and agree to how we use your health data.
3. We email you a **6-digit code**. Enter it to confirm your email.
4. Add your **medical profile** (allergies, medicines, conditions, genotype, emergency contact). Doctors see it when they take your case, so the more complete it is, the better your care.

Didn't get the code? Check your spam folder, then tap **Send a new code**.`,
  },
  {
    slug: 'how-the-health-check-works',
    title: 'How the health check works',
    summary: 'The assistant takes a structured history, checks for danger signs, and decides how quickly you need a doctor.',
    category: 'health-checks',
    audiences: ['EVERYONE'],
    featured: true,
    body: `When you start a health check, the assistant asks about your main problem: when it started, where it is, how bad it is, what makes it better or worse, and other symptoms.

**Danger signs are checked on every message.** If you describe something like chest pain, trouble breathing, heavy bleeding, a seizure or thoughts of ending your life, SmartDoc immediately shows emergency advice and alerts on-duty doctors.

The assistant **does not diagnose or prescribe**. It gives safe advice and, when needed, a summary that a doctor reads before talking to you.`,
  },
  {
    slug: 'what-the-triage-colours-mean',
    title: 'What the triage colours mean',
    summary: 'Red, orange, yellow and green tell you how quickly you should see a doctor.',
    category: 'health-checks',
    audiences: ['EVERYONE'],
    body: `SmartDoc uses the South African Triage Scale, which many emergency departments use.

| Colour | Meaning | What happens |
|---|---|---|
| **Red** | Emergency | Call 112 or go to an emergency department now. A doctor is alerted immediately. No payment is needed. |
| **Orange** | Very urgent | A doctor should pick you up within about 10 minutes. |
| **Yellow** | Urgent | A doctor should pick you up within about an hour. |
| **Green** | Routine | Self-care advice. You can still ask for a doctor. |

If you feel worse while you wait, say so in the chat, or call 112.`,
  },
  {
    slug: 'talking-to-a-doctor',
    title: 'Talking to a doctor: chat, voice notes and calls',
    summary: 'Once a doctor accepts your case you can chat, send voice notes, photos and videos, and have voice or video calls.',
    category: 'consultations',
    audiences: ['PATIENT'],
    featured: true,
    body: `When a doctor accepts your case you'll get a notification.

- **Chat** with text, **voice notes**, **photos** and short **videos** (for example of a rash or a wound).
- **Voice and video calls** start from the consultation screen. On a weak connection, switch to audio only.
- The doctor can issue a **prescription** (you can download the PDF) and book a **follow-up** appointment.

If you lose connection, keep typing: messages are saved on your phone and sent when you're back online.`,
  },
  {
    slug: 'what-if-my-doctor-leaves',
    title: 'What happens if my doctor becomes unavailable?',
    summary: 'Your consultation goes straight back to the queue and another doctor picks it up, with your history and payment carried over.',
    category: 'consultations',
    audiences: ['PATIENT'],
    body: `Doctors sometimes change hospitals. If your doctor can no longer continue your consultation, it's passed back to the hospital's other doctors right away. Emergencies go to every doctor on duty.

You'll see a message in the chat. **You don't pay again**: any fee you already paid stays with the consultation, and the new doctor sees everything so far.`,
  },
  {
    slug: 'consultation-fees',
    title: 'Consultation fees and how to pay',
    summary: 'You pay the hospital’s consultation fee after a doctor accepts your case. Emergencies are never charged.',
    category: 'payments',
    audiences: ['PATIENT'],
    body: `- The health check with the assistant is **free**.
- When a doctor accepts a non-emergency case, you're asked to pay that hospital's **consultation fee**. The chat with the doctor opens once payment goes through.
- **Red (emergency) cases are never charged.**
- Payments are handled by **Paystack** (card, bank transfer, USSD). SmartDoc never sees or stores your card details.`,
  },
  {
    slug: 'payment-failed-or-charged-twice',
    title: 'My payment failed, or I was charged twice',
    summary: 'What to do when a payment fails, is stuck, or appears twice on your statement.',
    category: 'payments',
    audiences: ['PATIENT'],
    body: `**Payment failed but money left my account.** Banks usually reverse failed payments automatically within 24 hours. If it hasn't come back after 24 hours, open a support request and choose the payment.

**Charged twice.** Open a support request under **Payment** and pick the consultation. We check with Paystack and refund the duplicate.

**Never share** your card number, PIN or one-time codes with anyone, including SmartDoc support. We will never ask for them.`,
  },
  {
    slug: 'refunds',
    title: 'Refunds',
    summary: 'When you can get a refund and how long it takes.',
    category: 'payments',
    audiences: ['PATIENT'],
    body: `You can ask for a refund if you paid but **no doctor joined**, or you were **charged more than once**.

Open a support request under **Refund** and choose the payment. Approved refunds go back to the original payment method, usually within **5 to 10 working days** depending on your bank.`,
  },
  {
    slug: 'two-step-verification',
    title: 'Two-step verification and recovery codes',
    summary: 'Protect your account with an authenticator app. Keep your recovery codes somewhere safe.',
    category: 'account-security',
    audiences: ['EVERYONE'],
    featured: true,
    body: `Two-step verification asks for a 6-digit code from an authenticator app (such as Google Authenticator, Microsoft Authenticator or Authy) when you sign in, as well as your password. It's **optional, and strongly recommended**, especially for doctors and hospitals.

**Turn it on:** Account → Security → Turn on two-step verification. Scan the QR code, enter a code, and **save your 10 recovery codes**.

**Recovery codes** each work once. Use one if you don't have your phone. You can create a new set any time; the old ones stop working.

**New phone?** Account → Security → Change authenticator. You'll need your password and a current code (or a recovery code).

**Lost your phone and your recovery codes?** Contact support. We'll verify it's you before resetting it.`,
  },
  {
    slug: 'forgot-password-or-locked-out',
    title: 'I forgot my password, or I’m locked out',
    summary: 'Reset your password with an emailed code. Too many wrong tries locks sign-in for 15 minutes.',
    category: 'account-security',
    audiences: ['EVERYONE'],
    body: `**Forgot your password:** on the sign-in screen choose **Forgot password**, enter your email and use the 6-digit code we send. Resetting signs you out on every device.

**Locked out:** after 5 wrong passwords or codes, sign-in is paused for **15 minutes**. Wait, then try again.

**Think someone else got in?** Change your password, turn on two-step verification, and contact support under **Security**.`,
  },
  {
    slug: 'delete-my-account',
    title: 'Deleting your account',
    summary: 'You can delete your account at any time from Account settings. Here’s what happens to your data.',
    category: 'account-security',
    audiences: ['EVERYONE'],
    body: `Go to **Account → Delete account**. You'll be asked to confirm with your password (and a code if you use two-step verification).

- Your **personal details** (name, email, phone, address, insurance number) are erased and you're signed out everywhere.
- **Clinical records** are kept only for as long as Nigerian law requires, and are not used for anything else.
- Hospitals you shared your record with lose access.
- **Doctors:** you're removed from all your hospitals and your open consultations are passed to other doctors.
- **Hospitals:** if you're the hospital's only administrator, deleting your account also closes the hospital's SmartDoc account and ends access for all its doctors.

Deleting can't be undone. Download your data first from **Account → Export my data**.`,
  },
  {
    slug: 'who-can-see-my-record',
    title: 'Who can see my medical record?',
    summary: 'Only you, doctors treating you (for a limited time), and hospitals you choose. Every view is recorded and you can see it.',
    category: 'privacy',
    audiences: ['PATIENT'],
    featured: true,
    body: `- **You**, always.
- **The doctor treating you**, while your consultation is open and for 30 days after it closes.
- **Other doctors at that hospital**, for the same period, so colleagues can cover and advise.
- **A hospital you've chosen to share your full record with**, until you withdraw that.

SmartDoc administrators **cannot** read your consultations. **Every time someone opens your record it's logged**, and you can see who and when under **Account → Who viewed my record**.`,
  },
  {
    slug: 'sharing-with-a-hospital',
    title: 'Sharing your record with a hospital',
    summary: 'Choose a hospital to share your full record with, and withdraw it whenever you want.',
    category: 'privacy',
    audiences: ['PATIENT'],
    body: `Under **Account → Hospitals**, choose a hospital and decide what to share:

- **Consultations only:** the hospital sees consultations routed to it.
- **Full record:** its doctors can see your profile and your whole history.

You can **withdraw** at any time and access stops immediately. You can also set a preferred hospital so your cases go there first.`,
  },
  {
    slug: 'your-data-rights',
    title: 'Your data rights (NDPA 2023)',
    summary: 'You can see, export, correct and delete your data. Here’s how.',
    category: 'privacy',
    audiences: ['EVERYONE'],
    body: `Under the Nigeria Data Protection Act 2023 you can:

- **Access and export** your data: Account → Export my data.
- **Correct** it: edit your profile, or ask support.
- **Withdraw consent** for a hospital at any time.
- **Delete** your account: Account → Delete account.
- **Complain** to us (support, category **Privacy and my data**) or to the Nigeria Data Protection Commission.

Health data is encrypted at rest and in transit.`,
  },
  {
    slug: 'doctors-joining-smartdoc',
    title: 'Doctors: how to join SmartDoc',
    summary: 'Doctors join through a hospital invitation. Your MDCN licence is checked before you see patients.',
    category: 'doctors',
    audiences: ['DOCTOR', 'HOSPITAL'],
    body: `There's no public sign-up for doctors: **a hospital invites you**. That way every doctor on SmartDoc is vouched for by a verified hospital.

1. Your hospital sends an invitation to your email.
2. Open the link, set a password and enter your **MDCN licence number**.
3. The hospital or SmartDoc checks your licence. Once it's **verified** you can go on duty and take cases.

Already on SmartDoc with another hospital? Sign in, then open the new invitation link. Your licence verification carries over.`,
  },
  {
    slug: 'doctors-duty-and-queue',
    title: 'Doctors: going on duty and taking cases',
    summary: 'On-duty doctors receive new cases. Emergencies alert everyone on duty.',
    category: 'doctors',
    audiences: ['DOCTOR'],
    body: `- **On duty** means you receive new cases from your hospitals and, for emergencies, from the national pool.
- The **queue** shows cases you can take, most urgent first, with the time each has waited against its target.
- **Accept** a case to see the AI handover note and the patient's history. Review and approve or edit the note.
- Cases that wait past their target are escalated to more doctors and to the hospital.`,
  },
  {
    slug: 'doctors-changing-hospitals',
    title: 'Doctors: working at several hospitals, or leaving one',
    summary: 'You can belong to more than one hospital. If you leave one, your open cases there pass to its other doctors.',
    category: 'doctors',
    audiences: ['DOCTOR', 'HOSPITAL'],
    body: `- You can be part of **several hospitals** with one account. See them under **Account → My hospitals**.
- To **leave** a hospital, choose it and tap **Leave hospital**. Your open consultations there go back to its queue straight away, and you lose access to its patients.
- A hospital can also **end your access**, for example when you stop working there. You'll get an email with the reason.
- With no hospital left you go off duty until a hospital invites you again.`,
  },
  {
    slug: 'hospitals-registering',
    title: 'Hospitals: registering on SmartDoc',
    summary: 'Register your hospital, upload your documents, and get verified.',
    category: 'hospitals',
    audiences: ['HOSPITAL'],
    body: `1. Choose **Register a hospital** and enter its details and registration number. You become its **administrator**.
2. Upload your **registration and accreditation documents**.
3. SmartDoc reviews them, usually within **48 hours**. You'll get an email when you're verified.

Once verified you can invite doctors, set your consultation fee and start receiving patients.`,
  },
  {
    slug: 'hospitals-managing-doctors',
    title: 'Hospitals: inviting doctors and ending access',
    summary: 'Invite doctors by email or roster upload, verify licences, and end a doctor’s access when they leave.',
    category: 'hospitals',
    audiences: ['HOSPITAL'],
    body: `- **Invite** doctors one by one or upload a CSV/Excel roster. Doctors already on SmartDoc join with their existing account.
- **Verify** each doctor's MDCN licence before they can take cases.
- **End access** when a doctor leaves or you're no longer confident in them: Doctors → choose the doctor → **End access**, with a reason they'll see. Their open consultations come back to your queue immediately.
- To take someone back, invite them again.
- You can add **co-administrators**, each with their own login, so the audit trail shows who did what.`,
  },
  {
    slug: 'hospitals-closing-account',
    title: 'Hospitals: closing your SmartDoc account',
    summary: 'Closing the hospital’s account ends access for all its doctors and administrators.',
    category: 'hospitals',
    audiences: ['HOSPITAL'],
    body: `An administrator can close the hospital's account under **Hospital settings → Close hospital account**, confirming with their password.

- **All the hospital's doctors lose access through it** at once. Doctors who also work at other hospitals carry on there.
- Open consultations are passed to other doctors on SmartDoc.
- Patients' consent to the hospital ends.
- Records are kept only as long as the law requires.

This can't be undone. To return later, register again.`,
  },
  {
    slug: 'contacting-support',
    title: 'Contacting support',
    summary: 'Open a request in the app, or use the contact form if you can’t sign in. We never ask for your password or codes.',
    category: 'getting-started',
    audiences: ['EVERYONE'],
    body: `- **In the app:** Help & support → New request. Choose what it's about and, if it's about a consultation or payment, pick it so we can find it quickly.
- **Can't sign in?** Use the **Contact us** form. We'll email you a private link to follow your request.
- You'll get a **reference** (like SD-7K3QX9) and our expected reply time. Urgent account and security issues are handled first.

**Support can't give medical advice.** For a doctor, start a health check. In an emergency call 112.`,
  },
];

export const CANNED_REPLIES: { title: string; category: SupportCategory | null; body: string }[] = [
  { title: 'Greeting: looking into it', category: null, body: 'Hi {{first_name}},\n\nThanks for getting in touch. I’m looking into this now and will update you here shortly.\n\n{{agent_name}}, SmartDoc Support' },
  { title: 'Need more details', category: null, body: 'Hi {{first_name}},\n\nThanks for your message. So I can help, could you tell me a little more about what happened, and roughly when? A screenshot helps too.\n\nPlease don’t share passwords, PINs or codes.\n\n{{agent_name}}' },
  { title: 'Failed payment: bank reversal', category: 'PAYMENT', body: 'Hi {{first_name}},\n\nI can see the payment didn’t go through. When this happens, your bank reverses the money automatically, usually within 24 hours. If it hasn’t reached you after 24 hours, reply here and I’ll raise it with Paystack.\n\n{{agent_name}}' },
  { title: 'Duplicate charge: refund issued', category: 'REFUND', body: 'Hi {{first_name}},\n\nYou were charged twice, and I’ve refunded the duplicate payment. It should reach your account within 5 to 10 working days, depending on your bank.\n\nSorry about this. Reference: {{reference}}.\n\n{{agent_name}}' },
  { title: 'Two-step reset: identity check', category: 'SECURITY', body: 'Hi {{first_name}},\n\nI can help reset two-step verification. To keep your account safe I first need to confirm it’s you: please reply with the phone number on the account and the date you created it (roughly is fine). We will never ask for your password or codes.\n\n{{agent_name}}' },
  { title: 'Medical question: not support', category: 'CONSULTATION', body: 'Hi {{first_name}},\n\nSupport can’t give medical advice, but a doctor can. Start a health check in the app and, if you need one, you’ll be connected to a doctor. If you are seriously unwell, call 112 or go to the nearest emergency department.\n\n{{agent_name}}' },
  { title: 'Doctor conduct: received', category: 'DOCTOR_CONDUCT', body: 'Hi {{first_name}},\n\nThank you for telling us. We take this seriously. I’ve passed it to the team that reviews doctors, and we may contact the hospital involved. We’ll update you here, and we won’t share your details with the doctor without telling you first.\n\n{{agent_name}}' },
  { title: 'Resolved: anything else?', category: null, body: 'Hi {{first_name}},\n\nThis should now be sorted. I’ll mark the request resolved; if anything is still wrong, just reply here within 14 days and it reopens.\n\nThanks for using SmartDoc.\n{{agent_name}}' },
];

export async function seedHelpContent(createdById: string) {
  let articles = 0;
  for (const [i, a] of HELP_ARTICLES.entries()) {
    if (await prisma.helpArticle.findUnique({ where: { slug: a.slug }, select: { id: true } })) continue;
    await prisma.helpArticle.create({ data: { ...a, featured: a.featured ?? false, sortOrder: i, status: 'PUBLISHED', publishedAt: new Date(), updatedById: createdById } });
    articles++;
  }
  let replies = 0;
  for (const c of CANNED_REPLIES) {
    if (await prisma.supportCannedReply.findFirst({ where: { title: c.title, deletedAt: null }, select: { id: true } })) continue;
    await prisma.supportCannedReply.create({ data: { ...c, createdById } });
    replies++;
  }
  return { articles, replies };
}
