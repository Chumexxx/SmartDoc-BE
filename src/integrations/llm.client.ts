import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { INTAKE_SCHEMA, INTAKE_SYSTEM_PROMPT, SUMMARY_SCHEMA, SUMMARY_SYSTEM_PROMPT } from '../config/ai-prompts.js';
import { screenRedFlags } from '../rules/red-flags.rules.js';

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

export const intakeResult = z.object({
  reply: z.string().min(1),
  language: z.enum(['en', 'pcm', 'yo', 'ha', 'ig']),
  triage_level: z.enum(['RED', 'ORANGE', 'YELLOW', 'GREEN']).nullable(),
  red_flags: z.array(z.string()),
  triage_rationale: z.string(),
  request_doctor: z.boolean(),
  chief_complaint: z.string().nullable(),
  title: z.string().nullable(),
});
export type IntakeResult = z.infer<typeof intakeResult>;

export const clinicalSummary = z.object({
  presenting_complaint: z.string(),
  history_of_presenting_complaint: z.string(),
  associated_symptoms: z.array(z.string()),
  relevant_history: z.array(z.string()),
  medications_and_remedies_taken: z.array(z.string()),
  allergies: z.array(z.string()),
  red_flags: z.array(z.string()),
  gaps: z.array(z.string()),
  suggested_questions: z.array(z.string()),
});
export type ClinicalSummaryContent = z.infer<typeof clinicalSummary>;

/** Provider-agnostic interface so the model vendor can be swapped without touching the engine. */
export interface LlmProvider {
  readonly name: string;
  intakeTurn(patientContext: string, history: ChatTurn[]): Promise<IntakeResult>;
  summarise(patientContext: string, transcript: string): Promise<ClinicalSummaryContent>;
}

export class AiUnavailableError extends Error {}

// ─── Claude ────────────────────────────────────────────────────────────────

/** Exported for tests, which give it a fake fetch through the client options. */
export class ClaudeProvider implements LlmProvider {
  readonly name: string;
  private client: Anthropic;

  constructor(apiKey: string, private model: string, clientOptions: Omit<NonNullable<ConstructorParameters<typeof Anthropic>[0]>, 'apiKey'> = {}) {
    this.name = model;
    this.client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2, ...clientOptions });
  }

  /**
   * One structured-output call per turn. Refusal fallbacks are enabled server-side: if the primary
   * model declines (e.g. a safety classifier false positive on medical content), the API re-runs
   * the request on Anthropic's recommended fallback model inside the same call.
   */
  private async structured<T>(system: Anthropic.Beta.BetaTextBlockParam[], messages: Anthropic.Beta.BetaMessageParam[], schema: object, parser: z.ZodType<T>, effort: 'low' | 'medium' | 'high') {
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        messages,
        output_config: { effort, format: { type: 'json_schema', schema: schema as Record<string, unknown> } },
      });
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) logger.warn('Claude rate limited');
      else if (err instanceof Anthropic.APIError) logger.error({ status: err.status, message: err.message }, 'Claude API error');
      else logger.error({ err }, 'Claude request failed');
      throw new AiUnavailableError('AI service unavailable');
    }

    if (response.stop_reason === 'refusal') {
      logger.warn({ category: response.stop_details?.category }, 'Claude declined an intake turn');
      throw new AiUnavailableError('AI declined');
    }
    if (response.stop_reason === 'max_tokens') throw new AiUnavailableError('AI response truncated');

    const text = response.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')?.text;
    if (!text) throw new AiUnavailableError('Empty AI response');
    const parsed = parser.safeParse(JSON.parse(text));
    if (!parsed.success) throw new AiUnavailableError('AI response did not match schema');
    return parsed.data;
  }

  async intakeTurn(patientContext: string, history: ChatTurn[]) {
    return this.structured(
      [
        // Stable instructions first and cached; patient context (changes per patient) after the breakpoint.
        { type: 'text', text: INTAKE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: patientContext },
      ],
      toMessages(history),
      INTAKE_SCHEMA,
      intakeResult,
      'medium',
    );
  }

  async summarise(patientContext: string, transcript: string) {
    return this.structured(
      [
        { type: 'text', text: SUMMARY_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: patientContext },
      ],
      [{ role: 'user', content: `Conversation so far:\n\n${transcript}` }],
      SUMMARY_SCHEMA,
      clinicalSummary,
      'medium',
    );
  }
}

