// Tendshelf web player (P1c-4; docs/architecture.md, Web player).
//
// The one media element lives in the layout outside #main, so htmx navigation never replaces it and
// playback carries on across pages. A book's files play one after the other through it; there is
// deliberately no second element. CSP: no inline style, no markup from data, no eval; custom
// properties only through style.setProperty. Every word shown comes from server-rendered
// data-ts-msg-* attributes.

// In a phone app (data-shell android or ios) the app plays the book and this page is its remote control (native-audio.js).
const NATIVE = ["android", "ios"].includes(document.documentElement.dataset.shell) && !!window.tsNative && !document.body.dataset.tsLink;
const audio = NATIVE ? await nativeAudio() : document.getElementById("audio");
const slot = document.getElementById("player");

const BREAK_MS = 60000; // a pause this long counts as a break
const COMPAT_DEADLINE_MS = 600000; // how long to wait for a converted copy
const SAVE_EVERY_MS = 10000;
const FORM_TYPE = "application/x-www-form-urlencoded";

const CONTROL_NAMES = ["title", "meta", "open", "cover", "cover-tile", "back", "forward", "toggle", "back-num", "forward-num", "mini-progress"];
const controls = {};
for (const name of CONTROL_NAMES) {
  controls[name] = slot.querySelector("[data-ts-" + name + "]");
}

// ---- State ----

let book = null; // the loaded book (see parseBook), or null

// The file being played: an index into book.files, the local start offset, and whether audio.src is
// set. Also used: fileId (sound started from a link before the book arrived), compat (playing the
// converted copy) and prefetched (the next file is warmed).
let current = { fileIdx: -1, startMs: 0, loaded: false, compat: false };

let idleAt = 0; // Date.now() of the last pause or restored position; 0 while playing
let heardMs = 0; // listening time not yet reported
let heardSince = 0; // performance.now() when this stretch of sound began; 0 when silent
let lastSavedMs = -1; // book position of the last save
let lastRenderAt = 0;
let hiddenAt = 0;
let wantsFirstSound = false; // a play click is waiting for its first audible sound
let stopped = false; // signed out: stop saving
// A share link page (/s/{token}) puts the player in link mode: its media come from the link's own
// address, the book from the inline #player-data, and the place stays in this browser only.
const LINK = document.body.dataset.tsLink || "";
let prompting = false; // the Continue there? question is on screen
let beaconSent = false;
let outroEnded = false; // an episode stopped at its outro counts as ended
let compatSeq = 0; // bumped to cancel a wait for a converted copy
let seekSaveTimer = 0;
let userVolume = storedVolume(); // 0 to 1, per device
let fade = 1; // 0 to 1, the sleep timer's ramp
let memoryDeviceId = ""; // used when localStorage is unavailable
// While a Cast device plays (decision 0047, cast.js): {positionMs, paused, device}, else null. The local element stays
// loaded but paused; the clock, the buttons and the progress saves read this instead of it.
let casting = null;

// ---- Small helpers ----

const encode = encodeURIComponent;
const perfNow = () => performance.now();

function listen(target, type, handler) {
  target.addEventListener(type, handler);
}

function fire(target, name, detail) {
  target.dispatchEvent(new CustomEvent(name, { bubbles: true, detail }));
}

// A server-rendered message: msg("playPrefix") reads data-ts-msg-play-prefix.
function msg(name) {
  const attribute = "tsMsg" + name[0].toUpperCase() + name.slice(1);
  return slot.dataset[attribute] || "";
}

function fill(message, values) {
  return message.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? "");
}

// How chapter idx of a book is called, decided by the server's numbers (chapter.num, book.chapterTotal):
// numbered "Chapter 13" / "Chapter 13 of 51" / "chapter 13", and a chapter without a number (a Prologue)
// by its short name, the title up to the first ":", " - " or " – ". column is the number list rows show.
// A chapter with no number and no title, and every episode chapter, is counted by its place.
function chapterWords(book, idx) {
  const chapter = book.chapters[idx] || {};
  const own = book.kind !== EPISODE && chapter.num > 0;
  const name = String(chapter.title || "").split(/:| - | – /)[0].trim();
  if (!own && book.kind !== EPISODE && name && book.chapterTotal > 0 && book.chapters.some((c) => c.num > 0)) {
    return { numbered: false, column: "", lead: name, header: name, inline: name };
  }
  const n = own ? chapter.num : idx + 1;
  const total = own && book.chapterTotal ? book.chapterTotal : book.chapters.length;
  const lead = fill(msg("chbarUntitled"), { n });
  return { numbered: true, column: String(n), lead, header: fill(msg("chapterOf"), { n, total }), inline: lead.charAt(0).toLowerCase() + lead.slice(1) };
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function twoDigits(n) {
  return String(n).padStart(2, "0");
}

function clock(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const first = hours ? hours + ":" + twoDigits(minutes) : minutes;
  return first + ":" + twoDigits(totalSeconds % 60);
}

// The CSRF token, from hx-headers on <body>.
function csrfToken() {
  try {
    return JSON.parse(document.body.getAttribute("hx-headers:inherited"))["X-CSRF-Token"] || "";
  } catch {
    return "";
  }
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// This browser's id, so the server can tell its saves from another device's.
function deviceId() {
  try {
    let id = localStorage.getItem("ts.deviceId");
    if (!id) {
      id = randomId();
      localStorage.setItem("ts.deviceId", id);
    }
    return id;
  } catch {
    memoryDeviceId = memoryDeviceId || randomId();
    return memoryDeviceId;
  }
}

// ---- Toasts ----

// A toast in #toasts. Text goes in as text nodes only. actions: optional { label, run } buttons.
function toast(kind, text, actions) {
  const el = document.createElement("div");
  el.className = kind === "hint" ? "ts-toast ts-toast--hint" : "ts-toast";
  el.role = kind === "err" ? "alert" : "status";
  if (!actions) el.append(text);
  if (actions) {
    // A choice: the words get the full width and the buttons wrap below them when the row is narrow.
    el.classList.add("ts-toast--ask");
    const words = el.appendChild(document.createElement("span"));
    words.className = "ts-toast__text";
    words.textContent = text;
    const row = el.appendChild(document.createElement("span"));
    row.className = "ts-toast__actions";
    for (const action of actions) {
      const button = row.appendChild(document.createElement("button"));
      button.className = "ts-btn ts-btn--quiet";
      button.textContent = action.label;
      button.type = "button";
      listen(button, "click", action.run);
    }
  }
  // While the modal full player is open the page behind it is inert, so toasts go into its own region.
  const host = document.querySelector("#eyes-free:modal [data-ts-full-toasts]") || document.querySelector("#player-full:modal [data-ts-full-toasts]") || document.getElementById("toasts");
  host.append(el);
  return el;
}

function dismissToast(el) {
  if (!el) return;
  el.classList.add("is-leaving");
  setTimeout(() => el.remove(), 800); // shell.js usually removes it first
}

// Toasts the server sends out of band (components.ToastOOB, ErrorToast) carry data-ts-ms, their lifetime.
// Nothing else dismissed them, so a saved-note toast stayed. They leave on time, but not while the pointer or
// focus is on one (it stays reachable by Tab while shown).
function dismissLater(el, ms) {
  setTimeout(() => (el.matches(":hover, :focus-within") ? dismissLater(el, 1000) : dismissToast(el)), ms);
}
const serverToasts = document.getElementById("toasts");
if (serverToasts) {
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.dataset && node.dataset.tsMs) dismissLater(node, Number(node.dataset.tsMs));
      }
    }
  }).observe(serverToasts, { childList: true });
}

// A toast for the other modules (offline, downloads, the full player). It leaves by itself, 4 s, or 8 s
// for an error, and a tap dismisses it. It must not rely on the #toasts observer: in the full player
// or Eyes-free the toast goes into their own region, which nothing else watches (operator, 2026-11-04).
function timedToast(kind, text, actions) {
  const el = toast(kind, text, actions);
  dismissLater(el, kind === "err" ? 8000 : 4000);
  listen(el, "click", () => dismissToast(el));
  return el;
}

function hint(text) {
  const el = toast("hint", text);
  setTimeout(() => dismissToast(el), 1600);
}

// ---- Data: the book description the server renders ----

const EPISODE = "episode"; // data-kind of a podcast episode
const RADIO = "radio"; // data-kind of a live radio station (decision 0038): no end, no place, no skipping
const UNKNOWN_END = 1e12; // the end of a file whose length is not known yet
const isEpisodeId = (id) => id.startsWith("pe_");
const isStationId = (id) => id.startsWith("rs_");
const NOW_EVERY_MS = 15000; // how often the now-playing title is asked for while a station plays
const LIVE_RETRIES = 2; // a live stream that fails to connect is tried again this many times

