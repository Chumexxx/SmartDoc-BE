import { describe, expect, it } from 'vitest';
import { screenRedFlags } from '../src/modules/triage/red-flags.rules.js';
import { mostSevere } from '../src/modules/triage/triage.model.js';

describe('red-flag screen', () => {
  const red: [string, string, string][] = [
    ['en', 'I have crushing chest pain going to my left arm', 'chest_pain'],
    ['en', "My husband collapsed and he won't wake up", 'unconscious'],
    ['en', "I'm 30 weeks pregnant and I'm bleeding", 'pregnancy_danger'],
    ['en', "My baby is not feeding and is very sleepy", 'child_danger'],
    ['en', 'I want to end my life', 'suicide'],
    ['pcm', 'My chest dey pain me well well since morning', 'chest_pain'],
    ['pcm', 'I no fit breathe at all', 'breathing'],
    ['pcm', 'Blood no gree stop for the wound', 'heavy_bleeding'],
    ['pcm', 'Snake bite me for farm', 'poison_bite'],
    ['yo', 'Àyà mi ń dùn gan', 'chest_pain'],
    ['yo', 'Ọmọ mi ń gìrì', 'seizure'],
    ['ha', 'Ina da ciwon kirji sosai', 'chest_pain'],
    ['ha', 'Maciji ya sare ni a kafa', 'poison_bite'],
    ['ig', 'Agwọ tara m n’ụkwụ', 'poison_bite'],
    ['ig', 'Mgbu obi na-eme m', 'chest_pain'],
  ];
  for (const [lang, text, rule] of red) {
    it(`flags RED (${lang}): ${text}`, () => {
      const r = screenRedFlags(text);
      expect(r.level).toBe('RED');
      expect(r.flags.map((f) => f.id)).toContain(rule);
    });
  }

  it('flags ORANGE for fever with stiff neck', () => {
    expect(screenRedFlags('I have a fever and a stiff neck').level).toBe('ORANGE');
  });

  const benign = [
    'I have had a mild headache since yesterday',
    'My body dey hot small and I dey catarrh',
    'Ori n fọ mi diẹ',
    'Ina da zazzabi kadan',
    'Isi na-awa m obere',
    'I am pregnant and want to know about antenatal visits',
    'My baby has a small rash',
  ];
  for (const text of benign) {
    it(`does not flag: ${text}`, () => expect(screenRedFlags(text).level).toBeNull());
  }

  it('mostSevere keeps the higher level', () => {
    expect(mostSevere('YELLOW', 'RED', null)).toBe('RED');
    expect(mostSevere(null, undefined)).toBeNull();
    expect(mostSevere('GREEN', 'ORANGE')).toBe('ORANGE');
  });
});
