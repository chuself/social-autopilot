#!/usr/bin/env node
/**
 * Plan a run of posts: brain writes the copy, a background is generated,
 * the poster is rendered, and each post lands in state/queue.json as `pending`.
 *
 *   MOCK_LLM=1 node src/cli-plan.js            # tomorrow, per state/config.json
 *   node src/cli-plan.js --days 3 --replace
 */
import path from "node:path";
import { setUsageContext } from "./usage.js";
import { writePost, writeCarousel, nextPillar, findUnapprovedFigures, cityForIndex } from "./brain.js";
import { pickTopic, offTopicNetwork } from "./topics.js";
import { generateBackgrounds } from "./background.js";
import { renderPoster } from "./render.js";
import { readQueue, writeQueue, recentPosts } from "./queue.js";
import { readConfig } from "./config.js";
import { readCampaigns, campaignFor } from "./campaigns.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const EAT_OFFSET = 3; // Tanzania is UTC+3, no DST
const config = await readConfig();
// Days, not posts. Planning one day at a time means a change you make today is
// live tomorrow — no wasted week to throw away when you change your mind.
const days = Number(arg("days", 1));
const brandId = arg("brand", "operra");
const start = arg("start") ? new Date(arg("start")) : new Date();
// Free-text steering for one run, e.g.
//   --note "push the new POS module, and sound urgent — high season starts next week"
const note = arg("note") ?? process.env.PLAN_NOTE ?? null;
// --hours 8,13 --format carousel  overrides the configured day for one run.
const forcedFormat = arg("format");
const slots = arg("hours")
  ? arg("hours").split(",").map((h) => ({ hour: Number(h), format: forcedFormat ?? "poster" }))
  : forcedFormat
    ? config.slots.map((s) => ({ ...s, format: forcedFormat }))
    : config.slots;

let queue = await readQueue();
// A routine change rebuilds the schedule rather than appending to the old one.
if (args.includes("--replace")) {
  const { unlinkSync, existsSync: exists } = await import("node:fs");
  const { notify, sendVideo } = await import("./notify.js");
  const dropped = queue.filter((p) => p.status !== "posted");

  // A built reel is minutes of render time, a voiceover, and an MP4 already
  // live on Pages. One --replace threw away a finished Kiswahili reel that had
  // never been posted, deleted nothing but its poster, and said so only in a
  // log line. Hand the video over before destroying the row — the same handoff
  // the TikTok path already uses — so the work survives the schedule change.
  const base = (process.env.PUBLIC_ASSET_BASE ?? "").replace(/\/$/, "");
  const builtReels = dropped.filter((p) => p.reel?.file && p.reel.status !== "posted");
  for (const p of builtReels) {
    if (!base && !p.reel.url) continue;
    try {
      await sendVideo(
        p.reel.url ?? `${base}/${p.reel.file}`,
        `🎬 <b>Made but never posted</b>\nThe routine changed before this one went out, so it is being dropped from the schedule. Here it is to post by hand if you want it.\n\n${p.headline ?? p.id}`
      );
    } catch (err) {
      console.warn(`  could not hand over ${p.reel.file}: ${err.message}`);
    }
  }

  for (const p of dropped) {
    const files = [
      path.join(ROOT, "public", `${p.id}.png`),
      path.join(ROOT, "state", "bg", `${p.id}.png`),
      // MP4s were never cleaned up, so every discarded reel left an orphan
      // sitting on Pages for good.
      ...(p.reel?.file ? [path.join(ROOT, "public", p.reel.file)] : []),
      ...(p.slideFiles ?? []).map((f) => path.join(ROOT, "public", f)),
    ];
    for (const f of files) if (exists(f)) unlinkSync(f);
  }

  queue = queue.filter((p) => p.status === "posted");
  console.log(`--replace: dropped ${dropped.length} unposted row(s), ${builtReels.length} of them already filmed`);

  // Destroying planned work is worth a sentence to the owner. Silence here is
  // how a whole day's reel disappeared without anyone noticing.
  if (dropped.length) {
    const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
    await notify(
      `🗑 <b>Schedule rebuilt</b> — dropped ${dropped.length}` +
        (builtReels.length ? `, incl. ${builtReels.length} filmed reel(s) sent above` : "") +
        `\n` +
        dropped
          .slice(0, 6)
          .map((p) => `• ${clip(p.headline ?? p.id, 45)}`)
          .join("\n") +
        (dropped.length > 6 ? `\n<i>+${dropped.length - 6} more</i>` : "")
    );
  }
}
const campaigns = await readCampaigns();
// How many of a given day s slots the campaign has already taken. The FIRST
// slots of the day go to it, so it gets the morning rather than the leftovers.
const campaignSlotIndex = new Map();

