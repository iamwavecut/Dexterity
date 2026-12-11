// Dexterity promo: an original funk groove for the one-minute video (tools/promo_video.mjs).
// Written for Walzer (https://github.com/DominikScholz/walzer, MIT); render with its CLI:
//   npm run render -- path/to/promo-funk.music.js --wasm --fetch-samples
// That renders a rough mix with Walzer's own room, delay and master. The video uses the mix of
// tools/promo_mix.py instead: it renders each group of tracks dry (STEM below) and mixes them.
// 115 bpm, E dorian. The form follows the video, one bar is 2.087 s:
//   0-2    intro: a brass hit, muted guitar, a tom fill
//   2-10   how-to: the groove (kick, ghost notes, 16th hats, slap bass, clavinet);
//          from bar 6 the trumpet calls and answers (melody A) and a shaker comes in
//   10-16  demo: new chords, Rhodes; the brass section plays its riff (melody B); tambourine
//   16     break: bass, claps and guitar only
//   17-24  demo: the riff again, a tenor sax answers it (melody C); congas
//   24-28  outro: the trumpet and brass hook (melody D)
//   28     the last hit, then the tail
// Sounds: uzu-drumkit (Unlicense), Sonic Pi drums (CC0), VCSL percussion and tenor saxophone (CC0),
// FluidR3 GM soundfonts (MIT), Walzer's synthesizers (MIT).
import { chord, note, rand, song, sound, stack } from "walzerjs";

// null: the whole song. A group name: only that group's tracks, dry (no room, delay, ducking or
// master processing), for tools/promo_mix.py, which writes this line.
const STEM = null;

const BARS = 29;
// One item per song bar: { bar: "notation of that bar" }; the other bars rest.
const at = (bars) =>
  "<" + Array.from({ length: BARS }, (_, b) => (bars[b] ? `[${bars[b]}]` : "~")).join(" ") + ">";
// The same bar notation for each bar in [from, to).
const span = (from, to, fn) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [from + i, fn(from + i)]));
const loose = (p, k) => p.nudge(rand.seed(k).range(0, 0.006));
// room and delay sends only in the whole song; the stems are dry
const wet = (p, fn) => (STEM ? p : fn(p));

// ---------- harmony ----------
const A = ["Em9", "A13"]; // how-to
const B = ["Cmaj7", "D9", "Bm7", "Em9"]; // demo
const C = ["Em9", "A13", "Cmaj7", "B7#9"]; // outro
const harmony = { 0: "Em9", 1: "Em9", ...span(2, 10, (b) => A[b % 2]), ...span(10, 24, (b) => B[(b - 10) % 4]), ...span(24, 28, (b) => C[b - 24]), 28: "Em9" };
const changes = at(harmony);

