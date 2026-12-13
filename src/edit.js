/**
 * Photo edits with Ideogram 4.6 through the MOSS gateway's POST /edit.
 *
 * Owner's go-ahead 2026-12-13 ("build it and have alice utilise it intelligently"),
 * for two jobs only:
 *   pair    the SAME place twice: the problem photo MOSS draws (the hook), then the
 *           same photo with the trouble taken away (the payoff / last slide). Before
 *           this, the hook and the payoff were two different invented places.
 *   repair  take lettering off a drawn photo instead of throwing the photo away
 *           (1 Dec: "HOTEL DAR ES SALAONI" across a window).
 * Never on a real app screen or a logo: the model redraws text.
 *
 * The edit route lives on Kiwanda's gateway (MOSS_EDIT_URL, same MOSS_API_KEY),
 * not on the chuself one Alice draws with. Edits keep every pixel they did not
 * touch (the gateway's snapback), and the gateway never runs the model's own
 * prompt rewriter (it invented a brand and a KSh price in testing).
 *
 * Budget: config.edits.perDay (default 3) successful edits per UTC day, counted
 * from the usage meter, so it holds across the plan and reel workflows.
 * Kill switch: config.edits.enabled = false.
 *
 * Nothing here throws. null means "carry on with the picture you already have";
 * after the 21 Nov outage an optional step must never stop a post.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { recordUsage } from "./usage.js";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Anything that carries writing makes an image model write on it (same list as the studio's prompt guard). */
export const WRITES = /\b(papers?|sheets?|documents?|invoices?|receipts?|books?|ledgers?|folders?|notebooks?|notepads?|screens?|laptops?|monitors?|computers?|phones?|tablets?|signs?|signage|menus?|newspapers?|labels?|posters?|whiteboards?|calendars?|clipboards?|card machines?|keyboards?|number plates?|licen[cs]e plates?|banners?|bottles?|cans?|packets?|boxes|text|words?|letters?|logos?|brands?)\b/i;

function settings() {
  try {
    const c = JSON.parse(readFileSync(path.join(ROOT, "state", "config.json"), "utf8")).edits ?? {};
    return { enabled: c.enabled !== false, perDay: Number.isFinite(Number(c.perDay)) ? Number(c.perDay) : 3 };
  } catch {
    return { enabled: true, perDay: 3 };
  }
}

/** Successful edits so far today (UTC), across every workflow run that has committed its meter. */
export function editsToday(day = new Date().toISOString().slice(0, 10)) {
  const dir = path.join(ROOT, "state", "usage", day);
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (line.includes('"moss-edit"') && line.includes('"ok":true')) n++;
    }
  }
  return n;
}

/** Why an edit cannot run now, or null when it can. */
export function editBlocked() {
  if (!process.env.MOSS_EDIT_URL || !process.env.MOSS_API_KEY) return "MOSS_EDIT_URL / MOSS_API_KEY not set";
  const s = settings();
  if (!s.enabled) return "edits switched off in config";
  const used = editsToday();
  if (used >= s.perDay) return `today's ${s.perDay} edits are used`;
  return null;
}

/**
 * What to take away from the problem photo so the same place reads calm. Tested 13 Dec 2026:
 * Ideogram barely ADDS chaos to a wide shot (a lobby "piled with suitcases" came back with three
 * bags on the counter), but it REMOVES cleanly (luggage, waiting guests, a tray on the floor, all
 * gone and filled in). Repositioning failed too: "stand the bell upright" put a giant bell on the
 * floor. So the problem is drawn by MOSS, and the calm is an edit that only takes things away.
 */
export function calmErrors(calm) {
  const t = String(calm ?? "").trim();
  if (!t) return ["empty"];
  const errs = [];
  const words = t.split(/\s+/).length;
  if (words < 4 || words > 40) errs.push(`${words} words (4-40)`);
  if (/\d/.test(t)) errs.push("has a digit");
  if (!/\b(take away|takes away|remove|removes|clear|clears|without)\b/i.test(t)) errs.push('must say what to take away ("take away ...")');
  const move = /\b(stand|put|place|move|add|set|straighten|arrange|upright|replace|swap|turn)\b/i.exec(t);
  if (move) errs.push(`"${move[0]}" asks to move or add something; only take things away`);
  const m = WRITES.exec(t);
  if (m) errs.push(`mentions "${m[0]}", which the model will letter`);
  return errs;
}