function parseBook(el) {
  const d = el.dataset;
  const num = (value) => Number(value) || 0;
  const updatedAt = num(d.updatedAt);
  // One object per <li> of a nested list, made from its data attributes.
  const rows = (selector, make) => [...el.querySelectorAll(selector + " > li")].map((li) => make(li.dataset, li));

  const parsed = {
    id: d.bookId,
    title: d.title,
    author: d.author,
    cover: d.coverUrl,
    logoInitials: d.logoInitials || "", // a station without a picture draws these on a coloured tile
    logoColour: d.logoColour || "",
    durationMs: num(d.durationMs),
    autoRewind: d.autoRewind === "1",
    // Night sleep (settings): the window in minutes after midnight on the device's clock; null when off.
    night: d.nightSleep === "1" ? { from: num(d.nightFrom), to: num(d.nightTo), minutes: num(d.nightMinutes) || 30 } : null,
    rewind: (d.rewind || "").split(",").map((step) => step.split(":").map(Number)), // [pause ms, seconds], longest last
    skipBack: num(d.skipBackS) || 15,
    skipForward: num(d.skipForwardS) || 30,
    speed: clamp(num(d.speed) || 1, 0.5, 3.5),
    accents: { dark: d.accentDark, light: d.accentLight, sepia: d.accentSepia }, // cover colours for the full player
    tint: d.tint || "",
    readHref: d.readHref || "", // the book's reader, empty without an ebook the person may read
    readChoose: d.readChoose || "", // the read-from sheet; the icon shows when this is set
    // A podcast episode (decision 0038): the same description with its own addresses. kind is "" for a book.
    kind: d.kind || "",
    progressHref: d.progressHref || "", // where the place is saved; empty means /progress/{id}
    showHref: d.showHref || "", // the episode's show page
    hasNotes: d.hasNotes === "1", // the episode has show notes
    favourite: d.favourite === "1", // the station is saved or the episode starred (the full player's header button)
    skipIntro: num(d.skipIntroMs), // ms skipped when an episode starts at its beginning
    skipOutro: num(d.skipOutroMs), // ms before the end at which an episode counts as ended
    chaptersHref: d.chaptersHref || "", // chapters not in the fragment yet; fetched on the first ask
    // null when this book was never started
    stored: updatedAt > 0
      ? { positionMs: num(d.positionMs), updatedAt, deviceId: d.deviceId, deviceLabel: d.deviceLabel, finished: d.finished === "1" }
      : null,
    files: rows("[data-ts-files]", (x) => ({
      id: x.id,
      offset: num(x.offsetMs), // where this file starts in the whole book
      dur: num(x.durationMs),
      mime: x.mime,
      mayCompat: x.mayNeedCompat === "1", // a converted copy can stand in
      playable: x.playable === "1",
      href: x.href || "", // where the sound comes from when it is not /stream/{id} (an episode)
    })),
    // num is the chapter's own number from the server (0 for a Prologue or the like); the script never counts.
    chapters: rows("[data-ts-chapters]", (x, li) => ({ start: num(x.startMs), end: num(x.endMs), title: li.textContent, num: num(x.num) })),
    chapterTotal: num(el.querySelector("[data-ts-chapters]")?.dataset.total), // how many chapters carry a number
  };
  if (!parsed.chapters.length) {
    parsed.chapters.push({ start: 0, end: parsed.durationMs, title: "" }); // no chapters: the book is one
  }
  if (parsed.kind === EPISODE || parsed.kind === RADIO) {
    // An episode's length may be unknown until its sound loads (learnDuration); until then its one file has no end.
    for (const file of parsed.files) if (!file.dur) file.dur = UNKNOWN_END;
  }
  return parsed;
}

// Fetches a book's fragment (the last played book when id is empty). Null when there is none, or
// when redirected, which means signed out.
async function fetchBook(id, init) {
  if (LINK) return linkBook(id);
  try {
    const res = await fetch(id ? (isEpisodeId(id) ? "/hx/player/episode/" : isStationId(id) ? "/hx/player/radio/" : "/hx/player/") + encode(id) : "/hx/player", init);
    if (res.status !== 200 || res.redirected) return null;
    const html = await res.text();
    const el = new DOMParser().parseFromString(html, "text/html").getElementById("player-data");
    const parsed = el ? parseBook(el) : null;
    if (parsed) useNewerPendingSave(parsed);
    return parsed;
  } catch {
    return null;
  }
}

// A save that never reached the server (offline) can be newer than the stored place the fragment
// carries, possibly a copy from before the save: the newer one wins until offline.js has sent it.
function useNewerPendingSave(parsed) {
  const saved = new URLSearchParams(pendingSaves()[parsed.id] || "");
  const savedAt = Number(saved.get("client_updated_at")) || 0;
  if (savedAt <= (parsed.stored ? parsed.stored.updatedAt : 0)) return;
  parsed.stored = {
    positionMs: Number(saved.get("position_ms")) || 0,
    updatedAt: savedAt,
    deviceId: saved.get("device_id") || "",
    deviceLabel: parsed.stored ? parsed.stored.deviceLabel : "",
    finished: saved.get("finished") === "1",
  };
}

// ---- Link mode: the book is on the page and the place is kept in this browser ----

function linkPlaceKey(bookId) {
  return "ts.link.place." + bookId;
}

function readLinkPlace(bookId) {
  try {
    return JSON.parse(localStorage.getItem(linkPlaceKey(bookId)));
  } catch {
    return null;
  }
}

function saveLinkPlace(bookId, positionMs, finished) {
  lastSavedMs = positionMs;
  try {
    localStorage.setItem(linkPlaceKey(bookId), JSON.stringify({ positionMs, updatedAt: Date.now(), finished }));
  } catch {
    // storage is optional
  }
}

// The book of a link page, with the place this browser kept. Null for any other book.
function linkBook(id) {
  const el = document.getElementById("player-data");
  const parsed = el ? parseBook(el) : null;
  if (!parsed || (id && id !== parsed.id)) return null;
  const place = readLinkPlace(parsed.id);
  parsed.stored = place && place.updatedAt > 0 ? { positionMs: Number(place.positionMs) || 0, updatedAt: place.updatedAt, deviceId: "", deviceLabel: "", finished: !!place.finished } : null;
  return parsed;
}

// The page's Play button becomes Resume when a place is kept, and starts from the loaded book
// (not from the server's first file) so a click always goes to that place.
function showLinkResume(bookId) {
  const place = readLinkPlace(bookId);
  if (!place || place.finished || !(place.positionMs > 0)) return;
  for (const el of document.querySelectorAll("[data-ts-play]")) {
    const label = el.querySelector("[data-ts-play-label]");
    if (label && msg("resume")) label.textContent = msg("resume");
    delete el.dataset.tsFile;
    el.dataset.tsStartMs = Math.round(place.positionMs);
  }
}

// ---- Timeline: one position across all the files of a book ----

function streamUrl(file) {
  if (file.href) return file.href;
  return LINK + "/stream/" + encode(file.id);
}

// The first playable file ending after ms: its index and the offset in it, or the next file at 0
// when ms falls in a gap. Null when nothing is left.
function locate(ms) {
  const idx = book ? book.files.findIndex((f) => f.playable && ms < f.offset + f.dur) : -1;
  if (idx < 0) return null;
  return { fileIdx: idx, offsetMs: Math.max(0, ms - book.files[idx].offset) };
}

// Position in the current file; before the media loads, the start offset we asked for.
function nativeAudio() {
  if (window.tsNativeAudio) return window.tsNativeAudio;
  return new Promise((resolve) => document.addEventListener("ts:native:ready", () => resolve(window.tsNativeAudio), { once: true }));
}

function localMs() {
  const known = current.loaded && audio.readyState >= 1;
  return known ? audio.currentTime * 1000 : current.startMs;
}

// Position in the whole book.
function bookPosition() {
  if (casting) return casting.positionMs;
  if (NATIVE) return book ? audio.bookMs : 0;
  if (!book || current.fileIdx < 0) return 0;
  return book.files[current.fileIdx].offset + localMs();
}

// Whether nothing is playing: the Cast device when casting, else the local element.
function isPaused() {
  return casting ? casting.paused : audio.paused;
}

function nextPlayableIndex(after) {
  return book.files.findIndex((f, i) => i > after && f.playable);
}

function chapterIndexAt(ms) {
  return Math.max(0, book.chapters.findLastIndex((c) => c.start <= ms));
}

// ---- Controls: loading files, seeking, playing ----

// Points the audio element at a file. The #t= fragment starts at the offset without a separate
// seek. Loading resets playbackRate to defaultPlaybackRate, so that is set first.
function loadSource(url, offsetMs, shouldPlay) {
  current.loaded = true;
  current.startMs = offsetMs;
  audio.defaultPlaybackRate = book.speed;
  // a live stream has no place to start from, so no #t= fragment
  audio.src = book.kind === RADIO ? url : url + "#t=" + (offsetMs / 1000).toFixed(3);
  if (shouldPlay) audio.play().catch(refused);
}

// Switches to another file, or to its converted copy if the browser cannot decode it.
function setSource(idx, offsetMs, shouldPlay) {
  const file = book.files[idx];
  compatSeq++;
  current = { fileIdx: idx, startMs: offsetMs, loaded: false, compat: false };
  if (file.mayCompat && file.mime && audio.canPlayType(file.mime) === "") {
    useCompatCopy(idx, offsetMs, shouldPlay);
  } else {
    loadSource(streamUrl(file), offsetMs, shouldPlay);
  }
}

