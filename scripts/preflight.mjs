/**
 * Preflight: prove every path still works, without posting anything.
 *
 * Written after three bugs in one day that all passed `node --check` - an
 * imported function never called, a block referencing variables that were never
 * added, and a use-before-declaration. None were visible without EXECUTING the
 * code, so this executes it.
 *
 * The dominant failure mode in this project is the SILENT NO-OP: a denied
 * permission that reads as "no comments", a cap that resolved to NaN, a reel
 * slot that quietly never got filmed. Nothing throws. Everything looks fine.
 * So every check here answers a question the owner would otherwise have to ask
 * on Telegram, and says the boring answer out loud.
 *
 *   node scripts/preflight.mjs                # everything
 *   node scripts/preflight.mjs --quick        # local only: no network, no render
 *   node scripts/preflight.mjs --only=meta    # just the checks whose name matches
 *   node scripts/preflight.mjs --json         # machine-readable
 *
 *   --skip=metricool   Leave a check out. Worth knowing: every Metricool call
 *                      rotates the refresh token, so running that check from a
 *                      laptop desyncs the copy CI holds. Skip it locally.
 *
 * Reporting:
 *   PREFLIGHT_NOTIFY=1        Telegram only when something is wrong
 *   PREFLIGHT_NOTIFY=always   Telegram always, full report (what /preflight uses)
 */
import { readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);

// Running this from a laptop should need no ceremony. In Actions the env is
// already populated and there is no .env, so this is a no-op there.
if (existsSync(path.join(ROOT, ".env"))) {
  try {
    process.loadEnvFile(path.join(ROOT, ".env"));
  } catch (err) {
    console.warn(`could not read .env: ${err.message}`);
  }
}

const QUICK = process.argv.includes("--quick");
const JSON_OUT = process.argv.includes("--json");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7).toLowerCase();
const SKIP = (process.argv.find((a) => a.startsWith("--skip=")) ?? "")
  .slice(7)
  .toLowerCase()
  .split(",")
  .filter(Boolean);

const results = [];

/**
 * @param {string} group   one of: code, config, content, publish, brain, creds, media
 * @param {object} opts
 *   level "fail" - posting is broken or will break
 *         "warn" - degraded; something still works but not as designed
 *   net   true if it touches the network (skipped by --quick)
 */
async function check(name, fn, { group = "code", level = "fail", net = false } = {}) {
  if (ONLY && !name.toLowerCase().includes(ONLY) && !group.includes(ONLY)) return;
  if (SKIP.some((s) => name.toLowerCase().includes(s) || group.includes(s))) {
    results.push({ group, name, state: "skip", detail: "skipped (--skip)", ms: 0 });
    return;
  }
  if (QUICK && net) {
    results.push({ group, name, state: "skip", detail: "skipped (--quick)", ms: 0 });
    return;
  }
  const started = Date.now();
  try {
    const detail = await fn();
    // A check may downgrade itself by returning { warn: "..." }.
    if (detail && typeof detail === "object" && detail.warn) {
      results.push({ group, name, state: "warn", detail: detail.warn, ms: Date.now() - started });
    } else {
      results.push({ group, name, state: "pass", detail: detail ?? "", ms: Date.now() - started });
    }
  } catch (err) {
    results.push({
      group,
      name,
      state: level === "warn" ? "warn" : "fail",
      detail: String(err.message ?? err).slice(0, 200),
      ms: Date.now() - started,
    });
  }
}

const readState = async (file, fallback) => {
  const p = path.join(ROOT, "state", file);
  if (!existsSync(p)) return fallback;
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return fallback;
  }
};

/** Stored timestamps are UTC; the owner thinks in East Africa Time. */
const eat = (iso) => new Date(new Date(iso).getTime() + 3 * 3600_000).toISOString().slice(11, 16);

// == code =====================================================================

await check(
  "modules load",
  async () => {
    const dirs = ["src", "src/publish"];
    let n = 0;
    for (const dir of dirs) {
      for (const f of await readdir(path.join(ROOT, dir))) {
        if (!f.endsWith(".js")) continue;
        // CLIs run work at import time; only load libraries here.
        if (f.startsWith("cli-")) continue;
        await import(`file://${path.join(ROOT, dir, f)}`);
        n++;
      }
    }
    return `${n} modules`;
  },
  { group: "code" }
);

// Every CLI is an entry point nothing else imports, so a syntax error in one is
// invisible until its workflow fires at 21:00 and does nothing.
await check(
  "CLIs parse",
  async () => {
    const clis = (await readdir(path.join(ROOT, "src"))).filter(
      (f) => f.startsWith("cli-") && f.endsWith(".js")
    );
    for (const f of clis) {
      await run(process.execPath, ["--check", path.join(ROOT, "src", f)]);
    }
    return `${clis.length} entry points`;
  },
  { group: "code" }
);

await check(
  "no dead imports",
  async () => {
    const bad = [];
    for (const dir of ["src", "src/publish"]) {
      for (const f of await readdir(path.join(ROOT, dir))) {
        if (!f.endsWith(".js")) continue;
        const src = await readFile(path.join(ROOT, dir, f), "utf8");
        for (const m of src.matchAll(/^import\s*\{([^}]+)\}\s*from/gm)) {
          for (const raw of m[1].split(",")) {
            const name = raw.split(" as ").pop().trim();
            if (!name) continue;
            const uses = (src.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length;
            if (uses <= 1) bad.push(`${f}:${name}`);
          }
        }
      }
    }
    if (bad.length) throw new Error(`imported but never used - ${bad.join(", ")}`);
    return "all imports used";
  },
  { group: "code" }
);