const planned = [];

// Written by cli-metrics.js from real engagement; absent on the first run.
const scoresPath = path.join(ROOT, "state", "pillar-scores.json");
const pillarScores = existsSync(scoresPath)
  ? JSON.parse(await readFile(scoresPath, "utf8"))
  : null;

// Build the timetable first, dropping anything already past — planning into the
// past means every one of them fires at once on the next publish run.
//
// The daily job runs at 21:00 EAT to plan TOMORROW — but `days` counted from
// today, and by 21:00 every one of today's slots is behind us, so the whole
// timetable filtered away and the evening planner queued nothing. Every night.
// The queue only ever filled up because of ad-hoc replans during the day.
// If the starting day has nothing left in it, roll forward and plan the next.
const timetable = [];
for (let offset = 0; timetable.length === 0 && offset <= 1; offset++) {
  for (let day = 0; day < days; day++) {
    for (const slot of slots) {
      const when = new Date(start);
      when.setDate(when.getDate() + day + offset);
      when.setUTCHours(slot.hour - EAT_OFFSET, 0, 0, 0);
      if (when > new Date()) timetable.push({ when, hour: slot.hour, format: slot.format, style: slot.style });
    }
  }
}
timetable.sort((a, b) => a.when - b.when);

// Never plan a slot that is already filled. Re-running the planner should be
// safe: without this it appends a second post to every slot it has seen before.
// Includes posted slots: a slot that has already been served is spent for that
// day. Excluding them let the planner refill a slot that had already gone out,
// which is how 16:00 ended up with two reels.
const taken = new Set(
  queue.filter((p) => p.status !== "reject").map((p) => p.scheduledFor)
);
const wanted = timetable.filter((t) => !taken.has(t.when.toISOString()));
if (wanted.length < timetable.length) {
  console.log(`${timetable.length - wanted.length} slot(s) already filled — skipping those`);
}
timetable.length = 0;
timetable.push(...wanted);