// Polls for the converted copy while the server is still making it (503), until it is ready,
// fails or the deadline passes.
async function useCompatCopy(idx, offsetMs, shouldPlay) {
  const url = streamUrl(book.files[idx]) + "?compat=1";
  const mine = ++compatSeq;
  const deadline = Date.now() + COMPAT_DEADLINE_MS;
  let waitingToast = null;
  let res;
  for (;;) {
    try {
      res = await fetch(url, { method: "HEAD" });
    } catch {
      res = null;
    }
    if (mine !== compatSeq) {
      // the listener moved on: give up quietly
      dismissToast(waitingToast);
      return;
    }
    if (res && res.ok) {
      dismissToast(waitingToast);
      current.compat = true;
      loadSource(url, offsetMs, shouldPlay);
      return;
    }
    if (!res || res.status !== 503 || Date.now() > deadline) break;
    waitingToast = waitingToast || toast("hint", msg("compatWait"));
    const retrySeconds = Number(res.headers.get("Retry-After")) || 3;
    await new Promise((resolve) => setTimeout(resolve, retrySeconds * 1000));
  }
  dismissToast(waitingToast);
  toast("err", msg("compatFailed"));
  emit("error");
}

// Moves to a book position. shouldPlay says whether a file change keeps playing (default: as now).
function seek(ms, shouldPlay) {
  if (book && book.kind === RADIO) return; // a live stream has no position
  if (!book) return;
  const lastMs = book.durationMs ? book.durationMs - 1 : Infinity;
  const target = locate(clamp(ms, 0, lastMs));
  if (!target) return;
  if (NATIVE) {
    audio.seekTo(clamp(ms, 0, lastMs));
    emit("seek");
    return;
  }
  if (casting) {
    // the device moves; the clock follows at once and corrects itself from its next position
    casting.positionMs = clamp(ms, 0, lastMs);
    fire(document, "ts:cast:command", { action: "seek", positionMs: casting.positionMs });
    if (casting.paused) {
      clearTimeout(seekSaveTimer);
      seekSaveTimer = setTimeout(() => save("seek"), 2000);
    }
    emit("seek");
    return;
  }

  if (!current.loaded) {
    // nothing loaded yet: only remember where to start
    current.fileIdx = target.fileIdx;
    current.startMs = target.offsetMs;
  } else if (target.fileIdx !== current.fileIdx) {
    setSource(target.fileIdx, target.offsetMs, shouldPlay === undefined ? !audio.paused : shouldPlay);
  } else {
    audio.currentTime = target.offsetMs / 1000;
    current.startMs = target.offsetMs;
  }

  if (audio.paused) {
    // no tick saves while paused, so save shortly after the last seek
    clearTimeout(seekSaveTimer);
    seekSaveTimer = setTimeout(() => save("seek"), 2000);
  }
  emit("seek");
}

// Previous chapter (delta < 0) or next. Previous restarts this chapter when more than 3 s in.
function jumpChapter(delta) {
  if (!book || book.kind === RADIO) return;
  const position = bookPosition();
  const idx = chapterIndexAt(position);
  const chapters = book.chapters;
  if (delta < 0) {
    const restartThis = position - chapters[idx].start > 3000 || idx === 0;
    seek(restartThis ? chapters[idx].start : chapters[idx - 1].start);
  } else if (chapters[idx + 1]) {
    seek(chapters[idx + 1].start);
  }
  emit("chapter");
}

// After a pause: rewind more the longer it was (a setting; the table comes from the server) and, after a
// break, look for a newer place on another device.
function afterBreak() {
  const away = idleAt ? Date.now() - idleAt : 0;
  idleAt = 0;
  let back = 0;
  for (const [from, seconds] of book.rewind) if (away >= from) back = seconds;
  if (back && book.autoRewind && bookPosition() > 0) {
    seek(Math.max(0, bookPosition() - back * 1000), false);
    hint(fill(msg("rewound"), { s: back }));
  }
  if (away >= BREAK_MS) checkRemote();
}

// audio.play() must run synchronously inside the click or key press, or browsers refuse it, so
// nothing here awaits before reaching it.
function play() {
  if (casting) {
    fire(document, "ts:cast:command", { action: "play" });
    return;
  }
  if (NATIVE) {
    if (book) {
      setLoading(book.id);
      audio.start(book.id);
    }
    return;
  }
  if (!book || current.fileIdx < 0) return;
  setLoading(book.id);
  if (outroEnded) {
    // pressing Play on an episode that stopped at its outro starts it again
    outroEnded = false;
    seek(0, false);
  }
  if (book.kind !== RADIO) afterBreak(); // a live station has no place to rewind or look up elsewhere
  if (!current.loaded) {
    setSource(current.fileIdx, current.startMs, true);
  } else {
    audio.play().catch(refused);
  }
}

function pause() {
  if (casting) {
    fire(document, "ts:cast:command", { action: "pause" });
    return;
  }
  compatSeq++; // also cancels a wait for a converted copy
  audio.pause();
  if (book && book.kind === RADIO) {
    dropLive();
    // dropLive's load() discards the "pause" event the browser had queued, so nothing else would redraw the
    // bar, the station card, the side panel or the Media Session: say it here
    idleAt = Date.now();
    emit("pause");
  }
}

// ---- Live radio: pause stops the stream, play joins it again at the live edge ----

let nowTimer = 0;
let liveRetries = 0;

// Lets go of the stream so no audio is buffered behind the live edge and the relay frees its place.
function dropLive() {
  clearTimeout(nowTimer);
  nowTimer = 0;
  current.loaded = false;
  audio.removeAttribute("src");
  audio.load();
}

// Asks for the station's now-playing line shortly after the sound starts, then every 15 seconds while it plays.
function scheduleNow(delayMs) {
  clearTimeout(nowTimer);
  nowTimer = setTimeout(pollNow, delayMs);
}

async function pollNow() {
  const station = book;
  if (!station || station.kind !== RADIO || audio.paused) return;
  try {
    const res = await fetch("/hx/radio/now/" + encode(station.id), { headers: { "HX-Request": "true" } });
    if (res.ok) {
      const line = new DOMParser().parseFromString(await res.text(), "text/html").getElementById("radio-now");
      const title = line ? line.textContent.trim() : "";
      if (book === station && title !== station.author) {
        station.author = title;
        emit("nowplaying");
      }
    }
  } catch {
    // the next poll will do
  }
  if (book === station && !audio.paused) scheduleNow(NOW_EVERY_MS);
}

function toggle() {
  if (isPaused()) play();
  else pause();
}

function skip(direction) {
  if (!book || book.kind === RADIO) return;
  const seconds = direction < 0 ? book.skipBack : book.skipForward;
  seek(bookPosition() + direction * seconds * 1000);
}

// ---- Casting: cast.js drives a Cast device and tells this module through ts:cast:* events (decision 0047) ----

// The device took the book: the local element pauses and the device's position becomes the clock.
function beginCast(detail) {
  if (!book || LINK || NATIVE || casting) return;
  const place = typeof detail.positionMs === "number" ? detail.positionMs : bookPosition();
  audio.pause(); // saves once through its pause event, still as the local player
  if (book.kind === RADIO) dropLive(); // a station keeps no place; the local stream closes so the device can open it
  accrueHeard(true);
  casting = { positionMs: place, paused: false, device: detail.device || "" };
  heardSince = perfNow();
  emit("cast");
}

// The device reported its position (cast.js sends this about once a second while it plays).
function castPosition(detail) {
  if (!casting) return;
  const wasPaused = casting.paused;
  casting.positionMs = detail.positionMs;
  casting.paused = !!detail.paused;
  if (casting.paused) {
    accrueHeard(true);
  } else if (!heardSince) {
    heardSince = perfNow();
  }
  if (wasPaused !== casting.paused) {
    if (casting.paused) {
      idleAt = Date.now();
      save("pause");
    }
    emit(casting.paused ? "pause" : "play");
  } else if (perfNow() - lastRenderAt >= 1000) {
    render();
    updateMediaSession();
    if (!casting.paused) fire(document, "ts:player:tick", state());
  }
}

// The device stopped (the person ended it, the TV failed, the book finished): the local element takes the place and
// stays paused, and the place is saved once.
function endCast(detail) {
  if (!casting) return;
  accrueHeard(true);
  const place = typeof detail.positionMs === "number" ? detail.positionMs : casting.positionMs;
  casting = null;
  const finished = !!book && book.durationMs > 0 && place >= book.durationMs - 1000;
  seek(finished ? 0 : place, false);
  clearTimeout(seekSaveTimer);
  idleAt = Date.now();
  if (finished) {
    lastSavedMs = -1;
    save("end");
  } else {
    save("pause");
  }
  emit("pause");
}

// This module ends casting itself (another item was loaded): the device is told, no place comes back.
function stopCasting() {
  casting = null;
  fire(document, "ts:cast:command", { action: "stop" });
}

