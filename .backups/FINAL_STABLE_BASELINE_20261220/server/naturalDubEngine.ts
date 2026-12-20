import type { ProsodyOptions } from "msedge-tts";

export const NATURAL_ENGINE_NAME = "Natural Human-Like Dubbing Engine";

/**
 * Core rules injected into analysis & rescue prompts so translations sound
 * like real people speaking in everyday life — never literal or bookish AI text.
 */
export function buildNaturalConversationalBlock(targetLanguage: string): string {
  const norm = (targetLanguage || "").toLowerCase();

  let langSpecific =
    `- Adapt to the natural everyday spoken register, rhythm, and cultural context of ${targetLanguage}. Avoid stiff, literary, or dictionary-style phrasing.`;

  if (/\burdu\b|اردو/i.test(norm)) {
    langSpecific = `- URDU (پاکستانی روزمرہ بول چال):
  * Speak like real Pakistanis talking face-to-face — natural, warm, direct, never robotic or bookish.
  * Example: "Come with me, we are going to the washroom." -> "میرے ساتھ چلو، ہم واش روم جا رہے ہیں۔" (NOT stiff textbook words like "بیت الخلا" or "آرام گاہ").
  * Naturally keep everyday loanwords in Urdu script whenever locals actually say them: واش روم، موبائل، فون، ٹائم، اوکے، پلیز، سوری، کال، میسج، کار، پارکنگ، آفس، پرابلم، مسئلہ، شکریہ، ٹھیک ہے، یار، بس۔
  * Use natural everyday Urdu grammar (کیا ہو رہا ہے؟، چلو نا، ذرا رکو، مجھے پتہ نہیں، چھوڑو بھی) matching the speaker's age and relationship — avoid archaic Persian/Arabic or stiff Hindi words.`;
  } else if (/\bhindi\b|हिन्दी/i.test(norm)) {
    langSpecific = `- HINDI (आम बोलचाल वाली हिन्दी):
  * Speak like real everyday people chatting naturally — avoid heavy Sanskritized or textbook words ("शौचालय" -> "वॉशरूम", "दूरभाष" -> "फोन", "समय" -> "टाइम" when casual).
  * Naturally keep everyday words people use in speech (मोबाइल, फोन, वॉशरूम, टाइम, ओके, प्लीज, सॉरी, कार, ऑफिस, प्रॉब्लम, थैंक यू, ठीक है, यार).`;
  } else if (/\bpunjabi\b|پنجابی|majhi|jhangvi/i.test(norm)) {
    langSpecific = `- PUNJABI (قدرتی روزمرہ پنجابی):
  * Keep natural Punjabi cadence, tone, and everyday expressions (یار، دَس، ویکھ، چَل، ہُن، کی ہویا، ٹھیک آ، اوکے، موبائل، ٹائم، واش روم) — never sound like formal textbook Urdu or robotic translation.`;
  } else if (/\bsaraiki\b|سرائیکی|multani|riyasati/i.test(norm)) {
    langSpecific = `- SARAIKI (مقامی سرائیکی بول چال):
  * Use warm, authentic Multani/Derawali conversational Saraiki (تُساں، اَساں، مَیکوں، تَیکوں، ہُن، وَنج، ڈِیکھ، گِھن، کائنی، بہوں، چَنگا) and naturally keep everyday modern words (موبائل، ٹائم، واش روم، فون، اوکے، گاڑی) when spoken casually.`;
  } else if (/\bpashto|pukhto|pathani\b|پشتو|پښتو/i.test(norm)) {
    langSpecific = `- PASHTO (طبیعي ورځنۍ پښتو):
  * Use authentic everyday spoken Pashto with natural rhythm and local phrasing (زه، ته، څه، چیرته، څنګه، اوس، راشه، لاړ شه، ښه ده، یار، ټایم، موبایل، فون، اوکی) — never stiff bookish prose.`;
  } else if (/\barabic\b|العربية/i.test(norm)) {
    langSpecific = `- ARABIC (اللغة العربية اليومية):
  * Match the selected Arabic dialect or natural modern conversational spoken Arabic (not stiff news-anchor Fusha unless the character is formal), using natural everyday phrasing and culturally familiar terms.`;
  } else if (/\b(chinese|mandarin|cantonese)\b|中文|普通话|廣東話/i.test(norm)) {
    langSpecific = `- CHINESE (自然口语表达):
  * Use natural everyday spoken phrasing, modal particles (吧، 啊، 呢، 啦، 嘛), and conversational rhythm matching speaker age/relationship — never stiff written/literary translation.`;
  } else if (/\bjapanese\b|日本語/i.test(norm)) {
    langSpecific = `- JAPANESE (自然な会話表現):
  * Match natural everyday spoken Japanese (casual vs polite register based on relationship, realistic sentence endings like ね، よ، な، だよ، ですね), natural contractions, and proper cultural context — never stiff textbook Japanese.`;
  }

  return `NATURAL HUMAN-LIKE DUBBING ENGINE (CONVERSATIONAL INTELLIGENCE — MANDATORY):
1. CONTEXT-AWARE CONVERSATIONAL TRANSLATION (NOT WORD-FOR-WORD):
   - Understand the FULL sentence, speaker intent, mood, idioms, and scene context before translating.
   - Translate idioms and expressions into what a real native speaker would ACTUALLY say in that exact moment.
   - Resolve ambiguous words by context; avoid stiff, formal, robotic, or textbook wording.
2. NATURAL EVERYDAY LANGUAGE MIXING:
   - Do NOT force awkward purist translations for everyday modern words that real speakers naturally mix (e.g., washroom, mobile, phone, time, okay, please, sorry, car, office, problem).
   - Write those natural borrowed words smoothly in the target script so TTS pronounces them organically.
   - STRICT FIDELITY & SYNC: Never invent extra filler sentences, never alter the speaker's real meaning, and keep syllable length matched to the spoken [startSec, endSec] lip-sync window!
3. EMOTION & HUMAN DELIVERY TAG:
   - Set "emotion" accurately for EVERY segment by listening to the original actor's tone and energy:
     angry | furious | shouting | excited | panic | happy | joyful | warm | teasing | sarcastic | sad | crying | heartbroken | tired | whisper | soft | quiet | surprised | shocked | fearful | nervous | tense | urgent | calm | natural.
   - Keep natural punctuation (commas, question marks, exclamation marks, ellipses "...") where the real actor pauses, hesitates, reacts, or changes pitch so TTS delivers lifelike intonation and breathing cadence.
${langSpecific}`;
}

