import * as THREE_NS from 'three/webgpu';
import { AgXToneMapping, Box3, type Object3D, Raycaster, BasicShadowMap, PCFShadowMap, VSMShadowMap, PerspectiveCamera, Scene, Vector2, Vector3, WebGPURenderer } from 'three/webgpu';
import { float, fog, rangeFogFactor, uniform } from 'three/tsl';
import { Atmosphere } from './atmosphere';
import { LIGHT_GROUPS, LIGHT_SWAP, MODEL_FILES, Model, type CameraDef, type Gate, type Layout, type LightAdjust, type Scenario } from './model';
import { Post, QUALITY, type Quality } from './post';
import { Walker, type Mode } from './walk';
import { TapeMeasure } from './measure';
import { DIM_GROUPS, Dims } from './dims';
import { Hinges } from './hinges';
import { Blankets } from './blanket';
import { Covers } from './covers';
import { FAR_LAYER, OVERLAY_LAYER, inMirror } from './mirror';
import { SkyVis, SKYVIS_OFF } from './skyvis';
import { AsyncPipelines, compileFor, pinRenderDepth, renderClean, uploadTextures } from './compile';
import { VIEW_NAMES } from './views';
import { LAYOUT_CHOICES, LAYOUT_DEFAULTS, OPTION_DEFAULTS, layoutDefault, BFENCE_CHOICES, BPLANT_CHOICES, LIGHTING_CHOICES, WALLCAP_CHOICES, DECK_CHOICES, KITCHEN_CHOICES, POST_CHOICES, PUMP_CHOICES, SPA_COVER_CHOICES, PLAY_CHOICES, NFENCE_CHOICES, PASSAGE_CHOICES, PIER_CHOICES, ROLLER_CHOICES, type Choice } from './choices';
import { compass, sunTimes } from './sun';
import { moveFragmentVarsIntoMain, polyfillSchedulerYield } from './webkit';

polyfillSchedulerYield();   // or Safari and iPhones wait a frame between every shader they build (see webkit.ts)

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const app = $('app'), world = $('world'), canvas = $<HTMLCanvasElement>('canvas');
const isTouch = matchMedia('(pointer: coarse)').matches;
if (isTouch) document.documentElement.classList.add('touch');
const params = new URLSearchParams(location.search);
const store = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };

// ---------- profiles (?profile=bob) ----------
/**
 * A profile shows one fixed design, for one person (Bob, drawing it up for construction), read from
 * /<name>/profile.json before anything else loads (the layout decides which model downloads). The contract:
 *   {
 *     "layout": "a" | "b",
 *     "scenario": "proposed",                    always proposed
 *     "options": { "<field>": "<option key>" },  the fields of currentOptions() (roller, kitchen, post, pump, play,
 *                                                spaCover, pier, nfence, passage, bfence, bplant, wallcap, deck);
 *                                                the values are option keys from choices.ts
 *     "lights": { "scheme": "lights_…", "adjust": { "master": 1, "groups": { … } } | null },
 *                                                adjust as model.setAdjust (a LightAdjust); null or missing: as designed
 *     "revised": "YYYY-MM-DD"                    optional, shown on the /<name>/ page
 *   }
 * A missing, unknown or invalid value falls back to that group's default (with a console warning; a retired group's
 * key, like corner, is ignored quietly). Saved settings,
 * URL options, ?layout=, ?scenario= and the layout-swap handoff can't change it, and the visitor's own remembered
 * design ('pool-settings') is never written: the per-viewer preferences go under 'pool-settings-profile'.
 */
type OptionField = Exclude<keyof typeof OPTION_DEFAULTS, 'lighting'>;
type Profile = { name: string; layout: Layout; scenario: 'proposed'; options: Record<OptionField, string>; lights: { scheme: string; adjust: LightAdjust | null }; revised?: string };
const OPTION_LISTS: Record<OptionField, Choice[]> = { roller: ROLLER_CHOICES, kitchen: KITCHEN_CHOICES, post: POST_CHOICES, pump: PUMP_CHOICES, play: PLAY_CHOICES,
  spaCover: SPA_COVER_CHOICES, pier: PIER_CHOICES, nfence: NFENCE_CHOICES, passage: PASSAGE_CHOICES, bfence: BFENCE_CHOICES, bplant: BPLANT_CHOICES,
  wallcap: WALLCAP_CHOICES, deck: DECK_CHOICES };
/** Option groups that have been dropped (Round 29: the bench corner, now mitred in the model): ignored without a warning. */
const RETIRED_OPTIONS = ['corner'];
const PROFILES = ['bob'];
/** A profile's JSON, fresh (no-cache). Throws if it can't be fetched or isn't JSON. */
async function fetchProfileJson(name: string): Promise<any> {
  const r = await fetch(`/${name}/profile.json`, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.json() ?? {};
}
async function loadProfile(name: string): Promise<Profile> {
  let raw: any = {};
  try { raw = await fetchProfileJson(name); }
  catch (e) { console.warn(`profile ${name}: couldn't load profile.json (${String((e as Error)?.message ?? e)}), showing the defaults`); }
  return parseProfile(name, raw);
}
/** Check a profile.json against the contract above: anything missing or invalid falls back to its default, with a warning. */
function parseProfile(name: string, raw: any): Profile {
  const warn = (what: string) => console.warn(`profile ${name}: ${what}`);
  if (!raw || typeof raw !== 'object') raw = {};
  const layout: Layout = raw.layout === 'a' || raw.layout === 'b' ? raw.layout : (warn(`layout ${JSON.stringify(raw.layout)} isn't a or b, using a`), 'a');
  if (raw.scenario !== undefined && raw.scenario !== 'proposed') warn(`scenario ${JSON.stringify(raw.scenario)}: a profile is always proposed`);
  const given = raw.options && typeof raw.options === 'object' ? raw.options : {};
  for (const k of Object.keys(given)) if (!(k in OPTION_LISTS) && !RETIRED_OPTIONS.includes(k)) warn(`unknown option ${k}, ignored`);
  const options = Object.fromEntries((Object.keys(OPTION_LISTS) as OptionField[]).map(k => {
    // Layout B has its own defaults (the pillar fence, the wall tops: see LAYOUT_DEFAULTS)
    const def = layoutDefault(k, layout), v = given[k];
    if (OPTION_LISTS[k].some(c => c.value === v)) return [k, v];
    warn(`${k}: ${v === undefined ? 'missing' : `${JSON.stringify(v)} isn't an option`}, using ${def}`);
    return [k, def];
  })) as Record<OptionField, string>;
  // the scheme is checked against the model's own schemes once it has loaded (main())
  const scheme = typeof raw.lights?.scheme === 'string' ? raw.lights.scheme : (warn('lights.scheme missing, using lights_specced'), OPTION_DEFAULTS.lighting);
  const a = raw.lights?.adjust;
  const adjust: LightAdjust | null = a == null ? null
    : typeof a === 'object' && typeof a.master === 'number' && a.groups && typeof a.groups === 'object' ? a : (warn('lights.adjust isn\'t { master, groups }, using as designed'), null);
  const revised = typeof raw.revised === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.revised) ? raw.revised : undefined;
  return { name, layout, scenario: 'proposed', options, lights: { scheme, adjust }, revised };
}
const profile: Profile | null = PROFILES.includes(params.get('profile') ?? '') ? await loadProfile(params.get('profile')!) : null;
if (profile) document.documentElement.classList.add('profile');

// ---------- remembered settings ----------
// One JSON blob in localStorage: quality, fps counter, people, scenario, the design options, the date and (only
// once you've moved it yourself) the time of day. A first visit uses the defaults: Medium, fps counter on.
type Settings = { quality?: Quality; fps?: boolean; people?: boolean; scenario?: Scenario; date?: string; minutes?: number; mode?: Mode; layout?: Layout; dims?: boolean; dimGroups?: string[];
  /** Round 26: the lighting adjust panel's settings, per scheme. */ lightAdjust?: Record<string, LightAdjust>;
  /** Round 26: a pillar fence was picked on purpose (so Layout B's own default doesn't replace it). */ pierChosen?: boolean;
  /** Round 30: the same for the wall tops. A saved wall top without it came along as a default. */ wallcapChosen?: boolean;
  /** Round 34: the same for the spa deck. Round 33's deckChosen is ignored, so a bed saved with it goes back to the timber. */ deckPicked?: boolean;
  options?: Partial<Record<'roller' | 'kitchen' | 'fence' | 'pier' | 'nfence' | 'passage' | 'post' | 'pump' | 'play' | 'spaCover' | 'bfence' | 'bplant' | 'lighting' | 'wallcap' | 'deck', string>> };
// a profile keeps its viewer's preferences (quality, fps, people, mode, dims) apart, and never any of the design
const SETTINGS_KEY = profile ? 'pool-settings-profile' : 'pool-settings';
const DESIGN_SETTINGS = ['options', 'layout', 'scenario', 'lightAdjust', 'pierChosen', 'wallcapChosen', 'deckPicked'] as const;
/** The option groups with a per-layout default (LAYOUT_DEFAULTS), and the setting that says one was picked on purpose. */
const CHOSEN_FLAGS: Partial<Record<keyof typeof OPTION_DEFAULTS, 'pierChosen' | 'wallcapChosen' | 'deckPicked'>> = { pier: 'pierChosen', wallcap: 'wallcapChosen', deck: 'deckPicked' };
const settings: Settings = (() => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') ?? {}; } catch { return {}; } })();
if (profile) for (const k of DESIGN_SETTINGS) delete settings[k];
// the time and date aren't remembered any more (Round 17d): drop what older visits saved
if (settings.date !== undefined || settings.minutes !== undefined) {
  delete settings.date; delete settings.minutes;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode */ }
}
/** A remembered or handed-over mode: walk or fly. Drone mode is gone; a saved 'drone' flies instead. */
const toMode = (m: unknown): Mode | null => m === 'walk' ? 'walk' : m === 'fly' || m === 'drone' ? 'fly' : null;
const remember = (patch: Settings) => {
  if (fromUrl) return;
  if (profile) { patch = { ...patch }; for (const k of DESIGN_SETTINGS) delete patch[k]; if (!Object.keys(patch).length) return; }
  Object.assign(settings, patch);
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode: just don't remember */ }
};

// URL values are checked, and never written into the remembered settings (a renders-page link is a one-off visit)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const urlDate = DATE_RE.test(params.get('date') ?? '') && !isNaN(Date.parse(params.get('date')!)) ? params.get('date')! : null;
const urlMinutes = (() => { const t = Number(params.get('t')); return params.has('t') && Number.isFinite(t) && t >= 0 && t < 1440 ? t : null; })();
let fromUrl = false;   // true while applying URL values, so remember() leaves them out

// Round 19: the layout (SK02's, or B with the lounge wall in line and the pool moved) is a whole model of its own, so
// switching loads the page again with the other one. What you had going (where you were and where you looked, the
// mode, the time and date, Today or Proposed, every option) is handed to that load through sessionStorage.
type Handoff = { layout: Layout; at: number; mode: Mode; feet: number[]; cam: number[]; yaw: number; pitch: number;
  minutes: number; date: string; scenario: Scenario; people: boolean; options: NonNullable<Settings['options']>;
  /** Round 30: "Use the final design" changed the layout: apply the options exactly as given (they're Bob's, for this layout). */
  final?: boolean };
const HANDOFF_KEY = 'pool-layout-swap';
const urlLayout = params.get('layout') === 'a' || params.get('layout') === 'b' ? params.get('layout') as Layout : null;
const LAYOUT: Layout = profile?.layout ?? urlLayout ?? (settings.layout === 'b' ? 'b' : 'a');
const handoff: Handoff | null = (() => {
  if (profile) return null;   // a profile's design is fixed (and it has no layout cards to swap with)
  try {
    const h = JSON.parse(sessionStorage.getItem(HANDOFF_KEY) ?? 'null') as Handoff | null;
    sessionStorage.removeItem(HANDOFF_KEY);
    return h && h.layout === LAYOUT && Date.now() - h.at < 60e3 ? h : null;
  } catch { return null; }
})();

// ---------- state ----------
// Round 17d: every visit opens at the time it is now at the site (Perth, AWST = UTC+8, no daylight saving), whatever
// the viewer's own timezone. The time and date are never remembered; the slider and date change them for the visit,
// and ?t= / ?date= (the renders page's links) still win.
const perthNow = () => {
  const d = new Date(Date.now() + 8 * 3600e3);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
};
const NOW = perthNow();
const S = {
  date: urlDate ?? handoff?.date ?? NOW.date,
  minutes: urlMinutes ?? handoff?.minutes ?? NOW.minutes,
  playing: false,
  scenario: 'proposed' as Scenario,
  quality: 'High' as Quality,
};

/** Load-time marks for scripts/profile-load.mjs (ms since navigation start). */
const marks: [string, number][] = ((window as any).__marks = []);
const mark = (name: string) => marks.push([name, Math.round(performance.now())]);

const BASE = '../web/';
const nextFrame = () => new Promise<void>(r => requestAnimationFrame(() => r()));
/**
 * Round 11: a yield for the loading steps that only need the CPU. requestAnimationFrame never fires while the page
 * is hidden (a background tab, a hidden pane in a desktop app), which held loading at 'Building the scene…' until
 * it was shown. While visible it waits a frame so the progress text paints; while hidden it yields a task through
 * a MessageChannel, which background pages don't throttle.
 */
const yieldForPaint = () => document.hidden
  ? new Promise<void>(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); })
  : Promise.race([nextFrame(), new Promise<void>(r => setTimeout(r, 100))]);