listen(document, "ts:cast:begin", (event) => beginCast(event.detail || {}));
listen(document, "ts:cast:position", (event) => castPosition(event.detail || {}));
listen(document, "ts:cast:end", (event) => endCast(event.detail || {}));

// ---- Volume: the person's level and the sleep timer's fade ----

// The level the person chose, kept on this device. The fade multiplies it and never replaces it.
function storedVolume() {
  try {
    const text = localStorage.getItem("ts.volume");
    const value = Number(text);
    return text !== null && value >= 0 && value <= 1 ? value : 1;
  } catch {
    return 1;
  }
}

function applyVolume() {
  audio.volume = clamp(userVolume * fade, 0, 1);
}

function setVolume(value) {
  userVolume = clamp(value, 0, 1);
  try {
    localStorage.setItem("ts.volume", String(userVolume));
  } catch {
    // no storage: the level lasts until the page reloads
  }
  applyVolume();
}

// fraction 1 is the person's level, 0 is silence.
function setFade(fraction) {
  fade = clamp(fraction, 0, 1);
  applyVolume();
}

// iOS ignores the volume property (it reads back 1): there the fade and the slider are not offered.
function probeVolume() {
  const before = audio.volume;
  audio.volume = 0.5;
  const works = audio.volume === 0.5;
  audio.volume = before;
  return works;
}

function setSpeed(value) {
  if (!book || book.kind === RADIO) return;
  book.speed = clamp(Math.round(value * 20) / 20, 0.5, 3.5); // steps of 0.05
  audio.defaultPlaybackRate = book.speed;
  audio.playbackRate = book.speed;
  emit("speed");
}

// ---- Saves: position goes to the server, safely ----

// A save is written to localStorage first and cleared when the server answers, so one lost to a
// closed tab or dead network is sent again by offline.js.
function pendingSaves() {
  try {
    return JSON.parse(localStorage.getItem("ts.pending")) || {};
  } catch {
    return {};
  }
}

function setPendingSave(bookId, body) {
  const all = pendingSaves();
  if (body) all[bookId] = body;
  else delete all[bookId];
  try {
    localStorage.setItem("ts.pending", JSON.stringify(all));
  } catch {
    // storage is optional
  }
}

function accrueHeard(stopping) {
  if (!heardSince) return;
  heardMs += perfNow() - heardSince;
  heardSince = stopping ? 0 : perfNow();
}

function progressUrl(bookId) {
  if (book && book.id === bookId && book.progressHref) return book.progressHref;
  return (isEpisodeId(bookId) ? "/podcasts/progress/" : "/progress/") + encode(bookId);
}

// The server keeps a save only when its client_updated_at is later than the stored one, so two saves made in the
// same millisecond (a late timer and a pause event on a busy device) would lose the second. Each stamp is later
// than the one before.
let lastStamp = 0;
function nextStamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

function savePayload(extra) {
  return new URLSearchParams({
    position_ms: Math.round(bookPosition()),
    client_updated_at: nextStamp(),
    device_id: deviceId(),
    speed: audio.playbackRate.toFixed(2),
    ...extra,
  });
}

// fetch that answers null when signed out: a redirect, or anything but JSON.
async function api(url, init) {
  const res = await fetch(url, init);
  const isJson = (res.headers.get("Content-Type") || "").includes("json");
  return res.redirected || !isJson ? null : res;
}

function postProgress(bookId, body) {
  return api(progressUrl(bookId), {
    method: "POST",
    keepalive: true,
    body,
    headers: { "X-CSRF-Token": csrfToken(), "Content-Type": FORM_TYPE },
  });
}

function nearLastSave() {
  return Math.abs(bookPosition() - lastSavedMs) < 1000;
}

// Saves the position. kind: tick (every 10 s while playing), pause, seek, end (finished), force
// (keep this place after the question), beacon (the page is being hidden).
async function save(kind) {
  if (NATIVE) return;
  if (!book || stopped || current.fileIdx < 0 || book.kind === RADIO) return; // a live station keeps no place
  if ((audio.ended || outroEnded) && kind !== "end") return; // a book that ended keeps its finished mark
  if (kind === "tick" && (prompting || nearLastSave())) return;
  if (kind === "beacon" && ((!current.loaded && !casting) || (isPaused() && nearLastSave()))) return;

  const id = book.id;
  const episode = book.kind === EPISODE;
  const position = Math.round(bookPosition());
  if (LINK) return saveLinkPlace(id, position, kind === "end");
  const extra = kind === "end" ? { finished: 1 } : kind === "force" ? { force: 1 } : {};
  const body = savePayload(extra);
  if (!episode) setPendingSave(id, body.toString()); // the offline batch knows books only

  accrueHeard();
  const reportedMs = Math.round(heardMs);
  heardMs = 0;
  lastSavedMs = position;
  body.set("listened_ms", reportedMs);

  if (kind === "beacon") {
    // The page is going away, so fetch may not finish; the browser queues sendBeacon. It cannot
    // set headers, so the CSRF token goes in the body.
    body.set("_csrf", csrfToken());
    if (!navigator.sendBeacon(progressUrl(id), body)) heardMs += reportedMs;
    return;
  }

  let res;
  try {
    res = await postProgress(id, body.toString());
  } catch {
    heardMs += reportedMs;
    return;
  }
  if (!res) return signedOut();
  if (!res.ok) {
    heardMs += reportedMs;
    return;
  }
  if (!episode) setPendingSave(id, null);
  const answer = await res.json();
  fire(document.body, "progress-saved", { bookId: id, positionMs: position, applied: answer.applied });
  // the server kept a newer place from another device
  if (!answer.applied && book && book.id === id) maybeAskContinue(answer.progress);
}

// A redirect to sign-in means the session ended: say so once.
function signedOut() {
  if (stopped) return;
  stopped = true;
  toast("err", msg("signedOut"), [{ label: msg("signIn"), run: () => location.assign("/login") }]);
}

// ---- Prompt: continue where another device left off ----

async function checkRemote() {
  if (NATIVE) return;
  if (!book || stopped || LINK || book.kind === EPISODE || book.kind === RADIO) return; // an episode or a station has no place to read back
  try {
    const res = await api(progressUrl(book.id));
    if (res) maybeAskContinue((await res.json()).progress);
  } catch {
    // the next check will do
  }
}

// Asks Continue there? when another device is over a break away. Nothing moves until a button is pressed.
function maybeAskContinue(remote) {
  if (!remote || prompting || remote.finished) return;
  if (remote.deviceId === deviceId() || remote.deviceId === "server") return;
  if (Math.abs(remote.positionMs - bookPosition()) <= BREAK_MS) return;
  askContinue(remote, () => seek(remote.positionMs), () => save("force"));
}

// The question's toast, one at a time. onThere and onHere run after it closes.
let question = null;
function closeQuestion() {
  prompting = false;
  if (question) dismissToast(question);
  question = null;
}
function askContinue(remote, onThere, onHere) {
  prompting = true;
  const text = fill(msg("continueAsk"), { time: clock(remote.positionMs), device: remote.deviceLabel || msg("otherDevice") });
  question = toast("status", text, [
    { label: msg("continueThere"), run: () => { closeQuestion(); onThere(); } },
    { label: msg("stayHere"), run: () => { closeQuestion(); onHere(); } },
  ]);
}

// ---- Screen: the bar and its state event ----

// A station's logo is fetched by a background job, so on the first play its picture may not be kept yet
// (the address answers 404). The tile stays empty meanwhile and asks again a few times.
let shownCover = "";
let coverTries = 0;
let coverFailed = false;
// The retry address that brought a station's picture after the first one failed; "" until that happens.
let lateCover = "";
const COVER_RETRY_MS = 4000;
const COVER_RETRIES = 4;

listen(controls.cover, "load", () => {
  const late = coverFailed;
  coverFailed = false;
  controls.cover.hidden = !book || !book.cover;
  if (book) showLogoTile(controls["cover-tile"], controls.cover.hidden);
  // The lock screen asked for the picture when it was not kept yet and got nothing. Now that a retry
  // has it, the same details are given again with the address that answered, so it asks once more.
  if (late && book && book.cover) {
    lateCover = controls.cover.src;
    updateMediaSession();
  }
});

listen(controls.cover, "error", () => {
  if (!book || !book.cover) return;
  coverFailed = true;
  controls.cover.hidden = true;
  showLogoTile(controls["cover-tile"], true);
  if (book.kind !== RADIO || coverTries >= COVER_RETRIES) return;
  coverTries++;
  const wanted = book.cover;
  setTimeout(() => {
    if (book && book.cover === wanted) controls.cover.src = wanted + "&r=" + coverTries;
  }, COVER_RETRY_MS);
});

// The generated initials tile of a station stands in while its picture is missing, pending or too small.
function showLogoTile(tile, wanted) {
  if (!tile) return;
  const show = wanted && book.kind === RADIO && book.logoInitials !== "";
  tile.hidden = !show;
  if (!show) return;
  tile.querySelector(".ts-stnlogo__text").textContent = book.logoInitials;
  tile.className = "ts-avatar ts-stnlogo ts-stnlogo--fill ts-avatar--c" + book.logoColour;
}