/**
 * Normalizes punctuation and micro-pauses for natural human-like prosody in Neural TTS.
 * Does NOT drop or add words and keeps meaning 100% intact.
 */
export function normalizeConversationalTextForTts(
  rawText: string,
  targetLanguage: string
): string {
  if (!rawText) return "";
  let s = rawText
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[♪♫♬♩★☆►◄●■◆▪▫]/g, " ")
    .replace(/\[[^\]]{1,24}\]/g, " ")
    .replace(/\.{3,}|…+/g, "... ")
    .replace(/\s*[-–—]{1,2}\s*/g, "، ")
    .replace(/\s+/g, " ")
    .trim();

  const isArabicScriptLang =
    /\b(urdu|punjabi|saraiki|sindhi|balochi|pashto|pukhto|pathani|persian|farsi|dari|arabic|kashmiri|qaisrani|kesrani|sulaimani|makrani|rakhshani|uyghur)\b|اردو|پنجابی|سرائیکی|سنڌي|بلوچی|پشتو|پښتو|فارسی|دری|العربية/i.test(
      targetLanguage || ""
    ) && !/gurmukhi|ਪੰਜਾਬੀ/i.test(targetLanguage || "");

  if (isArabicScriptLang) {
    // Native Arabic-script punctuation gives Neural TTS real question rise & comma breathing pauses.
    s = s
      .replace(/,/g, "،")
      .replace(/\?/g, "؟")
      .replace(/;/g, "؛")
      .replace(/،\s*،+/g, "، ")
      .replace(/؟\s*؟+/g, "؟")
      .replace(/\s+([،؟؛!.])/g, "$1")
      .replace(/([،؟؛!])(?=[^\s.،؟؛!"'»)])/g, "$1 ");

    // Smooth common awkward spacing on everyday Urdu/Pakistani English loanwords for fluent pronunciation.
    s = s
      .replace(/واش\s*روم/g, "واش روم")
      .replace(/موبائل\s*فون/g, "موبائل فون")
      .replace(/او\s*کے/g, "اوکے")
      .replace(/ٹھیک\s*ہے/g, "ٹھیک ہے")
      .replace(/بیت\s*الخلا/g, "واش روم");
  } else {
    // Restore ASCII commas for non-Arabic scripts if dashes were converted above.
    s = s
      .replace(/،/g, ",")
      .replace(/,\s*,+/g, ", ")
      .replace(/\s+([,?!.;:])/g, "$1")
      .replace(/([,?!;:])(?=[^\s,?!.;:"'»)])/g, "$1 ");
  }

  return s.replace(/\s+/g, " ").trim();
}

/**
 * Maps detected actor emotion + delivery type to gentle, realistic Edge Neural TTS ProsodyOptions.
 * Clamped safely so voices stay natural, young, and never sound robotic, distorted, or chipmunk.
 */
export function buildHumanProsodyOptions(params: {
  emotion?: string;
  deliveryType?: "dialogue" | "singing" | "crowd";
  speakingRate?: number;
}): ProsodyOptions {
  const emo = String(params.emotion || "natural").toLowerCase().trim();
  const isCrowd = params.deliveryType === "crowd";
  const baseRatePct = Math.round(((params.speakingRate || 1) - 1) * 100);

  let rateDelta = 0;
  let pitchDelta = 0;
  let volumeDelta = 0;

  if (isCrowd) {
    rateDelta = 6;
    pitchDelta = 3;
    volumeDelta = 10;
  } else if (/(shout|yell|scream|rage|furious|panic|frantic)/.test(emo)) {
    rateDelta = 8;
    pitchDelta = 4;
    volumeDelta = 16;
  } else if (/(angry|mad|annoy|argu|harsh|fierce|stern|threat)/.test(emo)) {
    rateDelta = 5;
    pitchDelta = 2;
    volumeDelta = 12;
  } else if (/(whisper|quiet|soft|intimat|secret|gentle|shy|murmur)/.test(emo)) {
    rateDelta = -6;
    pitchDelta = -2;
    volumeDelta = -20;
  } else if (/(sad|cry|sob|heartbreak|grief|lonely|regret|upset|hurt|depress)/.test(emo)) {
    rateDelta = -8;
    pitchDelta = -3;
    volumeDelta = -8;
  } else if (/(tired|exhaust|sleep|weary|weak|slow|sigh)/.test(emo)) {
    rateDelta = -9;
    pitchDelta = -3;
    volumeDelta = -10;
  } else if (/(surprise|shock|astonish|amaze|disbelief|gasp|stun)/.test(emo)) {
    rateDelta = 5;
    pitchDelta = 5;
    volumeDelta = 8;
  } else if (/(fear|scare|afraid|nervous|anxious|worr|tense|trembl)/.test(emo)) {
    rateDelta = 6;
    pitchDelta = 3;
    volumeDelta = -4;
  } else if (/(happy|joy|excit|cheer|laugh|delight|thrill|glad|love|warm|smile)/.test(emo)) {
    rateDelta = 4;
    pitchDelta = 4;
    volumeDelta = 4;
  } else if (/(urgent|hurry|rush|fast|warn|alert)/.test(emo)) {
    rateDelta = 8;
    pitchDelta = 2;
    volumeDelta = 8;
  } else if (/(sarcas|teas|smirk|mock|playful|flirt|ironic)/.test(emo)) {
    rateDelta = -1;
    pitchDelta = 3;
    volumeDelta = 2;
  } else if (/(calm|relax|peace|serene|reassur|comfort)/.test(emo)) {
    rateDelta = -3;
    pitchDelta = -1;
    volumeDelta = -3;
  }

  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));
  const finalRate = clamp(baseRatePct + rateDelta, -18, 18);
  const finalPitch = clamp(pitchDelta, -5, 6);
  const finalVol = clamp(volumeDelta, -25, 20);

  const fmtPct = (v: number) => `${v >= 0 ? "+" : ""}${v}%`;
  return {
    rate: fmtPct(finalRate),
    pitch: fmtPct(finalPitch),
    volume: fmtPct(finalVol),
  };
}

/**
 * Rich human-acting style instruction for Tier 1 Gemini TTS.
 */
export function buildHumanTtsStylePrompt(params: {
  targetLanguage: string;
  gender?: string;
  ageGroup?: string;
  estimatedAgeYears?: number;
  voiceStyle?: string;
  emotion?: string;
  deliveryType?: "dialogue" | "singing" | "crowd";
  regionalPronNote?: string;
}): string {
  const safeStyle = (params.voiceStyle || "natural everyday conversational actor")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 90);
  const safeEmotion = (params.emotion || "natural").replace(/[\r\n]+/g, " ").slice(0, 32);
  const ageHint = params.estimatedAgeYears ? `${params.estimatedAgeYears}-year-old ` : "";
  const reg = params.regionalPronNote || "";

  if (params.deliveryType === "crowd") {
    return `Lively spontaneous group reaction in everyday ${params.targetLanguage}${reg} with ${safeEmotion} energy, realistic human prosody, never robotic.`;
  }
  return `${ageHint}${params.gender || "natural"} ${params.ageGroup || "young"} human voice actor (${safeStyle}) speaking everyday conversational ${params.targetLanguage}${reg} with genuine ${safeEmotion} emotion, natural breathing pauses, realistic intonation and rhythm — NOT reading text, NOT an announcer or AI assistant.`;
}