export const calmPrompt = (calm) =>
  `Tidy this exact place: ${String(calm).trim().replace(/^tidy this exact place:\s*/i, "").replace(/\.?$/, ".")} Fill each cleared area with exactly what is behind it: the same floor, wall, counter or table. Keep the room, the light and the camera angle exactly the same.`;

export const REPAIR =
  "Remove every word, letter, number, logo and sign from the picture. Fill each of those areas with exactly what would be behind it: the same wall, glass, sky, fabric or wood. Keep everything else exactly the same.";

function size(file) {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", file], { encoding: "utf8" });
  const s = JSON.parse(out).streams[0];
  return { w: s.width, h: s.height };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string} inFile   the picture to edit (PNG or JPEG)
 * @param {string} prompt   exact wording; use calmPrompt() or REPAIR
 * @param {string} outFile  PNG written at the input's size
 * @returns {Promise<string|null>} outFile, or null (budget, gateway, timeout: the caller keeps its picture)
 */
export async function editImage(inFile, prompt, outFile, { feature = "edit", post = null, kind = "pair", timeoutMs = 8 * 60_000 } = {}) {
  const why = editBlocked();
  if (why) {
    console.log(`  edit skipped (${kind}): ${why}`);
    return null;
  }
  const jpg = `${outFile}.in.jpg`;
  const raw = `${outFile}.raw.png`;
  const t0 = Date.now();
  try {
    const { w, h } = size(inFile);
    // A 5 MB PNG timed out on upload (JK befores); a JPEG at q2 is about a tenth of that.
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", inFile, "-q:v", "2", jpg]);
    const base = process.env.MOSS_EDIT_URL.replace(/\/$/, "");
    const headers = { authorization: `Bearer ${process.env.MOSS_API_KEY}` };
    const res = await fetch(`${base}/edit`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ prompt, images: [readFileSync(jpg).toString("base64")], seed: 1 }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`/edit ${res.status} ${(await res.text()).slice(0, 160)}`);
    const { id } = await res.json();
    for (;;) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`);
      const j = await fetch(`${base}/jobs/${id}`, { headers, signal: AbortSignal.timeout(60_000) });
      if (j.status === 202) {
        await sleep(4000);
        continue;
      }
      if (!j.ok) throw new Error(`job ${j.status} ${(await j.text()).slice(0, 160)}`);
      writeFileSync(raw, Buffer.from(await j.arrayBuffer()));
      break;
    }
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", raw, "-vf", `scale=${w}:${h}:flags=lanczos`, outFile]);
    if (!existsSync(outFile)) throw new Error("no output written");
    recordUsage({ provider: "moss-edit", model: "ideogram-4.6-dev", feature, post, ok: true });
    console.log(`  edit (${kind}) done in ${Math.round((Date.now() - t0) / 1000)} s: ${path.basename(outFile)}`);
    return outFile;
  } catch (e) {
    recordUsage({ provider: "moss-edit", model: "ideogram-4.6-dev", feature, post, ok: false, error: e.message });
    console.warn(`  edit (${kind}) failed, keeping the original picture: ${String(e.message).split("\n")[0]}`);
    return null;
  } finally {
    for (const f of [jpg, raw]) rmSync(f, { force: true });
  }
}

const LETTERING_PROMPT = `Look at this photo. Answer ONLY JSON: {"lettering": true|false, "what": "the words or marks you can see, or empty"}.
lettering: ANY readable or pseudo-readable writing, letters, numbers, logos, signage or labels anywhere, however small (not plain textures).`;

/** true / false from the vision model, or null when it could not look (free quota). */
export async function hasLettering(file, { post = null } = {}) {
  try {
    const { describeImage } = await import("./llm.js");
    const v = await describeImage(readFileSync(file), file.endsWith(".png") ? "image/png" : "image/jpeg", LETTERING_PROMPT, { feature: "edit-vision", post });
    return v ? Boolean(v.lettering) : null;
  } catch {
    return null;
  }
}