// Writes name, chapter, labels and progress into the bar. force also updates the Media Session.
// The tab title follows the player (EchoMash's now-playing pattern): the page's own
// title is kept once, then render shows the book with a play state marker. htmx
// navigation swaps the whole page and the server renders its own <title> again, so
// no restore is needed on swap; stop() puts the page title back.
let pageTitle = ""; // the <title> text before the player first changed it
function drawTitle() {
  if (!book) return;
  if (!pageTitle) pageTitle = document.title;
  const mark = isPaused() ? msg("titlePaused") : msg("titlePlaying");
  document.title = mark + " " + book.title + " \u00b7 Tendshelf";
}
function render(force) {
  if (!book) return;
  lastRenderAt = perfNow();
  const position = bookPosition();
  const chapterIdx = chapterIndexAt(position);
  const chapter = book.chapters[chapterIdx];
  const minutesLeft = Math.max(1, Math.ceil((chapter.end - position) / 60000));
  const setLabel = (name, text) => controls[name].setAttribute("aria-label", text);

  controls.title.textContent = book.title;
  controls.open.dataset.letter = book.title.charAt(0).toUpperCase();
  if (book.kind === RADIO) {
    // a live station: its name, then the title playing now (kept in book.author), and the Live badge
    controls.meta.textContent = book.author;
    controls.open.href = "/radio";
    setLabel("open", fill(msg("openStation"), { title: book.title }));
  } else if (book.kind === EPISODE) {
    // an episode: the show, then what is left of the whole episode (nothing while its length is unknown)
    const left = book.durationMs ? Math.max(1, Math.ceil((book.durationMs - position) / 60000)) : 0;
    controls.meta.textContent = left ? fill(msg("episodeLeft"), { show: book.author, m: left }) : book.author;
    controls.open.href = "/podcasts/episodes/" + encode(book.id);
    setLabel("open", fill(msg("openEpisode"), { title: book.title, m: left }));
  } else {
    const words = chapterWords(book, chapterIdx);
    controls.meta.textContent = fill(msg("chapterLeft"), { chapter: words.lead, m: minutesLeft });
    controls.open.href = LINK || "/books/" + encode(book.id);
    setLabel("open", fill(msg("openPlayer") || msg("open"), { title: book.title, chapter: words.inline, m: minutesLeft }));
  }
  if (book.cover && shownCover !== book.cover) {
    shownCover = book.cover;
    coverTries = 0;
    coverFailed = false;
    lateCover = "";
    controls.cover.src = book.cover;
  }
  controls.cover.hidden = !book.cover || coverFailed;
  showLogoTile(controls["cover-tile"], controls.cover.hidden);
  controls["back-num"].textContent = book.skipBack;
  controls["forward-num"].textContent = book.skipForward;
  setLabel("back", fill(msg("backSeconds"), { n: book.skipBack }));
  setLabel("forward", fill(msg("forwardSeconds"), { n: book.skipForward }));
  setLabel("toggle", (isPaused() ? msg("playPrefix") : msg("pausePrefix")) + " " + book.title);
  slot.classList.toggle("is-playing", !isPaused());
  slot.classList.toggle("is-live", book.kind === RADIO);
  for (const badge of slot.querySelectorAll("[data-ts-live]")) badge.hidden = book.kind !== RADIO;
  const fraction = book.durationMs ? clamp(position / book.durationMs, 0, 1).toFixed(4) : "0";
  controls["mini-progress"].style.setProperty("--ts-progress", fraction);
  drawTitle();
  if (force) updateMediaSession();
}

function state() {
  if (!book) return { bookId: "", playing: false, loading: loadingId !== "" };
  return {
    bookId: book.id,
    loading: loadingId !== "",
    title: book.title,
    positionMs: Math.round(bookPosition()),
    durationMs: book.durationMs,
    playing: !isPaused(),
    speed: casting ? 1 : book.speed, // the TV plays at 1x: Speed is off while casting (decision 0047)
    casting: casting ? casting.device || "?" : "",
    volume: userVolume,
    fileIdx: NATIVE ? book.files.findLastIndex((f) => f.offset <= bookPosition()) : current.fileIdx,
    chapterIdx: chapterIndexAt(bookPosition()),
    itemKind: book.kind, // "episode", "radio" or "" (not `kind`: emit() puts the event's kind beside this state)
  };
}

// Redraws and tells the page (ts:player:state).
function emit(kind) {
  if (kind === "pause" || kind === "error") setLoading(""); // a stop or a failure ends the wait
  render(true);
  syncPageButtons();
  updateSuppression();
  paintLoading(); // the buttons were redrawn above, so the ring is drawn again
  fire(document, "ts:player:state", { kind, ...state() });
}

// ---- Loading: the player says it is working while the sound is not there yet ----

// loadingId is the item that is starting or buffering ("" when none): true from the press of Play (the
// fetch of the player document, a compatibility copy being made, the engine finding its place) until the
// engine reports sound, and again while it reports waiting. What the person sees is later and steadier
// (shownId): it appears only after LOADING_SHOW_MS and stays at least LOADING_HOLD_MS, so a fast start
// shows nothing and a medium one does not blink.
const LOADING_SHOW_MS = 250;
const LOADING_HOLD_MS = 400;
let loadingId = "";
let loadingSince = 0;
let shownId = "";
let shownAt = 0;
let loadingTimer = 0;
let startSeq = 0; // a press that cancels a start bumps this, so a start still being fetched does not play

// A refused play() (no gesture yet) leaves the player paused: nothing is loading then. An abort caused
// by a newer source leaves the audio playing-to-be, so it keeps the state.
function refused() {
  if (audio.paused) setLoading("");
}

function setLoading(id) {
  if (id === loadingId) return;
  const was = loadingId;
  loadingId = id;
  if (id && !was) loadingSince = perfNow();
  clearTimeout(loadingTimer);
  if (id) {
    if (shownId) {
      shownId = id; // still showing (a pending hide is cancelled)
      paintLoading();
    } else {
      loadingTimer = setTimeout(() => {
        shownId = loadingId;
        shownAt = perfNow();
        paintLoading();
      }, Math.max(0, LOADING_SHOW_MS - (perfNow() - loadingSince)));
    }
  } else if (shownId) {
    loadingTimer = setTimeout(() => {
      shownId = "";
      paintLoading();
    }, Math.max(0, LOADING_HOLD_MS - (perfNow() - shownAt)));
  }
  fire(document, "ts:player:loading", state()); // its own event: the state listeners redraw everything on every kind
}

// Puts the ring in place of the control's visible icon. The ring takes the icon's size, so nothing moves.
function markLoading(el) {
  el.dataset.tsLoading = "";
  el.setAttribute("aria-busy", "true");
  const icon = [...el.querySelectorAll("svg")].find((svg) => svg.getClientRects().length > 0);
  if (!icon) return;
  const box = icon.getBoundingClientRect();
  const size = Math.round(Math.min(box.width, box.height)) + "px";
  const ring = document.createElement("span");
  ring.className = "ts-spinner ts-loadring";
  ring.dataset.tsRing = "";
  ring.setAttribute("aria-hidden", "true");
  ring.style.setProperty("width", size);
  ring.style.setProperty("height", size);
  icon.dataset.tsRinged = "";
  icon.before(ring);
}

function unmarkLoading(el) {
  delete el.dataset.tsLoading;
  el.removeAttribute("aria-busy");
  for (const ring of el.querySelectorAll("[data-ts-ring]")) ring.remove();
  for (const icon of el.querySelectorAll("[data-ts-ringed]")) delete icon.dataset.tsRinged;
}

// Shows or clears the visible state on every control of the item that is loading, and on the full
// player (its cover gets the veil). Other items' controls are left alone.
function paintLoading() {
  for (const el of document.querySelectorAll("[data-ts-loading]")) unmarkLoading(el);
  const full = document.getElementById("player-full");
  if (full) full.toggleAttribute("data-ts-loading-item", shownId !== "" && !!book && book.id === shownId);
  if (!shownId) return;
  const targets = [...document.querySelectorAll("[data-ts-play]")].filter((el) => el.dataset.tsPlay === shownId);
  if (book && book.id === shownId) {
    targets.push(controls.toggle);
    if (full) targets.push(...full.querySelectorAll("[data-ts-full-toggle]"));
  }
  for (const el of targets) markLoading(el);
}

// ---- One resume per screen ----

// A page showing its own resume button for the loaded book hides the bar, so a screen never has
// two. An observer watches those buttons come into and leave view. While the book plays the bar
// stays on every page instead, and those buttons become Pause controls (syncPageButtons).
let resumeWatcher = null;
const visibleResumeButtons = new Set();

function setSuppressed(suppressed) {
  slot.classList.toggle("is-suppressed", suppressed);
  slot.inert = suppressed; // a hidden bar must not be reachable by keyboard either
}

// Hides the bar while a resume button for the paused book is in view; never while it plays.
function updateSuppression() {
  setSuppressed(!!book && isPaused() && visibleResumeButtons.size > 0);
}