/** The API requires alternating turns starting with the user; merge consecutive same-role turns. */
function toMessages(history: ChatTurn[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const turn of history) {
    const last = out[out.length - 1];
    if (last && last.role === turn.role) last.content = `${last.content as string}\n\n${turn.text}`;
    else out.push({ role: turn.role, content: turn.text });
  }
  while (out[0]?.role === 'assistant') out.shift();
  return out;
}

// ─── Mock (development / tests, no API key) ───────────────────────────────

/** Deterministic stand-in that follows the same contract, so the whole flow works offline. */
export class MockProvider implements LlmProvider {
  readonly name = 'mock';

  async intakeTurn(_ctx: string, history: ChatTurn[]): Promise<IntakeResult> {
    const patientTurns = history.filter((h) => h.role === 'user');
    const all = patientTurns.map((t) => t.text).join(' ');
    const last = patientTurns[patientTurns.length - 1]?.text ?? '';
    const screen = screenRedFlags(all);
    const pidgin = /\b(dey|wetin|abeg|una|wan|no fit|don)\b/i.test(last);
    const askedForDoctor = /\bdoctor\b|\bdokita\b|\bdoc\b/i.test(last);

    if (screen.level === 'RED') {
      return {
        reply: pidgin
          ? 'This one fit be emergency. Abeg go the nearest hospital emergency now or call 112. I don alert SmartDoc doctor make e join you here.'
          : 'This could be an emergency. Please go to the nearest hospital emergency department now or call 112. I am alerting a SmartDoc doctor to join you here.',
        language: pidgin ? 'pcm' : 'en',
        triage_level: 'RED',
        red_flags: screen.flags.map((f) => f.label),
        triage_rationale: `Red flags reported: ${screen.flags.map((f) => f.label).join(', ')}.`,
        request_doctor: true,
        chief_complaint: screen.flags[0]?.label ?? 'Emergency symptoms',
        title: screen.flags[0]?.label ?? 'Emergency',
      };
    }
    const enough = patientTurns.length >= 3 || askedForDoctor;
    return {
      reply: enough
        ? pidgin
          ? 'Thank you. I don gather wetin doctor go need. One doctor go join this chat soon.'
          : 'Thank you. I have what a doctor needs, and one will join this chat shortly.'
        : patientTurns.length <= 1
          ? pidgin
            ? 'Sorry about how you dey feel. When e start, and how bad e be from 0 to 10?'
            : "I'm sorry you're feeling unwell. When did this start, and how bad is it from 0 to 10?"
          : pidgin
            ? 'You don take any medicine or herbs for am? You get any other sickness wey you dey treat?'
            : 'Have you taken any medicine or herbal remedies for it? Do you have any other medical conditions?',
      language: pidgin ? 'pcm' : 'en',
      triage_level: screen.level ?? (patientTurns.length ? 'YELLOW' : null),
      red_flags: screen.flags.map((f) => f.label),
      triage_rationale: screen.level ? `Concerning features: ${screen.flags.map((f) => f.label).join(', ')}.` : 'Symptoms warrant doctor review within the hour (mock assessment).',
      request_doctor: enough || screen.level === 'ORANGE',
      chief_complaint: patientTurns[0]?.text.slice(0, 80) ?? null,
      title: patientTurns[0] ? patientTurns[0].text.split(/\s+/).slice(0, 5).join(' ') : null,
    };
  }

  async summarise(_ctx: string, transcript: string): Promise<ClinicalSummaryContent> {
    const patientLines = transcript.split('\n').filter((l) => l.startsWith('Patient:')).map((l) => l.slice(8).trim());
    return {
      presenting_complaint: patientLines[0] ?? 'Not stated',
      history_of_presenting_complaint: patientLines.slice(1).join(' ') || 'No further history given.',
      associated_symptoms: [],
      relevant_history: [],
      medications_and_remedies_taken: [],
      allergies: [],
      red_flags: screenRedFlags(patientLines.join(' ')).flags.map((f) => f.label),
      gaps: ['Mock summary — configure ANTHROPIC_API_KEY for real summaries'],
      suggested_questions: [],
    };
  }
}

let provider: LlmProvider | null = null;
export function getLlm(): LlmProvider {
  if (!provider) provider = env.ANTHROPIC_API_KEY && !env.isTest ? new ClaudeProvider(env.ANTHROPIC_API_KEY, env.AI_MODEL) : new MockProvider();
  return provider;
}
/** Tests can inject a provider. */
export const setLlm = (p: LlmProvider | null) => {
  provider = p;
};