// == config ===================================================================

await check(
  "config valid",
  async () => {
    const { readConfig, describe } = await import("../src/config.js");
    const cfg = await readConfig();
    if (!cfg.slots?.length) throw new Error("no slots configured");
    return `${describe(cfg.slots)} - ${cfg.tiktokPerDay}/day to TikTok`;
  },
  { group: "config" }
);

// The real-app screen library (studio/screens.mjs): every approved step needs its clip and both
// captions, or a reel that picks it fails at render time, after the voice and the images are paid for.
await check(
  "real screens library",
  async () => {
    const { existsSync } = await import("node:fs");
    const { library, verifyCaptions } = await import("../studio/screens.mjs");
    const lib = library();
    const names = Object.keys(lib);
    if (!names.length) throw new Error("brands/operra/screens/manifest.json is missing or empty");
    const noClip = names.filter((n) => !existsSync(path.join(ROOT, "brands", "operra", "screens", n, "clip.mp4")));
    if (noClip.length) throw new Error(`no clip for ${noClip.join(", ")}`);
    const missing = verifyCaptions();
    if (missing.length) throw new Error(`no caption for ${missing.slice(0, 4).join(", ")}`);
    const ok = Object.values(lib).reduce((a, r) => a + r.steps.filter((s) => s.ok).length, 0);
    return `${names.length} recordings, ${ok} approved steps, captions complete`;
  },
  { group: "code" }
);