for (let n = 0; n < timetable.length; n++) {
  const { when, hour, format, style } = timetable[n];
  // Newest first — nextPillar() and the dedupe list both read position 0 as "last post".
  const recent = [...planned].reverse().concat(await recentPosts());
  const pillar = nextPillar(recent, pillarScores);

  // Rotate the city by total posts written, so it advances across days rather
  // than resetting every run.
  const brandFile = JSON.parse(
    await readFile(path.join(ROOT, "brands", brandId, "brand.json"), "utf8")
  );
  const city = cityForIndex(brandFile, queue.length + planned.length);

  // A campaign is a note handed to the SAME writer for some of the day s
  // slots, not a second pipeline. Rendering, the figure guard, publishing and
  // the reel path are all untouched and cannot regress because of it.
  const dayKey = when.toISOString().slice(0, 10);
  const campaign = campaignFor(campaigns, when);
  const usedToday = campaignSlotIndex.get(dayKey) ?? 0;
  const onCampaign = Boolean(campaign) && usedToday < campaign.slotsPerDay;
  if (onCampaign) campaignSlotIndex.set(dayKey, usedToday + 1);

  const slotNote = onCampaign
    ? [
        note,
        `This post is part of a campaign called "${campaign.name}".`,
        `What it is about: ${campaign.brief}`,
        campaign.cta ? `End with this call to action: ${campaign.cta}` : null,
        `It runs ${campaign.startsOn} to ${campaign.endsOn}, so write it as part of a run`,
        `rather than as a one-off announcement.`,
        `Do NOT invent dates, prices or discounts that are not stated above.`,
      ]
        .filter(Boolean)
        .join(" ")
    : note;

  if (onCampaign) console.log(`  slot ${n + 1} belongs to campaign "${campaign.name}"`);

  // Meter: the writing call is charged to the post it produces.
  const slotId = `${brandId}-${when.toISOString().slice(0, 10)}-${String(hour).padStart(2, "0")}-${pillar}`;
  setUsageContext({ post: slotId });
  // The subject is chosen here, not by the writer: one feature and one story
  // angle, rotated across every feature page on the site. A campaign keeps
  // its own subject.
  const topic = onCampaign ? null : pickTopic(recent, { brandId, pillar, seed: slotId });
  if (topic) console.log(`  slot ${n + 1}: ${pillar} · ${topic.feature.id} · ${topic.angle}`);
  const write = (extra) => {
    const slot = { brandId, pillar, recent, note: [slotNote, extra].filter(Boolean).join("\n"), city, topic, language: onCampaign ? campaign.language ?? undefined : undefined };
    return format === "carousel" ? writeCarousel(slot) : writePost({ ...slot, format });
  };
  let post;
  try {
    post = await write();
    // The rut this replaced: connectivity in posts that are not about it.
    if (offTopicNetwork(post, topic)) {
      console.warn(`  slot ${n + 1}: wrote about connectivity on a ${topic.feature.id} post — rewriting once`);
      const again = await write("Your first draft talked about internet or connectivity. This post is not about that: remove it completely and stay on the subject.");
      if (!offTopicNetwork(again, topic)) post = again;
      else console.warn(`  slot ${n + 1}: still mentions connectivity after the rewrite`);
    }
  } catch (err) {
    console.error(`slot ${n + 1} (${pillar}): brain failed — ${err.message}`);
    continue;
  }

  const scheduledFor = when;

  const id = `${brandId}-${scheduledFor.toISOString().slice(0, 10)}-${String(hour).padStart(2, "0")}-${pillar}`;

  // Held, not dropped: a human decides whether the figure is real.
  const figures = await findUnapprovedFigures(post, brandId);
  if (figures.length) {
    console.warn(`  ${id}: unapproved figures ${figures.join(", ")} — held for review`);
  }

  const record = {
    id,
    ...post,
    backgroundPath: null, // drawn below, with the rest of the plan, in one burst
    format,
    // ink & wash reel (studio/ink/) when the slot says so; photo otherwise
    ...(format === "reel" && style === "ink" ? { style: "ink" } : {}),
    platforms: ["facebook", "instagram"],
    scheduledFor: scheduledFor.toISOString(),
    createdAt: new Date().toISOString(),
    status: figures.length ? "needs-review" : "pending",
    heldFigures: figures.length ? figures : undefined,
  };

  // On the record, not the draft: `record` is what reaches the queue.
  if (onCampaign) {
    record.campaign = campaign.id;
    record.campaignName = campaign.name;
  }
  planned.push(record);
}

// Draw every background in ONE burst, after all the writing is done.
//
// MOSS bills container wall time. Drawing inside the loop kept the GPU
// running — and billed — through every Gemini call that wrote the next post,
// and an image is the cheap part: about 7 s in fast mode against a fixed boot,
// load and 120 s idle tail. One burst pays those once and nothing in between.
// A poster that shows a real app screen has no photograph on it: no image to pay for.
const drawable = planned.filter((r) => r.imagePrompt && !(r.format === "poster" && r.screen && r.template === "app"));
const drawn = await generateBackgrounds(
  drawable.map((r) => ({
    prompt: r.imagePrompt,
    outFile: path.join(ROOT, "state", "bg", `${r.id}.png`),
    aspect: r.format === "reel" ? "9:16" : "4:5",
  }))
);
drawable.forEach((r, i) => {
  const d = drawn[i];
  // Relative to the repo root: an absolute runner path is meaningless anywhere else.
  r.backgroundPath = d.file ? path.relative(ROOT, d.file).split(path.sep).join("/") : null;
  r.bgProvider = d.provider;
  // Recorded so a background can be drawn again identically, the same way
  // the look and the reel's motion style are pinned to the post.
  if (d.seed) r.bgSeed = d.seed;
});