// The loaded book's buttons on this page: Pause while it plays, their own words otherwise. The
// server's label and aria-label are kept in data attributes so pausing restores them. The play
// icon is hidden with CSSOM (an SVG ignores the hidden attribute); the pause icon sits in a span
// that is hidden without JavaScript, shown here as display: contents so layout is unchanged.
function setDisplay(el, value) {
  el.style.setProperty("display", value); // an empty value removes the declaration
}

function syncPageButtons() {
  // In the app, the sound may already be another book than the one this page has loaded.
  const playing = !!book && !isPaused() && (!NATIVE || audio.nativeBookId === book.id);
  for (const el of document.querySelectorAll("[data-ts-play]")) {
    const pauses = playing && el.dataset.tsPlay === book.id;
    if ((el.dataset.tsPausing === "1") === pauses) continue;
    const label = el.querySelector("[data-ts-play-label]");
    const pauseIcon = el.querySelector("[data-ts-pause-icon]");
    const playIcon = el.querySelector("svg");
    // The hero's button of the playing book shows the player instead of pausing (one Pause per screen).
    const shows = pauses && el.hasAttribute("data-ts-show-player");
    const eyebrow = el.closest(".ts-hero")?.querySelector("[data-ts-hero-eyebrow]");
    if (pauses) {
      const verb = msg(shows ? "showPlayer" : "pausePrefix");
      if (label) {
        el.dataset.tsOwnLabel = label.textContent;
        label.textContent = verb;
      }
      if (el.hasAttribute("aria-label")) {
        el.dataset.tsOwnAria = el.getAttribute("aria-label");
        el.setAttribute("aria-label", shows ? verb : verb + " " + book.title);
      }
      if (shows && eyebrow) {
        eyebrow.dataset.tsOwnEyebrow = eyebrow.textContent;
        eyebrow.textContent = msg("nowPlaying");
      }
    } else {
      if (label) label.textContent = el.dataset.tsOwnLabel;
      if (el.dataset.tsOwnAria !== undefined) el.setAttribute("aria-label", el.dataset.tsOwnAria);
      if (eyebrow && eyebrow.dataset.tsOwnEyebrow) eyebrow.textContent = eyebrow.dataset.tsOwnEyebrow;
    }
    if (playIcon) setDisplay(playIcon, pauses ? "none" : "");
    if (pauseIcon) {
      pauseIcon.hidden = !pauses || shows;
      setDisplay(pauseIcon, pauses && !shows ? "contents" : "");
    }
    el.dataset.tsPausing = pauses ? "1" : "0";
  }
}

function watchPageResumeButtons() {
  if (resumeWatcher) resumeWatcher.disconnect();
  visibleResumeButtons.clear();
  syncPageButtons();
  updateSuppression();
  paintLoading();
  if (!book) return;
  resumeWatcher = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) visibleResumeButtons.add(entry.target);
      else visibleResumeButtons.delete(entry.target);
    }
    updateSuppression();
  });
  for (const el of document.querySelectorAll("[data-ts-play]")) {
    if (el.dataset.tsPlay === book.id) resumeWatcher.observe(el);
  }
}

// Buttons that play from a chosen time (bookmarks) stay hidden until this script runs.
function revealPlayAtButtons() {
  for (const el of document.querySelectorAll("[data-ts-play-at][hidden]")) {
    el.hidden = false;
  }
}

// ---- Media Session: lock screen and headset controls ----

const hasMediaSession = !NATIVE && "mediaSession" in navigator;
const mediaSessionActions = []; // the actions the browser accepted; read by tests

let mediaHandlers = {};
let mediaLive = false;

// A live station offers no seeking or track buttons on the lock screen.
function setLiveMediaActions(live) {
  if (live === mediaLive) return;
  mediaLive = live;
  for (const action of ["seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"]) {
    try {
      navigator.mediaSession.setActionHandler(action, live ? null : mediaHandlers[action]);
    } catch {
      // not supported in this browser
    }
  }
}

function updateMediaSession() {
  if (!hasMediaSession || !book) return;
  setLiveMediaActions(book.kind === RADIO);
  navigator.mediaSession.playbackState = isPaused() ? "paused" : "playing"; // the lock screen and the side panel follow the audio
  if (book.kind === RADIO) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: book.author || book.title, // the title playing now, else the station
        artist: book.title,
        album: msg("live"),
        artwork: book.cover ? [{ src: lateCover || book.cover, sizes: "512x512" }] : [],
      });
    } catch {
      // an unsupported field is skipped
    }
    return;
  }
  const chapter = book.chapters[chapterIndexAt(bookPosition())];
  const durationSeconds = book.durationMs / 1000;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: book.title,
      artist: book.author,
      album: chapter.title,
      artwork: book.cover ? [{ src: book.cover, sizes: "512x512" }] : [],
    });
    if (durationSeconds) {
      navigator.mediaSession.setPositionState({
        duration: durationSeconds,
        position: clamp(bookPosition() / 1000, 0, durationSeconds),
        playbackRate: audio.playbackRate || 1,
      });
    }
  } catch {
    // an unsupported field is skipped
  }
}

if (hasMediaSession) {
  const handlers = {
    play,
    pause,
    stop: pause,
    seekbackward: () => skip(-1),
    seekforward: () => skip(1),
    seekto: (details) => seek(details.seekTime * 1000),
    previoustrack: () => jumpChapter(-1),
    nexttrack: () => jumpChapter(1),
  };
  mediaHandlers = handlers;
  for (const action in handlers) {
    try {
      navigator.mediaSession.setActionHandler(action, handlers[action]);
      mediaSessionActions.push(action);
    } catch {
      // not supported in this browser
    }
  }
}

// ---- Loading a book ----

// Makes newBook the loaded one and shows the bar. A switch saves the old book first. False when
// no file is playable.
function adopt(newBook, posMs) {
  if (casting && book && book.id !== newBook.id) stopCasting(); // another item replaces the one on the TV
  if (book && book.id !== newBook.id) {
    save("pause");
    clearTimeout(nowTimer);
    heardSince = 0;
    current.loaded = false;
    audio.removeAttribute("src");
    audio.load();
  }
  if (loadingId && loadingId !== newBook.id) setLoading(""); // another item replaced the one that was starting
  book = newBook;
  prompting = false;
  outroEnded = false;
  // An episode that starts at its beginning skips the show's intro.
  if (newBook.kind === EPISODE && posMs <= 0 && newBook.skipIntro > 0) posMs = newBook.skipIntro;

  if (current.fileId) {
    // sound already started from a link, which knew only the file's id
    current.fileIdx = newBook.files.findIndex((f) => f.id === current.fileId);
  } else {
    const target = locate(posMs) || locate(0);
    if (!target) return false;
    if (!current.loaded || current.fileIdx !== target.fileIdx) {
      current = { fileIdx: target.fileIdx, startMs: target.offsetMs, loaded: false, compat: false };
    }
  }

  lastSavedMs = -1;
  if (newBook.chaptersHref) fetchChapters(newBook);
  slot.hidden = false;
  document.body.classList.add("has-player");
  emit("load");
  watchPageResumeButtons();
  return true;
}

// An episode's chapters are fetched the first time anyone asks (the server keeps them after that). They are
// drawn when they arrive, if the episode is still the loaded one.
async function fetchChapters(episode) {
  const href = episode.chaptersHref;
  episode.chaptersHref = "";
  try {
    const res = await fetch(href);
    if (!res.ok) return;
    const list = ((await res.json()).chapters || [])
      .map((c) => ({ start: Math.round(Number(c.startTime) * 1000), title: String(c.title || "") }))
      .filter((c) => c.start >= 0);
    if (!list.length) return;
    list.sort((a, b) => a.start - b.start);
    if (list[0].start > 0) list.unshift({ start: 0, title: "" });
    episode.chapters = list.map((c, i) => ({ start: c.start, end: i + 1 < list.length ? list[i + 1].start : Math.max(episode.durationMs, c.start), title: c.title }));
    if (book === episode) emit("chapters");
  } catch {
    // the episode plays without chapters
  }
}

// Fetches and adopts a book. options.positionMs overrides the saved place; options.play plays.
async function loadBook(id, options) {
  const seq = startSeq;
  const fetched = await fetchBook(id, options && options.init);
  if (options && options.play && seq !== startSeq) options = { ...options, play: false }; // the press was cancelled while this was fetched
  const given = options && options.positionMs;
  const savedStart = fetched && fetched.stored && !fetched.stored.finished ? fetched.stored.positionMs : 0;
  if (!fetched || !adopt(fetched, given !== undefined ? given : savedStart)) return false;

  idleAt = given === undefined && fetched.stored ? fetched.stored.updatedAt : 0;
  if (current.fileId) {
    // a click started sound before this data arrived: settings and the break rule catch up
    delete current.fileId;
    audio.defaultPlaybackRate = fetched.speed;
    if (!audio.paused) audio.playbackRate = fetched.speed;
    if (!fetched.stored || Math.abs(bookPosition() - fetched.stored.positionMs) > 2000) idleAt = 0;
    afterBreak();
  } else if (options && options.play) {
    if (NATIVE && given !== undefined) audio.aim(given);
    play();
  }
  return true;
}