// A workflow file GitHub cannot parse never runs and never fails, it just disappears from the
// schedule: plan.yml did that 13-22 Dec 2026 ("run: bash ... "chore: x"" read as a mapping).
await check(
  "workflow files parse",
  async () => {
    const { readdirSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const dir = path.join(ROOT, ".github", "workflows");
    const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
    const py = "import sys,yaml\nbad=[]\nfor f in sys.argv[1:]:\n  try:\n    d=yaml.safe_load(open(f,encoding='utf-8'))\n    assert isinstance(d,dict) and d.get('jobs'), 'no jobs'\n  except Exception as e: bad.append(f.split('/')[-1]+': '+str(e).splitlines()[0])\nprint('\\n'.join(bad))";
    const r = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", py, ...files.map((f) => path.join(dir, f).split(path.sep).join("/"))], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`could not run python yaml: ${(r.stderr || "").trim().split("\n").pop()}`);
    if (r.stdout.trim()) throw new Error(`GitHub will not run: ${r.stdout.trim().replace(/\n/g, " | ")}`);
    return `${files.length} workflow files parse`;
  },
  { group: "code" }
);

// Photo edits (src/edit.js) are optional: a fault here never stops a post, but it would quietly
// stop the same-place pairs, so it is reported. The gateway is asked for its status only (free).
await check(
  "photo edits (same place, lettering repair)",
  async () => {
    const { editBlocked, editsToday, calmErrors } = await import("../src/edit.js");
    if (calmErrors("take away the heap of suitcases and the waiting guests").length) throw new Error("calmErrors rejects a good calm");
    if (!calmErrors("stand the bell upright").length) throw new Error("calmErrors lets a move through");
    const why = editBlocked();
    if (why && /not set/.test(why)) throw new Error(why);
    const r = await fetch(`${process.env.MOSS_EDIT_URL.replace(/\/$/, "")}/status`, { headers: { authorization: `Bearer ${process.env.MOSS_API_KEY}` }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`edit gateway status ${r.status}`);
    const s = await r.json();
    if (s.off) throw new Error("edit gateway is switched off");
    return `${editsToday()} used today${why ? ` (${why})` : ""}; gateway $${s.estimated_spend_usd} of $${s.cap_usd} this month`;
  },
  { group: "code", level: "warn", net: true }
);

// An ink slot is only safe if the ink engine can draw a reel here: its textures
// are in the repo and a known-good brief composes. Dry, no render.
await check(
  "ink engine composes",
  async () => {
    const { readConfig } = await import("../src/config.js");
    const cfg = await readConfig();
    const inkSlots = cfg.slots.filter((s) => s.style === "ink").map((s) => `${s.hour}:00`);
    const { readFileSync, existsSync } = await import("node:fs");
    for (const t of ["paper", "veil", "veil-teal", "veil-blue", "wash-lilac"]) {
      if (!existsSync(path.join(ROOT, "studio", "ink", "tex", `${t}.webp`))) throw new Error(`studio/ink/tex/${t}.webp is missing`);
    }
    const { briefErrors } = await import("../studio/brief.mjs");
    const g = JSON.parse(readFileSync(path.join(ROOT, "studio", "briefs", "golden", "03-sw-zanzibar-bar.json"), "utf8"));
    const brand = { ...JSON.parse(readFileSync(path.join(ROOT, "brands", "operra", "brand.json"), "utf8")), id: "operra" };
    const errs = briefErrors({ ...g, style: "ink", city: "Zanzibar", scenes: g.scenes.map(({ image, ...s }) => s) }, brand);
    if (errs.length) throw new Error(errs.slice(0, 2).join("; "));
    return inkSlots.length ? `ink reels at ${inkSlots.join(", ")}` : "no ink slots (engine ready)";
  },
  { group: "config" }
);

await check(
  "daily cap is a number",
  async () => {
    const { maxPostsPerDay } = await import("../src/guards.js");
    const cap = await maxPostsPerDay();
    if (!Number.isFinite(cap)) throw new Error(`cap is ${cap} - the guard is off`);
    return `${cap} per platform per day`;
  },
  { group: "config" }
);

// Paused is a legitimate state, not a fault - but silence with no explanation is
// exactly what sends the owner to Telegram asking why nothing posted.
await check(
  "kill switch",
  async () => {
    const { isPaused } = await import("../src/guards.js");
    if (isPaused()) return { warn: "PAUSED - nothing will publish until /resume" };
    return "off, publishing allowed";
  },
  { group: "config", level: "warn" }
);

// Standing instructions go to the writer for EVERY future post, so a passing
// remark that lands in here quietly rewrites the brand voice for good. "Hey",
// "What do we have planned", "Post it now" and "Cancel that use the original
// post" have all been in this file.
await check(
  "standing instructions",
  async () => {
    const f = path.join(ROOT, "state", "steer.md");
    if (!existsSync(f)) return "none set";
    const lines = (await readFile(f, "utf8")).split("\n").filter((l) => l.trim());
    if (!lines.length) return "none set";

    const { readsAsTransient } = await import("../src/lastaction.js");
    const junk = lines.filter((l) =>
      readsAsTransient(l.replace(/^-\s*\(\d{4}-\d{2}-\d{2}\)\s*/, "").trim())
    );
    if (junk.length) {
      throw new Error(
        `${junk.length} look like passing remarks, not rules — every post is being told "${junk[0]
          .replace(/^-\s*\(\d{4}-\d{2}-\d{2}\)\s*/, "")
          .slice(0, 45)}"`
      );
    }
    return `${lines.length} in force: ${lines[lines.length - 1]?.slice(0, 55) ?? ""}`;
  },
  { group: "config" }
);

// == content ==================================================================

await check(
  "queued assets present",
  async () => {
    const queue = await readState("queue.json", []);
    const open = queue.filter((p) => p.status !== "posted" && p.status !== "reject");
    const missing = [];
    for (const p of open) {
      // A reel slot is filmed at publish time; it has no poster to look for.
      if (p.format === "reel") continue;
      const files =
        p.format === "carousel" && p.slideFiles?.length ? p.slideFiles : [`${p.id}.png`];
      for (const f of files) {
        if (!existsSync(path.join(ROOT, "public", f))) missing.push(f);
      }
    }
    if (missing.length) throw new Error(`${missing.length} missing, e.g. ${missing[0]}`);
    return `${open.length} open, all rendered`;
  },
  { group: "content" }
);

// THE check this file was missing. Every "is the 13:00 posted?" message the
// owner has ever sent is this question. A slot whose time has passed and whose
// status is still pending is a silent no-op - the exact failure class that
// throws nothing and logs nothing.
await check(
  "nothing overdue",
  async () => {
    const queue = await readState("queue.json", []);
    const now = Date.now();
    const GRACE_MIN = 90; // publish is hourly and reel runs twice a day
    const late = queue
      .filter(
        (p) =>
          p.status !== "posted" &&
          p.status !== "reject" &&
          p.status !== "missed" &&
          p.scheduledFor &&
          now - new Date(p.scheduledFor).getTime() > GRACE_MIN * 60_000
      )
      .sort((a, b) => new Date(a.scheduledFor) - new Date(b.scheduledFor));

    if (late.length) {
      const worst = late[0];
      const mins = Math.round((now - new Date(worst.scheduledFor).getTime()) / 60_000);
      throw new Error(
        `${late.length} past due - ${eat(worst.scheduledFor)} EAT ${worst.format} ` +
          `"${worst.headline?.slice(0, 40) ?? worst.id}" is ${Math.floor(mins / 60)}h${mins % 60}m late (${worst.status})`
      );
    }
    return "every slot on time";
  },
  { group: "content" }
);

// A reel that is filmed, live on Pages, and past its slot but still unposted.
// This is the exact deadlock that stranded a reel for a day: publishing used to
// happen only inside the job that filmed, so a reel that deferred itself had
// nobody left to pick it up.
await check(
  "no stranded reels",
  async () => {
    const queue = await readState("queue.json", []);
    const ready = queue.filter(
      (p) =>
        p.reel?.status === "ready" &&
        p.status !== "posted" &&
        p.status !== "reject" &&
        p.status !== "missed"
    );
    const stranded = ready.filter((p) => new Date(p.scheduledFor) <= new Date());
    if (stranded.length) {
      throw new Error(
        `${stranded.length} filmed but unpublished past their slot: ` +
          stranded.map((p) => `${eat(p.scheduledFor)} EAT ${p.id}`).join(", ")
      );
    }
    return ready.length ? `${ready.length} filmed and waiting for its slot` : "none waiting";
  },
  { group: "content" }
);

// If a state commit lost a race, the post went out but the queue never learned,
// and the next run posted it again. The receipt is history, so check history.
// Named for the fault, not the happy path: "no duplicate posts — 2 old" read
// like a contradiction in the Telegram report.
await check(
  "duplicate posts",
  async () => {
    const history = await readState("history.json", []);
    const seen = new Map();
    const dupes = [];
    for (const h of history) {
      if (!h.id || !h.platform || h.postId === "dry-run") continue;
      const key = `${h.id}|${h.platform}`;
      // The same id and platform twice with DIFFERENT post ids is a real
      // double-post; the same post id twice is just a re-recorded receipt.
      if (seen.has(key) && seen.get(key).postId !== h.postId) {
        dupes.push({ key, at: h.postedAt });
      }
      seen.set(key, h);
    }
    if (!dupes.length) return `${seen.size} posts, none duplicated`;

    // A duplicate that already happened cannot be undone, and a check that can
    // never go green stops being read. Recent ones are a live fault; old ones
    // are a scar, reported once and not screamed about daily.
    const DAY = 86_400_000;
    const recent = dupes.filter((d) => Date.now() - new Date(d.at) < DAY);
    if (recent.length) {
      throw new Error(`${recent.length} posted twice in the last 24h: ${recent.map((d) => d.key).join(", ")}`);
    }
    const worst = dupes[dupes.length - 1];
    return { warn: `${dupes.length} old, none since ${String(worst.at).slice(0, 10)}` };
  },
  { group: "content" }
);

// The routine is editable from Telegram; the reel cron is not. Change the day to
// put a reel at 08:00 and the cron still wakes at 10:00 — the one setting Alice
// says she can change is the one the schedule ignores.
await check(
  "reel cron covers the slots",
  async () => {
    const { readConfig } = await import("../src/config.js");
    const cfg = await readConfig();
    const reelSlots = cfg.slots.filter((s) => s.format === "reel");
    if (!reelSlots.length) return "no reel slots in the routine";

    const yml = await readFile(path.join(ROOT, ".github", "workflows", "reel.yml"), "utf8");
    const cronsEat = [...yml.matchAll(/cron:\s*"(\d+)\s+(\d+)\s/g)].map(
      ([, , h]) => (Number(h) + 3) % 24
    );
    if (!cronsEat.length) throw new Error("no cron found in reel.yml");

    // Filming must happen at or before the slot, on the same day.
    const uncovered = reelSlots.filter((s) => !cronsEat.some((c) => c <= s.hour));
    if (uncovered.length) {
      throw new Error(
        `${uncovered.map((s) => `${s.hour}:00`).join(", ")} EAT has no earlier film run ` +
          `(crons fire ${cronsEat.map((c) => `${c}:00`).join(", ")} EAT)`
      );
    }
    return `${reelSlots.length} reel slot(s), filmed from ${cronsEat.map((c) => `${c}:00`).join(", ")} EAT`;
  },
  { group: "config", level: "warn" }
);

// A post held for an unapproved figure never publishes and never complains.
// Held is fine for an hour; held for a day means the decision was never made
// and the slot is quietly gone.
await check(
  "nothing stuck in review",
  async () => {
    const queue = await readState("queue.json", []);
    const held = queue.filter((p) => p.status === "needs-review");
    if (!held.length) return "none held";

    const oldest = held.reduce((a, b) =>
      new Date(a.rewriteRequested ?? a.createdAt ?? 0) < new Date(b.rewriteRequested ?? b.createdAt ?? 0) ? a : b
    );
    const hours = (Date.now() - new Date(oldest.rewriteRequested ?? oldest.createdAt ?? Date.now())) / 3600_000;
    if (hours > 24) {
      throw new Error(`${held.length} held, oldest ${Math.floor(hours / 24)}d — the decision was never made`);
    }
    return { warn: `${held.length} waiting on your decision, oldest ${hours.toFixed(0)}h` };
  },
  // NOT level:"warn". Registering it that way turned the >24h escalation back
  // into a warning, so a post that had been stuck for a day and a half was
  // reported in the same tone as a post held for ten minutes.
  { group: "content" }
);

// A held post whose buttons do not resolve cannot be approved at all.
//
// The digest registers its button tokens in state/actions.json and then the
// runner is destroyed. plan.yml was not committing that file, so every Approve
// button it ever sent was dead on arrival: the owner tapped it, the listener
// looked the token up, found nothing, and said "that button has expired".
// A whole post was lost to this, and it looked like the owner being slow.
await check(
  "held posts have working buttons",
  async () => {
    const queue = await readState("queue.json", []);
    const held = queue.filter((p) => p.status === "needs-review");
    if (!held.length) return "nothing held";

    const actions = await readState("actions.json", {});
    const targets = new Set(Object.values(actions).map((a) => a.postId).filter(Boolean));
    const orphans = held.filter((p) => !targets.has(p.id));

    if (orphans.length) {
      throw new Error(
        `${orphans.length} held with no button that resolves — ${orphans[0].id} cannot be approved`
      );
    }
    return `${held.length} held, all answerable`;
  },
  { group: "content" }
);

// Did today actually produce what the routine promises? Every other check looks
// at intent — the queue, the config, the credentials. This one looks at the
// receipt, which is the only thing that proves anything reached an audience.
await check(
  "posted what today owed",
  async () => {
    const { readConfig } = await import("../src/config.js");
    const cfg = await readConfig();
    const history = await readState("history.json", []);
    const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

    // History is one row PER PLATFORM, so count distinct posts, not rows.
    const out = new Set(
      history
        .filter((h) => h.id && h.postId !== "dry-run")
        .filter((h) => new Date(new Date(h.postedAt).getTime() + 3 * 3600_000).toISOString().slice(0, 10) === today)
        .map((h) => h.id)
    );

    // Only count slots whose hour has actually passed — at 09:00 the day owes
    // one post, not four.
    const eatHour = new Date(Date.now() + 3 * 3600_000).getUTCHours();
    const due = cfg.slots.filter((s) => s.hour <= eatHour).length;

    if (!due) return "nothing owed yet today";
    if (out.size >= due) return `${out.size} out, ${due} owed by ${eatHour}:00 EAT`;

    const short = due - out.size;
    // One slot behind can be a slot mid-flight. Two or more, or a whole day
    // with nothing at all, is the account having gone quiet — which is what
    // happened when GitHub stopped firing the crons and Alice posted nothing
    // for a day while every individual check still passed.
    if (out.size === 0 && due >= 2) {
      throw new Error(`NOTHING has gone out today and ${due} slots are past — the account is silent`);
    }
    if (short >= 2) {
      throw new Error(`${out.size} out but ${due} owed by ${eatHour}:00 EAT — ${short} slots produced nothing`);
    }
    return { warn: `${out.size} out, ${due} owed by ${eatHour}:00 EAT — 1 slot behind` };
  },
  { group: "content" }
);

// The planner runs at 21:00 for tomorrow. If it failed, the queue is empty and
// nobody finds out until 08:00 the next morning.
await check(
  "tomorrow is planned",
  async () => {
    const { readConfig } = await import("../src/config.js");
    const cfg = await readConfig();
    const queue = await readState("queue.json", []);
    const now = new Date();
    const ahead = queue.filter(
      (p) =>
        p.status !== "posted" &&
        p.status !== "reject" &&
        new Date(p.scheduledFor) > now &&
        new Date(p.scheduledFor) - now < 36 * 3600_000
    );
    // The planner runs at 21:00 EAT for tomorrow. An empty queue at 20:00 is
    // the normal end of a day; the same emptiness at 23:00 means it failed.
    // A check that cries wolf every evening is a check nobody reads.
    const eatHour = new Date(Date.now() + 3 * 3600_000).getUTCHours();
    const plannerHasRun = eatHour >= 22 || eatHour < 6;

    if (!ahead.length) {
      if (!plannerHasRun) return { warn: "nothing queued yet — the 21:00 planner has not run" };
      throw new Error(`nothing queued and the 21:00 planner should have run by now (${eatHour}:00 EAT)`);
    }
    if (ahead.length < cfg.slots.length) {
      const msg = `${ahead.length} queued, ${cfg.slots.length} slots a day`;
      if (plannerHasRun) throw new Error(`${msg} — the planner ran and came up short`);
      return { warn: `${msg} — normal before the 21:00 planner` };
    }
    return `${ahead.length} queued: ${ahead.map((p) => `${eat(p.scheduledFor)} ${p.format}`).join(", ")}`;
  },
  { group: "content" }
);

// Buying signals are escalated to a human on purpose. A human who never answers
// is worse than a bot that did.
await check(
  "leads answered",
  async () => {
    const leads = await readState("leads.json", []);
    const open = leads.filter((l) => !l.answeredAt);
    if (!open.length) return `${leads.length} seen, none waiting`;
    const oldest = open.reduce((a, b) => (a.seenAt < b.seenAt ? a : b));
    const days = Math.floor((Date.now() - new Date(oldest.seenAt)) / 86_400_000);
    return { warn: `${open.length} waiting on you, oldest ${days}d` };
  },
  { group: "content", level: "warn" }
);

// == publish ==================================================================

await check(
  "publish path executes",
  async () => {
    const { stdout } = await run(process.execPath, ["src/cli-publish.js"], {
      cwd: ROOT,
      env: { ...process.env, DRY_RUN: "1" },
    });
    if (/ReferenceError|TypeError|is not defined/.test(stdout)) throw new Error(stdout.slice(0, 160));
    return stdout.includes("Nothing due") ? "ran (nothing due)" : "ran";
  },
  { group: "publish" }
);

// Comment handling is the path that failed most silently: a denied permission
// reads as "no comments" and the job exits 0 either way.
await check(
  "engage path executes",
  async () => {
    const { stdout, stderr } = await run(process.execPath, ["src/cli-engage.js"], {
      cwd: ROOT,
      env: { ...process.env, DRY_RUN: "1" },
    });
    const out = `${stdout}\n${stderr}`;
    if (/ReferenceError|TypeError|is not defined/.test(out)) throw new Error(out.slice(0, 160));
    return "ran";
  },
  { group: "publish", net: true }
);

// The publish job is a RECONCILER: it wakes hourly, does whatever it can, and
// leaves the rest for next time. One unpublishable item must never take the
// whole run down with it — that is exactly what happened when a transient 503
// from Pages on one MP4 killed the entire publish run and reported
// "Publishing FAILED" as though nothing at all had gone out.
//
// Executed, not read: point the reel publisher at a host that cannot serve
// anything and require it to exit 0 anyway.
await check(
  "one bad item cannot kill publish",
  async () => {
    // This runs the real publisher for real, so it must not touch real state.
    // It used to write skip reasons into the live queue — which is what turned a
    // routine `git pull` into a merge conflict — and its notifyOnce left a
    // fingerprint in the live alerts.json that would have silenced a GENUINE
    // "reel not live" alert for that post for three hours. The queue goes to a
    // scratch copy; alerts.json is put back exactly as it was.
    const { mkdir, copyFile, writeFile: write } = await import("node:fs/promises");
    await mkdir(path.join(ROOT, "state", "frames"), { recursive: true });
    const scratchQueue = path.join("state", "frames", "preflight-queue.json");
    await copyFile(path.join(ROOT, "state", "queue.json"), path.join(ROOT, scratchQueue));
    const alertsFile = path.join(ROOT, "state", "alerts.json");
    const alertsBefore = existsSync(alertsFile) ? await readFile(alertsFile, "utf8") : null;

    const { stdout, stderr } = await run(process.execPath, ["src/cli-publish-reel.js"], {
      cwd: ROOT,
      env: {
        ...process.env,
        DRY_RUN: "0",
        QUEUE_FILE: scratchQueue,
        // A host that resolves to nothing: every reachability check fails.
        PUBLIC_ASSET_BASE: "https://127.0.0.1:9",
        // Never let this test reach Telegram, the hub or a platform.
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_CHAT_ID: "",
        HUB_TG_BASE: "",
        HUB_BOT_TOKEN: "",
        CALLMEBOT_PHONE: "",
        CALLMEBOT_APIKEY: "",
        GITHUB_OUTPUT: "",
      },
    })
      .catch((err) => {
        throw new Error(
          `it exited ${err.code} instead of skipping — one unreachable asset would fail the whole run`
        );
      })
      .finally(async () => {
        if (alertsBefore === null) await rm(alertsFile, { force: true });
        else await write(alertsFile, alertsBefore);
      });
    const out = `${stdout}\n${stderr}`;
    if (/ReferenceError|TypeError/.test(out)) throw new Error(out.slice(0, 140));
    return "survives an unreachable asset";
  },
  { group: "publish", net: true }
);

// Instagram fetches media server-side. If Pages has not deployed the file yet,
// publishing builds a container against a 404 and fails at the last step.
await check(
  "assets publicly reachable",
  async () => {
    const base = process.env.PUBLIC_ASSET_BASE;
    if (!base) throw new Error("PUBLIC_ASSET_BASE is not set");
    const { assertAssetReachable } = await import("../src/guards.js");
    const queue = await readState("queue.json", []);
    const next = queue.find(
      (p) => p.status !== "posted" && p.status !== "reject" && p.format !== "reel"
    );
    if (!next) return "no poster queued to test";
    const file =
      next.format === "carousel" && next.slideFiles?.length ? next.slideFiles[0] : `${next.id}.png`;
    await assertAssetReachable(`${base.replace(/\/$/, "")}/${file}`);
    return `Pages is serving ${file}`;
  },
  { group: "publish", net: true }
);

// History records whatever id the API handed back, and an API that accepted a
// post is not proof a post exists — this is the shape of the Dev-mode failure,
// where everything returned 200 and nobody could see anything. Reading the post
// back will not detect an audience problem (an admin token sees its own Page
// either way), but it does catch a post that was recorded and then removed,
// rejected, or never really created.
await check(
  "last post still exists",
  async () => {
    const history = await readState("history.json", []);
    const last = [...history].reverse().find((h) => h.platform === "facebook" && h.postId && h.postId !== "dry-run");
    if (!last) return { warn: "nothing posted to Facebook yet to verify" };
    const { graphGet } = await import("../src/graph.js");
    // Ask only for what EVERY object has. A reel is a video, not a page post,
    // and requesting is_published on one fails the whole request — which made
    // this check fail the moment a reel became the newest thing posted.
    const p = await graphGet(last.postId, {
      fields: "id,created_time",
      access_token: process.env.FB_PAGE_ACCESS_TOKEN,
    });
    if (!p.id) throw new Error(`${last.postId} did not come back`);
    return `${last.id} verified on Facebook (${p.created_time?.slice(0, 16) ?? "?"})`;
  },
  { group: "publish", net: true }
);

// == brain ====================================================================

// Report WHICH provider answered. The chain is designed to survive an exhausted
// quota, so "gemini is down but groq answered" is a warning, not a pass.
await check(
  "brain responds",
  async () => {
    const { completeJson } = await import("../src/llm.js");
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => warnings.push(a.join(" "));
    try {
      const r = await completeJson('Return ONLY JSON: {"ok":true}', { fast: true });
      if (!r?.ok) throw new Error("answered, but not with what was asked for");
    } finally {
      console.warn = orig;
    }
    if (warnings.length) {
      return { warn: `answered, but ${warnings.length} model(s) failed first: ${warnings[0].slice(0, 90)}` };
    }
    return "first model answered";
  },
  { group: "brain", net: true }
);

await check(
  "poster renders",
  async () => {
    const { renderPoster } = await import("../src/render.js");
    const queue = await readState("queue.json", []);
    // Render something that is actually a poster; a reel entry has no template.
    const sample = [...queue].reverse().find((p) => p.format !== "reel") ?? queue[queue.length - 1];
    if (!sample) return { warn: "skipped - the queue is empty" };
    const out = path.join(ROOT, "state", "frames", "preflight.png");
    await renderPoster(sample, sample.brand ?? "operra", out);
    if (!existsSync(out)) throw new Error("renderPoster returned without writing a file");
    await rm(out, { force: true });
    return "ok";
  },
  { group: "brain", net: true }
);

// == credentials ==============================================================

const debugToken = async () => {
  const t = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!t) throw new Error("FB_PAGE_ACCESS_TOKEN is not set");
  const r = await fetch(
    `https://graph.facebook.com/v21.0/debug_token?input_token=${encodeURIComponent(t)}`,
    { headers: { authorization: `Bearer ${t}` } }
  );
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.data ?? {};
};

await check(
  "meta token",
  async () => {
    const data = await debugToken();
    if (!data.is_valid) throw new Error("token is not valid");
    if (!data.expires_at) return "never expires";
    const days = Math.round((data.expires_at * 1000 - Date.now()) / 86_400_000);
    if (days < 14) return { warn: `expires in ${days} days - re-run scripts/exchange-token.js` };
    return `expires in ${days} days`;
  },
  { group: "creds", net: true }
);

await check(
  "meta comment scopes",
  async () => {
    const data = await debugToken();
    const scopes = new Set(data.scopes ?? []);
    const need = ["pages_read_user_content", "pages_manage_engagement", "instagram_manage_comments"];
    const missing = need.filter((s) => !scopes.has(s));
    if (missing.length) throw new Error(`missing: ${missing.join(", ")}`);
    return "all present";
  },
  { group: "creds", net: true }
);

await check(
  "facebook page",
  async () => {
    const { graphGet } = await import("../src/graph.js");
    const id = process.env.FB_PAGE_ID;
    if (!id) throw new Error("FB_PAGE_ID is not set");
    const p = await graphGet(id, {
      fields: "name,username,fan_count",
      access_token: process.env.FB_PAGE_ACCESS_TOKEN,
    });
    // Findability was flagged as the cheapest available win and never done.
    const named = p.username ? `/${p.username}` : "no username set";
    return `${p.name} - ${p.fan_count ?? "?"} followers, ${named}`;
  },
  { group: "creds", net: true }
);

await check(
  "instagram account",
  async () => {
    const { graphGet } = await import("../src/graph.js");
    const id = process.env.IG_USER_ID;
    if (!id) throw new Error("IG_USER_ID is not set");
    const p = await graphGet(id, {
      fields: "username,followers_count,media_count",
      access_token: process.env.FB_PAGE_ACCESS_TOKEN,
    });
    return `@${p.username} - ${p.followers_count ?? "?"} followers, ${p.media_count ?? "?"} posts`;
  },
  { group: "creds", net: true }
);

await check(
  "telegram reachable",
  async () => {
    if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set");
    const base = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
    const r = await fetch(`${base}/bot${process.env.TELEGRAM_BOT_TOKEN}/getMe`);
    const j = await r.json();
    if (!j.ok) throw new Error(j.description ?? "getMe failed");
    if (!process.env.TELEGRAM_CHAT_ID) return { warn: `@${j.result.username}, but TELEGRAM_CHAT_ID is not set` };
    return `@${j.result.username}`;
  },
  { group: "creds", net: true }
);

// The command center (Ellie's hub): optional second channel beside Telegram.
await check(
  "command center link",
  async () => {
    const { hubConfigured } = await import("../src/notify.js");
    if (!hubConfigured()) return { warn: "not linked - Ellie cannot see or instruct Alice (set HUB_TG_BASE and HUB_BOT_TOKEN)" };
    const r = await fetch(`${process.env.HUB_TG_BASE.replace(/\/$/, "")}/bot${process.env.HUB_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description ?? `HTTP ${r.status}`);
    return `linked as ${j.result.first_name}`;
  },
  { group: "creds", net: true, level: "warn" }
);

await check(
  "whatsapp mirror",
  async () => {
    const { whatsappConfigured } = await import("../src/notify.js");
    if (!whatsappConfigured()) return { warn: "not configured - alerts are Telegram only" };
    return "configured";
  },
  { group: "creds", level: "warn" }
);

// The picture quality everything else is judged on. Falling back to the free
// providers is survivable and nearly invisible in the logs, so the cap running
// out would otherwise show up only as the backgrounds quietly going soft again.
await check(
  "moss image service",
  async () => {
    if (!process.env.MOSS_URL || !process.env.MOSS_API_KEY) {
      return { warn: "not configured - backgrounds fall back to the free providers" };
    }
    const res = await fetch(`${process.env.MOSS_URL.replace(/\/$/, "")}/status`, {
      headers: { authorization: `Bearer ${process.env.MOSS_API_KEY}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const s = await res.json();
    const spend = Number(s.estimated_spend_usd ?? 0);
    const cap = Number(s.cap_usd ?? 0);
    if (s.off) return { warn: "switched OFF - backgrounds fall back to the free providers" };
    if (cap && spend / cap > 0.8) {
      return { warn: `$${spend.toFixed(2)} of $${cap} used - close to the cap` };
    }
    return `$${spend.toFixed(2)} of $${cap} used this month`;
  },
  { group: "creds", level: "warn", net: true }
);

// Reading the sealed token proves METRICOOL_KEY still matches the ciphertext.
// If a rotation half-committed, this is where it shows.
await check(
  "metricool token decrypts",
  async () => {
    const { unseal, sealedPath } = await import("../src/secretstore.js");
    if (!existsSync(sealedPath("metricool"))) throw new Error("state/metricool.enc is missing");
    const tok = await unseal("metricool");
    if (!tok) throw new Error("unsealed to nothing");
    const saved = JSON.parse(await readFile(sealedPath("metricool"), "utf8")).updated;
    return `sealed token reads back, last rotated ${saved?.slice(0, 16) ?? "?"}`;
  },
  { group: "creds" }
);

// EVERY Metricool call rotates the refresh token, and the replacement is only
// durable once its commit lands. Two runs overlapping therefore destroys the
// credential — which is exactly what happened after four pushes in one hour,
// each firing preflight, each rotating. So the live call is opt-in and fires
// only on the daily schedule, never on a push. Decryption above already proves
// the credential is readable, which is what a push actually needs to know.
await check(
  "metricool / tiktok",
  async () => {
    if (process.env.PREFLIGHT_METRICOOL !== "1") {
      return { warn: "live check runs on the daily schedule only" };
    }
    const { tiktokConfigured, callTool } = await import("../src/publish/tiktok.js");
    if (!tiktokConfigured()) throw new Error("not configured");
    const out = await callTool("getBrandSettings", {});
    const j = JSON.parse(out);
    const b = (Array.isArray(j) ? j : j.data ?? [j])[0];
    const nets = Object.entries(b?.networksData ?? {})
      .filter(([, v]) => v)
      .map(([k]) => k.replace("Data", ""));
    if (!nets.includes("tiktok")) {
      return { warn: `connected, but TikTok is not among them: ${nets.join(", ") || "none"}` };
    }
    return nets.join(", ");
  },
  { group: "creds", level: "warn", net: true }
);

// Executed, not read. Metricool's 20-a-month free allowance is TikTok's only
// route to a public post; one extra network on that call halves it and TikTok
// goes dark mid-month without raising anything the pipeline would notice.
await check(
  "metricool is tiktok-only",
  async () => {
    const { publishTikTok } = await import("../src/publish/tiktok.js");
    try {
      await publishTikTok({ videoUrl: "x", caption: "x", dryRun: true, networks: ["youtube"] });
    } catch (err) {
      if (/tiktok only/i.test(err.message)) return "guard holds — other networks refused";
      throw new Error(`guard threw the wrong error: ${err.message}`);
    }
    throw new Error("a non-TikTok network was ACCEPTED — TikTok's allowance is at risk");
  },
  { group: "creds" }
);

await check(
  "google sheet",
  async () => {
    if (!process.env.SHEET_ID || !process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      return { warn: "not configured - no human review surface" };
    }
    const sheet = await import("../src/sheet.js");
    if (typeof sheet.sheetConfigured === "function" && !sheet.sheetConfigured()) {
      return { warn: "credentials present but the module reports it unconfigured" };
    }
    return "configured";
  },
  { group: "creds", level: "warn" }
);

// == media ====================================================================

// The reel pipeline is the only path with binary dependencies, and both of its
// failure modes are quiet: no ffmpeg means no video, and a bad edge-tts flag
// falls through to the synthesised pad without ever saying so.
await check(
  "ffmpeg present",
  async () => {
    const { stdout } = await run("ffmpeg", ["-version"]);
    return stdout.split("\n")[0].slice(0, 60);
  },
  { group: "media", level: "warn" }
);

await check(
  "edge-tts present",
  async () => {
    // The flag form matters: `--rate -4%` is parsed as another flag and every
    // voiceover silently uses the fallback voice instead.
    const { stdout, stderr } = await run("edge-tts", ["--list-voices"], {
      maxBuffer: 1024 * 1024 * 8,
    });
    const out = stdout || stderr;
    if (!/sw-TZ/.test(out)) return { warn: "installed, but no sw-TZ voice is offered" };
    return "installed, sw-TZ available";
  },
  { group: "media", level: "warn" }
);

// == report ===================================================================

const failed = results.filter((r) => r.state === "fail");
const warned = results.filter((r) => r.state === "warn");
const passed = results.filter((r) => r.state === "pass");

if (JSON_OUT) {
  console.log(JSON.stringify({ failed: failed.length, warned: warned.length, passed: passed.length, results }, null, 2));
} else {
  const MARK = { pass: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP" };
  let group = null;
  console.log("");
  for (const r of results) {
    if (r.group !== group) {
      group = r.group;
      console.log(`-- ${group} ${"-".repeat(Math.max(0, 60 - group.length))}`);
    }
    console.log(`  ${MARK[r.state]}  ${r.name.padEnd(26)} ${r.detail ?? ""}`);
  }
  console.log(
    `\n${passed.length} passed, ${warned.length} warned, ${failed.length} failed` +
      (QUICK ? " (--quick: network checks skipped)" : "")
  );
}

const mode = process.env.PREFLIGHT_NOTIFY;
if (mode === "always" || (mode === "1" && (failed.length || warned.length))) {
  const { notify } = await import("../src/notify.js");
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Read on a phone. Faults in full because they need acting on; warnings to
  // one line each because they are context; passes as a single tally. A wall
  // of green buries the one line that matters.
  const lines = [];
  if (failed.length) {
    lines.push(`\u{1F6A8} <b>${failed.length} fault${failed.length > 1 ? "s" : ""}</b>`);
    for (const r of failed) lines.push("", `❌ <b>${esc(r.name)}</b>\n${esc(r.detail)}`);
  } else {
    lines.push("✅ <b>All clear</b>");
  }

  // Never truncate. Clipping these to one line cut every warning off mid-word
  // and threw away the only part worth reading; Telegram wraps perfectly well
  // on its own. Keeping them readable is the job of the CHECKS, which should
  // return a short detail in the first place.
  if (warned.length) {
    lines.push("");
    for (const r of warned) lines.push(`⚠️ <b>${esc(r.name)}</b> — ${esc(r.detail)}`);
  }

  lines.push(
    "",
    `<i>${passed.length} ok · ${warned.length} warn · ${failed.length} fail</i>`
  );
  await notify(lines.join("\n"));
}

process.exitCode = failed.length ? 1 : 0;