const loadText = $('load-text'), loadFill = $('load-fill');
const progress = (f: number, text?: string) => { loadFill.style.width = `${Math.round(f * 100)}%`; if (text) loadText.textContent = text; };
$('loading').style.backgroundImage = `url(../img/${LAYOUT === 'b' ? 'layoutb_15_lounge_from_alfresco' : '15_lounge_from_alfresco__proposed'}.jpg)`;

function startQuality(): Quality {
  const q = params.get('q');
  if (q && q in QUALITY) return q as Quality;
  if (settings.quality && settings.quality in QUALITY) return settings.quality;
  return isTouch ? 'Low' : 'Medium';   // phones get the cheap path; desktops Medium
}

async function main() {
  // the download doesn't need the GPU, so start it straight away and bring WebGPU up alongside
  progress(0.02, handoff ? `Loading ${LAYOUT_CHOICES.find(c => c.value === LAYOUT)!.title}…` : 'Loading the model…');
  const modelData = Model.fetch(BASE, LAYOUT, f => progress(0.02 + f * 0.6, `Loading the model… ${Math.round(f * 100)}%`));
  // ?gpu=1 turns on GPU timestamp queries for scripts/perf.mjs (they cost a little, so they're off normally)
  const renderer = new WebGPURenderer({ canvas, antialias: false, powerPreference: 'high-performance', trackTimestamp: params.has('gpu'), forceWebGL: params.has('webgl') });
  await renderer.init();
  moveFragmentVarsIntoMain(renderer, params.has('localvars'));   // or iPhones and Safari draw nothing (see webkit.ts)
  mark('renderer');
  S.quality = startQuality();
  renderer.toneMapping = AgXToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = params.get('smt') === 'basic' ? BasicShadowMap : params.get('smt') === 'vsm' ? VSMShadowMap : PCFShadowMap;
  const scene = new Scene();
  const camera = new PerspectiveCamera(isTouch ? 70 : 62, 1, 0.08, 9000);
  camera.layers.enable(FAR_LAYER);   // the far tree canopies
  camera.layers.enable(OVERLAY_LAYER);   // the tape measure
  const atm = new Atmosphere(renderer, scene);
  const asyncPipes = new AsyncPipelines(renderer);
  const pinned = new Map<any, number>();
  pinRenderDepth(renderer, pinned);
  // distant haze: the far bank 70 to 200 m away softens a little, like the photos
  const fogColor = uniform(atm.fogColor);
  scene.fogNode = fog(fogColor, (params.has('haze0') ? rangeFogFactor(35, 1400) : rangeFogFactor(params.has('fog25') ? 25 : 60, 900)).mul(params.has('mirrorfog') ? 1 : float(1).sub(inMirror)));

  const model = new Model(renderer, atm);
  model.people = settings.people ?? true;
  scene.add(model.root);
  const camsP: Promise<CameraDef[]> = fetch(BASE + MODEL_FILES[LAYOUT].cameras).then(r => r.json()).catch(() => []);
  const data = await modelData;
  mark('glb');
  progress(0.64, 'Building the scene…');
  await yieldForPaint();   // let the text paint
  mark('painted');
  // mirrors are always built (so switching up from Low adds reflections); they're only drawn when the quality wants them
  model.setup(data as any, params.get('refl') !== '0', QUALITY[S.quality].reflectionScale);
  const cams = await camsP;
  for (const m of model.mirrors) pinned.set(m.target, 0);
  mark('model');

  const walker = new Walker(camera, canvas);

  let post!: Post;
  let renderQualityChips: (() => void) | null = null;
  let booted = false;   // true once the first frame is up and the full post-processing is on
  let grassBuilt = -1, grassReady = false;
  const setQuality = (q: Quality, rebuild = true) => {
    S.quality = q;
    const cfg = QUALITY[q];
    renderer.setPixelRatio(Math.min(devicePixelRatio, cfg.pixelRatio));
    resize();
    model.showFar = cfg.far;
    model.lowQuality = q === 'Low';
    for (const m of model.mirrors) m.scale = m.meshes.some(w => w.userData.water === 'canal') ? cfg.reflectionScale * 0.7 : cfg.reflectionScale;
    if (booted && cfg.reflections) prepareMirrors();
    if (grassReady && grassBuilt !== cfg.grass) { model.grass.matchTexture(model.lawns[0]?.material); model.grass.build(model.lawns, cfg.grass); grassBuilt = cfg.grass; }
    model.grass.radius.value = cfg.grassRadius;
    model.apply();
    if (rebuild) {
      post?.dispose();
      post = new Post(renderer, scene, camera, params.get('post') === '0' ? 'Low' : q); post.exposureU.value = atm.exposure;
      pinned.set(post.target.target, 1);
      if (booted) {
        post.upgrade();
        // Round 13: and swap it in once warmed up, as loading does. Without this a quality switch left the boot chain
        // on screen (no SSGI or TRAA) while also drawing the full chain underneath every frame
        const p = post;
        let n = 0;
        const commit = () => { if (post !== p) return; if (++n < 20) { requestAnimationFrame(commit); return; } p.commitUpgrade(); shadowHold = 30; };
        requestAnimationFrame(commit);
      }
      post.setNight(atm.state.night);
    }
    renderQualityChips?.();
    shadowDirty = true; shadowHold = 60;
  };

  function resize() {
    const r = world.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;   // hidden or collapsed: keep the last size (a 0x0 canvas breaks WebGPU)
    renderer.setSize(r.width, r.height, false);
    camera.aspect = r.width / Math.max(1, r.height);
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(world);

  // ---------- time ----------
  const timeInput = $<HTMLInputElement>('time'), clock = $('clock');
  const todayNote = $('today-note');
  const updateTodayNote = () => { todayNote.hidden = !(S.scenario === 'existing' && atm.state.el < -2); };
  const fmt = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`;
  // shadowHold: frames to keep redrawing the sun's shadow map after a rebuild (quality, scenario, options). Pipelines
  // recompile over the next frames, and a shadow map drawn while its casters weren't ready yet stayed empty: no sun
  // shadows at all after a quality switch (Round 13). Three frames was enough only when nothing recompiled.
  let shadowHold = 0;
  let shadowDirty = true, shadowFrames = 0, frameNo = 0, lastSunDir = new Vector3();
  const drawTicks = () => {
    const t = sunTimes(S.date), ticks = $('ticks');
    ticks.innerHTML = [0, 3, 6, 9, 12, 15, 18, 21, 24].map(h => `<span style="left:${(h / 24) * 100}%">${String(h).padStart(2, '0')}</span>`).join('')
      + `<div class="band" style="left:${(t.rise / 1440) * 100}%;width:${((t.set - t.rise) / 1440) * 100}%"></div>`;
  };
  const setTime = (minutes: number, force = false) => {
    S.minutes = ((minutes % 1440) + 1440) % 1440;
    timeInput.value = String(Math.round(S.minutes));
    clock.textContent = fmt(S.minutes);
    renderClean(renderer, () => atm.set(S.date, S.minutes, force));   // the sky env map renders too

    updateTodayNote();
    fogColor.value.copy(atm.fogColor);
    renderer.toneMappingExposure = atm.exposure;
    if (post) post.exposureU.value = atm.exposure;
    post?.setNight(atm.state.night);
    if (lastSunDir.angleTo(atm.lightDir) > 0.0015) { shadowDirty = true; lastSunDir.copy(atm.lightDir); }
  };
  const setDate = (d: string) => {
    S.date = d;
    $<HTMLInputElement>('date').value = d;
    document.querySelectorAll('[data-date]').forEach(b => b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.date === d)));
    drawTicks();
    setTime(S.minutes, true);
  };
  timeInput.addEventListener('input', () => setTime(Number(timeInput.value)));
  document.querySelectorAll<HTMLElement>('[data-date]').forEach(b => (b.onclick = () => setDate(b.dataset.date!)));
  $<HTMLInputElement>('date').addEventListener('change', e => { const v = (e.target as HTMLInputElement).value; if (v) setDate(v); });
  const play = $('play');
  play.onclick = () => { S.playing = !S.playing; play.setAttribute('aria-pressed', String(S.playing)); play.setAttribute('aria-label', S.playing ? 'Pause' : 'Play the day'); };

  // ---------- scenario, options ----------
  const setScenario = (s: Scenario) => {
    S.scenario = s; model.scenario = s; model.apply(); walker.rebuild(model.root); shadowDirty = true; shadowHold = 60;
    updateTodayNote();
    if (skyBaked) void rebakeSky();   // Round 13: the scenario changes what covers what (the alfresco roof)
    remember({ scenario: s });
    $('sc-existing').setAttribute('aria-pressed', String(s === 'existing'));
    $('sc-proposed').setAttribute('aria-pressed', String(s === 'proposed'));
    renderScenarioChips?.();
  };
  let renderScenarioChips: (() => void) | null = null;
  $('sc-existing').onclick = () => setScenario('existing');
  $('sc-proposed').onclick = () => setScenario('proposed');
  const chipRow = (box: HTMLElement, items: [string, string][], get: () => string, set: (v: string) => void) => {
    const render = () => {
      box.innerHTML = '';
      for (const [v, label] of items) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
        b.setAttribute('aria-pressed', String(get() === v));
        b.onclick = () => { set(v); render(); };
        box.appendChild(b);
      }
    };
    render();
    return render;
  };
  let blanketsRef: Blankets | null = null, hingesRef: Hinges | null = null;
  let syncCovers = () => {}, coverFinished: (c: any) => void = () => {}, coverToggle: (c: any) => void = () => {};
  let nearCoverAt: (x: number, z: number, eyeY: number) => any = () => null, coversRef: Covers | null = null, nearCover: any = null;
  // Round 24: the lighting schemes: "As specced" (the lights as they are) plus any scheme the export tags
  // ("lights_*") that isn't listed yet, under its own name, until it gets a card of its own
  const lightingChoices: Choice[] = [
    ...(model.lighting === 'lights_specced' ? LIGHTING_CHOICES : []),
    ...model.lightSchemes.filter(k => !LIGHTING_CHOICES.some(c => c.value === k)).map(k => {
      const t = k.replace(/^lights_/, '').replace(/_/g, ' ');
      return { value: k, title: t[0].toUpperCase() + t.slice(1), short: 'A lighting scheme from the model.', note: '', img: 'card_lights_specced.jpg', src: '' };
    }),
  ];
  // Round 22: pier_inset can't be built in Layout B. There it falls back to the drawn fence, but your choice is held
  // (remembered, and handed to SK02's layout on a swap) until you pick another pier fence
  let heldPier: string | null = null;
  /** A scheme's light adjustments: your own (Round 26), or in a profile only the profile's, for its scheme. */
  const adjustFor = (scheme: string) => profile ? (scheme === profile.lights.scheme ? profile.lights.adjust : null) : settings.lightAdjust?.[scheme] ?? null;
  const currentOptions = () => ({ roller: model.roller, kitchen: model.kitchen, post: model.post, pump: model.pump, play: model.play, spaCover: model.spaCover, pier: heldPier ?? model.pier, nfence: model.nfence, passage: model.passage, bfence: model.bfence, bplant: model.bplant, lighting: model.lighting, wallcap: model.wallcap, deck: model.deck });
  const optChanged = () => {
    for (const b of blanketsRef?.boxes ?? []) if (model.roller !== b.group && b.phase !== 'in') blanketsRef!.reset(b, hingesRef!);
    model.apply(); syncCovers(); walker.rebuild(model.root); shadowDirty = true; shadowHold = 60;
    model.setAdjust(adjustFor(model.lighting));   // Round 26: the scheme's own adjustments
    remember({ options: currentOptions() });
  };

  // design choices as cards: each changes the world and moves you to where the change shows
  const cardGroups: (() => void)[] = [];
  const cards = (box: HTMLElement, items: Choice[], get: () => string, pick: (v: string) => void) => {
    const buttons = items.map(c => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'card';
      // Round 17e: a short title and one plain line; the full story (rules, sizes, trade-offs) behind More
      b.innerHTML = `<img src="../img/${c.img}" alt="" loading="lazy" width="104" height="65"><b>${c.title}</b><span>${c.short ?? c.note}</span>`;
      const pic = b.querySelector('img')!; pic.addEventListener('error', () => pic.classList.add('missing'));   // render not made yet
      b.onclick = () => { pick(c.value); cardGroups.forEach(r => r()); if (mobile.matches) setPanel(false); };
      const wrap = document.createElement('div'); wrap.className = 'card-wrap';
      wrap.appendChild(b);
      const extra = document.createElement('div'); extra.className = 'card-extra';
      if (c.short && c.note) {
        const more = document.createElement('details'); more.className = 'card-more';
        more.innerHTML = `<summary>More</summary><p>${c.note}</p>`;
        extra.appendChild(more);
      }
      if (c.link) {
        // a product page (Round 16): small, opening in a new tab (not part of the card's button)
        const a = document.createElement('a');
        a.className = 'card-link'; a.href = c.link.href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = `${c.link.label} \u2197`;
        extra.appendChild(a);
      }
      if (extra.childElementCount) wrap.appendChild(extra);
      box.appendChild(wrap);
      return b;
    });
    // only the pressed state changes, so the thumbnails never reload
    const render = () => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(get() === items[i].value)));
    cardGroups.push(render);
    render();
  };
  const ensureProposed = () => { if (S.scenario !== 'proposed') setScenario('proposed'); };
  // Round 17b: a card only switches its option: you stay where you are, in the mode you're in. Each group has a
  // small "View" button for its suggested viewpoint, there when you want it (and it keeps your mode, as 'go to' does).
  const group = (id: string, items: Choice[], key: keyof typeof model & string, view: () => string, onView?: () => void) => {
    cards($(`cards-${id}`), items, () => (model as any)[key], v => { ensureProposed(); (model as any)[key] = v; optChanged(); });
    const box = $(`cards-${id}`), h = box.parentElement!.querySelector('h3');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'view-btn icon-btn';
    btn.setAttribute('aria-label', 'Show me this from a good spot');
    btn.title = 'Show me this from a good spot';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 5C6.5 5 2.7 9.4 1.5 12c1.2 2.6 5 7 10.5 7s9.3-4.4 10.5-7C21.3 9.4 17.5 5 12 5Zm0 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9Zm0-2.3a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z"/></svg>';
    btn.onclick = () => { goToCam(view()); onView?.(); if (mobile.matches) setPanel(false); };
    // the section's longer note (the WA rules, sizes) opens from a small i in the heading, next to the eye
    const info = box.parentElement!.querySelector<HTMLDetailsElement>('.sec-info');
    if (info && h) {
      const note = document.createElement('p'); note.className = 'sec-note'; note.hidden = true; note.id = `${id}-note`;
      note.innerHTML = info.querySelector('p')!.innerHTML;
      const ib = document.createElement('button'); ib.type = 'button'; ib.className = 'icon-btn info-btn'; ib.textContent = 'i';
      ib.setAttribute('aria-expanded', 'false'); ib.setAttribute('aria-controls', note.id); ib.title = 'About this choice'; ib.setAttribute('aria-label', 'About this choice');
      ib.onclick = () => { note.hidden = !note.hidden; ib.setAttribute('aria-expanded', String(!note.hidden)); };
      info.replaceWith(note);
      h.appendChild(ib);
    }
    h?.appendChild(btn);
  };
  // Round 19: the layout cards. Picking the other one loads its model (see swapLayout); this one stays pressed till then.
  let layoutPick: Layout = LAYOUT;
  cards($('cards-layout'), LAYOUT_CHOICES, () => layoutPick, v => swapLayout(v as Layout));
  // the roller: look down the pool from the opposite end, as the option renders do (the shallow-end ones sit behind
  // camera 05, so look back up the pool from the deep end for those)
  group('roller', ROLLER_CHOICES, 'roller', () => (/shallow/.test(model.roller) ? '13_deep_end_to_house' : '05_pool_north_end'));
  group('kitchen', KITCHEN_CHOICES, 'kitchen', () => '16_outdoor_kitchen');
  group('pier', PIER_CHOICES, 'pier', () => '18_pier_fence');
  // picking a pier fence yourself lets go of a held pier_inset
  $('cards-pier').addEventListener('click', e => { if (!(e.target as HTMLElement).closest('.card')) return; heldPier = null; remember({ pierChosen: true }); }, true);
  group('spacover', SPA_COVER_CHOICES, 'spaCover', () => '14_spa_to_canal');
  group('play', PLAY_CHOICES, 'play', () => '21_play_area_north');
  group('post', POST_CHOICES, 'post', () => '10_alfresco_corner');
  group('pump', PUMP_CHOICES, 'pump', () => '22_pump_room');
  group('nfence', NFENCE_CHOICES, 'nfence', () => '20_pool_north_seating');
  group('passage', PASSAGE_CHOICES, 'passage', () => '19_play_area');
  group('bfence', BFENCE_CHOICES, 'bfence', () => '13_deep_end_to_house');
  group('bplant', BPLANT_CHOICES, 'bplant', () => '13_deep_end_to_house');
  group('wallcap', WALLCAP_CHOICES, 'wallcap', () => '13_deep_end_to_house');
  // Round 30: a wall top picked yourself sticks in both layouts (Layout B's own default doesn't replace it)
  $('cards-wallcap').addEventListener('click', e => { if ((e.target as HTMLElement).closest('.card')) remember({ wallcapChosen: true }); }, true);
  // the spa view's camera stands on the east strip, which the planter bed fills: look at the bed from above instead
  group('deck', DECK_CHOICES, 'deck', () => model.deck === 'deck_wide_bed' ? '07_aerial_southwest' : '14_spa_to_canal');
  // Round 33: a spa deck picked yourself sticks (Layout B's default doesn't replace it)
  $('cards-deck').addEventListener('click', e => { if ((e.target as HTMLElement).closest('.card')) remember({ deckPicked: true }); }, true);
  // Round 27: the spa deck's outline is a Layout B option; SK02's layout has the one squared deck, so grey them there
  if (LAYOUT === 'a') {
    for (const card of $('cards-deck').querySelectorAll<HTMLButtonElement>('.card')) {
      card.disabled = true; card.classList.add('unavailable'); card.title = 'Layout B only';
      const why = document.createElement('em'); why.className = 'card-note'; why.textContent = "Layout B only: SK02's layout has the one squared deck.";
      card.querySelector('span')?.appendChild(why);
    }
  }
  // Round 25: the lighting's View goes to the lounge at 20:30 (keeping your mode); picked by day, a hint offers 20:30
  const LIGHTS_AT = 20 * 60 + 30;
  group('lighting', lightingChoices, 'lighting', () => '15_lounge_from_alfresco', () => setTime(LIGHTS_AT, true));
  // ---------- Round 26: Adjust: a master dimmer and the scheme's groups (brightness, on/off, colour), per scheme ----------
  const adjustBox = $('light-adjust');
  const lightTitle = () => lightingChoices.find(c => c.value === model.lighting)?.title ?? '';
  const designed = (): LightAdjust => ({ master: 1, groups: {} });
  let adjustScheme = '';
  const saveAdjust = (a: LightAdjust, persist: boolean) => {
    const all = { ...(settings.lightAdjust ?? {}) };
    if (a.master === 1 && !Object.keys(a.groups).length) delete all[model.lighting]; else all[model.lighting] = a;
    if (persist) remember({ lightAdjust: all }); else settings.lightAdjust = all;
    model.setAdjust(all[model.lighting] ?? null);
  };
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const renderAdjust = () => {
    adjustScheme = model.lighting;
    const a: LightAdjust = structuredClone(settings.lightAdjust?.[model.lighting] ?? designed());
    const rgb = model.lighting === 'lights_colour' ? new Set(['pool', 'spa', 'bench', 'uplights']) : new Set<string>();
    const groups = model.lightGroupsInUse();
    adjustBox.innerHTML = '';
    const head = document.createElement('div'); head.className = 'adj-head';
    head.innerHTML = `<b>Adjust: ${lightTitle()}</b><span class="adj-note">Live; remembered for this scheme. It shows after dusk.</span>`;
    adjustBox.appendChild(head);
    const slider = (label: string, value: number, max: number, onInput: (v: number) => void, id: string) => {
      const wrap = document.createElement('label'); wrap.className = 'adj-slider';
      wrap.innerHTML = `<span>${label}</span><input type="range" min="0" max="${max}" step="0.05" value="${value}" id="${id}" aria-label="${label}"><output>${pct(value)}</output>`;
      const r = wrap.querySelector('input')!, out = wrap.querySelector('output')!;
      r.addEventListener('input', () => { out.textContent = pct(Number(r.value)); onInput(Number(r.value)); saveAdjust(a, false); });
      r.addEventListener('change', () => saveAdjust(a, true));
      return wrap;
    };
    adjustBox.appendChild(slider('Master', a.master, 1.5, v => { a.master = v; }, 'adj-master'));
    for (const id of groups) {
      const g = LIGHT_GROUPS.find(x => x.id === id)!;
      const ga = () => (a.groups[id] ??= { level: 1, on: true });
      const cur = a.groups[id] ?? { level: 1, on: true };
      const row = document.createElement('div'); row.className = 'adj-row'; row.dataset.group = id;
      const on = document.createElement('label'); on.className = 'adj-on';
      on.innerHTML = `<input type="checkbox" ${cur.on ? 'checked' : ''} aria-label="${g.name} on"> ${g.name}`;
      on.querySelector('input')!.addEventListener('change', e => { ga().on = (e.target as HTMLInputElement).checked; saveAdjust(a, true); });
      row.appendChild(on);
      row.appendChild(slider('Brightness', cur.level, 2, v => { ga().level = v; }, `adj-${id}`));
      if (rgb.has(id)) {
        // the Colour scheme's RGB groups: any colour
        const c = document.createElement('label'); c.className = 'adj-colour';
        const start = cur.color ?? `#${model.designedColor(id)?.getHexString() ?? 'ffffff'}`;
        c.innerHTML = `<span>Colour</span><input type="color" value="${start}" aria-label="${g.name} colour">`;
        const inp = c.querySelector('input')!;
        inp.addEventListener('input', () => { ga().color = inp.value; ga().temp = null; saveAdjust(a, false); });
        inp.addEventListener('change', () => saveAdjust(a, true));
        row.appendChild(c);
      } else if (g.white) {
        // white groups: as designed, or warm, neutral or cool white
        const chips = document.createElement('div'); chips.className = 'chips small adj-temp'; chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', `${g.name} colour temperature`);
        const opts: [string, string][] = [['', 'Designed'], ['warm', '2700K'], ['neutral', '3000K'], ['cool', '4000K']];
        const draw = () => { chips.innerHTML = ''; for (const [v, t] of opts) {
          const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = t;
          btn.setAttribute('aria-pressed', String((a.groups[id]?.temp ?? '') === v));
          btn.onclick = () => { ga().temp = (v || null) as any; ga().color = null; saveAdjust(a, true); draw(); };
          chips.appendChild(btn); } };
        draw(); row.appendChild(chips);
      }
      adjustBox.appendChild(row);
    }
    const foot = document.createElement('div'); foot.className = 'adj-foot';
    foot.innerHTML = '<button type="button" id="adj-reset">Reset to designed</button><button type="button" id="adj-done">Done</button>';
    foot.querySelector('#adj-reset')!.addEventListener('click', () => { const d = designed(); saveAdjust(d, true); renderAdjust(); });
    foot.querySelector('#adj-done')!.addEventListener('click', () => { adjustBox.hidden = true; cardGroups.forEach(r => r()); });
    adjustBox.appendChild(foot);
  };
  // an Adjust button on the selected scheme's card
  for (const w of $('cards-lighting').querySelectorAll<HTMLElement>('.card-wrap')) {
    const card = w.querySelector<HTMLElement>('.card')!;
    let extra = w.querySelector('.card-extra');
    if (!extra) { extra = document.createElement('div'); extra.className = 'card-extra'; w.appendChild(extra); }
    const b = document.createElement('button'); b.type = 'button'; b.className = 'adjust-btn'; b.textContent = 'Adjust';
    b.setAttribute('aria-controls', 'light-adjust');
    b.onclick = () => { const open = adjustBox.hidden || adjustScheme !== model.lighting; adjustBox.hidden = !open; if (open) renderAdjust(); cardGroups.forEach(r => r()); };
    extra.appendChild(b);
    cardGroups.push(() => { const sel = card.getAttribute('aria-pressed') === 'true'; b.hidden = !sel; b.setAttribute('aria-expanded', String(sel && !adjustBox.hidden)); });
  }
  // switching scheme with the panel open shows the new scheme's settings
  cardGroups.push(() => { if (!adjustBox.hidden && adjustScheme !== model.lighting) renderAdjust(); });
  const lightHint = $('light-hint');
  let lightHintT = 0;
  $('light-hint-go').onclick = () => { setTime(LIGHTS_AT, true); lightHint.hidden = true; };
  $('cards-lighting').addEventListener('click', e => {
    if (!(e.target as HTMLElement).closest('.card') || atm.state.night >= 0.2) return;
    lightHint.hidden = false; clearTimeout(lightHintT); lightHintT = window.setTimeout(() => (lightHint.hidden = true), 8000);
  });
  // inline warnings on a card while a clashing option is chosen (Round 17d, 18). The other option isn't changed.
  const warnOn = (box: string, items: Choice[], value: string, text: string, show: () => boolean, cls = 'card-warn') => {
    const t = items.find(c => c.value === value)?.title;
    const card = [...$(box).querySelectorAll<HTMLElement>('.card')].find(c => c.querySelector('b')?.textContent === t);
    const warn = document.createElement('em'); warn.className = cls; warn.textContent = text;
    card?.querySelector('span')?.appendChild(warn);
    const render = () => { warn.hidden = !show(); };
    cardGroups.push(render); render();
  };
  // Round 22: unavailable in Layout B, greyed out with the reason (Layout B's lounge reaches the garden bed)
  if (LAYOUT === 'b') {
    const t = PIER_CHOICES.find(c => c.value === 'pier_inset')!.title;
    const card = [...$('cards-pier').querySelectorAll<HTMLButtonElement>('.card')].find(c => c.querySelector('b')?.textContent === t);
    if (card) {
      card.disabled = true; card.classList.add('unavailable'); card.title = "Not possible in Layout B";
      const why = document.createElement('em'); why.className = 'card-note'; why.textContent = "Not possible in Layout B: it would run through the lounge's new corner.";
      card.querySelector('span')?.appendChild(why);
    }
    // and the lounge kitchen's More: the gap at its east end used to lead onto the east walkway
    const kt = KITCHEN_CHOICES.find(c => c.value === 'kitchen_lounge')!.title;
    const kwrap = [...$('cards-kitchen').querySelectorAll<HTMLElement>('.card-wrap')].find(w => w.querySelector('.card b')?.textContent === kt);
    const more = kwrap?.querySelector('.card-more p');
    if (more) more.insertAdjacentHTML('beforeend', ' <b>In Layout B</b> it starts clear of the north-west steps, so it\'s 1.85 m long, and the 1.05 m gap between its east end and the fence now leads nowhere: the walkway down the lounge\'s east side is gone.');
  }
  warnOn('cards-pier', PIER_CHOICES, 'pier_inset', 'With a kitchen, the benches would sit 45 mm outside the fence (climbable).', () => model.kitchen !== 'kitchen_none');
  // the lounge kitchen and the two-post roof clash (its east post stands in the bench): warn on both while both are chosen
  const loungeClash = () => model.kitchen === 'kitchen_lounge' && model.post === 'post_two';
  warnOn('cards-kitchen', KITCHEN_CHOICES, 'kitchen_lounge', "With two roof posts, one post stands in this bench.", loungeClash);
  warnOn('cards-post', POST_CHOICES, 'post_two', 'With the lounge kitchen, the east post stands in its bench.', loungeClash);
  // Round 19: Layout B moves the lounge's north-west steps into its corner, right under SK02's post and the lounge kitchen
  // (Round 21: the wall moved 0.88 m: the post is in front of the steps' west half; the kitchen starts clear of them, shorter)
  warnOn('cards-post', POST_CHOICES, 'post_as_drawn', 'In Layout B it stands 0.35 m in front of the lounge steps.', () => LAYOUT === 'b');
  warnOn('cards-kitchen', KITCHEN_CHOICES, 'kitchen_lounge', 'In Layout B it starts clear of the lounge steps, so it is 1.85 m long.', () => LAYOUT === 'b', 'card-note');
  // Round 24: the deck under the roof covers the paving every kitchen stands on: warn on both while both are chosen
  const deckClash = () => model.pier === 'pier_straight_deck' && model.kitchen !== 'kitchen_none';
  for (const c of KITCHEN_CHOICES) if (c.value !== 'kitchen_none') warnOn('cards-kitchen', KITCHEN_CHOICES, c.value, 'With the deck under the roof, this kitchen stands where the deck goes.', () => deckClash() && model.kitchen === c.value);
  warnOn('cards-pier', PIER_CHOICES, 'pier_straight_deck', 'With a kitchen: the kitchen stands where the deck goes.', deckClash);
  // Round 21: keeping today's boundary fence wouldn't pass: say so on its card, always
  warnOn('cards-bfence', BFENCE_CHOICES, 'bfence_existing', "Too low for most of the pool: 1.81 m at the north end down to 0.83 m.", () => true);
  warnOn('cards-post', POST_CHOICES, 'post_corner_steps', 'In Layout B the steps are already in the corner.', () => LAYOUT === 'b', 'card-note');
  // Round 15: the choices in categories. A grid of category buttons, each showing its current choice (so the whole
  // design reads at a glance), and only the open category's cards below. The open category is remembered.
  const title = (items: Choice[], v: string) => items.find(c => c.value === v)?.title ?? '';
  const CATS: { id: string; name: string; summary: () => string }[] = [
    { id: 'layout', name: 'Layout', summary: () => title(LAYOUT_CHOICES, LAYOUT) },
    { id: 'pool', name: 'Pool cover', summary: () => title(ROLLER_CHOICES, model.roller) },
    { id: 'spacover', name: 'Hot tub cover', summary: () => title(SPA_COVER_CHOICES, model.spaCover) },
    { id: 'alfresco', name: 'Alfresco', summary: () => `${title(KITCHEN_CHOICES, model.kitchen)} · ${title(POST_CHOICES, model.post).toLowerCase()}` },
    { id: 'fences', name: 'Fences', summary: () => `Pillar: ${title(PIER_CHOICES, model.pier).toLowerCase()} · North: ${title(NFENCE_CHOICES, model.nfence).toLowerCase()}` },
    { id: 'boundary', name: 'Boundary fence', summary: () => title(BFENCE_CHOICES, model.bfence) },
    { id: 'bplant', name: 'Along the boundary wall', summary: () => title(BPLANT_CHOICES, model.bplant) },
    { id: 'lighting', name: 'Lighting', summary: () => title(lightingChoices, model.lighting) },
    { id: 'passage', name: 'Side path', summary: () => `${title(PASSAGE_CHOICES, model.passage)} · play area ${title(PLAY_CHOICES, model.play).toLowerCase()}` },
    { id: 'spa', name: 'Spa deck', summary: () => LAYOUT === 'b' ? `${title(DECK_CHOICES, model.deck)} · ${title(PUMP_CHOICES, model.pump).toLowerCase()}` : `Pump room: ${title(PUMP_CHOICES, model.pump).toLowerCase()}` },
    { id: 'finishes', name: 'Finishes', summary: () => `Wall tops: ${title(WALLCAP_CHOICES, model.wallcap).toLowerCase()}` },
  ];
  const catTabs = $('cat-tabs');
  let openCat = CATS.some(c => c.id === store.get('pool-cat')) ? store.get('pool-cat')! : 'pool';
  const catButtons = CATS.map(c => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cat-tab'; b.id = `tab-${c.id}`;
    b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', `cat-${c.id}`);
    b.innerHTML = `<b>${c.name}</b><span></span>`;
    b.onclick = () => { openCat = c.id; store.set('pool-cat', c.id); renderCats(); };
    catTabs.appendChild(b);
    return b;
  });
  catTabs.addEventListener('keydown', e => {
    const i = CATS.findIndex(c => c.id === openCat), d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault(); catButtons[(i + d + CATS.length) % CATS.length].click(); catButtons[CATS.findIndex(c => c.id === openCat)].focus();
  });
  const renderCats = () => {
    CATS.forEach((c, i) => {
      const on = c.id === openCat, b = catButtons[i];
      b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
      b.querySelector('span')!.textContent = c.summary();
      ($(`cat-${c.id}`) as HTMLElement).hidden = !on;
    });
  };
  cardGroups.push(renderCats);
  renderCats();
  (window as any).__openCategory = (id: string) => { openCat = id; renderCats(); };
  const renderRoller = () => cardGroups.forEach(r => r()), renderKitchen = renderRoller;
  void renderKitchen;

  const peopleBox = $<HTMLInputElement>('opt-people');
  peopleBox.checked = model.people;
  peopleBox.onchange = () => { model.people = peopleBox.checked; optChanged(); remember({ people: model.people }); };
  // the settings dialog's quality chips, and the same in a profile's side panel
  const qualityRows = [$('opt-quality'), $('ps-quality')].map(box => chipRow(box, (['Low', 'Medium', 'High', 'Ultra'] as Quality[]).map(q => [q, q === 'Ultra' ? 'Ultra (slow)' : q] as [string, string]), () => S.quality,
    v => { remember({ quality: v as Quality }); setQuality(v as Quality); }));
  renderQualityChips = () => qualityRows.forEach(r => r());
  const fpsEl = $('fps');
  const fpsBox = $<HTMLInputElement>('opt-fps');
  fpsBox.checked = settings.fps ?? true;   // on by default
  fpsEl.hidden = !fpsBox.checked;
  fpsBox.onchange = () => { fpsEl.hidden = !fpsBox.checked; remember({ fps: fpsBox.checked }); };

  // ---------- camera modes ----------
  const DEFAULT_FOV = camera.fov;
  let targetFov = DEFAULT_FOV;
  // ---------- tape measure (Round 15): M or the button; click/tap two points ----------
  const measureBar = $('measure-bar'), measureBtn = $('measure-btn'), psMeasure = $('ps-measure');
  const tape = new TapeMeasure(model.root, camera, $('measure-labels'), t => { $('measure-text').textContent = t; });
  scene.add(tape.group);
  const measuring = () => tape.active;
  // ---------- dimensions (Round 21): the switch in Settings or L; the chips pick the groups ----------
  // (L, not D: D is a walking key)
  const dims = new Dims(camera, $('dim-labels'), BASE + MODEL_FILES[LAYOUT].dims, d => model.visibleFor(d),
    () => [S.scenario, ...Object.values(currentOptions()), model.poolCover, model.spaCoverMoving].join());
  scene.add(dims.group);
  if (settings.dimGroups) { dims.on.clear(); for (const g of settings.dimGroups) if (DIM_GROUPS.some(d => d.id === g)) dims.on.add(g); }
  // the switch in Settings and, in a profile, Show dimensions in the side panel: both follow L too
  const dimsBox = $<HTMLInputElement>('opt-dims'), psDims = $<HTMLInputElement>('ps-dims');
  const setDims = (on: boolean) => { dimsBox.checked = psDims.checked = on; void dims.setEnabled(on); remember({ dims: on }); };
  dimsBox.onchange = () => setDims(dimsBox.checked);
  psDims.onchange = () => setDims(psDims.checked);
  const dimChips = $('opt-dimgroups');
  const renderDimChips = () => {
    dimChips.innerHTML = '';
    for (const g of DIM_GROUPS) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = g.name;
      b.setAttribute('aria-pressed', String(dims.on.has(g.id)));
      b.onclick = () => { if (dims.on.has(g.id)) dims.on.delete(g.id); else dims.on.add(g.id); remember({ dimGroups: [...dims.on] }); renderDimChips(); };
      dimChips.appendChild(b);
    }
  };
  renderDimChips();
  if (settings.dims) setDims(true);
  addEventListener('keydown', e => {
    if ((e.target as HTMLElement)?.closest?.('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyL') { setDims(!dims.enabled); showHint(dims.enabled ? 'Dimensions on<small>L or Settings to hide them; the chips in Settings pick which</small>' : 'Dimensions off', 2500); }
  });
  const setMeasure = (on: boolean) => {
    tape.active = on;
    measureBtn.setAttribute('aria-pressed', String(on));
    psMeasure.setAttribute('aria-pressed', String(on));
    measureBar.hidden = !on;
    world.classList.toggle('measuring', on);
    if (on && !document.pointerLockElement) showHint?.(isTouch ? 'Tap two points to measure' : 'Click two points to measure<small>M or Done to put the tape away</small>', 3500);
  };
  measureBtn.onclick = () => setMeasure(!tape.active);
  psMeasure.onclick = () => { setMeasure(!tape.active); if (tape.active && mobile.matches) setPanel(false); };
  $('measure-done').onclick = () => setMeasure(false);
  $('measure-clear').onclick = () => tape.clear();
  addEventListener('keydown', e => {
    if ((e.target as HTMLElement)?.closest?.('input, select, textarea')) return;
    if (e.code === 'KeyM') setMeasure(!tape.active);
    if (e.code === 'Escape' && (tape.count || tape.hasPending)) tape.clear();
  });
  /** Measure at a screen point (client coordinates), or at the screen centre while the mouse is locked. */
  const measureAt = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    const ndc = document.pointerLockElement === canvas ? new Vector2(0, 0) : new Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const p = tape.pick(ndc);
    return p ? tape.add(p) : null;
  };

  /**
   * Round 14: where Fly -> Walk may land you: inside our lot (not the canal path or the neighbours), on a real floor
   * (paving, deck, lawn, steps, bark...: the top of the climbing frame, a table or a roof doesn't count), and walkable
   * (not water). Returns the floor height, or null to fall back to where you last stood.
   */
  const FLOORS = /^(aggregate|bark_chips|composite_deck|concrete_drive|coping|crushed_limestone|deck_hardwood|interior_floor|lawn|limestone_steps|pavers_existing|pit_lid|sandpit_sand)$/;
  const landRay = new Raycaster(), down = new Vector3(0, -1, 0);
  const landingAt = (x: number, z: number) => {
    if (x < -9.2 || x > 16.8 || z < -33.2 || z > 10.9) return null;
    landRay.set(new Vector3(x, 12, z), down);
    const hit = landRay.intersectObject(model.root, true).find(h => {
      let o: any = h.object; while (o) { if (!o.visible) return false; o = o.parent; }
      const m = h.object as any;
      return m.isMesh && !m.userData.water && !m.userData.people && m.userData.lod !== 'far' && m.userData.collide !== false;
    });
    if (!hit || !FLOORS.test((hit.object as any).material?.name ?? '') || hit.point.y < 1.5) return null;
    return walker.walkableAt(x, z, hit.point.y + 0.3) !== null ? hit.point.y : null;
  };
  /** The first solid, visible surface straight down from p, and whether it's a floor (FLOORS) or something on one. */
  const surfaceBelow = (p: Vector3) => {
    landRay.set(p, down);
    const hit = landRay.intersectObject(model.root, true).find(h => {
      let o: any = h.object; while (o) { if (!o.visible) return false; o = o.parent; }
      const m = h.object as any;
      return m.isMesh && !m.userData.water && !m.userData.people && m.userData.lod !== 'far' && m.userData.collide !== false;
    });
    return hit ? { y: hit.point.y, floor: FLOORS.test((hit.object as any).material?.name ?? '') } : null;
  };
  let restoringMode = false;
  /** Walk or fly ('drone', from old scripts and saved settings, flies). */
  const setMode = (to: Mode | 'drone') => {
    const m = toMode(to) ?? 'walk', from = walker.mode;
    if (m === 'fly' && from === 'fly') return;
    const fwd = new Vector3(); camera.getWorldDirection(fwd);
    const yaw = Math.atan2(-fwd.x, -fwd.z), pitch = Math.asin(Math.max(-1, Math.min(1, fwd.y)));
    walker.mode = m;
    world.classList.toggle('flying', m === 'fly');
    for (const k of ['walk', 'fly']) for (const id of [`mode-${k}`, `ps-${k}`]) $(id).setAttribute('aria-pressed', String(m === k));
    if (m === 'fly') {
      // Round 15: fly from exactly where you are and where you're looking
      walker.startFly(camera.position, yaw, Math.max(-1.4, Math.min(1.4, pitch)));
      if (restoringMode) { /* back in fly from last time: no hint over the loading cover */ }
      else if (!isTouch) showHint('Flying<small>Left mouse: forward · Right mouse or Space: up · C: down · E: open gates, lids and doors</small>', 4000);
      else showHint('Flying<small>The arrows on the right go up and down; the button that appears opens things</small>', 4000);
    } else if (from === 'fly') {
      // land straight below you, if you could stand there; otherwise back where you last stood, or the start spot
      // (Round 13: over the canal there's nothing to stand on, and you fell into the void)
      const t = camera.position, g = landingAt(t.x, t.z);
      const spot = g !== null ? new Vector3(t.x, g, t.z)
        : walker.walkableAt(walker.lastStood.x, walker.lastStood.z, walker.lastStood.y + 1.5) !== null ? walker.lastStood.clone() : new Vector3(1.3, 2.37, 2.6);
      walker.place(spot.x, spot.y + 0.4, spot.z, yaw, 0);
    }
    flyPad.hidden = !(isTouch && m === 'fly');
    if (!restoringMode) remember({ mode: m });
    walker.mouseFwd = 0; walker.mouseUp = 0;
    shadowDirty = true;
  };
  const flyPad = $('fly-pad');
  for (const [id, v] of [['fly-up', 1], ['fly-down', -1]] as const) {
    const b = $(id);
    b.addEventListener('pointerdown', e => { e.preventDefault(); walker.flyUp = v; });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, () => { walker.flyUp = 0; });
  }
  // Round 15c: in fly mode, hold the left mouse button to fly forward and the right one to fly straight up (both
  // together do both). The tape measure keeps its clicks; the context menu is suppressed on the view while flying.
  // (read from the buttons bitmask: pressing a second button while one is held only fires pointermove, not pointerdown)
  let flyButtons = false;
  const flyMouse = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    if (e.type === 'pointerdown') flyButtons = e.target === canvas && walker.mode === 'fly' && !measuring();
    const on = flyButtons && walker.mode === 'fly' && !measuring();
    walker.mouseFwd = on && e.buttons & 1 ? 1 : 0;
    walker.mouseUp = on && e.buttons & 2 ? 1 : 0;
    if (!e.buttons) flyButtons = false;
  };
  for (const ev of ['pointerdown', 'pointermove', 'pointerup'] as const) addEventListener(ev, flyMouse);
  canvas.addEventListener('contextmenu', e => { if (walker.mode === 'fly') e.preventDefault(); });
  $('mode-walk').onclick = $('ps-walk').onclick = () => setMode('walk');
  $('mode-fly').onclick = $('ps-fly').onclick = () => setMode('fly');

  const fovFor = (lens: number) => {
    const hfov = 2 * Math.atan(18 / lens);
    const v = 2 * Math.atan(Math.tan(hfov / 2) / Math.max(camera.aspect, 1)) * 180 / Math.PI;
    return Math.min(80, Math.max(35, v));
  };
  const goToCam = (name: string, matchLens = true, instant = false) => {
    const c = cams.find(x => x.name === name);
    if (!c) return;
    const p = new Vector3(...(c.pos as [number, number, number])), t = new Vector3(...(c.target as [number, number, number]));
    const d = t.clone().sub(p);
    const ground = model.bounds.min.y;
    // aerial views, and the one taken from a boat on the canal (there's no ground to stand on out there)
    const aerial = p.y > 8 || /aerial|overview|canal_view/.test(name);
    if (matchLens) targetFov = fovFor(c.lens);
    const yaw = Math.atan2(-d.x, -d.z), pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
    // Round 17b: 'go to' never changes the mode. Fly goes anywhere, to the render camera's own place and direction.
    // Walking can't stand at an aerial or out-on-the-canal view: stand at the nearest safe spot towards it instead,
    // and say that fly gets the full view.
    if (walker.mode === 'fly') {
      if (instant) walker.startFly(p, yaw, pitch); else walker.flyTo(p, yaw, pitch, 1.4);
    } else if (aerial) {
      // the first floor you could stand on along the line from where the camera looks back towards the camera
      let spot: Vector3 | null = null;
      for (let k = 0; k <= 1.0001 && !spot; k += 0.05) {
        const q = t.clone().lerp(p, k), g = landingAt(q.x, q.z);
        if (g !== null) spot = new Vector3(q.x, g, q.z);
      }
      spot ??= walker.lastStood.clone();
      const look = t.clone().sub(spot), lookYaw = Math.hypot(look.x, look.z) > 1 ? Math.atan2(-look.x, -look.z) : yaw;
      if (instant) walker.place(spot.x, spot.y + 0.4, spot.z, lookYaw, 0); else walker.glideTo(spot, lookYaw, 0, 1.4);
      showHint(`${VIEW_NAMES[name] ?? 'That view'} is from the air<small>Switch to Fly for the full view</small>`, 3500);
    } else {
      // stand where the render camera is (its height says if it's seated or standing)
      // Round 20: unless a standing camera is over something that isn't a floor (view 10 is above the boundary wall and
      // its rail), then stand on the nearest real floor in the yard, looking at the same thing
      const under = surfaceBelow(p);
      const beside = under && !under.floor ? walker.nearestStand(p.x, p.z, p.y - 1.65, 3, 1.85, (x, z, y) => surfaceBelow(new Vector3(x, y + 0.3, z))?.floor === true) : null;
      if (beside && p.y - beside.y > 1.4) {
        const look = t.clone().sub(beside), by = Math.atan2(-look.x, -look.z), bp = Math.atan2(look.y - 1.65, Math.hypot(look.x, look.z));
        if (instant) walker.place(beside.x, beside.y, beside.z, by, bp); else walker.glideTo(beside, by, bp, 1.4);
      } else if (instant) walker.place(p.x, p.y - 1.2, p.z, yaw, pitch, p.y); else walker.glideTo(new Vector3(p.x, p.y - 1.2, p.z), yaw, pitch, 1.4, p.y);
    }
    void ground;
    shadowDirty = true;
  };
  // Round 17c: no 'go to' list any more; the cards' View buttons and the renders page's links use goToCam

  /**
   * Round 19: switch to the other layout. Hands over where you are and where you're looking, the mode, the time and
   * every option, then loads the page with that layout's model behind the loading cover (only that model downloads).
   */
  function swapLayout(to: Layout, over: Partial<Pick<Handoff, 'options' | 'scenario' | 'final'>> = {}) {
    if (to === layoutPick || profile) return;
    layoutPick = to;
    remember({ layout: to });
    // (over: "Use the final design" hands over its own options instead of the ones on screen)
    const h: Handoff = { layout: to, at: Date.now(), mode: walker.mode, feet: walker.feet.toArray(), cam: camera.position.toArray(),
      yaw: walker.yaw, pitch: walker.pitch, minutes: S.minutes, date: S.date, scenario: S.scenario, people: model.people, options: currentOptions(), ...over };
    try { sessionStorage.setItem(HANDOFF_KEY, JSON.stringify(h)); } catch { /* private mode: the layout and options are still remembered */ }
    // a renders-page link's camera, time and options are now in the handoff: drop them, or they'd win again
    const u = new URL(location.href);
    for (const k of ['cam', 't', 'date', 'scenario', 'roller', 'kitchen', 'post', 'pump', 'play', 'spacover', 'pier', 'pillar', 'nfence', 'passage', 'bfence', 'bplant', 'lighting', 'wallcap', 'deck', 'corner']) u.searchParams.delete(k);
    u.searchParams.set('layout', to);
    const cover = $('loading'); cover.style.transition = 'none'; cover.classList.remove('done');
    progress(0.02, `Loading ${title(LAYOUT_CHOICES, to)}…`);
    if (document.pointerLockElement) document.exitPointerLock();
    requestAnimationFrame(() => requestAnimationFrame(() => location.replace(u.href)));
  }



  // ---------- panel / drawer ----------
  const mobile = matchMedia('(max-width: 820px), (max-height: 500px)');   // phones in landscape too (Round 11)
  const panelToggle = $('panel-toggle');
  const setPanel = (open: boolean) => {
    if (mobile.matches) app.classList.toggle('drawer-open', open);
    else app.classList.toggle('panel-closed', !open);
    panelToggle.setAttribute('aria-expanded', String(open));
    store.set('pool-panel', open ? '1' : '0');
  };
  panelToggle.onclick = () => setPanel(mobile.matches ? !app.classList.contains('drawer-open') : app.classList.contains('panel-closed'));
  setPanel(!mobile.matches && store.get('pool-panel') !== '0' && params.get('panel') !== '0');
  if (mobile.matches) app.classList.remove('panel-closed');
  // a profile (one fixed design): no choices in the panel (style.css hides them), the settings right there instead
  if (profile) {
    $('panel-title').textContent = 'Design for construction';
    $('panel').setAttribute('aria-label', 'Walkthrough settings');
    $('panel-toggle').querySelector('.open-label')!.textContent = 'Settings';
    const back = $<HTMLAnchorElement>('back-btn');
    back.href = `/${profile.name}/`; back.title = 'Back to the design page'; back.setAttribute('aria-label', 'Back to the design page');
    $('profile-settings').hidden = false;
  }
  // drag the drawer's grab bar
  let dragY: number | null = null;
  $('grab').addEventListener('pointerdown', e => { dragY = e.clientY; (e.target as HTMLElement).setPointerCapture(e.pointerId); });
  $('grab').addEventListener('pointerup', e => { if (dragY !== null) { setPanel(e.clientY - dragY < 0 || Math.abs(e.clientY - dragY) < 6 ? !app.classList.contains('drawer-open') || e.clientY - dragY < 0 : false); } dragY = null; });


  // ---------- pointer lock, touch look, joystick ----------
  const hint = $('hint');
  const showHint = (html: string, ms = 3500) => { hint.innerHTML = html; hint.hidden = false; clearTimeout((showHint as any).t); (showHint as any).t = setTimeout(() => (hint.hidden = true), ms); };
  let downAt = { x: 0, y: 0 };
  canvas.addEventListener('pointerdown', e => { downAt = { x: e.clientX, y: e.clientY }; });
  canvas.addEventListener('click', e => {
    // a click that wasn't a drag measures while the tape is out (a drag looks around)
    if (measuring() && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 6) { measureAt(e.clientX, e.clientY); return; }
    if (!measuring() && !isTouch && document.pointerLockElement !== canvas) canvas.requestPointerLock?.();
  });
  document.addEventListener('pointerlockchange', () => world.classList.toggle('locked', document.pointerLockElement === canvas));
  // drag to look (touch, or mouse without pointer lock)
  let look: { id: number; x: number; y: number } | null = null;
  canvas.addEventListener('pointerdown', e => {
    if (document.pointerLockElement === canvas) return;
    if (e.pointerType === 'mouse' && !isTouch) return;
    look = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  canvas.addEventListener('pointermove', e => {
    if (!look || e.pointerId !== look.id) return;
    walker.look((e.clientX - look.x) * 0.0045, (e.clientY - look.y) * 0.0045);
    look.x = e.clientX; look.y = e.clientY;
  });
  const endLook = (e: PointerEvent) => { if (look && e.pointerId === look.id) look = null; };
  canvas.addEventListener('pointerup', endLook); canvas.addEventListener('pointercancel', endLook);
  const joy = $('joystick'), knob = $('knob');
  let joyId: number | null = null;
  const joyMove = (e: PointerEvent) => {
    const r = joy.getBoundingClientRect();
    let x = (e.clientX - (r.left + r.width / 2)) / (r.width / 2), y = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
    const l = Math.hypot(x, y); if (l > 1) { x /= l; y /= l; }
    knob.style.transform = `translate(${x * 34}px, ${y * 34}px)`;
    walker.setStick(x, -y);
  };
  joy.addEventListener('pointerdown', e => { joyId = e.pointerId; joy.setPointerCapture(e.pointerId); joyMove(e); });
  joy.addEventListener('pointermove', e => { if (e.pointerId === joyId) joyMove(e); });
  const joyEnd = () => { joyId = null; knob.style.transform = ''; walker.setStick(0, 0); };
  joy.addEventListener('pointerup', joyEnd); joy.addEventListener('pointercancel', joyEnd);
  walker.onMove = () => { targetFov = DEFAULT_FOV; };

  // ---------- start ----------
  mark('ui');
  setQuality(S.quality);
  mark('post+grass');
  atm.placeShadow(new Vector3(1.3, 3, 2.6), QUALITY[S.quality].shadowHalf, QUALITY[S.quality].shadowMap);
  fromUrl = urlDate !== null; setDate(S.date); fromUrl = false;   // a ?date= link isn't remembered
  setTime(S.minutes, true);
  mark('sun+env');
  // Round 11: the water's own envMap, so its per-frame envMapIntensity (faded to 0 once the planar mirror is on)
  // actually applies. Without one, three uses the scene's environmentIntensity instead, and the water reflected
  // the sky twice, env and mirror: at grazing angles that turned the canal milky white. ?doubleenv=1 for before.
  if (!params.has('doubleenv')) for (const w of model.waters) (w.material as any).envMap = scene.environment;
  const skyVis = new SkyVis();
  /** Bake sky visibility for what's in the scene now; a request made while one runs is coalesced into one more. */
  let skyBaking: Promise<void> | null = null, skyAgain = false, skyBaked = false;
  const rebakeSky = async (): Promise<void> => {
    if (SKYVIS_OFF || !walker.wallsBVH) return;
    if (skyBaking) { skyAgain = true; return skyBaking; }
    skyBaking = (async () => {
      do { skyAgain = false; await skyVis.bake(walker.wallsBVH!, () => new Promise(r => setTimeout(r, 0))); } while (skyAgain);
      skyBaked = true; skyBaking = null;
    })();
    return skyBaking;
  };
  skyVis.apply(model.root, scene.environment!, (m: any) => renderer.library.fromMaterial(m));
  walker.rebuild(model.root);
  mark('collider');
  // on the alfresco, looking past the lounge to the pool and the canal
  walker.place(1.3, 3.0, 2.6, (156 * Math.PI) / 180, -0.08);
  // last visit's choices first; deep links from the renders page then override them. A profile's design instead.
  const o: NonNullable<Settings['options']> = profile ? { ...profile.options, lighting: profile.lights.scheme } : settings.options ?? {};
  // this layout's own defaults first (Layout B's pillar fence and wall tops), for whatever isn't saved or linked
  for (const k of Object.keys(LAYOUT_DEFAULTS) as (keyof typeof OPTION_DEFAULTS)[]) (model as any)[k] = layoutDefault(k, LAYOUT);
  const valid = (v: string | undefined, list: Choice[]) => (v && list.some(c => c.value === v) ? v : undefined);
  model.roller = valid(o.roller, ROLLER_CHOICES) ?? model.roller;
  model.kitchen = valid(o.kitchen, KITCHEN_CHOICES) ?? model.kitchen;
  model.post = valid(o.post, POST_CHOICES) ?? model.post;
  model.play = valid(o.play, PLAY_CHOICES) ?? model.play;
  model.spaCover = valid(o.spaCover, SPA_COVER_CHOICES) ?? model.spaCover;
  model.pump = valid(o.pump, PUMP_CHOICES) ?? model.pump;
  // Round 15b: the pool fence is decided (perforated); an old saved or linked fence value is ignored
  model.pier = valid(o.pier, PIER_CHOICES) ?? model.pier;
  model.nfence = valid(o.nfence, NFENCE_CHOICES) ?? model.nfence;
  model.passage = valid(o.passage, PASSAGE_CHOICES) ?? model.passage;
  model.bfence = valid(o.bfence, BFENCE_CHOICES) ?? model.bfence;
  model.bplant = valid(o.bplant, BPLANT_CHOICES) ?? model.bplant;
  model.wallcap = valid(o.wallcap, WALLCAP_CHOICES) ?? model.wallcap;
  model.deck = valid(o.deck, DECK_CHOICES) ?? model.deck;
  model.lighting = valid(o.lighting, lightingChoices) ?? model.lighting;
  if (profile && model.lighting !== profile.lights.scheme) console.warn(`profile ${profile.name}: lights.scheme ${JSON.stringify(profile.lights.scheme)} isn't a scheme in this model, using ${model.lighting}`);
  if (settings.scenario === 'existing' && !params.has('scenario') && !profile) setScenario('existing');
  model.apply(); renderRoller();
  // deep links from the renders page: ?cam=05_pool_north_end&roller=roller_pit&kitchen=…&scenario=existing
  // (unknown values are ignored; the nfence_/passage_ prefixes are optional). Never in a profile: its design is fixed.
  if (!profile) {
    fromUrl = true;
    const fromParam = (k: string, list: Choice[], prefix = '') => { const v = params.get(k); if (!v) return undefined; return valid(v.startsWith(prefix) ? v : prefix + v, list); };
    if (params.get('scenario') === 'existing' || params.get('scenario') === 'proposed') setScenario(params.get('scenario') as Scenario);
    model.roller = fromParam('roller', ROLLER_CHOICES) ?? model.roller;
    model.kitchen = fromParam('kitchen', KITCHEN_CHOICES) ?? model.kitchen;
    model.post = fromParam('post', POST_CHOICES, 'post_') ?? model.post;
    model.play = fromParam('play', PLAY_CHOICES, 'play_') ?? model.play;
    model.spaCover = fromParam('spacover', SPA_COVER_CHOICES, 'spa_cover_') ?? model.spaCover;
    model.pump = fromParam('pump', PUMP_CHOICES, 'pump_') ?? model.pump;
    // Round 23: the pier is called the pillar now; ?pillar= (e.g. ?pillar=straight) works as well as ?pier=
    const pillarParam = params.get('pillar')?.replace(/^pillar_/, 'pier_');
    model.pier = fromParam('pier', PIER_CHOICES) ?? (pillarParam ? valid(pillarParam.startsWith('pier_') ? pillarParam : 'pier_' + pillarParam, PIER_CHOICES) : undefined) ?? model.pier;
    model.nfence = fromParam('nfence', NFENCE_CHOICES, 'nfence_') ?? model.nfence;
    model.passage = fromParam('passage', PASSAGE_CHOICES, 'passage_') ?? model.passage;
    model.bfence = fromParam('bfence', BFENCE_CHOICES, 'bfence_') ?? model.bfence;
    model.bplant = fromParam('bplant', BPLANT_CHOICES, 'bplant_') ?? model.bplant;
    model.wallcap = fromParam('wallcap', WALLCAP_CHOICES, 'wallcap_') ?? model.wallcap;
    model.deck = fromParam('deck', DECK_CHOICES, 'deck_') ?? model.deck;
    model.lighting = fromParam('lighting', lightingChoices, 'lights_') ?? model.lighting;
    if (['roller', 'kitchen', 'post', 'pump', 'play', 'spacover', 'pier', 'pillar', 'nfence', 'passage', 'bfence', 'bplant', 'lighting', 'wallcap', 'deck'].some(k => params.has(k))) { optChanged(); renderRoller(); }
    fromUrl = false;
  }
  /**
   * Round 19: an option carried over from the other layout is kept if this model builds it (it has parts tagged with
   * it, or parts hidden by it); options that are just the absence of something (no cover, no kitchen) always are.
   * Anything else goes back to its default, and the swap hint says so.
   */
  const dropped: string[] = [];
  const keepIfBuilt = () => {
    const built = new Set<string>();
    model.root.traverse(o => { for (const k of [o.userData.option, o.userData.hide_option]) if (typeof k === 'string') k.split(/[+|]/).forEach(p => built.add(p)); });
    return (key: keyof typeof OPTION_DEFAULTS, v: string | undefined) => {
      const def = layoutDefault(key, LAYOUT);
      if (!v) return def;
      // (the final design is for this layout: every option of it is kept)
      if (handoff?.final || v === def || v === OPTION_DEFAULTS[key] || /(^|_)none$/.test(v) || built.has(v)) return v;
      dropped.push(v); return def;
    };
  };
  let swapHint: string | null = null;
  if (handoff) {
    // Round 19: just switched layout: the same options and Today/Proposed (the time was set above)...
    fromUrl = true;   // already remembered, or a link's one-off: either way, don't write them again
    const ho = handoff.options, keep = keepIfBuilt();
    model.roller = keep('roller', valid(ho.roller, ROLLER_CHOICES)); model.kitchen = keep('kitchen', valid(ho.kitchen, KITCHEN_CHOICES));
    model.post = keep('post', valid(ho.post, POST_CHOICES)); model.play = keep('play', valid(ho.play, PLAY_CHOICES));
    model.spaCover = keep('spaCover', valid(ho.spaCover, SPA_COVER_CHOICES)); model.pump = keep('pump', valid(ho.pump, PUMP_CHOICES));
    model.pier = keep('pier', valid(ho.pier, PIER_CHOICES)); model.nfence = keep('nfence', valid(ho.nfence, NFENCE_CHOICES));
    model.passage = keep('passage', valid(ho.passage, PASSAGE_CHOICES)); model.bfence = keep('bfence', valid(ho.bfence, BFENCE_CHOICES));
    model.bplant = keep('bplant', valid(ho.bplant, BPLANT_CHOICES)); model.lighting = valid(ho.lighting, lightingChoices) ?? model.lighting;
    // (the deck outline only exists in Layout B: carried over as it is, never "not built here")
    model.wallcap = keep('wallcap', valid(ho.wallcap, WALLCAP_CHOICES)); model.deck = valid(ho.deck, DECK_CHOICES) ?? model.deck;
    model.people = handoff.people; peopleBox.checked = model.people;
    if (handoff.scenario !== S.scenario) setScenario(handoff.scenario);
    optChanged(); renderRoller();
    fromUrl = false;
    // ...and the same view, in the same mode. Walking, the spot may now be inside the moved wall or over the moved
    // pool: then you stand at the nearest place you can
    const name = handoff.final ? `Showing the final design<small>${title(LAYOUT_CHOICES, LAYOUT)}</small>` : title(LAYOUT_CHOICES, LAYOUT);
    swapHint = name;
    if (toMode(handoff.mode) === 'walk') {
      const [x, y, z] = handoff.feet, spot = walker.nearestStand(x, z, y);
      if (spot) {
        walker.place(spot.x, spot.y, spot.z, handoff.yaw, handoff.pitch);
        const d = Math.hypot(spot.x - x, spot.z - z);
        if (d > 0.05) swapHint = `${name}<small>Moved you ${d < 1 ? `${Math.round(d * 100)} cm` : `${d.toFixed(1)} m`}: where you stood isn't a floor in this layout</small>`;
      } else swapHint = `${name}<small>Back at the start: there's nowhere to stand near where you were</small>`;
    } else {
      // flying (or an older page's drone): fly on from the same place, pushed out of anything it's now inside
      restoringMode = true; setMode('fly'); restoringMode = false;
      walker.startFly(new Vector3().fromArray(handoff.cam), handoff.yaw, handoff.pitch);
    }
    if (dropped.length) swapHint += `<small>Not built in this layout yet: ${dropped.join(', ')}</small>`;
  } else {
    // Round 17: back in the mode you were in last time (walk or fly; an old saved drone flies), before any deep-linked
    // view. A profile (Bob's view) starts flying from the walk's start spot, unless its viewer chose to walk.
    const startMode = toMode(settings.mode) ?? (profile ? 'fly' : 'walk');
    if (startMode === 'fly') { restoringMode = true; setMode('fly'); restoringMode = false; }
    if (params.get('cam')) goToCam(params.get('cam')!, true, true);
  }
  // Round 26: Layout B's own default pillar fence is "Deck edge, then past the pillar" (Mike, 18 Oct); SK02's stays as
  // drawn. Round 30: the same for the wall tops (no cap in B, the aggregate cap in SK02's). An option picked on purpose
  // (its card, or "Use the final design") or linked wins; one that's only the other layout's default (saved along with
  // everything else, or handed over by a swap) becomes this layout's. A saved wall top from before the flag existed
  // counts as not picked on purpose.
  if (!profile) {
    let changed = false;
    for (const k of Object.keys(LAYOUT_DEFAULTS) as (keyof typeof OPTION_DEFAULTS)[]) {
      const linked = params.has(k) || (k === 'pier' && params.has('pillar'));
      if (settings[CHOSEN_FLAGS[k]!] === true || linked) continue;
      const def = layoutDefault(k, LAYOUT), others = (['a', 'b'] as Layout[]).filter(l => l !== LAYOUT).map(l => layoutDefault(k, l));
      if ((model as any)[k] !== def && others.includes((model as any)[k])) { (model as any)[k] = def; changed = true; }
    }
    if (changed) { model.apply(); renderRoller(); }
  }
  model.setAdjust(adjustFor(model.lighting));
  // Round 22: pier_inset in Layout B (remembered, linked or handed over): the drawn fence instead, and say so
  if (LAYOUT === 'b' && model.pier === 'pier_inset') {
    heldPier = 'pier_inset'; model.pier = 'pier_as_drawn'; model.apply(); syncCovers(); walker.rebuild(model.root); renderRoller();
    const note = `<small>The fence pulled into the alfresco isn't possible in Layout B, so it's as drawn here. It comes back in SK02's layout.</small>`;
    swapHint = swapHint ? swapHint + note : `Fence by the pillar: as drawn${note}`;
  }
  // compile the pipelines the first view needs, all at once, for the targets the frames really render into
  // (the post pass's MRT target), while the textures upload alongside. The water mirrors come afterwards.
  // the night lights' visibility is part of every shader's key: set it for this time of day before compiling
  model.update(atm.state.night, 0, 0);
  progress(0.7, 'Compiling shaders…');
  await yieldForPaint();
  if (params.get('compile') !== '0') {
    try {
      const { target, mrt } = post.target;
      const jobs: Promise<unknown>[] = [compileFor(renderer, scene, camera, target, mrt, (d, n) => progress(0.7 + 0.25 * (d / n), `Compiling shaders… ${d} of ${n}`)).then(() => mark('compile-main'))];
      jobs.push(uploadTextures(renderer, model.root).then(() => mark('textures')));
      await Promise.all(jobs);
    } catch (e) { console.warn('precompile failed, compiling lazily', e); }
  }
  // anything still missing (the sun's shadow casters, odd variants) compiles in the background, not mid-frame
  mark('compiled');
  asyncPipes.active = !params.has('noasync');
  progress(0.97, 'Drawing the first frame…');

  // ---------- first visit: how to walk (shown once, after the first frame, remembered) ----------
  const welcome = $('welcome');
  const closeWelcome = () => { if (welcome.hidden) return; welcome.hidden = true; store.set('pool-walk-help', '1'); };
  $('welcome-ok').onclick = () => { closeWelcome(); canvas.focus(); };
  addEventListener('keydown', e => { if (!welcome.hidden && (e.key === 'Escape' || e.key === 'Enter')) closeWelcome(); });
  canvas.addEventListener('pointerdown', closeWelcome);
  $('joystick').addEventListener('pointerdown', closeWelcome);
  function firstVisitHelp() {
    if (store.get('pool-walk-help') === '1' || params.has('nohelp')) {
      if (!isTouch) showHint('Click to look around<small>W A S D or arrows to walk · Shift to run · Esc to stop</small>', 3500);
      return;
    }
    welcome.hidden = false;
  }

  // Round 17e: the settings live behind the gear at the top of the panel, in a modal dialog (Esc, the x or a click
  // outside closes it; the browser keeps keyboard focus inside while it's open)
  const settingsDlg = $<HTMLDialogElement>('settings');
  // "Copy design for Bob": the design on screen as /bob/profile.json (see the profile contract at the top). Read-only:
  // it only reads the model and settings. The clipboard write is inside the click; if it's refused, the JSON shows in a
  // selected read-only box to copy by hand. (In a profile it's the profile's own design, so there's nothing to hand over.)
  const copyField = $('copy-design-field'), copyNote = $('copy-design-note'), copyText = $<HTMLTextAreaElement>('copy-design-text');
  copyField.hidden = !!profile;
  /** The design on screen in the /bob/profile.json format. */
  const designProfile = () => {
    const d = new Date(), revised = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const { lighting, pier: _held, ...rest } = currentOptions();
    return {
      layout: LAYOUT, scenario: 'proposed' as const, revised,
      // the pillar fence as shown (in Layout B a held pier_inset shows as drawn)
      options: { ...rest, pier: model.pier },
      lights: { scheme: lighting, adjust: adjustFor(lighting) },
    };
  };
  $('copy-design').onclick = () => {
    const json = JSON.stringify(designProfile(), null, 2);
    const fallback = () => {
      copyText.value = json; copyText.hidden = false; copyText.focus(); copyText.select();
      copyNote.textContent = "Couldn't reach the clipboard: copy the text below.";
    };
    copyText.hidden = true; copyNote.textContent = '';
    try {
      if (!navigator.clipboard?.writeText) { fallback(); return; }
      navigator.clipboard.writeText(json).then(() => { copyNote.textContent = 'Copied. Paste it to whoever is updating the page for Bob.'; }, fallback);
    } catch { fallback(); }
  };
  // Round 30: "Use the final design": every option, and the lighting with its adjustments, as /bob/profile.json has them
  // (the design we're having built, which Bob's view shows). Saved as your own choices, as if each was picked on
  // purpose; you can still change any of them. A different layout loads that layout's model, keeping your view and
  // mode, as the layout cards do; the same layout changes in place. If the profile can't be read, nothing changes.
  const finalField = $('final-design-field'), finalNote = $('final-design-note');
  finalField.hidden = !!profile;
  let finalLoading = false;
  const useFinalDesign = async () => {
    if (profile || finalLoading) return;   // a second click while it loads does nothing
    finalNote.textContent = 'Loading the final design…';
    let fin: Profile;
    finalLoading = true;
    try { fin = parseProfile('bob', await fetchProfileJson('bob')); }
    catch (e) { finalNote.textContent = `Couldn't load the final design (${String((e as Error)?.message ?? e)}). Nothing has changed.`; return; }
    finally { finalLoading = false; }
    finalNote.textContent = '';
    const { layout, lights } = fin, options = { ...fin.options, lighting: lights.scheme };
    const adjust = { ...(settings.lightAdjust ?? {}) };
    if (lights.adjust) adjust[lights.scheme] = lights.adjust; else delete adjust[lights.scheme];
    remember({ options, layout, scenario: 'proposed', lightAdjust: adjust, pierChosen: true, wallcapChosen: true, deckPicked: true });
    settingsDlg.close();
    if (layout !== LAYOUT) { swapLayout(layout, { options, scenario: 'proposed', final: true }); return; }
    // the same layout: in place, as picking each card would (you stay where you are, in your mode)
    ensureProposed();
    heldPier = null;
    for (const k of Object.keys(OPTION_LISTS) as OptionField[]) (model as any)[k] = options[k];
    model.lighting = valid(lights.scheme, lightingChoices) ?? model.lighting;
    if (LAYOUT === 'b' && model.pier === 'pier_inset') { heldPier = 'pier_inset'; model.pier = 'pier_as_drawn'; }   // (Round 22)
    optChanged();
    if (!adjustBox.hidden) renderAdjust();
    renderRoller();
    showHint('Showing the final design<small>You can still change any of the options</small>', 3500);
  };
  $('final-design').onclick = () => { void useFinalDesign(); };
  $('settings-btn').onclick = () => settingsDlg.showModal();
  settingsDlg.addEventListener('click', e => { if (e.target === settingsDlg) settingsDlg.close(); });   // the backdrop
  settingsDlg.addEventListener('close', () => $('settings-btn').focus());
  $('show-help').onclick = () => { settingsDlg.close(); welcome.hidden = false; if (mobile.matches) setPanel(false); };

  // ---------- gates: E (or the button on phones) opens the one you're facing; pool gates close themselves ----------
  const gateTip = $('gate-tip'), gateBtn = $('gate-btn');
  let nearGate: Gate | null = null;
  // Round 15: lids and doors (interact extras), on the same E key and button as the gates
  const hinges = new Hinges();
  hinges.collect(model.root);
  // Round 16: the blanket boxes' lids unroll and roll up their blankets
  const blankets = new Blankets(); blanketsRef = blankets; hingesRef = hinges;
  blankets.setup(model.root, hinges, model.waters.filter(w => w.userData.water === 'pool'));
  // Round 17: the roll-on covers (pool and hot tub): E near them rolls them on or off, piece by piece
  const covers = new Covers();
  covers.setup(model.root, (m: any) => renderer.library.fromMaterial(m));
  const poolCover = covers.list.find(c => c.kind === 'pool') ?? null, spaCover = covers.list.find(c => c.kind === 'spa') ?? null;
  const poolRoll = () => poolCover?.rolls.find(r => `roller_rollon_${r.end}` === model.roller) ?? null;
  /** Put the covers where the options say (a card, a reload): the pool's rolled up, the spa's as chosen. */
  syncCovers = () => {
    if (poolCover && (model.poolCover !== 'off' && !model.roller.startsWith('roller_rollon'))) model.poolCover = 'off';
    if (poolCover && !poolCover.moving) covers.set(poolCover, model.poolCover === 'on', poolRoll());
    if (spaCover && !spaCover.moving) covers.set(spaCover, model.spaCover === 'spa_cover_on', spaCover.rolls[0]);
  };
  syncCovers();
  let spaRollFrom = model.spaCover;   // the spa cover option when its roll started: a different one now was picked mid-roll
  const toggleCover = (c: NonNullable<typeof poolCover>) => {
    if (c.moving) return;
    if (c.kind === 'pool') {
      const roll = poolRoll(); if (!roll) return;
      const on = model.poolCover === 'off';
      model.poolCover = 'moving'; model.apply();
      covers.start(c, on, roll);
    } else {
      if (model.spaCover === 'spa_cover_none') return;
      const on = model.spaCover === 'spa_cover_rolled';
      spaRollFrom = model.spaCover; model.spaCoverMoving = true; model.apply();
      covers.start(c, on, c.rolls[0]);
    }
  };
  coverFinished = (c: NonNullable<typeof poolCover>) => {
    if (c.kind === 'pool') model.poolCover = c.progress >= 1 ? 'on' : 'off';
    else if (model.spaCover !== spaRollFrom) { model.spaCoverMoving = false; syncCovers(); }   // keep the card picked during the roll
    else { model.spaCover = c.progress >= 1 ? 'spa_cover_on' : 'spa_cover_rolled'; model.spaCoverMoving = false; remember({ options: { ...settings.options, spaCover: model.spaCover } }); cardGroups.forEach(r => r()); }
    model.apply(); walker.rebuild(model.root); shadowDirty = true;
  };
  nearCoverAt = (x: number, z: number, eyeY: number) => {
    if (S.scenario !== 'proposed') return null;
    for (const c of covers.list) {
      if (c.moving) continue;
      if (c.kind === 'pool' && !poolRoll()) continue;
      if (c.kind === 'spa' && model.spaCover === 'spa_cover_none') continue;
      if (eyeY < c.coverY - 0.6 || eyeY > c.coverY + 3.2) continue;
      if (c.reach(x, z) < 1.4) return c;
    }
    return null;
  };
  coverToggle = toggleCover; coversRef = covers;
  model.apply();
  let nearHinge: ReturnType<Hinges['nearest']> = null, lowNote = false;
  // Round 20: a blanket roll with no lids (the open roller channel), used from beside the roll itself
  let nearRoll: ReturnType<Blankets['nearLidless']> = null;
  const toggleGate = () => {
    if (nearGate) { model.swingGate(nearGate, nearGate.to === 0); return; }
    if (!nearHinge && nearRoll) { blankets.toggle(nearRoll, hinges); shadowHold = Math.max(shadowHold, 50); return; }
    if (!nearHinge && nearCover) { coverToggle(nearCover); return; }
    if (!nearHinge) return;
    const box = blankets.forHinge(nearHinge);
    if (box) blankets.toggle(box, hinges); else hinges.toggle(nearHinge);
    shadowHold = Math.max(shadowHold, 50);
  };
  addEventListener('keydown', e => { if (e.code === 'KeyE' && !(e.target as HTMLElement)?.closest?.('input, select, textarea')) toggleGate(); });
  gateBtn.onclick = toggleGate;
  // doors (Round 16): each leaf as a strip from its hinge to its far edge, wherever it has swung to
  const _db = new Box3(), _dc = new Vector3();
  const doorSegments = () => hinges.list.filter(h => h.kind === 'door' && model.visibleFor(h.parts[0].userData)).flatMap(h => h.pivots.map((pv, i) => {
    _db.setFromObject(h.parts[i]); _db.getCenter(_dc);
    const a = pv.pivot.getWorldPosition(new Vector3()), far = a.clone().add(_dc.clone().sub(a).setY(0).multiplyScalar(2));
    return { a: a.setY(_db.min.y), b: far, y0: _db.min.y, y1: _db.max.y };
  }));
  walker.segments = () => [...model.gates.filter(g => model.gateVisible(g)).map(g => {
    const d = model.gateDir(g);
    return { a: g.hinge, b: g.hinge.clone().addScaledVector(d, g.width), y0: g.hinge.y, y1: g.hinge.y + 1.25 };
  }), ...doorSegments()];
  const _gd = new Vector3();
  const updateGateUI = (dt: number) => {
    let best = 1.5, near: Gate | null = null;
    // Round 16b: in fly mode you interact from where you're flying, as long as it's within reach up and down too
    const flying = walker.mode === 'fly', canUse = walker.mode === 'walk' || flying;
    const f = flying ? walker.fly : walker.feet, eyeY = flying ? walker.fly.y : walker.feet.y + 1.65;
    const fx = -Math.sin(walker.yaw), fz = -Math.cos(walker.yaw);
    for (const g of model.gates) {
      if (!model.gateVisible(g)) continue;
      model.gateDir(g, _gd);
      const cx = g.hinge.x + _gd.x * g.width / 2 - f.x, cz = g.hinge.z + _gd.z * g.width / 2 - f.z, dist = Math.hypot(cx, cz);
      const reachY = eyeY > g.hinge.y - 0.3 && eyeY < g.hinge.y + 2.9;
      if (canUse && reachY && dist < best && (cx * fx + cz * fz) / Math.max(dist, 1e-3) > 0.45) { best = dist; near = g; }
      // self-closing: once you're clear of the swing for 5 s, it shuts by itself
      if (g.to === 1) {
        const r = Math.hypot(f.x - g.hinge.x, f.z - g.hinge.z);
        g.clear = r > g.width + 0.45 ? g.clear + dt : 0;
        if (g.clear > 5) model.swingGate(g, false);
      }
    }
    nearGate = near;
    nearHinge = !near && canUse ? hinges.nearest(f, walker.yaw, 2.4, eyeY) : null;
    if (blankets.update(dt, hinges)) shadowDirty = true;
    for (const c of coversRef?.update(dt) ?? []) coverFinished(c);
    if (coversRef?.list.some(c => c.moving)) shadowDirty = true;
    nearRoll = !near && !nearHinge && canUse && S.scenario === 'proposed' ? blankets.nearLidless(f.x, f.z, eyeY, b => b.group === model.roller && (b.phase === 'in' || b.phase === 'out')) : null;
    nearCover = !near && !nearHinge && !nearRoll && canUse ? nearCoverAt(f.x, f.z, eyeY) : null;
    if (hinges.update(dt)) shadowDirty = true;
    const box = blankets.forHinge(nearHinge) ?? nearRoll;
    const what = near ? 'gate' : nearHinge ? nearHinge.kind : nearRoll ? 'blanket' : nearCover ? 'cover' : '';
    const open = near ? near.to === 1 : nearHinge ? nearHinge.to === 1 : false;
    const coverOn = nearCover ? (nearCover.kind === 'pool' ? model.poolCover === 'on' : model.spaCover === 'spa_cover_on') : false;
    const verb = box ? blankets.label(box) : nearCover ? `roll the ${nearCover.kind === 'spa' ? 'hot tub' : 'pool'} cover ${coverOn ? 'off' : 'on'}` : `${open ? 'close' : 'open'} the ${what}`;
    const label = what && verb ? verb[0].toUpperCase() + verb.slice(1) : '';
    // the pump room's low headroom: say so while it has you crouching
    const low = walker.mode === 'walk' && walker.autoCrouch && !walker.crouchManual;
    if (low !== lowNote) { lowNote = low; if (low) showHint('Low headroom: 0.96 m<small>You kneel in here. Walk back out to stand up.</small>', 3000); }
    if (isTouch) {
      gateBtn.hidden = !label;
      if (label && gateBtn.textContent !== label) gateBtn.textContent = label;
      gateTip.hidden = true;
    } else {
      gateTip.hidden = !label;
      if (label) { const html = `Press <kbd>E</kbd> to ${verb}`; if (gateTip.innerHTML !== html) gateTip.innerHTML = html; }
    }
  };

  // ---------- after the first frame: full post-processing, far trees, grass, pipelines for looking around ----------
  const status = $('status');
  const setStatus = (t: string | null) => { status.hidden = !t; if (t) status.textContent = t; };
  /** Wait for the pipelines started since the last call; keep shadows refreshing while casters pop in. */
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      await nextFrame();
      const p = asyncPipes.take();
      if (!p.length) return;
      await Promise.all(p);
      shadowDirty = true;
    }
  };
  /** Compile the water mirrors' pipelines in the background, then let them fade in. */
  let mirrorsPreparing: Promise<void> | null = null;
  function prepareMirrors() {
    if (!mirrorsPreparing) mirrorsPreparing = (async () => {
      const db = renderer.getDrawingBufferSize(new Vector2());
      for (const m of model.mirrors) { m.prepare(camera, db.x, db.y); await compileFor(renderer, scene, m.cam, m.target, null); m.ready = true; }
    })();
    return mirrorsPreparing;
  }

  let revealed = false;
  function reveal() {
    if (revealed) return;
    revealed = true;
    $('loading').classList.add('done'); requestAnimationFrame(() => (swapHint ? showHint(swapHint, 4500) : firstVisitHelp()));
  }

  /**
   * Round 26: each lighting scheme's own fittings (festoon bulbs, the cove, bollards, the other schemes' bench strips)
   * are hidden at load, so a first switch to a scheme compiled them on the spot: 11 to 14 pipelines, a 400 to 700 ms
   * stall on a busy machine. So each scheme is shown just for the synchronous start of a compile (compileAsync collects
   * its objects before its first await), with culling off so fittings out of view are included, then put back before
   * any frame draws; the compile itself finishes in the background. Mirrors too, as they draw the fittings as well.
   */
  async function precompileSchemes(target: any, mrt: any) {
    const fittings: Object3D[] = [];
    model.root.traverse(o => { const u = o.userData; if ((o as any).isMesh && /lights_/.test(`${u.option ?? ''}${u.hide_option ?? ''}`)) fittings.push(o); });
    // one compile at a time: each holds the renderer's target and MRT until it's done
    const passes: [any, any, any][] = [[camera, target, mrt], ...model.mirrors.filter(m => m.ready).map(m => [m.cam, m.target, null] as [any, any, any])];
    // the panel works while this runs, so read the scheme on screen each pass: one picked meanwhile is the one to put back
    for (const sc of model.lightSchemes) {
      for (const [cam, tgt, m] of passes) {
        const cur = model.lighting;
        if (sc === cur) break;
        model.lighting = sc; model.apply();
        const culled = fittings.map(o => o.frustumCulled); fittings.forEach(o => (o.frustumCulled = false));
        const job = compileFor(renderer, scene, cam, tgt, m);
        fittings.forEach((o, i) => (o.frustumCulled = culled[i]));
        model.lighting = cur; model.apply();
        await job;
      }
    }
    model.setAdjust(adjustFor(model.lighting));
  }

  async function finishLoading() {
    const { target, mrt } = post.target;
    try {
      progress(0.99, 'Adding soft shadows and reflections…');
      await settle();
      post.upgrade();               // the full chain warms up behind the boot image...
      await settle();
      post.commitUpgrade();         // ...and swaps in once its pipelines are ready
      booted = true; mark('upgraded');
      // the first frame of the full chain builds its nodes on the main thread (~0.5 s): keep the loading cover
      // up until it's done, so the first thing people can move in never freezes
      reveal();

      const db = renderer.getDrawingBufferSize(new Vector2());
      if (QUALITY[S.quality].reflections) await prepareMirrors();
      await settle();
      mark('mirrors');

      setStatus('Adding trees and grass…');
      await nextFrame();
      await model.finishFar();
      grassReady = true;
      await model.grass.build(model.lawns, QUALITY[S.quality].grass); grassBuilt = QUALITY[S.quality].grass;
      model.grass.radius.value = QUALITY[S.quality].grassRadius;
      await compileFor(renderer, scene, camera, target, mrt);
      await settle();
      mark('far+grass');
      if (!SKYVIS_OFF && walker.wallsBVH) { await rebakeSky(); mark('skyvis'); }

      // turn around, and the lighting scheme after dark, in the background, so neither stalls later
      setStatus('Getting the rest of the yard ready…');
      for (const turn of [Math.PI / 2, Math.PI, -Math.PI / 2]) {
        const c = camera.clone(); c.rotation.set(0, walker.yaw + turn, 0, 'YXZ'); c.updateMatrixWorld();
        await compileFor(renderer, scene, c, target, mrt);
      }
      for (const m of model.mirrors) { m.prepare(camera, db.x, db.y); await compileFor(renderer, scene, m.cam, m.target, null); }
      await precompileSchemes(target, mrt);
      if (LIGHT_SWAP && atm.state.night < 0.004) {
        // (old behaviour only) the night lights change every material's lighting, so compile that variant too
        const lights = model.nightLights.map(l => l.light);
        lights.forEach(l => { l.visible = true; l.intensity = 0; });
        await compileFor(renderer, scene, camera, target, mrt);
        lights.forEach(l => { l.visible = false; });
      }
    } catch (e) { console.warn('background compile', e); }
    reveal();
    asyncPipes.active = false;
    mark('settled');
    setStatus(null);
  }

  const gpuTiming = params.has('gpu') && (renderer.backend as any).trackTimestamp === true;
  const perf = { draws: 0, tris: 0, gpu: 0, cpu: 0, pending: false, frames: 0 };

  // ---------- loop ----------
  let last = performance.now(), frames = 0, fpsT = last, firstFrame = true;
  const shadowFocus = new Vector3(), lastFocus = new Vector3(1e9, 0, 0), lookDir = new Vector3();
  let lastHalf = 0;
  renderer.setAnimationLoop(() => {
    if (world.clientWidth < 1 || world.clientHeight < 1) return;   // nothing to draw into while hidden
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const cpu0 = performance.now();
    if (S.playing) {
      // a day in about two minutes, slowing down through the evening so dusk lasts
      const el = atm.state.el;
      const rate = el > -1 && el < 10 ? 5 : 12;   // game minutes per real second
      setTime(S.minutes + rate * dt);
    }
    walker.update(dt);
    if (tape.count || tape.hasPending) tape.update(world.clientWidth, world.clientHeight);
    if (dims.enabled) dims.update(world.clientWidth, world.clientHeight);
    // Round 15: under the pool or spa surface (walking and ducking, or flying in)
    const underwater = camera.position.y < walker.waterTop - 0.02;
    if (post) {
      post.underU.value = underwater ? 1 : 0;
      if (underwater) {
        // the water body lit by the day, or by the pool light at night
        const day = Math.min(1, atm.sunIntensityU.value / 6.5) * 0.9 + 0.1 * (1 - atm.state.night);
        post.waterFogU.value.setRGB(0.05 * day + 0.004 * atm.state.night, 0.19 * day + 0.03 * atm.state.night, 0.23 * day + 0.035 * atm.state.night);
      }
    }
    if (world.classList.contains('underwater') !== underwater) world.classList.toggle('underwater', underwater);
    if (Math.abs(camera.fov - targetFov) > 0.05) { camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 4); camera.updateProjectionMatrix(); }
    model.eye.copy(camera.position);
    model.update(atm.state.night, now / 1000, dt);
    updateGateUI(dt);
    model.grass.update(camera, QUALITY[S.quality].grass > 0);
    // sun shadows: re-render only when the sun moves or the viewer leaves the snapped box
    const cfg = QUALITY[S.quality];
    // flying high (an aerial view): a wider box, centred on the ground where you're looking, not under you
    const aloft = walker.mode === 'fly' && camera.position.y > 8;
    const half = aloft ? Math.max(cfg.shadowHalf, 60) : cfg.shadowHalf;
    camera.getWorldPosition(shadowFocus);
    if (aloft) { camera.getWorldDirection(lookDir); shadowFocus.addScaledVector(lookDir, lookDir.y < -0.05 ? Math.min(60, (shadowFocus.y - 2.4) / -lookDir.y) : 25); }
    if (half !== lastHalf || shadowFocus.distanceTo(lastFocus) > half * 0.25) { lastFocus.copy(shadowFocus); lastHalf = half; shadowDirty = true; }
    // A one-off needsUpdate sometimes left a stale map behind (the mirrors render the scene too), so after a
    // change keep refreshing for a few frames. During the timelapse the sun moves every frame: refresh every
    // third frame instead, which is plenty for a sun that moves a fraction of a degree per frame.
    if (shadowDirty && (!S.playing || frameNo % 3 === 0)) {
      atm.placeShadow(lastFocus, half, cfg.shadowMap);
      shadowFrames = 3;
      shadowDirty = false;
    }
    atm.sun.shadow.autoUpdate = false;
    if (shadowHold > 0) { shadowHold--; if (shadowFrames < 1) shadowFrames = 1; }
    if (shadowFrames > 0) { atm.sun.shadow.needsUpdate = true; shadowFrames--; }
    frameNo++;
    const db = renderer.getDrawingBufferSize(new Vector2());
    if (firstFrame) mark('frame-start');
    renderClean(renderer, () => { model.renderMirrors(renderer, scene, camera, db.x, db.y, QUALITY[S.quality].reflections); post.render(); });
    if (firstFrame) mark('first-frame');
    // per-frame counters for scripts/perf.mjs: draw calls, triangles and (with ?gpu=1) GPU time per frame
    const inf = renderer.info.render;
    perf.draws = perf.draws * 0.9 + inf.drawCalls * 0.1; perf.tris = perf.tris * 0.9 + inf.triangles * 0.1;
    perf.frames++;
    perf.cpu = perf.cpu * 0.9 + (performance.now() - cpu0) * 0.1;
    if (gpuTiming && !perf.pending) {
      // a resolve returns the GPU time of every pass since the last one, so divide by the frames it covers
      perf.pending = true;
      const n = perf.frames; perf.frames = 0;
      renderer.resolveTimestampsAsync('render').then((ms?: number) => { if (ms && n) { const f = ms / n; perf.gpu = perf.gpu ? perf.gpu * 0.8 + f * 0.2 : f; } perf.pending = false; });
    }
    if (firstFrame) { firstFrame = false; finishLoading(); }
    frames++;
    if (now - fpsT > 500) { fpsEl.textContent = `${Math.round((frames * 1000) / (now - fpsT))} fps · ${S.quality} · ${(renderer.backend as any).isWebGPUBackend ? 'WebGPU' : 'WebGL 2'}`; frames = 0; fpsT = now; }
  });

  // hooks for the review script
  (window as any).__viewer = {
    setTime: (m: number) => setTime(m, true), setDate, goToCam: (n: string, instant = false) => goToCam(n, true, instant), setScenario, setQuality, setMode,
    place: (x: number, y: number, z: number, yawDeg: number, pitchDeg = 0) => { setMode('walk'); walker.place(x, y, z, (yawDeg * Math.PI) / 180, (pitchDeg * Math.PI) / 180); shadowDirty = true; },
    state: () => ({ ...S, feet: walker.feet.toArray(), yaw: walker.yaw, pitch: walker.pitch, sun: atm.state, exposure: renderer.toneMappingExposure }),
    atm, model, renderer, camera, scene, walker, perf, THREE: THREE_NS, gpuTiming: () => gpuTiming,
    get post() { return post; },
    setOption: (k: string, v: string) => { (model as any)[k] = v; optChanged(); cardGroups.forEach(r => r()); },
    hinges, blankets, covers: () => coversRef, tape: () => tape, setMeasure: (on: boolean) => setMeasure(on), measureAt: (x: number, y: number) => measureAt(x, y),
    setPanel, dims, setDims, layout: LAYOUT, swapLayout: (to: Layout) => swapLayout(to), profile, designProfile, useFinalDesign,
  };
}

main().catch(err => {
  console.error(err);
  loadText.innerHTML = `<span class="error">The 3D view couldn't start (${String(err?.message ?? err)}). The renders still work: <a href="../renders/">open the renders page</a>.</span>`;
});
