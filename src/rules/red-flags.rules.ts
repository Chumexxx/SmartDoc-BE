import type { TriageLevel } from '@prisma/client';

/**
 * Deterministic red-flag screen. It runs on every patient message BEFORE and independently of the
 * AI, so an emergency is caught even if the model is slow, down, or wrong. The final level is the
 * more severe of this screen and the AI's assessment.
 *
 * Phrases cover English, Nigerian Pidgin, Yoruba, Hausa and Igbo. Text is lower-cased and
 * diacritics are stripped (so "àyà" matches "aya").
 *
 * ⚠️ CLINICAL REVIEW REQUIRED: this list is a starting point written by engineers. Before launch it
 * must be reviewed and extended by Nigerian clinicians and native speakers of each language, and
 * every change should come with a test in tests/redFlags.test.ts.
 */

export interface RedFlagRule {
  id: string;
  level: TriageLevel;
  label: string;
  /** Any phrase matching triggers the rule (unless `requiresAny` is set). */
  phrases: string[];
  /** When set, at least one of these must ALSO match (e.g. "pregnant" + "bleeding"). */
  requiresAny?: string[];
}

export const RULES: RedFlagRule[] = [
  {
    id: 'chest_pain',
    level: 'RED',
    label: 'Chest pain',
    phrases: [
      'chest pain', 'pain in my chest', 'chest is paining', 'chest tightness', 'tight chest', 'crushing chest',
      'chest dey pain', 'my chest dey pain', 'chest dey hurt', // pcm
      'aya mi n dun', 'aya n dun mi', 'irora aya', // yo
      'ciwon kirji', 'kirji na ciwo', 'kirjina na ciwo', // ha
      'mgbu obi', 'obi m na-afu m ufu', 'obi na-afu m ufu', // ig
    ],
  },
  {
    id: 'breathing',
    level: 'RED',
    label: 'Severe difficulty breathing',
    phrases: [
      "can't breathe", 'cannot breathe', 'cant breathe', 'difficulty breathing', 'struggling to breathe', 'gasping for air',
      'shortness of breath', 'short of breath', 'choking',
      'i no fit breathe', 'breath dey cut', 'breath no dey come', 'breath dey hook', // pcm
      'mi o le mi', 'ko le mi', 'emi n ja', // yo
      'wahalar numfashi', 'ba na iya numfashi', 'numfashi ya yi wuya', // ha
      'enweghi m ike iku ume', 'iku ume na-esiri m ike', // ig
    ],
  },
  {
    id: 'unconscious',
    level: 'RED',
    label: 'Unconscious or unresponsive',
    phrases: [
      'unconscious', 'passed out', 'not responding', 'unresponsive', 'fainted', 'collapsed', "won't wake up", 'cannot wake',
      'e don faint', 'im don faint', 'e collapse', 'e no dey respond', 'im no dey wake', // pcm
      'o daku', 'daku', // yo
      'ya suma', 'ta suma', 'suma', // ha
      'o dara mba', 'dara mba', // ig
    ],
  },
  {
    id: 'seizure',
    level: 'RED',
    label: 'Seizure / convulsion',
    phrases: [
      'seizure', 'convulsion', 'convulsing', 'fitting', 'having fits',
      'e dey jerk', 'body dey shake anyhow', // pcm
      'o n giri', 'giri', // yo
      'farfadiya', 'jijjiga', // ha
      'akwukwu', // ig
    ],
  },
  {
    id: 'heavy_bleeding',
    level: 'RED',
    label: 'Heavy bleeding or blood in vomit/cough',
    phrases: [
      'bleeding heavily', 'heavy bleeding', "won't stop bleeding", 'wont stop bleeding', 'bleeding a lot', 'lots of blood', 'a lot of blood',
      'vomiting blood', 'coughing blood', 'coughing up blood',
      'blood no gree stop', 'blood dey comot plenty', 'blood plenty', 'dey vomit blood', // pcm
      'eje pupo', 'eje ko duro', 'bi eje', // yo
      'zubar jini da yawa', 'jini baya tsayawa', 'amai da jini', // ha
      'obara na-agba nke ukwuu', 'obara anaghi akwusi', // ig
    ],
  },
  {
    id: 'stroke',
    level: 'RED',
    label: 'Possible stroke',
    phrases: [
      'face drooping', 'face is drooping', 'one side of my body', 'one side is weak', 'slurred speech', 'speech is slurred',
      "can't move my arm", "can't move my leg", 'sudden weakness', 'sudden numbness',
      'one side no dey work', 'mouth don turn', 'mouth don twist', // pcm
      'egba', 'apa kan ko sise', // yo
      'shanyewar jiki', 'bangare daya ya mutu', // ha
      'otu akuku aru anaghi aru oru', // ig
    ],
  },
  {
    id: 'suicide',
    level: 'RED',
    label: 'Suicidal thoughts or self-harm',
    phrases: [
      'kill myself', 'suicide', 'end my life', 'want to die', "don't want to live", 'dont want to live', 'harm myself', 'hurt myself',
      'take my life', 'drank sniper', 'drink sniper', 'took poison',
      'i wan kill myself', 'i wan die', 'make i just die', // pcm
      'pa ara mi', 'mo fe ku', // yo
      'kashe kaina', 'ina so in mutu', // ha
      'gbuo onwe m', 'achoro m ibi ndu', // ig
    ],
  },
  {
    id: 'poison_bite',
    level: 'RED',
    label: 'Poisoning or snake bite',
    phrases: [
      'snake bite', 'snake bit', 'bitten by a snake', 'swallowed poison', 'drank kerosene', 'drank bleach', 'drank petrol', 'overdose',
      'snake bite am', 'snake bite me', 'e drink poison', // pcm
      'ejo bu', 'ejo ge', // yo
      'maciji ya sare', 'maciji ya cije', 'guba', // ha
      'agwo tara', 'agwo tara m', // ig
    ],
  },
  {
    id: 'anaphylaxis',
    level: 'RED',
    label: 'Severe allergic reaction',
    phrases: ['throat is closing', 'throat closing', 'throat swelling', 'tongue swelling', 'lips swelling', 'face swelling', 'my throat dey close'],
    requiresAny: ['breath', 'breathe', 'swallow', 'numfashi', 'ume', 'mi'],
  },
  {
    id: 'pregnancy_danger',
    level: 'RED',
    label: 'Danger sign in pregnancy',
    phrases: ['pregnant', 'pregnancy', 'weeks pregnant', 'months pregnant', 'belle', 'get belle', 'oyun', 'mo loyun', 'ciki', 'ina da ciki', 'di ime', 'afo ime'],
    requiresAny: [
      'bleeding', 'blood', 'severe headache', 'blurred vision', 'baby not moving', 'baby is not moving', 'water broke', 'convulsion', 'fits', 'swollen face',
      'eje', 'jini', 'obara', 'pikin no dey move', 'baby no dey move',
    ],
  },
  {
    id: 'child_danger',
    level: 'RED',
    label: 'Danger sign in a child',
    phrases: ['baby', 'my child', 'my son', 'my daughter', 'infant', 'newborn', 'pikin', 'omo mi', 'yaro na', 'yarinya ta', 'jariri', 'nwa m'],
    requiresAny: [
      'not feeding', "can't drink", 'cannot drink', 'not breastfeeding', 'very sleepy', 'cannot wake', 'convulsion', 'fitting', 'unconscious', 'vomits everything',
      'no dey suck', 'no dey drink', 'e dey jerk', 'giri', 'farfadiya', 'ba ya sha', 'anaghi anu ara',
    ],
  },
  // ORANGE — very urgent but not immediately life-threatening
  {
    id: 'meningism',
    level: 'ORANGE',
    label: 'Fever with stiff neck',
    phrases: ['stiff neck', 'neck is stiff', 'neck dey stiff', 'orun mi le'],
    requiresAny: ['fever', 'hot', 'temperature', 'iba', 'zazzabi', 'oku', 'body dey hot'],
  },
  {
    id: 'severe_abdominal',
    level: 'ORANGE',
    label: 'Severe abdominal pain',
    phrases: ['severe abdominal pain', 'severe stomach pain', 'worst stomach pain', 'belle dey pain me well well', 'inu mi n dun gidigidi', 'ciwon ciki mai tsanani', 'afo m na-afu m ufu nke ukwuu'],
  },
  {
    id: 'dehydration',
    level: 'ORANGE',
    label: 'Signs of severe dehydration',
    phrases: ['no urine', "haven't urinated", 'not passing urine', 'cannot keep water down', "can't keep anything down", 'vomiting everything', 'i no dey piss'],
  },
];

/** Lower-case, strip accents/tone marks, collapse whitespace and punctuation (keeping apostrophes). */
export function normalise(text: string): string {
  return ` ${text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()} `;
}

const contains = (haystack: string, phrase: string) => {
  const p = normalise(phrase).trim();
  // Short single words must match whole words (avoid "giri" inside another word); phrases can match anywhere.
  return p.includes(' ') || p.length > 6 ? haystack.includes(p) : haystack.includes(` ${p} `);
};

export interface RedFlagResult {
  level: TriageLevel | null;
  flags: { id: string; label: string; level: TriageLevel }[];
}

export function screenRedFlags(text: string): RedFlagResult {
  const t = normalise(text);
  const flags = RULES.filter(
    (r) => r.phrases.some((p) => contains(t, p)) && (!r.requiresAny || r.requiresAny.some((p) => contains(t, p))),
  ).map((r) => ({ id: r.id, label: r.label, level: r.level }));
  const level = flags.some((f) => f.level === 'RED') ? 'RED' : flags.length ? 'ORANGE' : null;
  return { level, flags };
}