// The resume link names its file, so sound starts inside the click, before the fragment arrives.
// The book data follows and takes over (loadBook).
function startFromLink(data) {
  if (NATIVE) return loadBook(data.tsPlay, { play: true });
  if (book) {
    save("pause");
    book = null;
  }
  const startMs = Number(data.tsStartMs) || 0;
  const localStartMs = Math.max(0, startMs - (Number(data.tsFileStartMs) || 0));
  if (data.tsMayNeedCompat === "1" && data.tsMime && audio.canPlayType(data.tsMime) === "") {
    // needs the converted copy, which setSource handles once the book is known
    return loadBook(data.tsPlay, { positionMs: startMs, play: true });
  }
  current = { fileIdx: -1, fileId: data.tsFile, startMs: localStartMs, loaded: true, compat: false };
  audio.defaultPlaybackRate = 1;
  audio.src = LINK + "/stream/" + encode(data.tsFile) + "#t=" + (localStartMs / 1000).toFixed(3);
  audio.play().catch(() => {});
  return loadBook(data.tsPlay);
}

// ---- Clicks and keys ----

// One listener for every play button, so buttons that htmx swaps in just work.
listen(document, "click", (event) => {
  const el = event.target.closest("[data-ts-play], [data-ts-play-at]");
  if (!el) return;
  const data = el.dataset;
  event.preventDefault();
  performance.mark("ts-play-click"); // make perf and make player measure from here

  if (data.tsPlayAt !== undefined) {
    // a bookmark or note: play from a chosen time
    const ms = Number(data.tsPlayAt) || 0;
    if (book && book.id === data.tsBook) {
      seek(ms, true);
      play();
    } else {
      loadBook(data.tsBook, { positionMs: ms, play: true });
    }
    return;
  }

  if (book && book.id === data.tsPlay && !audio.paused) {
    // the hero's button of the playing book shows the player (the panel on a desktop)
    if (el.hasAttribute("data-ts-show-player")) {
      if (!document.getElementById("player-full").open) slot.querySelector("[data-ts-open]").click();
      return;
    }
    // the page button of the playing book is a Pause control
    pause();
    return;
  }
  if (data.tsChoose) {
    // The reader's speaker asks where to listen from (the sheet shows the options). `at` is the sentence
    // the person is on now, so the sheet maps the chapter being read, not the one the page opened at.
    const at = document.getElementById("reader")?.dataset.at || "";
    window.htmx.ajax("GET", data.tsChoose + "&at=" + encodeURIComponent(at), { target: "#sheet", select: "#sheet > *", source: el });
    return;
  }
  if (loadingId && loadingId === data.tsPlay) {
    // pressing the busy button of a start that is still being fetched cancels it
    startSeq++;
    compatSeq++;
    audio.pause();
    setLoading("");
    return;
  }
  wantsFirstSound = true;
  if (book && book.id === data.tsPlay) {
    // a finished book that is still loaded (the Listen again link) starts at the beginning of the book
    if (data.tsFromStart === "1") seek(0, true);
    play();
  } else {
    setLoading(data.tsPlay); // from the press, which includes fetching the player document
    const started = data.tsFile ? startFromLink(data) : loadBook(data.tsPlay, { play: true });
    Promise.resolve(started).then((ok) => {
      if (ok === false && loadingId === data.tsPlay) setLoading("");
    });
  }
});

// Play on a station that is not saved yet (a search result or a suggestion): the form posts the slug to
// /radio/play, which keeps the station as played and answers with its id; the player then plays it like
// any saved card. If anything goes wrong the form is submitted as it is, which redirects to the live stream
// (what the page does without JavaScript) or shows the server's own words.
listen(document, "submit", async (event) => {
  const form = event.target.closest("form[data-ts-play-slug]");
  if (!form) return;
  event.preventDefault();
  wantsFirstSound = true;
  try {
    const res = await fetch(form.action, {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken(), "Content-Type": FORM_TYPE, Accept: "application/json" },
      body: new URLSearchParams(new FormData(form)).toString(),
    });
    const answer = res.ok ? await res.json() : null;
    if (answer && answer.id) {
      loadBook(answer.id, { play: true });
      return;
    }
  } catch {
    // fall through to the plain form
  }
  form.submit();
});

listen(slot, "click", (event) => {
  const button = event.target.closest("button");
  if (button === controls.toggle) toggle();
  else if (button === controls.back) skip(-1);
  else if (button === controls.forward) skip(1);
});

// Space and arrows (shell.js owns the navigation keys). Not in fields, dialogs or the sheet, and
// Space not on a button or link, where it already means press.
listen(document, "keydown", (event) => {
  if (!book || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target instanceof Element ? event.target : document.body;
  const inField = target.closest("input, textarea, select, [data-ts-chbar], [contenteditable]:not([contenteditable=false])"); // the chapter bar keeps the arrows and Space
  if (inField || document.querySelector("dialog[open]:not(.ts-player), #sheet .ts-sheet")) return; // the full player is not a blocker
  if (event.key === " " && !target.closest("button, a, summary, [role=button]")) toggle();
  else if (event.key === "ArrowLeft") skip(-1);
  else if (event.key === "ArrowRight") skip(1);
  else return;
  event.preventDefault();
});

// ---- Audio events ----

listen(audio, "play", () => emit("play"));

listen(audio, "playing", () => {
  dismissToast(nativeToast);
  nativeToast = null;
  heardSince = perfNow();
  idleAt = 0;
  if (book && book.kind === RADIO) {
    liveRetries = 0;
    scheduleNow(3000);
  }
  setLoading("");
  render(true);
});

listen(audio, "waiting", () => {
  accrueHeard(true); // buffering is not listening
  if (book && !audio.paused) setLoading(book.id);
});

// A seek during playback is a wait until the engine has data at the new place.
listen(audio, "seeking", () => {
  if (book && !audio.paused) setLoading(book.id);
});
listen(audio, "seeked", () => {
  if (loadingId && audio.readyState >= 3 && !audio.paused) setLoading("");
});

listen(audio, "pause", () => {
  if (audio.ended || outroEnded || !book) return; // the end has its own handler
  accrueHeard(true);
  idleAt = Date.now();
  save("pause");
  emit("pause");
});

listen(audio, "timeupdate", () => {
  // first sound: the clock is 50 ms past the start, so something was audible
  if (wantsFirstSound && !audio.paused && audio.currentTime * 1000 >= current.startMs + 50) {
    wantsFirstSound = false;
    performance.mark("ts-first-sound");
  }
  if (perfNow() - lastRenderAt >= 1000) {
    render();
    updateMediaSession();
    if (!audio.paused) fire(document, "ts:player:tick", state());
  }
  warmNextFile();
  checkOutro();
});

// An episode stops at the show's outro: it behaves as if the sound had ended.
function checkOutro() {
  if (!book || book.kind !== EPISODE || !book.skipOutro || !book.durationMs || outroEnded || audio.paused) return;
  if (bookPosition() < book.durationMs - book.skipOutro) return;
  outroEnded = true;
  audio.pause();
  finishBook();
}

// The sound's length is known now: an episode whose feed gave none takes it from the file.
listen(audio, "loadedmetadata", learnDuration);

// The place a file starts from travels in the address (#t=seconds), and not every engine honours it: WebKitGTK,
// the desktop app's engine, starts the file at 0. The book then restarted from the beginning and saved that as its
// place (operator report, 2026-11-15). Once the file's metadata is in, a start that did not take is applied by a seek.
function applyStartOffset() {
  if (NATIVE || !book || book.kind === RADIO || !current.loaded || current.startApplied) return;
  current.startApplied = true; // once per loaded file: a later seek is the person's own
  const wantSeconds = current.startMs / 1000;
  if (wantSeconds > 1 && audio.currentTime < wantSeconds - 1) audio.currentTime = wantSeconds;
}
listen(audio, "loadedmetadata", applyStartOffset);
listen(audio, "durationchange", learnDuration);
function learnDuration() {
  if (!book || book.kind !== EPISODE || !isFinite(audio.duration) || audio.duration <= 0) return;
  const ms = Math.round(audio.duration * 1000);
  if (Math.abs(ms - book.durationMs) < 1000 && book.files[0].dur !== UNKNOWN_END) return;
  book.durationMs = ms;
  book.files[0].dur = ms;
  if (book.chapters.length) book.chapters[book.chapters.length - 1].end = Math.max(ms, book.chapters[book.chapters.length - 1].start);
  render(true);
  emit("duration");
}

// Near the end of a file, fetch the next one's first bytes so the switch has no gap.
function warmNextFile() {
  if (!book || current.prefetched) return;
  const secondsLeft = audio.duration - audio.currentTime; // NaN until the duration is known
  if (!(secondsLeft < 20)) return;
  current.prefetched = true;
  const next = nextPlayableIndex(current.fileIdx);
  if (next >= 0 && !book.files[next].mayCompat) {
    fetch(streamUrl(book.files[next]), { headers: { Range: "bytes=0-65535" } }).catch(() => {});
  }
}

listen(audio, "ended", () => {
  if (NATIVE) {
    emit("pause");
    return;
  }
  if (!book) return;
  accrueHeard(true);
  if (book.kind === RADIO) {
    // the station closed the stream (or the session limit came): stopped, and Play joins it again
    dropLive();
    emit("pause");
    return;
  }
  const next = nextPlayableIndex(current.fileIdx);
  if (next >= 0) {
    setSource(next, 0, true);
    emit("chapter");
    return;
  }
  finishBook();
});

// The last file ended: the book (or the episode, which the save marks played) is finished, then Up next plays its first item.
function finishBook() {
  save("end").then(playNext);
  idleAt = Date.now();
  emit("pause");
}

// The server pops the first item of Up next (a book or an episode) and drops the ended one from it (204 when empty).
// Nothing happens in link mode, or when the person already started something else while the
// place was being saved (then the audio is no longer ended).
function playNext() {
  if (LINK || !(audio.ended || outroEnded) || !book) return;
  loadBook("next", {
    play: true,
    init: {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken(), "Content-Type": FORM_TYPE },
      body: "ended=" + encode(book.id),
    },
  });
}

