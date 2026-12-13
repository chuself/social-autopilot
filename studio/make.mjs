#!/usr/bin/env node
/**
 * Brief in, finished reel out.
 *
 *   node studio/make.mjs <brief.json> --out reel.mp4 [--voice voice.mp3] [--work dir]
 *
 * - A scene's `image` is a file path if it exists, otherwise a MOSS prompt;
 *   every prompt in the reel goes to MOSS in ONE batch (one GPU start-up).
 * - No --voice: the brief's `narration` is spoken by Alice's own TTS
 *   (src/audio.js), unchanged. The voice is never edited; the picture and
 *   the effects follow it.
 * - Effects are synthesised from the cue list the page itself produced, and
 *   laid under the voice at unity.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compose, validateBrief } from "./compose.mjs";
import { pauses } from "./timing.mjs";
import { renderSfx, VOCABULARY } from "./sfx.mjs";
import { renderPage } from "./render.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SFX_BUS = 0.6; // effects bus, about -4.4 dB under unity

export async function makeReel(brief, { out, voice = null, work = null, fps = 30, brandId = "operra", reuse = false, pageOnly = false, reseed = {}, override = {} } = {}) {
  validateBrief(brief);
  const dir = work ?? path.join(ROOT, "state", "frames", "studio", brief.id ?? "reel");
  mkdirSync(dir, { recursive: true });
  const brand = { ...JSON.parse(readFileSync(path.join(ROOT, "brands", brandId, "brand.json"), "utf8")), id: brandId };
  if (brief.style === "ink") return makeInk(brief, brand, dir, { out, voice, fps, reuse, pageOnly });

  // Same place, twice (src/edit.js): with a "calm" the hook is MOSS's photo of the problem, and the
  // payoff is that same photo with the trouble taken away by an edit. The payoff's own prompt is
  // then not drawn; it is kept only as the fallback if the edit cannot be made.
  const last = brief.scenes.length - 1;
  const { editBlocked, editImage, calmPrompt, calmErrors } = await import("../src/edit.js");
  const pairing = Boolean(brief.calm) && !calmErrors(brief.calm).length && brief.scenes[0]?.type === "place" && brief.scenes[last]?.type === "payoff"
    && typeof brief.scenes[0].image === "string" && !existsSync(path.resolve(brief.scenes[0].image))
    && (!editBlocked() || (reuse && existsSync(path.join(dir, "s-calm.png"))));

  // Images: existing files are used as they are; prompts go to MOSS together.
  const jobs = [];
  const scenes = brief.scenes.map((s, i) => {
    if (!s.image) return { ...s };
    // a repaired picture (lettering taken off by an edit) stands in for the drawn one; its prompt stays for a redraw
    if (override[i] && existsSync(override[i])) return { ...s, image: override[i], imagePrompt: s.image, imageSeed: reseed[i] ?? s.seed, repaired: true };
    if (pairing && i === last) return { ...s, imagePrompt: s.image, image: null, pairedTo: 0 };
    if (existsSync(path.resolve(s.image))) return { ...s, image: path.resolve(s.image) };
    const file = path.join(dir, `s${i}.png`);
    // --reuse: an image already made for this scene is kept (iterating on layout costs nothing)
    // --reuse keeps an image only if it was drawn from this exact prompt
    const promptFile = `${file}.prompt.txt`;
    const same = existsSync(promptFile) && readFileSync(promptFile, "utf8") === s.image;
    if (reuse && same && existsSync(file) && reseed[i] === undefined) return { ...s, image: file, imagePrompt: s.image };
    writeFileSync(promptFile, s.image);
    jobs.push({ i, prompt: s.image, outFile: file, aspect: "9:16", seed: reseed[i] ?? s.seed });
    return { ...s, image: file, imagePrompt: s.image };
  });
  if (jobs.length) {
    const { generateBackgrounds } = await import("../src/background.js");
    const done = await generateBackgrounds(jobs, { fallbackProviders: false });
    done.forEach((d, k) => {
      if (!d?.file) throw new Error(`scene ${jobs[k].i + 1}: no image could be made`);
      scenes[jobs[k].i].image = d.file;
      scenes[jobs[k].i].imageSeed = d.seed;
    });
  }
  let pair = null;
  if (pairing) {
    const hook = scenes[0].image; // the problem, as drawn (or as repaired)
    const file = path.join(dir, "s-calm.png");
    const key = `${file}.key.txt`;
    const want = `${createHash("sha1").update(readFileSync(hook)).digest("hex")}\n${brief.calm}`; // same photo + same calm = same edit
    const calm = reuse && existsSync(file) && existsSync(key) && readFileSync(key, "utf8") === want
      ? file
      : await editImage(hook, calmPrompt(brief.calm), file, { feature: "reel-pair", post: brief.id, kind: "pair" });
    if (calm) {
      writeFileSync(key, want);
      scenes[last] = { ...scenes[last], image: calm, imageSeed: scenes[0].imageSeed };
      pair = { calm: brief.calm };
    } else {
      // no edit today: the payoff draws its own place, as before
      const { generateBackgrounds } = await import("../src/background.js");
      const out = path.join(dir, `s${last}.png`);
      const [d] = await generateBackgrounds([{ i: last, prompt: scenes[last].imagePrompt, outFile: out, aspect: "9:16", seed: reseed[last] ?? brief.scenes[last].seed }], { fallbackProviders: false });
      if (!d?.file) throw new Error(`scene ${last + 1}: no image could be made`);
      scenes[last] = { ...scenes[last], image: d.file, imageSeed: d.seed, pairedTo: undefined };
    }
  }
  const imageFiles = scenes.map((s) => s.image ?? null);
  for (const s of scenes) if (s.image) s.image = `file:///${s.image.replace(/\\/g, "/")}`;

  // Voice: given, or Alice's own TTS from the narration.
  const voiceFile = await voiceFor(brief, dir, voice, reuse);
  const v = await pauses(voiceFile);

  // The real app: each "app" scene's frames are cut to the time the voice gives it, so a dry
  // compose first fixes every scene's window (compose is deterministic), then the real one.
  if (scenes.some((s) => s.type === "app")) {
    const { sequence } = await import("./screens.mjs");
    const plan = compose({ ...brief, scenes }, v, brand);
    scenes.forEach((s, i) => {
      if (s.type !== "app") return;
      const w = plan.windows[i];
      const lead = scenes[i - 1]?.type === "app" ? 0.5 : 0.85; // the phone has landed before the app moves
      const q = sequence(s.screen, path.join(dir, "screens"), { dur: w.t1 - w.t0 + 0.3, lead, width: 560 });
      s.seq = { lead: 0, speed: q.speed, frames: q.frames.map((f) => ({ t: f.t, src: `file:///${f.file.replace(/\\/g, "/")}` })) };
      s.seqInfo = { ref: s.screen, from: q.from, to: q.to, speed: q.speed, frames: q.frames.length };
    });
  }
  const reel = compose({ ...brief, scenes }, v, brand);
  const page = path.join(dir, "page.html");
  writeFileSync(page, reel.html);
  for (const c of reel.cues) if (!VOCABULARY[c.type]) throw new Error(`cue ${c.type} has no meaning`);

  const meta = { id: brief.id, out, duration: reel.duration, cuts: reel.cuts, joins: reel.joins, ledger: reel.ledger, cues: reel.cues, voice: voiceFile,
    windows: reel.windows, endAt: reel.endAt, allowed: reel.allowed, imageFiles,
    images: scenes.map((s) => (s.imagePrompt ? { prompt: s.imagePrompt, seed: s.imageSeed } : null)),
    screens: scenes.map((s) => s.seqInfo ?? null), pair, repaired: scenes.map((s, i) => (s.repaired ? i : -1)).filter((i) => i >= 0) };
  writeFileSync(path.join(dir, "reel.json"), JSON.stringify(meta, null, 1));
  if (pageOnly) return { ...meta, page, dir };
  await finish(page, voiceFile, reel.cues, reel.duration, dir, out, fps);
  return { ...meta, dir };
}

async function voiceFor(brief, dir, voice, reuse) {
  let voiceFile = voice ?? (reuse && existsSync(path.join(dir, "voice.mp3")) ? path.join(dir, "voice.mp3") : null);
  if (!voiceFile) {
    if (!brief.narration) throw new Error("no --voice and no narration in the brief");
    const { speak } = await import("../src/audio.js");
    voiceFile = await speak(brief.narration, brief.language, path.join(dir, "voice.mp3"));
    if (!voiceFile) throw new Error("voiceover failed");
  }
  return voiceFile;
}

async function finish(page, voiceFile, cues, duration, dir, out, fps) {
  const sfx = await renderSfx(cues, duration, path.join(dir, "sfx.wav"));
  const mix = path.join(dir, "mix.m4a");
  // A mono voice is copied to both channels at unity: amix's own upmix would
  // quietly lower it by 3 dB, and the voice is the one thing not to touch.
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", voiceFile, "-i", sfx,
    "-filter_complex", `[0:a]aresample=44100,pan=stereo|c0=c0|c1=c0,apad[v];[1:a]volume=${SFX_BUS}[s];[v][s]amix=inputs=2:normalize=0:duration=longest[a]`,
    "-map", "[a]", "-t", String(duration), "-c:a", "aac", "-b:a", "192k", mix]);
  await renderPage(page, mix, out, { fps });
}

// Ink & wash: drawn in code, so no MOSS. The page writes its own cue list as
// its timeline is built; it is read back from the page before the sound is made.
async function makeInk(brief, brand, dir, { out, voice, fps, reuse, pageOnly }) {
  const { composeInk } = await import("./ink/engine.mjs");
  const { chromium } = await import("playwright");
  const url = (p) => pathToFileURL(path.resolve(ROOT, p)).href;
  const voiceFile = await voiceFor(brief, dir, voice, reuse);
  const v = await pauses(voiceFile);
  const urlsInk = {
    tex: url("studio/ink/tex"), gsap: url("studio/assets/gsap.min.js"),
    logo: url(path.join("brands", brand.id, brand.logoLight ?? "assets/logo-light.png")),
    fonts: (wt) => url(`brands/${brand.id}/assets/fonts/inter-latin-${wt}-normal.woff2`),
  };
  // The real app inside the drawn devices: as in makeReel, a dry compose fixes each scene's
  // window, then each "app" scene gets its frames cut to that window.
  if (brief.scenes.some((s) => s.type === "app")) {
    const { sequence } = await import("./screens.mjs");
    const plan = composeInk(brief, v, brand, urlsInk);
    brief = { ...brief, scenes: brief.scenes.map((s, i) => {
      if (s.type !== "app") return s;
      const w = plan.windows[i];
      const wide = /-desktop#/.test(s.screen);
      const q = sequence(s.screen, path.join(dir, "screens"), { dur: w.t1 - w.t0, lead: 1.0, width: wide ? 800 : 400 });
      return { ...s, seq: { frames: q.frames.map((f) => ({ t: f.t, src: pathToFileURL(f.file).href })) }, seqInfo: { ref: s.screen, from: q.from, to: q.to, speed: q.speed, frames: q.frames.length } };
    }) };
  }
  const reel = composeInk(brief, v, brand, urlsInk);
  const page = path.join(dir, "page.html");
  writeFileSync(page, reel.html);
  const b = await chromium.launch();
  let cues;
  try {
    const p = await b.newPage();
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(pathToFileURL(page).href, { timeout: 120000 });
    cues = await p.evaluate(() => window.REEL_CUES);
    if (errors.length || !cues) throw new Error(`ink page failed: ${errors.join("; ") || "no cues"}`);
  } finally {
    await b.close();
  }
  for (const c of cues) if (!VOCABULARY[c.type]) throw new Error(`cue ${c.type} has no meaning`);
  const meta = { id: brief.id, out, style: "ink", look: reel.look, duration: reel.duration, cuts: reel.cuts, joins: reel.joins, ledger: reel.ledger, cues, voice: voiceFile,
    windows: reel.windows, endAt: reel.endAt, endVeil: true, allowed: reel.allowed, imageFiles: brief.scenes.map(() => null), images: brief.scenes.map(() => null),
    screens: brief.scenes.map((s) => s.seqInfo ?? null) };
  writeFileSync(path.join(dir, "reel.json"), JSON.stringify(meta, null, 1));
  if (pageOnly) return { ...meta, page, dir };
  await finish(page, voiceFile, cues, reel.duration, dir, out, fps);
  return { ...meta, dir };
}

/**
 * Make, check, and redraw what can be redrawn. At most two retries, and only
 * for problems a new image can fix; anything deterministic (a sum, a layout)
 * returns ok:false straight away so the caller can fall back to the plain reel.
 */