// ---------- drums ----------
const groove = "2-16 17-28";
const kickBars = {
  ...span(2, 28, (b) => (b % 2 ? "x ~ ~ x ~ ~ x ~ ~ ~ x ~ ~ x ~ ~" : "x ~ ~ x ~ ~ x ~ ~ ~ x ~ ~ ~ ~ ~")),
  16: "~", 28: "x ~ ~ ~",
};
const kickVelocity = "1 .5 .5 .62 .5 .5 .84 .5 .5 .5 .9 .5 .5 .7 .5 .5";
const kickAt = (name) => at(Object.fromEntries(Object.entries(kickBars).map(([b, s]) => [b, s.replaceAll("x", name)])));
// the kick: uzu's bd for the click, a sine tuned to E for the body (it drops two octaves in 45 ms)
const kick = stack(
  sound(kickAt("bd")).gain(0.8),
  note(kickAt("e1")).sound("sine").penv(24).pdecay(0.045).attack(0.001).decay(0.3).sustain(0).release(0.05).gain(0.95),
).velocity(kickVelocity).humanize(0.08);
// the snare: uzu's sd with the Sonic Pi snare under it
const snare = stack(
  sound("~ ~ ~ ~ sd ~ ~ ~ ~ ~ ~ ~ sd ~ ~ ~").gain(0.55),
  sound("~ ~ ~ ~ snare ~ ~ ~ ~ ~ ~ ~ snare ~ ~ ~").gain(0.32),
).velocity("<1 .94 1 .9>").humanize(0.05).during(groove);
const ghosts = loose(sound("~ ~ ~ ~ ~ ~ ~ sd ~ sd ~ ~ ~ ~ ~ sd").humanize(0.3).gain(0.16).during(groove), 1);
// claps: VCSL's group claps with uzu's cp
const claps = stack(
  sound("<[~ handclap:0 ~ handclap:4] [~ handclap:1 ~ handclap:5] [~ handclap:2 ~ handclap:0] [~ handclap:3 ~ handclap:1]>").gain(0.5),
  sound("~ cp ~ cp").gain(0.2),
).velocity("<1 .9>").during("10-24 24-28");
const hats = loose(sound("hh*16").accent("1 .4 .72 .45").humanize(0.15).gain(0.26).pan(0.62).during("0-16 17-28"), 2);
const openHat = sound("~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ oh ~").gain(0.26).pan(0.62).during("2-16 17-28");
const fills = sound(at({
  1: "~ ~ ~ ~ ~ ~ ~ ~ ht ht mt mt lt lt sd sd",
  9: "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ sd sd sd sd",
  16: "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ sd sd [sd sd] [sd sd]",
  23: "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ht ht mt mt lt lt",
})).gain(0.55);
const crash = sound(at({ 2: "cr ~ ~ ~", 10: "cr ~ ~ ~", 17: "cr ~ ~ ~", 24: "cr ~ ~ ~", 28: "cr ~ ~ ~" })).gain(0.42);

// ---------- percussion (VCSL) ----------
// a shaker in 8ths from the trumpet's entry; a tambourine on the backbeat in the demo;
// congas (quinto, conga, tumba) after the break
const shaker = loose(sound("[shaker_small:4 shaker_small:6]*4").accent("1 .6 .85 .6").gain(0.3).pan(0.3).during("6-16 17-28"), 7);
const tambourine = sound("<[~ ~ ~ ~ tambourine:1 ~ ~ ~ ~ ~ ~ ~ tambourine:0 ~ ~ ~] [~ ~ ~ ~ tambourine:1 ~ ~ ~ ~ ~ ~ ~ tambourine:1 ~ ~ ~]>").gain(0.32).pan(0.7).during("10-16 17-28");
const congas = loose(sound("~ ~ conga:4 ~ ~ ~ conga:14 conga:15 ~ ~ conga:5 ~ ~ conga:26 conga:27 ~")
  .velocity("1 1 .8 .9 1 .8").humanize(0.12).gain(0.42).pan(0.38).during("17-28"), 8);

// ---------- slap bass: locked to the kick, octave pops in between ----------
const riff = {
  Em9: "e1 ~ e2 e1 ~ ~ g1 a1 ~ b1 e2 ~ d2 ~ b1 a1",
  A13: "a1 ~ a2 a1 ~ ~ c#2 d2 ~ e2 a2 ~ g2 ~ e2 d2",
  Cmaj7: "c2 ~ c3 c2 ~ ~ e2 g2 ~ c2 c3 ~ b2 ~ g2 e2",
  D9: "d2 ~ d3 d2 ~ ~ f#2 a2 ~ d2 d3 ~ c3 ~ a2 f#2",
  Bm7: "b1 ~ b2 b1 ~ ~ d2 f#2 ~ b1 b2 ~ a2 ~ f#2 d2",
  "B7#9": "b1 ~ b2 b1 ~ ~ d#2 f#2 ~ b1 b2 ~ a2 b2 c3 d#3",
};
const bassBars = { 1: "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ b1 c2 c#2 d2", ...span(2, 28, (b) => riff[harmony[b]]), 16: "e1 ~ ~ ~ ~ ~ e1 e1 ~ ~ e2 ~ g2 a2 b2 d3", 28: "e1 _ _ _" };
const bassVelocity = "1 .5 .95 .6 .5 .5 .8 .85 .5 .75 .95 .5 .85 .5 .75 .7";
const bass = loose(note(at(bassBars)).sound("gm_slap_bass_1").velocity(bassVelocity).gate(0.72).gain(1.6), 3);
// the sub: a sine under the bass notes; promo_mix.py keeps only its low end
const sub = loose(note(at(bassBars)).sound("sine").velocity(bassVelocity).attack(0.004).gate(0.7).release(0.04).gain(0.55), 3);

