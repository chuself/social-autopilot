try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch {}
import { completeJson } from "../src/llm.js";
import { OPENING_RULES } from "../src/brain.js";
const out = await completeJson(`Write ONLY the first three spoken lines of a 30-second reel for Operra, a hotel management system in Tanzania, about guests waiting at a slow front desk check-in. Give one version in natural Tanzanian Kiswahili and one in English.
Rules:
${OPENING_RULES}
- Line 3 hands over plainly to who solves it.
Return ONLY JSON: {"sw": ["line 1", "line 2", "line 3"], "en": ["line 1", "line 2", "line 3"]}`);
console.log(JSON.stringify(out, null, 1));
const sw = /\bu(me|na|li|ta|ki|si|nge)\w+|\bwewe\b|\b\w*(yako|lako|chako|zako|wako|kwako)\b|\?|\b(sio|siyo|basi|ila|kumbe|eti|unajua)\b/i;
const en = /\byou\b|\byour\b|\?|\b(right|so|turns out)\b/i;
const shapes = /hapo ndipo|linabadilisha hilo|gundua|umechoka na|that'?s where we come in|changes that|say goodbye|discover|introducing|look no further/i;
console.log("sw talks to owner:", sw.test(out.sw[0]), "| en talks to owner:", en.test(out.en[0]), "| ad shapes:", shapes.test([...out.sw, ...out.en].join(" ")), "| words in line 1:", out.sw[0].split(/\s+/).length, out.en[0].split(/\s+/).length);