// Same place, twice (src/edit.js): a carousel whose photo shows a visible problem, with an
// "imageCalm" saying what to take away, opens on that photo and closes on the same place with the
// trouble edited out. Edits run back to back so the GPU starts once. If the edit cannot be made
// (budget, gateway) or comes back lettered, the last slide is words only rather than the problem.
{
  const { editImage, calmErrors, calmPrompt, hasLettering } = await import("./edit.js");
  for (const r of planned) {
    if (!r.imageCalm) continue;
    const bad = calmErrors(r.imageCalm);
    if (r.format !== "carousel" || !r.backgroundPath || bad.length) {
      if (bad.length) console.warn(`  ${r.id}: calm dropped (${bad.join(", ")})`);
      if (r.format === "carousel" && r.backgroundPath) r.calmMissing = true;
      delete r.imageCalm;
      continue;
    }
    const out = path.join(ROOT, "state", "bg", `${r.id}-calm.png`);
    const f = await editImage(path.join(ROOT, r.backgroundPath), calmPrompt(r.imageCalm), out, { feature: "plan-pair", post: r.id, kind: "pair" });
    if (f && (await hasLettering(f, { post: r.id })) !== true) r.calmPath = path.relative(ROOT, f).split(path.sep).join("/");
    else {
      if (f) console.warn(`  ${r.id}: the calm version came back with lettering; the last slide is words only`);
      r.calmMissing = true;
    }
  }
}

// One post that cannot be drawn is dropped on its own; it never takes the rest of the plan with it.
const failed = new Set();
for (const record of planned) {
  const id = record.id;
  try {
  if (record.format === "carousel") {
    // One PNG per slide, numbered in swipe order.
    const slides = record.slides ?? [];
    record.slideFiles = [];
    let step = 0;
    for (const [i, slide] of slides.entries()) {
      const file = `${id}-${i + 1}.png`;
      if (slide.screen) step += 1;
      await renderPoster(
        {
          ...record,
          ...slide,
          // the real-app slides count their steps: "Hatua 2" / "Step 2"
          stepLabel: slide.screen ? `${record.language === "sw" ? "Hatua" : "Step"} ${step}` : "",
          // In the app look one photo opens and closes the carousel; a middle slide without a
          // screen is words only, not the same photo again.
          ...(record.template === "app" && i > 0 && i < slides.length - 1 && !slide.screen ? { backgroundPath: null } : {}),
          // the hook shows the place with its problem; the last slide shows it calm (or words only)
          ...(i === slides.length - 1 && record.calmPath ? { backgroundPath: record.calmPath } : {}),
          ...(i === slides.length - 1 && i > 0 && record.calmMissing ? { backgroundPath: null } : {}),
          // Only the last slide asks for anything.
          cta: i === slides.length - 1 ? record.cta : "",
        },
        brandId,
        path.join(ROOT, "public", file)
      );
      record.slideFiles.push(file);
    }
    record.headline = slides[0]?.headline ?? record.caption?.slice(0, 50) ?? id;
    console.log(`planned ${id} [carousel ${record.slideFiles.length} slides] [${record.status}] — "${record.headline}"`);
  } else {
    await renderPoster(record, brandId, path.join(ROOT, "public", `${id}.png`));
    console.log(`planned ${id} [${record.format}] [${record.status}] — "${record.headline}"`);
  }
  } catch (err) {
    failed.add(id);
    console.error(`  ${id}: could not be drawn, dropped from the plan — ${String(err.message ?? err).split("\n")[0]}`);
  }
}
if (failed.size) console.warn(`${failed.size} post(s) dropped because they could not be drawn: ${[...failed].join(", ")}`);

await writeQueue([...queue, ...planned.filter((r) => !failed.has(r.id))]);
console.log(`\n${planned.length - failed.size} post(s) queued. Review: state/queue.json`);