// ---------- clavinet, muted guitar and Rhodes: the chords ----------
// the clavinet through an envelope filter, the funk "quack"
const clav = loose(chord(changes).voicing("rootless").anchor("a4").struct("~ ~ x x ~ x ~ ~ ~ ~ x x ~ x ~ ~")
  .sound("gm_clavinet").lpf(1100, 6).lpenv(2.5).lpdecay(0.1).gate(0.32).velocity("1 1 .85 1").gain(0.75).pan(0.36).during("2-16 17-28"), 4);
const guitar = loose(chord(changes).voicing("close").anchor("e4").struct("x*16")
  .sound("gm_electric_guitar_muted").gate(0.4).accent("1 .35 .6 .35").gain(0.4).pan(0.22).during("0-2 16-17 2-10"), 5);
// Rhodes in the demo: held chords, pushed an eighth before the bar, with tremolo
const keys = chord(changes).voicing("rootless").anchor("d4").struct("~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ x ~")
  .sound("gm_epiano1").gate(1.9).tremolo(5.75, 0.25).gain(0.42).during("9-16 17-28");

// ---------- melodies ----------
// A, how-to: the trumpet calls (bars 6 and 8), something answers (7 and 9)
const melodyA = note(at({
  6: "~ ~ e5 g5 ~ a5 ~ g5 e5 ~ d5 ~ e5 _ ~ ~",
  7: "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ b4 d5 e5 _ ~ ~",
  8: "~ ~ e5 g5 ~ a5 ~ b5 d6 ~ b5 ~ a5 ~ g5 ~",
  9: "e5 _ _ _ ~ ~ ~ ~ ~ ~ ~ ~ g5 a5 b5 ~",
})).sound("gm_trumpet").gate(0.85).gain(1.25).pan(0.46);
// B, demo: the brass section's riff over C D Bm Em
const riffB = [
  "~ ~ g5 ~ e5 g5 ~ a5 ~ ~ g5 ~ e5 ~ ~ ~",
  "~ ~ a5 ~ f#5 a5 ~ b5 ~ ~ a5 ~ f#5 ~ d5 ~",
  "~ ~ b5 ~ a5 f#5 ~ d5 ~ ~ f#5 ~ a5 ~ b5 ~",
  "e6 _ ~ d6 ~ b5 _ _ ~ ~ ~ ~ ~ ~ ~ ~",
];
const riffBBars = at({ ...span(10, 16, (b) => riffB[(b - 10) % 4]), ...span(17, 24, (b) => riffB[(b - 10) % 4]) });
const melodyB = note(riffBBars).sound("gm_brass_section").gate(0.7).gain(1.2).pan(0.55);
// C, demo after the break: a tenor sax (VCSL) answers in the riff's gaps
const answers = [
  "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ c5 b4 a4 g4",
  "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ d5 c#5 d5 f#5",
  "~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ d5 e5 f#5",
  "~ ~ ~ ~ ~ ~ ~ ~ g5 f#5 e5 d5 b4 _ a4 b4",
];
const melodyC = loose(note(at(span(17, 24, (b) => answers[(b - 10) % 4]))).sound("sax").gate(0.85).gain(1.1).pan(0.3), 6);
// D, outro: the hook, trumpet with the brass an octave under
const hook = {
  24: "e5 ~ e5 g5 ~ e5 ~ a5 ~ g5 ~ e5 d5 ~ e5 ~",
  25: "~ ~ c#5 e5 ~ f#5 ~ g5 ~ f#5 ~ e5 c#5 ~ a4 ~",
  26: "~ ~ g5 b5 ~ c6 ~ b5 ~ g5 ~ e5 ~ ~ g5 ~",
  27: "f#5 ~ a5 ~ b5 ~ d6 ~ d#6 ~ f#6 ~ ~ ~ ~ ~",
};
const melodyD = stack(
  note(at(hook)).sound("gm_trumpet").gate(0.85).gain(1.15).pan(0.48),
  note(at(hook)).transpose(-12).sound("gm_brass_section").gate(0.85).gain(0.8).pan(0.56),
);
// brass stabs on the chords: the intro hit, the demo and the last hit
const stabBars = at({
  0: "Em9 ~ ~ ~", ...span(10, 16, (b) => `~ ~ ~ ~ ~ ~ ${harmony[b]} ~ ~ ~ ~ ~ ~ ~ ~ ~`),
  ...span(17, 24, (b) => `~ ~ ~ ~ ~ ~ ${harmony[b]} ~ ~ ~ ~ ~ ~ ~ ~ ~`), 28: "Em9 _ _ _",
});
const stabs = chord(stabBars).voicing("close").anchor("b5").sound("gm_brass_section").gate(0.6).gain(0.7).pan(0.5);
// a synth brass under the riff, the hook and the stabs: detuned saws with a filter that opens on each note
const synthBrass = (p) => p.sound("sawtooth").unison(3).detune(0.12).spread(0.6)
  .lpf(700, 1.5).lpenv(2.2).lpattack(0.03).lpdecay(0.25).lpsustain(0.4).attack(0.015).release(0.08);
