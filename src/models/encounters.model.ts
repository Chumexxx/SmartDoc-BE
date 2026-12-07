/** Upload limits for consultation media, in MB. */
export const MEDIA_MAX_MB = { voice: 15, image: 15, video: 50 } as const;
export type MediaKind = keyof typeof MEDIA_MAX_MB;

/** A patient can have at most this many open consultations at once. */
export const MAX_OPEN_CONSULTATIONS = 5;

/** The assistant's first message, in the patient's language. ⚠️ Machine-drafted translations: native-speaker review needed. */
export const GREETING: Record<string, string> = {
  en: "Hello, I'm SmartDoc's assistant. Tell me what's bothering you, in your own words and in your own language: English, Pidgin, Yorùbá, Hausa or Igbo. You can type or send a voice note. If this is an emergency, go to the nearest hospital or call 112.",
  pcm: 'How far, I be SmartDoc assistant. Tell me wetin dey worry you — you fit type or send voice note. If na emergency, go nearest hospital or call 112.',
  yo: 'Ẹ n lẹ, emi ni oluranlọwọ SmartDoc. Sọ ohun ti n yọ ọ lẹnu fun mi — o le kọ tabi fi ohun ranṣẹ. Ti o ba jẹ pajawiri, lọ si ile-iwosan to sunmọ tabi pe 112.',
  ha: 'Sannu, ni ne mataimakin SmartDoc. Faɗa mini abin da ke damunka — za ka iya rubutu ko aika saƙon murya. Idan gaggawa ce, je asibiti mafi kusa ko ka kira 112.',
  ig: 'Ndewo, abụ m onye inyeaka SmartDoc. Gwa m ihe na-enye gị nsogbu — ị nwere ike ide ma ọ bụ zipu ozi olu. Ọ bụrụ ihe mberede, gaa ụlọ ọgwụ kacha nso ma ọ bụ kpọọ 112.',
};
