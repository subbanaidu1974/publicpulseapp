import type { Lang } from "../../i18n";

/** Strings of the Live tab (S-297). The Telugu is a machine draft and has not been reviewed by a native speaker. */
const EN = {
  "l.refused": "This channel cannot be played here right now.",
  "l.openyt": "Open on YouTube",
  "l.next": "Try next channel",
  "l.stalled": "The video has not started yet. Press play in the player, or use one of these.",
  "l.unavailable": "Unavailable here",
  "l.site": "Official site",
  "l.group.te": "Telugu",
  "l.group.in": "Hindi and other Indian languages",
  "l.group.en": "English",
  "l.group.other": "Other channels",
};
export type LiveKey = keyof typeof EN;
const TE: Record<LiveKey, string> = {
  "l.refused": "ఈ ఛానల్‌ను ప్రస్తుతం ఇక్కడ ప్లే చేయలేము.",
  "l.openyt": "YouTube‌లో తెరవండి",
  "l.next": "తర్వాతి ఛానల్ ప్రయత్నించండి",
  "l.stalled": "వీడియో ఇంకా మొదలవలేదు. ప్లేయర్‌లో ప్లే నొక్కండి, లేదా వీటిలో ఒకటి వాడండి.",
  "l.unavailable": "ఇక్కడ అందుబాటులో లేదు",
  "l.site": "అధికారిక సైట్",
  "l.group.te": "తెలుగు",
  "l.group.in": "హిందీ, ఇతర భారతీయ భాషలు",
  "l.group.en": "ఇంగ్లీష్",
  "l.group.other": "ఇతర ఛానళ్లు",
};
export const liveText = (lang: Lang, k: LiveKey): string => (lang === "te" ? TE[k] : EN[k]);