const synBrass = stack(
  synthBrass(note(riffBBars)).gate(0.7).gain(0.2),
  synthBrass(note(at(hook))).transpose(-12).gate(0.85).gain(0.2),
  synthBrass(chord(stabBars).voicing("close").anchor("b4")).gate(0.6).gain(0.12),
);

// ---------- the mix ----------
// horns' bus (1): a bigger hall and a dotted-eighth echo; the band's bus (0): a small room, 8th echo
const horns = (p, room, echo) => wet(p, (q) => q.bus(1).room(room).roomsize(2.6).roomlp(7000).delay(echo).delaysync(3 / 16).delayfeedback(0.38));
const band = (p, room = 0, echo = 0) => wet(p, (q) => q.room(room).delay(echo).roomsize(1.2).delaysync(1 / 8).delayfeedback(0.25));
const tracks = {
  kick: { kick: band(kick) },
  snare: { snare: band(snare, 0.12), ghosts: band(ghosts) },
  claps: { claps: band(claps, 0.2, 0.12) },
  hats: { hats: band(hats), openHat: band(openHat) },
  toms: { fills: band(fills) },
  cymbals: { crash: band(crash) },
  perc: { shaker: band(shaker, 0.1), tambourine: band(tambourine, 0.15), congas: band(congas, 0.12) },
  bass: { bass: wet(bass, (q) => band(q.duck(0.25, 0.1))) },
  sub: { sub: wet(sub, (q) => band(q.duck(0.35, 0.1))) },
  clav: { clav: band(clav, 0.12, 0.1) },
  guitar: { guitar: band(guitar) },
  keys: { keys: band(keys, 0.2) },
  horns: { melodyA: horns(melodyA, 0.28, 0.24), melodyB: horns(melodyB, 0.22, 0.12), melodyD: horns(melodyD, 0.26, 0.2), stabs: horns(stabs, 0.2, 0.06) },
  sax: { melodyC: horns(melodyC, 0.3, 0.26) },
  synbrass: { synBrass: horns(synBrass, 0.2, 0.1) },
};
// a stem's level: its peaks near -6 dBFS, so the 16-bit render keeps the quiet parts clean
const STEM_GAIN = { kick: 0.6, hats: 2.5, cymbals: 2.5, perc: 4, guitar: 2, keys: 2.5, sax: 2.5, synbrass: 2.5 };
const stemTracks = (group) => Object.fromEntries(Object.entries(tracks[group]).map(([name, p]) => [name, p.postgain(STEM_GAIN[group] ?? 1)]));
const master = STEM
  ? { gain: 1, dc: 0, limiter: "none" }
  : { gain: 1.2, ceiling: -1, compressor: { threshold: -14, ratio: 2.5, attack: 0.01, release: 0.2, makeup: 1 } };

export default song(
  { title: "Dexterity promo funk", bpm: 115, bars: BARS, seed: 7, loop: false, tail: 2, master, each: (t) => t.swing(0.1, 8) },
  STEM ? stemTracks(STEM) : Object.assign({}, ...Object.values(tracks)),
);