export async function produceReel(brief, opts = {}) {
  const { checkReel } = await import("./check.mjs");
  let reseed = {};
  const override = {}; // scene index -> a repaired picture (lettering edited off)
  const repaired = new Set();
  let last;
  for (let attempt = 0; attempt <= 2; attempt++) {
    // Ink has no images to redraw, but its camera moves, scene variants and
    // palette all follow the seed: a second draw is a genuinely different reel.
    if (brief.style === "ink" && attempt > 0) {
      console.log(`  check: redrawing the ink reel with a new seed (attempt ${attempt + 1})`);
      brief = { ...brief, seed: `${brief.id}#${attempt + 1}` };
    }
    const meta = await makeReel(brief, { ...opts, reuse: opts.reuse || attempt > 0, reseed, override });
    last = await checkReel(meta.dir, meta.out);
    last.attempt = attempt;
    if (last.ok) return { ok: true, meta, report: last };
    if (brief.style === "ink") {
      if (attempt === 0) continue;
      return { ok: false, meta, report: last };
    }
    // Only a MOSS prompt can be redrawn; a supplied file with a fault is final.
    const canRedraw = (p) => p.fix === "reimage" && p.scene && meta.images[Number(p.scene.slice(1))]?.prompt;
    const hard = last.problems.filter((p) => !p.warn && !canRedraw(p));
    // A paired payoff is an edit of the hook's photo: redrawing it means redrawing scene 1.
    const sceneOf = (p) => { const i = Number(p.scene.slice(1)); return meta.pair && i === meta.images.length - 1 ? 0 : i; };
    if (hard.length || attempt === 2) return { ok: false, meta, report: last };
    // Lettering alone is repaired with an edit (src/edit.js) before the picture is thrown away:
    // the photo was right, only the words on it were wrong. Once per scene; a second fault redraws.
    const faults = last.problems.filter(canRedraw);
    const repairable = [...new Set(faults.filter((p) => /^lettering/.test(p.msg)).map((p) => Number(p.scene.slice(1))))]
      .filter((i) => !repaired.has(i) && !faults.some((p) => Number(p.scene.slice(1)) === i && !/^lettering/.test(p.msg)) && !(meta.pair && i === meta.images.length - 1));
    const fixedNow = new Set();
    for (const i of repairable) {
      const { editImage, REPAIR } = await import("../src/edit.js");
      const file = path.join(meta.dir, `s${i}-repaired.png`);
      if (await editImage(meta.imageFiles[i], REPAIR, file, { feature: "reel-repair", post: brief.id, kind: "repair" })) {
        override[i] = file;
        repaired.add(i);
        fixedNow.add(i);
      }
    }
    const redraw = [...new Set(faults.map(sceneOf).filter((i) => !fixedNow.has(i)))];
    if (!redraw.length && !fixedNow.size) return { ok: false, meta, report: last };
    reseed = {};
    for (const i of redraw) {
      reseed[i] = 7919 * (attempt + 1) + i * 104729 + ((meta.images[i]?.seed ?? 0) % 100000);
      delete override[i]; // a redrawn scene drops its repair
      repaired.delete(i);
    }
    if (fixedNow.size) console.log(`  check: lettering taken off scene(s) ${[...fixedNow].map((i) => i + 1).join(", ")} by an edit (attempt ${attempt + 2})`);
    if (redraw.length) console.log(`  check: redrawing scene(s) ${redraw.map((i) => i + 1).join(", ")} (attempt ${attempt + 2})`);
  }
  return { ok: false, report: last };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const argv = process.argv.slice(2);
  const flag = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  const brief = JSON.parse(readFileSync(argv[0], "utf8"));
  const opts = { out: flag("--out") ?? "reel.mp4", voice: flag("--voice"), work: flag("--work"), reuse: argv.includes("--reuse"), pageOnly: argv.includes("--page-only") };
  if (argv.includes("--check")) {
    const r = await produceReel(brief, opts);
    for (const p of r.report.problems) console.log(`${p.warn ? "WARN" : "FAIL"}  ${p.check.padEnd(8)} ${p.scene ?? ""}  ${p.msg}`);
    console.log(r.ok ? `PASS after ${r.report.attempt + 1} attempt(s): ${opts.out}` : "FAILED: fall back to the plain reel");
    process.exit(r.ok ? 0 : 1);
  }
  const meta = await makeReel(brief, opts);
  console.log(`cuts ${meta.cuts.join(", ")} · joins ${meta.joins.join(", ")} · ${meta.cues.length} cues`);
  console.log(`ledger ${meta.ledger.nights} × ${meta.ledger.currency} ${meta.ledger.rightRate} = ${meta.ledger.rightTotal} (was ${meta.ledger.wrongTotal})`);
}