let nativeToast = null; // the app's "can't play" toast, removed once sound is back
listen(audio, "error", () => {
  if (NATIVE) {
    dismissToast(nativeToast);
    // The app says why by kind; a kind this page does not know (an app newer or older than the server) gets the general line.
    const nativeWords = { background: "nativeBackground", book: "nativeGone", signedOut: "nativeSignedOut", busy: "nativeBusy", otherServer: "nativeOtherServer" };
    const kind = audio.error && (audio.error.background ? "background" : audio.error.kind);
    nativeToast = toast("err", (nativeWords[kind] && msg(nativeWords[kind])) || msg("nativeFailed"));
    emit("error");
    return;
  }
  if (!book || !current.loaded) return;
  if (book.kind === RADIO) {
    // a busy place frees itself within a moment, so connecting is tried again before the person is told
    if (liveRetries < LIVE_RETRIES) {
      liveRetries++;
      const station = book;
      dropLive();
      setTimeout(() => book === station && audio.paused && play(), 1500);
      return;
    }
    liveRetries = 0;
    dropLive();
    toast("err", msg("liveFailed"));
    emit("pause");
    return;
  }
  const file = book.files[current.fileIdx];
  const unsupported = audio.error && audio.error.code === 4; // MEDIA_ERR_SRC_NOT_SUPPORTED
  if (unsupported && file && file.mayCompat && !current.compat) {
    useCompatCopy(current.fileIdx, current.startMs, true);
    return;
  }
  toast("err", msg("compatFailed"));
  emit("error");
});

// ---- Leaving the page ----

// One beacon per hide: pagehide and visibilitychange can both fire for one departure.
function sendBeaconOnce() {
  if (beaconSent) return;
  beaconSent = true;
  save("beacon");
}

listen(document, "visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenAt = Date.now();
    sendBeaconOnce();
    return;
  }
  beaconSent = false;
  if (hiddenAt && Date.now() - hiddenAt >= BREAK_MS) checkRemote();
  hiddenAt = 0;
});
listen(window, "pagehide", sendBeaconOnce);

// ---- Start-up ----

setInterval(() => {
  if (!isPaused()) save("tick");
}, SAVE_EVERY_MS);

// htmx swapped in content: watch its resume buttons, show its bookmark buttons.
listen(document, "htmx:after:settle", () => {
  watchPageResumeButtons();
  revealPlayAtButtons();
});

// Speed changes keep the voice's pitch; the stored level applies from the start.
audio.preservesPitch = true;
if (NATIVE) {
  // The app is the truth: a book it plays that the page has not loaded is loaded now, and its speed is the page's.
  const takeSpeed = () => {
    if (book) {
      book.speed = audio.playbackRate;
      emit("speed");
    }
  };
  // The speed the app pushed before the book was loaded is taken once it is.
  // The old book's Pause goes back to Play now: the new book may never load (no connection), and no pause event comes.
  listen(audio, "nativebook", () => {
    syncPageButtons();
    loadBook(audio.nativeBookId).then(takeSpeed);
  });
  listen(audio, "ratechange", takeSpeed);
  // The app asks the place question; the answer goes back to it, and an empty book id closes the toast.
  listen(audio, "nativeask", () => {
    const ask = audio.ask;
    if (!ask.bookId) return closeQuestion();
    if (!prompting) askContinue(ask, () => audio.answer("there"), () => audio.answer("here"));
  });
  listen(audio, "nativerewound", () => hint(fill(msg("rewound"), { s: audio.rewoundS })));
  audio.hello();
}
const canSetVolume = probeVolume();
applyVolume();

// The loaded book as player-full.js needs it (copies), or null.
function info() {
  if (!book) return null;
  const { id, title, author, cover, durationMs, skipBack, skipForward, tint, readHref, readChoose, kind, showHref, hasNotes, favourite, night, chapterTotal } = book;
  return { id, title, author, cover, durationMs, skipBack, skipForward, tint, readHref, readChoose, kind, showHref, hasNotes, favourite, night, chapterTotal, accents: { ...book.accents }, chapters: book.chapters.map((c) => ({ ...c })),
    files: book.files.map(({ id, offset, dur, playable }) => ({ id, offset, dur, playable })), // for the waveform
  };
}

// What cast.js needs to send the loaded item to a Cast device: its files with their types, and the place now.
// Null for a share-link page or the Android shell (never cast). A station has no files and no place.
function castSource() {
  if (!book || LINK || NATIVE) return null;
  const { id, title, author, kind } = book;
  return {
    id, title, author, kind: kind === EPISODE ? "episode" : kind === RADIO ? "station" : "book", positionMs: kind === RADIO ? 0 : Math.round(bookPosition()),
    files: book.files.map(({ id: fileId, offset, dur, mime, mayCompat, playable }) => ({ id: fileId, offset, dur, mime, mayCompat, playable })),
  };
}

// The full player's save / star button changed the loaded item: keep the fact here, so a later info() agrees.
function setFavourite(id, on) {
  if (book && book.id === id) book.favourite = on;
  announceFavourite(id, on);
}

// Tells whoever listens (the Android shell, which keeps the car's rows right) that a star or save changed.
// Fired only after the server confirmed it; in a browser nothing listens.
function announceFavourite(id, on) {
  document.dispatchEvent(new CustomEvent("ts:favourite", { detail: { id, on } }));
}

// The star and save forms in lists and on pages are plain forms that htmx submits. When the server took one, say so.
// An episode form carries `on` (1 or 0); a station form's address ends in /save or /remove.
listen(document, "htmx:after:request", (event) => {
  const ctx = event.detail && event.detail.ctx;
  if (!ctx || !ctx.response || ctx.response.status >= 400 || !(ctx.sourceElement instanceof HTMLFormElement)) return;
  const action = new URL(ctx.sourceElement.action, location.href).pathname;
  const episode = action.match(/^\/podcasts\/episodes\/([^/]+)\/favourite$/);
  if (episode) {
    const flag = ctx.sourceElement.elements.namedItem("on");
    if (flag) announceFavourite(decodeURIComponent(episode[1]), flag.value === "1");
    return;
  }
  const station = action.match(/^\/radio\/stations\/([^/]+)\/(save|remove)$/);
  if (station) announceFavourite(decodeURIComponent(station[1]), station[2] === "save");
});

// A book's chapters without loading it (the chapter bar on Home asks when a person points at it).
// Null when the book cannot be fetched.
async function peekBook(id) {
  const fetched = await fetchBook(id);
  if (!fetched) return null;
  return { id: fetched.id, durationMs: fetched.durationMs, chapters: fetched.chapters, chapterTotal: fetched.chapterTotal, kind: fetched.kind };
}

// The public surface; debug is for tests only.
window.tsPlayer = {
  state,
  info,
  castSource,
  setFavourite,
  chapterWords,
  peek: peekBook,
  load: loadBook,
  play,
  pause,
  toggle,
  seek: (ms) => seek(ms),
  skip,
  chapter: jumpChapter,
  setSpeed,
  setVolume,
  setFade,
  canSetVolume,
  toast: timedToast,
  debug: {
    setPausedAt: (ms) => {
      idleAt = ms;
    },
    actions: mediaSessionActions,
    locate,
    chapterIdx: chapterIndexAt,
  },
};

fire(document, "ts:player:ready"); // player-full.js is an async module and may have run first
revealPlayAtButtons();

// Show the last played book in the bar, paused.
fetchBook("").then((fetched) => {
  if (!fetched || book) return;
  idleAt = fetched.stored ? fetched.stored.updatedAt : 0;
  adopt(fetched, fetched.stored && !fetched.stored.finished ? fetched.stored.positionMs : 0);
  if (LINK) showLinkResume(fetched.id);
});

performance.mark("ts-player-ready");
