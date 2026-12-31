'use strict';
// rweb page. No framework, no network access except this origin. Everything that comes from
// Rex (labels, ids, terminal text) is untrusted: it only ever reaches the page as textContent
// or as terminal input, never as HTML.

const $ = id => document.getElementById(id);
const K = window.RwebKeys;
const LS = {
  get(k, d) { try { const v = localStorage.getItem('rweb.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rweb.' + k, JSON.stringify(v)); } catch {} },
};
// Wheel scroll speed for local history (Settings → Terminal → Wheel speed).
const WHEEL_SPEEDS = {slow: 0.4, normal: 0.8, fast: 1.5};
const savedWheelSpeed = LS.get('wheelSpeed', 'slow');
// Input diagnostics: asked for with ?dbg=1, and on only once the bridge's `mode` message says it
// was started to log them (see `setDebug`).
const dbgAsked = new URLSearchParams(location.search).get('dbg') === '1';
let dbgOn = false;

const state = {
  ws: null, retry: 500, observe: false, locked: false, rexUp: false,
  wantObserve: false,                     // View only was chosen in this tab: asked for again on every connection
  haveTree: false, firstCreate: null, uiWritable: null, writeGen: 0,
  update: null,                           // a newer rweb the bridge found (keys.js `updateVersion`), or null
  version: null,                          // this rweb's version, from the mode frame (keys.js `pageVersion`), or null
  viewGen: 0,                             // raised each time the page shows another terminal, or none (keys.js `holdView`)
  openGen: 0,                             // the same, but not raised by a reconnect (see `sameView`)
  hostLost: null,                         // the id of `current`'s host while that host is away (see `case 'tree'`)
  tokenMode: K.tokenModeFromPath(location.pathname),   // SSH tunnel (page under /s/<id>/, or `auth: "token"`); see `dropped`
  link: K.LINK_START,                     // {phase, why} of keys.js `linkStep`; loading the page is the first request
  retryTimer: 0,                          // Tailscale mode's backoff before the next connection
  linkChecked: false,                     // this connection's first message passed keys.js `looksLikeRweb` (token mode)
  tree: [], current: null,               // {session, block}
  browseHost: null, listEditing: false,
  hosts: [],                             // [{name, id?, down}] of the Rex servers behind the tree, local first
  manageHosts: false,
  hostRequest: null,
  hostEdit: null,
  opened: false,                          // the bridge confirmed it shows `current` (see `ready`)
  focusOpened: false,                     // focus the terminal when its `opened` arrives (see `openBlock`)
  openedFromAlert: false,                 // true when switched via an alert toast (wait for `opened`, no auto-focus)
  cols: 80, rows: 24, historyRows: 0,
  soft: false,                            // a soft keyboard is in use
  latched: {ctrl: false, alt: false, shift: false, super: false},
  heldMods: {ctrl: 0, alt: 0, shift: 0, super: 0},  // multi-touch modifier holds on #keys
  fontSize: K.clampFont(LS.get('fontSize', K.FONT_DEFAULT)),
  wheelSpeed: typeof savedWheelSpeed === 'string' && Object.hasOwn(WHEEL_SPEEDS, savedWheelSpeed) ? savedWheelSpeed : 'slow',
  exited: null, tried: false,             // tried: the remembered terminal has been looked for
  restore: null,                          // {attempt, timer}: `current` is being restored (see `openRetry`)
  paneStates: new Map(),
  alerts: new Map(),                      // alertKey(session, block) -> {session, block, kind, detail, title, body, at}
  alertLastFire: new Map(),               // alertKey(session, block) -> {kind, at} for client cooldown
  attentionOnly: false, attentionSnapshot: false, attentionPending: true, attentionPartial: false,
  hostAlias: K.cleanAlertText(LS.get('hostAlias', ''), 48),
  alertSound: LS.get('alertSound', true) !== false,
  alertNotify: LS.get('alertNotify', false) === true,
  followFocus: LS.get('followFocus', false) === true,
  lastKeyAt: 0,                           // C4: timestamp of last outgoing key/text/paste
  ownFocus: null,                         // C4: {session, block, at} of our own focus_block/focus_window
  themeMode: K.normalizeThemeMode(LS.get('themeMode', 'rex')),
  rexTheme: null,                         // latest live `theme` frame from Rex
};
const link = {lastRx: performance.now(), since: performance.now(), healthy: false};   // `since`: when this connection was started

// ---- the terminal ----
// Two terminals can draw the screen. xterm.js is the default. wterm (the one Ovis uses) draws
// ordinary text rows, so the phone's own long-press selection, handles and Copy work on it.
// The ⋯ menu's switch chooses, and the choice is remembered on this device; `?term=wterm` or
// `?term=xterm` chooses for that page load only (keys.js `pickTerm`).
async function main() {
// A test token in the address would stay in history and be sent on every request; the server has
// put it in a cookie by now, so the address bar and the socket use the cookie from here on.
if (new URLSearchParams(location.search).has('token')) {
  const q = new URLSearchParams(location.search); q.delete('token');
  history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
}
const kind = K.pickTerm(new URLSearchParams(location.search).get('term'), LS.get('term', 'wterm'));
const loadScript = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('could not load ' + src)); document.head.append(s); });
let term = null, fitAddon = null, termKind = 'xterm', startupNote = null;
// The live split's state (see "S4" below); here because layout and the theme read it from the start.
const split = {live: false, win: null, enlarged: null, enlargedMin: null, shown: null, fitted: null, zoomSeen: new Set(), views: new Map(), sizes: new Map(), body: null, why: '', pendingSwitch: null, lastWindow: null};
let wtermPaste = () => {};                // set to sendPaste once the page is ready
if (kind === 'wterm') {
  try {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'vendor/wterm.css'; document.head.append(l);
    await loadScript('vendor/wterm.js'); await loadScript('wterm-shim.js');
    term = await window.makeWtermTerminal($('term'), {
      fontSize: state.fontSize,
      wheelSensitivity: () => termKind === 'wterm' ? WHEEL_SPEEDS[state.wheelSpeed] : 1,
    });
    // wterm sends every paste it sees (a paste event, or a paste arriving as an input event) through
    // its `sendPaste`, which would type it. The page takes those over (see "pastes" below); without
    // the hook, wterm is not used.
    const inp = term.wt && term.wt.input;
    if (!inp || typeof inp.sendPaste !== 'function') { try { term.dispose(); } catch {} $('term').replaceChildren(); $('term').classList.remove('rweb-wterm'); throw new Error('wterm: cannot take over pastes on this build'); }
    inp.sendPaste = text => { try { if (inp.selectionActions) inp.selectionActions.clearSelection(); } catch {} wtermPaste(String(text)); };
    // wterm types text a keyboard commits (its `input` and `compositionend` handlers) straight through
    // onData, so a phone keyboard's clipboard chip or a long composition would be typed, line ends and
    // all. While either handler runs, what it commits is typed only if it looks like typing (keys.js
    // `commitIsPaste`); anything else, and any paste-type input, goes the paste way. Its handlers were
    // bound when it started, so the listeners are swapped for the wrapped ones (and `destroy` still
    // removes them). Without these hooks wterm is not used.
    const ta = inp.textarea;
    if (!ta || typeof inp.handleInput !== 'function' || typeof inp.handleCompositionEnd !== 'function' || typeof inp._onInput !== 'function' || typeof inp._onCompositionEnd !== 'function') {
      try { term.dispose(); } catch {} $('term').replaceChildren(); $('term').classList.remove('rweb-wterm'); throw new Error('wterm: cannot take over committed text on this build');
    }
    const committing = orig => function (ev) {
      if (ev?.type === 'compositionend') compositionEnds++;
      // A touch Backspace: wterm sends DEL (or the program's key encoding) through onData; not text.
      if (ev && ev.inputType === 'deleteContentBackward' && this.touchPrimary) return orig.call(this, ev);
      const typed = this.onData, asPaste = !!ev && K.isPasteInput(ev.inputType);
      const chordEligible = !ev || ev.type === 'compositionend' || ev.inputType === 'insertText' || ev.inputType === 'insertCompositionText';
      this.onData = (d, ...rest) => {
        if (asPaste || K.commitIsPaste(d)) { try { if (this.selectionActions) this.selectionActions.clearSelection(); } catch {} wtermPaste(String(d)); }
        else if (!chordEligible || !sendSoftChord(d)) typed.call(this, d, ...rest);
      };
      try { return orig.call(this, ev); } finally { this.onData = typed; }
    };
    ta.removeEventListener('input', inp._onInput); ta.removeEventListener('compositionend', inp._onCompositionEnd);
    inp.handleInput = committing(inp.handleInput); inp.handleCompositionEnd = committing(inp.handleCompositionEnd);
    inp._onInput = inp.handleInput.bind(inp); inp._onCompositionEnd = inp.handleCompositionEnd.bind(inp);
    ta.addEventListener('compositionend', inp._onCompositionEnd); ta.addEventListener('input', inp._onInput);
    fitAddon = {proposeDimensions: () => term.proposeDimensions($('stage').clientWidth, $('stage').clientHeight)};
    termKind = 'wterm';
  } catch (e) { console.warn('wterm did not start; using xterm.js', e); startupNote = 'wterm did not start: using the standard terminal'; term = null; }
}
let suppressXtermFocus = 0;
function openOsc8Link(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  const shown = u.href;
  confirmAction({mutates: false, title: 'Open link?', message: `A program in this terminal linked to:\n${shown}`, ok: 'Open'}).then(ok => {
    if (ok) window.open(shown, '_blank', 'noopener,noreferrer');
  });
}
$('term').addEventListener('click', e => {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a) return;
  e.preventDefault(); e.stopPropagation();
  openOsc8Link(a.getAttribute('href'));
}, true);
if (!term) {
  term = new Terminal({
    cols: 80, rows: 24, scrollback: 10000, allowProposedApi: true,
    fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: state.fontSize, cursorBlink: true,
    linkHandler: {
      activate(_ev, uri) { openOsc8Link(uri); },
    },
  });
  fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open($('term'));
  // xterm also uses this option for wheel input sent to programs. Set it before the original
  // event reaches xterm's viewport, and use normal sensitivity for program input and modifiers.
  $('term').addEventListener('wheel', ev => {
    const buffer = term.buffer.active;
    const history = ev.isTrusted && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey &&
      buffer.type === 'normal' && buffer.baseY > 0 && term.modes.mouseTrackingMode === 'none';
    term.options.scrollSensitivity = history ? WHEEL_SPEEDS[state.wheelSpeed] : 1;
  }, {capture: true, passive: true});
  // Rex's own terminal answers programs' queries; this one must not, or the reply would be typed.
  for (const id of [{final:'c'},{prefix:'>',final:'c'},{prefix:'=',final:'c'},{final:'n'},{prefix:'?',final:'n'},
    {intermediates:'$',final:'p'},{prefix:'?',intermediates:'$',final:'p'},{prefix:'>',final:'q'},{final:'t'},{prefix:'?',final:'u'}])
    term.parser.registerCsiHandler(id, () => true);
  // Enabling focus reporting (CSI ? 1004 h) makes xterm.js emit an immediate \x1b[I or \x1b[O
  // reply while output is being processed; drop that output-triggered reply while still allowing
  // xterm.js to toggle the mode (return false).
  term.parser.registerCsiHandler({prefix: '?', final: 'h'}, params => {
    for (let i = 0; i < params.length; i++) {
      if (params[i] === 1004) {
        suppressXtermFocus++;
        queueMicrotask(() => { suppressXtermFocus = Math.max(0, suppressXtermFocus - 1); });
        break;
      }
    }
    return false;
  });
  term.parser.registerDcsHandler({intermediates:'$', final:'q'}, () => true);
  for (const n of [4, 10, 11, 12]) term.parser.registerOscHandler(n, data => data.includes('?'));
}


// Nothing goes out on a token-mode connection before its first message showed it is rweb (`connect`).
const writes = new Set(['in', 'key', 'paste', 'fit', 'term_action', 'ul', 'new_session', 'new_terminal', 'rename_session', 'rename_block', 'destroy_session', 'close_block', 'focus_block', 'focus_window', 'split', 'resize_split', 'size_pane', 'move_pane', 'swap_panes', 'move_tab', 'float', 'float_new', 'layer', 'place_layer']);
function bridgeAvailable() { return state.ws?.readyState === 1 && state.linkChecked && link.healthy; }
function available() { return bridgeAvailable() && state.rexUp === true; }
function canManage() { return available() && !state.observe; }
function canEditHosts() { return state.manageHosts && bridgeAvailable() && !state.observe && !state.locked; }
function hostId(host) { return host?.id ?? host?.name; }
function hostById(id) { return id == null ? undefined : state.hosts.find(host => hostId(host) === id); }
function hostLabel(id) { return hostById(id)?.name || id; }
function sessionOnline(id) {
  if (!state.hosts.length || !id) return true;
  if (!multiHost()) return !state.hosts[0].down;
  const s = state.tree.find(s => s.id === id);
  const host = hostById(s?.host);
  return !!host && !host.down;
}
function localFiles() {
  return !multiHost() || currentInfo()?.s.host === hostId(state.hosts[0]);
}
function send(obj) {
  if (obj.t.startsWith('host_') && !canEditHosts()) return false;
  if (writes.has(obj.t) && obj.t !== 'new_session' && !sessionOnline(obj.session || state.current?.session)) {
    notice('Host unavailable: not sent'); return false;
  }
  if (writes.has(obj.t) && !canManage()) { state.pendingNew = null; notice(whyNot()); return false; }
  if (state.ws?.readyState !== 1 || !state.linkChecked) return false;
  state.ws.send(JSON.stringify(obj)); return true;
}
// View only is a promise not to type: the bridge starts each connection writable, so the choice is kept
// for this tab and holds from the first frame of a new connection, before the bridge has answered.
try { state.wantObserve = sessionStorage.getItem('rweb.observe') === '1'; } catch {}
function toggleObserve() {
  if (state.locked) return;
  const on = !state.observe;
  if (!send({t: 'observe', on})) return;
  state.wantObserve = on;
  try { sessionStorage.setItem('rweb.observe', on ? '1' : '0'); } catch {}
}
// `opened`: the bridge has said it shows state.current (an `opened` for it arrived). Until then the
// bridge may still be on the terminal shown before, so nothing is typed and its output is not drawn.
function ready() { return !!state.current && state.opened; }
// Wait for the bridge to confirm an alert or multi-host switch before sending input.
function canType() { return !!state.current && sessionOnline(state.current.session) && ((!multiHost() && !state.openedFromAlert) || state.opened) && canManage(); }
// Why typing was refused, for the notice.
function whyNot() {
  if (!available() || !sessionOnline(state.current?.session)) return 'Not connected: not sent';
  return state.observe ? 'View only: not sent' : 'Waiting for the selected terminal';
}

function syncLatchButtons() {
  for (const b of document.querySelectorAll('#keys [data-latch]')) {
    const m = b.dataset.latch;
    b.setAttribute('aria-pressed', String(Boolean(state.latched[m] || state.heldMods[m] > 0)));
  }
}
function activeMods() {
  return {
    ctrl: Boolean(state.latched.ctrl || state.heldMods.ctrl > 0),
    alt: Boolean(state.latched.alt || state.heldMods.alt > 0),
    shift: Boolean(state.latched.shift || state.heldMods.shift > 0),
    super: Boolean(state.latched.super || state.heldMods.super > 0),
  };
}
function clearLatched() {
  state.latched = {ctrl: false, alt: false, shift: false, super: false};
  syncLatchButtons();
}

// A software keyboard commits text without a physical key event. Forward a single
// latched key through Rex so traditional and enhanced keyboard modes both work.
function sendSoftChord(text, key = K.keyFromText(text)) {
  const mods = activeMods();
  if (!Object.values(mods).some(Boolean)) return false;
  if (!key) return false;
  if (!canType()) { if (state.current) notice(whyNot()); return true; }
  const typed = mods.shift ? K.keyText(key, true) : text;
  const chord = K.syntheticKey(key, mods, typed);
  showInput(); state.lastKeyAt = Date.now(); clearAlert(state.current.session, state.current.block);
  send({t: 'key', key: chord});
  send({t: 'key', key: {...chord, action: 'release'}});
  markHeldChordsUsed(); clearLatched();
  return true;
}

// Pastes, mouse reports and keys xterm.js encodes come through onData. On a touch device typed
// text does not (see the soft keyboard below).
const PASSIVE_INPUT_RE = /^(?:\x1b\[[IO]|\x1b\[<35;[0-9;]+[Mm])+$/;
term.onData(d => {
  if (suppressXtermFocus > 0 && (d === '\x1b[I' || d === '\x1b[O')) return;
  d = K.stripReplies(d);                    // never type a terminal's answer to a program's question
  if (!d) return;
  if (!canType()) { if (state.current && !PASSIVE_INPUT_RE.test(d)) notice(whyNot()); return; }
  if (d === '\r') softReset();                       // a new line starts: forget what was typed
  const key = d === '\r' ? 'enter' : d === '\x7f' ? 'backspace' : '';
  if (key && sendSoftChord('', key)) return;
  if (!PASSIVE_INPUT_RE.test(d)) { state.lastKeyAt = Date.now(); clearAlert(state.current.session, state.current.block); }
  send({t: 'in', d});
});
term.onBinary(d => { d = K.stripReplies(d); if (d && canType()) send({t: 'in', d}); });

// ---- pastes ----
// Every paste goes to Rex as a paste ({t: 'paste'}), never as typed input, and without ESC or C1
// controls (keys.js `cleanPaste`): a pasted text that carried its own "end of paste" would otherwise
// have the rest typed as commands. Neither terminal's own paste handling runs: these listeners sit on
// the terminal's container in the capture phase, so they see the events before anything inside it
// and stop them there. wterm's other way in (a paste arriving as an input event) comes here through
// the hook set up where wterm starts (`wtermPaste`).
// A paste over the bridge's limit is refused here with a notice: sent, it would close the connection.
// A paste with line ends into a program that has not turned on bracketed paste would run line by
// line: the bridge refuses it (`confirm_multiline`) and the page asks first (`askMultiline`). The text
// is kept for that question only until it is answered, the terminal changes, or a few seconds pass.
// A paste that had to wait (for the clipboard, for the Paste box) comes with the view it was asked in
// (`held`, from `holdView`) and is sent only if that is still the view on screen; every paste names
// its terminal, and the bridge refuses one that is not for the terminal it has open.
const multi = {pending: null, timer: 0};
function forgetPaste() { multi.pending = null; clearTimeout(multi.timer); }
function holdView() { const v = K.holdView(state.current, state.viewGen); return v && {...v, open: state.openGen}; }
function stillView(held) { return K.stillView(held, state.current, state.viewGen); }
// The same terminal, never left, though the connection may have dropped and come back since. For what the
// person has in hand (a draft, a picked file, an open picker) and sends themselves; what was waiting for
// an answer from the old connection needs `stillView`.
function sameView(held) { return !!held && held.open === state.openGen && sameTerm(held, state.current); }
const VIEW_CHANGED = 'Not sent: the terminal on screen changed';
function sendPaste(text, held) {
  const d = K.cleanPaste(text || '');
  if (!d) return;
  if (held !== undefined && !stillView(held)) { notice(VIEW_CHANGED); return; }
  if (!canType()) { if (state.current) notice(whyNot()); return; }
  const view = held || holdView();
  const tooLong = K.pasteRefusal(d, view);
  if (tooLong) { notice(tooLong); return; }
  if (soft.on) softReset();
  if (/[\r\n]/.test(d)) {
    forgetPaste();
    multi.pending = {d, view};
    multi.timer = setTimeout(forgetPaste, 15000);
  }
  showInput(); state.lastKeyAt = Date.now();
  clearAlert(view.session, view.block);
  send({t: 'paste', d, session: view.session, block: view.block});
}
wtermPaste = sendPaste;
async function askMultiline(msg) {
  const p = multi.pending, dlg = $('mldlg'); forgetPaste();
  if (!p || !stillView(p.view)) { notice(msg || 'Paste not sent'); return; }
  if (dlg.open) { notice('Paste not sent: answer the open question first'); return; }
  const v = K.pastePreview(p.d);
  const r = await dialogResult(dlg, done => {
    $('ml-msg').textContent = `This text has ${v.lines} line${v.lines === 1 ? '' : 's'}. The program in this terminal has not turned on bracketed paste, so each line may run as soon as it arrives.`;
    $('ml-text').textContent = v.shown;
    $('ml-text').scrollTop = 0;
    $('ml-note').textContent = v.cut ? `Showing the first ${K.PREVIEW_MAX_CHARS.toLocaleString('en')} of ${v.chars.toLocaleString('en')} characters.` : '';
    $('ml-note').hidden = !v.cut;
    $('ml-cancel').onclick = () => done(null);
    dlg.querySelector('form').onsubmit = e => { e.preventDefault(); done('yes'); };
    return $('ml-cancel');
  });
  if (r !== 'yes') return;
  if (!sameView(p.view)) { notice(VIEW_CHANGED); return; }
  if (!canType()) { notice(whyNot()); return; }
  send({t: 'paste', d: p.d, force: true, session: p.view.session, block: p.view.block});
}
// An image on the clipboard (a screenshot, a copied picture) pastes as an upload: the blob goes
// through the same one-time-token upload as Upload files…, and its saved path is typed at the
// prompt. Needs the bridge started with --enable-file-transfer --upload-dir (state.canUpload).
function imageFileOf(dt) {
  if (!dt) return null;
  for (const it of dt.items || []) {
    if (it.kind === 'file' && /^image\//.test(it.type)) { const f = it.getAsFile(); if (f) return f; }
  }
  for (const f of dt.files || []) if (/^image\//.test(f.type)) return f;
  return null;
}
function sendImagePaste(file, view) {
  if (!view) view = holdView();
  if (!view) return false;
  if (!canType()) { notice(whyNot()); return true; }
  if (!localFiles()) { notice('Image uploads are only available on the bridge host'); return true; }
  if (!state.canUpload) { notice('The clipboard holds an image; uploads are off. Start rweb with --enable-file-transfer --upload-dir to paste it as a file.'); return true; }
  const name = K.pastedImageName(file, new Date());   // timestamps replace the browser's `image.png`
  const named = name === file.name ? file : new File([file], name, {type: file.type});
  xf.queue.push({file: named, term: {session: view.session, block: view.block}, view});
  pumpUploads();
  return true;
}
$('term').addEventListener('paste', e => {
  e.preventDefault(); e.stopPropagation();
  const cd = e.clipboardData;
  const text = cd?.getData('text/plain');
  if (text) return sendPaste(text);
  const img = imageFileOf(cd);
  if (img) sendImagePaste(img);
}, true);
// A soft keyboard's paste (and a drop) can come as an input event with no paste event before it.
// A replacement (a spelling suggestion) is left to the input event that follows: it replaces text
// already in the box, which only the soft-keyboard mirror and wterm's handler (both hooked) can see.
$('term').addEventListener('beforeinput', e => {
  if (!K.isPasteInput(e.inputType) || e.inputType === 'insertReplacementText') return;
  const text = e.data || (e.dataTransfer && e.dataTransfer.getData('text/plain')) || '';
  if (!text) {
    const img = e.dataTransfer && imageFileOf(e.dataTransfer);
    if (!img) return;           // nothing to take here: the input event that follows is a paste too
    e.preventDefault(); e.stopPropagation();
    return sendImagePaste(img);
  }
  e.preventDefault(); e.stopPropagation();
  sendPaste(text);
}, true);

// ---- soft keyboard ----
// Phone keyboards compose words, hold them back until you press space, and on Backspace re-open
// the word they already committed. xterm.js's overlay then shows text the shell no longer has.
// So on a touch device the page takes over: the hidden text box holds what has been typed since
// the last Enter, and every change to it is mirrored to the shell at once (delete what went,
// type what came). The shell's own echo is then the only display, as with a desktop keyboard.
const soft = {on: termKind === 'xterm' && matchMedia('(pointer: coarse)').matches, prev: '', composing: false};
function softReset() {
  soft.prev = '';
  const inp = termKind === 'wterm' && term.wt?.input;
  if (inp?.resetInputValue) inp.resetInputValue();       // keeps the placeholder a soft Backspace needs
  else if (term.textarea && term.textarea.value !== '') term.textarea.value = '';
}
// A keyboard may still hold the word being composed. Type it (to the terminal it was written for) before
// a key bar key or a switch, or the key overtakes the word and the box is left composing for good.
// Losing focus ends a composition in every browser; the keyboard stays up, as it is given back at once.
let compositionEnds = 0;
function settleComposition() {
  const inp = termKind === 'wterm' && term.wt?.input;
  if (!inp?.composing) return;
  const ta = inp.textarea, text = ta.value.replace(/\u200B/g, ''), before = compositionEnds;
  ta.blur();
  if (compositionEnds === before && text && ready() && canType()) {
    if (K.commitIsPaste(text)) sendPaste(text); else if (!sendSoftChord(text)) send({t: 'in', d: text});
  }
  inp.composing = false;
  softReset();
  ta.focus({preventScroll: true});
}
function softSync(inputType) {
  const ta = term.textarea, now = ta.value;
  const prev = soft.prev, e = K.editsBetween(prev, now);
  soft.prev = now;
  if (!e.deletes && !e.inserts) return;
  if (!canType()) { if (state.current) notice(whyNot()); return; }
  // A paste the beforeinput listener could not take, or text the keyboard committed that does not
  // look like typing (keys.js `commitIsPaste`: lines, ESC or C1, or long): it goes the paste way.
  if (K.isPasteInput(inputType) || K.commitIsPaste(e.inserts)) {
    if (e.deletes) send({t: 'in', d: '\x7f'.repeat(e.deletes)});
    return sendPaste(e.inserts);
  }
  // A soft keyboard cannot type ESC or C1 controls; any in the box came from somewhere else.
  const ins = K.cleanPaste(e.inserts);
  if (!e.deletes && !soft.composing && inputType === 'insertText' && sendSoftChord(ins)) {
    ta.value = soft.prev = prev;
    return;
  }
  state.lastKeyAt = Date.now();
  send({t: 'in', d: '\x7f'.repeat(e.deletes) + ins});
  if (!soft.composing && Array.from(now).length > 100) softReset();   // keep the text box short
}
(function installSoft() {
  if (termKind !== 'xterm') return;           // wterm does its own soft-keyboard input
  // Capture phase on the terminal's outer element: it runs before anything on the text box, so
  // xterm.js's own handlers (registered on the box earlier than we could) never see these events.
  const root = term.element;
  const only = (fn) => e => { if (e.target === term.textarea && soft.on) { e.stopPropagation(); fn(e); } };
  root.addEventListener('compositionstart', only(() => { soft.composing = true; }), true);
  root.addEventListener('compositionupdate', only(() => {}), true);
  root.addEventListener('compositionend', only(() => { soft.composing = false; }), true);
  root.addEventListener('beforeinput', only(() => {}), true);
  root.addEventListener('input', only(e => softSync(e.inputType)), true);
})();

// Physical keys go to Rex, which encodes them for the program's keyboard mode. Keys with no usable
// code (phone keyboards, input methods) are the soft keyboard's business.
const appleKeyboard = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
const clipboardKeys = new Set();
const virtualChords = new Map();
let nativePasteKey = false;
$('term').addEventListener('focusout', () => { clipboardKeys.clear(); virtualChords.clear(); nativePasteKey = false; });
// Let the browser perform ordinary paste. Do not let the renderer encode the V as
// terminal input or call preventDefault: the paste event above carries the plain text.
for (const type of ['keydown', 'keyup']) $('term').addEventListener(type, e => {
  if (e.isComposing || e.code !== 'KeyV') return;
  const paste = !e.shiftKey && !e.altKey && (e.metaKey && !e.ctrlKey || !appleKeyboard && e.ctrlKey && !e.metaKey);
  if (type === 'keydown') nativePasteKey = paste;
  if (nativePasteKey) e.stopImmediatePropagation();
  if (type === 'keyup') nativePasteKey = false;
}, true);
// A pointer selection in wterm can leave keyboard focus on the page body.
// Never use a renderer's retained selection to claim a shortcut outside its pane.
document.addEventListener('keydown', e => {
  if (e.target !== document.body || !ready() || document.querySelector('dialog[open]') ||
      e.isComposing || e.altKey || e.ctrlKey === e.metaKey || e.key.toLowerCase() !== 'c') return;
  const sel = window.getSelection(), root = $('term');
  if (!sel || sel.isCollapsed || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return;
  const text = term.selectionText?.() || sel.toString();
  if (!text) return;
  e.preventDefault();
  if (!e.repeat) copyToClipboard(text).catch(() => notice('Copy was refused. Use Copy text in the terminal menu.'));
});
function clipboardShortcut(e) {
  if (e.type === 'keyup' && clipboardKeys.delete(e.code)) return true;
  if (e.type !== 'keydown' || e.altKey || e.ctrlKey === e.metaKey) return false;
  const key = e.key.toLowerCase();
  if (key === 'v' && e.shiftKey) {
    if (!e.repeat) doPaste();
  } else if (key === 'c') {
    const native = window.getSelection();
    const local = native && $('term').contains(native.anchorNode) && $('term').contains(native.focusNode);
    const selected = term.getSelection ? term.getSelection() : (term.selectionText() || (local ? native.toString() : ''));
    if (!selected && !e.shiftKey && !e.metaKey) return false;  // Ctrl+C interrupts the foreground program.
    if (!e.repeat && selected) copyToClipboard(selected).catch(() => notice('Copy was refused. Use Copy text in the terminal menu.'));
  } else return false;
  // Both halves of a swallowed chord stay swallowed: a release for a press that was never
  // sent reaches the remote program as an unmatched key (the copy loop in layout_test saw exactly
  // that leak as a stray `super` release after every Cmd+C, 2026-12-25).
  clipboardKeys.add(e.code); return true;
}
// Keep Tab and Escape available to terminal programs. F6 changes focus on release
// so holding it cannot cycle focus or send an unmatched key event to Rex.
const workspaceHint = 'Press F6 to move focus between the terminal and the Tools menu.';
term.textarea.setAttribute('aria-description', workspaceHint);
const rendererHint = $('term').querySelector('[id^="wterm-input-help-"]');
if (rendererHint) rendererHint.textContent = workspaceHint;
$('more').title += '. ' + workspaceHint;
for (const type of ['keydown', 'keyup']) {
  for (const target of [$('term'), $('more')]) target.addEventListener(type, e => {
    if (e.key !== 'F6' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || !state.current) return;
    if (target === $('term') && (virtualChords.has('f6') || Object.values(activeMods()).some(Boolean))) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (type === 'keyup') {
      if (target === $('more')) term.focus(); else $('more').focus();
    }
  }, true);
}
term.attachCustomKeyEventHandler(terminalKey);
function terminalKey(e) {
  if (e.type !== 'keydown' && e.type !== 'keyup') return false;
  const deviceMods = {shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, super: e.metaKey};
  const key = K.snake(e.code || '') || (e.ctrlKey || e.altKey || e.metaKey ? K.keyFromText(e.key) : '');
  const softKey = e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || !key;
  if (softKey) { state.soft = true; if (!e.code && termKind === 'xterm') soft.on = true; }
  const previous = virtualChords.get(key);
  if (e.type === 'keyup') virtualChords.delete(key);
  const virtual = activeMods();
  const hasVirtual = Object.values(virtual).some(Boolean);
  const modified = previous || hasVirtual || Object.values(deviceMods).some(Boolean);
  if (soft.on && e.type === 'keydown' && (softKey || !modified)) {
    // Backspace: with text in the box the input event does the deleting; with none, xterm sends DEL.
    if (e.key === 'Backspace') return term.textarea.value.length === 0;
    if (e.key === 'Enter') return true;               // xterm sends the line end, and the box is cleared
    if (softKey) return false;                          // everything else is the input event's job
  }
  if (softKey) return true;
  if (state.soft && !modified && (e.key === 'Enter' || e.key === 'Backspace')) return true;
  if (!previous && clipboardShortcut(e)) { e.preventDefault(); return false; }
  // Ctrl+Alt+arrow moves focus; Ctrl+Alt+Shift+arrow swaps with the pane that way (0.6.0 C2).
  if (!previous && split.live && e.ctrlKey && e.altKey && !e.metaKey && /^Arrow/.test(e.key)) {
    if (e.type === 'keydown') {
      const dir = e.key.slice(5).toLowerCase();
      if (e.shiftKey) splitSwap(dir); else splitMove(dir);
    }
    e.preventDefault(); return false;
  }
  const isModifier = ['Alt', 'AltGraph', 'Control', 'Meta', 'Shift'].includes(e.key);
  if (!canType()) { if (e.type === 'keydown' && state.current && !isModifier) notice(whyNot()); return false; }
  const action = e.type === 'keyup' ? 'release' : (e.repeat ? 'repeat' : 'press');
  let chord = previous;
  if (!chord) {
    const useVirtual = action === 'press' && !isModifier && hasVirtual;
    const mods = useVirtual ? K.mergeKeyMods(deviceMods, virtual).mods : deviceMods;
    let text = Array.from(e.key).length === 1 && e.key.codePointAt(0) >= 32 && e.key.codePointAt(0) !== 127 ? e.key : '';
    // Control can hide the printable key or combine with an Option-translated glyph.
    // Use the physical ASCII key if Safari did not supply a usable layout character.
    if (e.ctrlKey && (!text || (e.altKey && !/^[\x20-\x7e]$/.test(text)))) text = K.keyText(key, e.shiftKey);
    if (useVirtual) {
      const typed = virtual.shift && !e.shiftKey && text ? (K.keyText(K.keyFromText(text), true) || text.toUpperCase()) : text;
      chord = K.syntheticKey(key, mods, typed);
      virtualChords.set(key, chord);
      markHeldChordsUsed(); clearLatched();
    } else chord = K.keyObject(key, mods, action, mods.super ? '' : text, e.key);
  }
  if (action !== 'release' && !isModifier) showInput();
  if (action !== 'release') { state.lastKeyAt = Date.now(); clearAlert(state.current.session, state.current.block); }
  send({t: 'key', key: {...chord, action}});
  e.preventDefault();
  return false;
}
// Selecting text, or a click beside the text, leaves the keyboard with the page body. What is typed next
// is still for the terminal that had it, until something else takes the focus.
let termHadFocus = false;
document.addEventListener('focusin', e => { termHadFocus = $('term').contains(e.target); });
document.addEventListener('keydown', e => {
  if (e.target !== document.body || !termHadFocus || e.defaultPrevented || !state.current || popFor || $('pane').hidden ||
      document.querySelector('dialog[open]') || e.key === 'F6' || ['Alt', 'AltGraph', 'Control', 'Meta', 'Shift'].includes(e.key)) return;
  if (e.metaKey || e.ctrlKey && e.key.toLowerCase() === 'v') {      // the browser's own, but a paste needs a target
    if (e.key.toLowerCase() === 'v') term.focus();
    return;
  }
  // Text selected outside the terminal is the browser's to copy.
  if (e.ctrlKey && e.key.toLowerCase() === 'c' && !window.getSelection()?.isCollapsed) return;
  term.focus();
  terminalKey(e);
});
$('stage').addEventListener('click', e => { if (e.target === $('stage')) term.focus(); });

// ---- layout: draw at Rex's size and shrink to fit; Rex's size changes only when asked ----
// Like Ovis: on a touch screen the text keeps the size chosen with +/- and Rex's terminal is resized to
// fit the screen (it changes for everyone viewing it). Elsewhere, and when switched off in the menu,
// Rex's size is kept and wterm shrinks its text to fit instead.
const COARSE = matchMedia('(pointer: coarse)');
function isTouchClick(event) {
  // WebKit can report a synthesized touch click as a mouse event.
  return event.detail > 0 && (event.pointerType === 'touch' || event.pointerType === 'pen' || COARSE.matches);
}
function autoFitOn() { return LS.get('autofit', COARSE.matches) === true && termKind === 'wterm'; }
let fitTimer = 0, lastFit = '', refitAt = 0;
// This window was drawn as a split here and is one pane only for now (the keyboard took the room, the screen
// turned, a pane is enlarged). Resizing that pane in Rex would leave a split too uneven to draw again.
function splitReturns() {
  const sw = split.fitted && !isPhone() && layoutSetting() !== 'one' ? splitWindow() : null;
  return !!sw?.w && split.fitted === JSON.stringify([sw.info.s.id, sw.w.id]) && K.splitPanes(sw.w).tiled.length + K.splitPanes(sw.w).floating.length > 1;
}
// Another client (Rex on the desktop, most often) may have sized the terminal since it was fitted here. It is
// fitted again when the person is back at this page, not at once: two pages would resize it in turns.
function refit() {
  if (!autoFitOn() || !lastFit || lastFit === state.cols + 'x' + state.rows || Date.now() - refitAt < 2000) return;
  refitAt = Date.now(); lastFit = ''; scheduleFit();
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refit(); });
for (const id of ['stage', 'keys']) $(id).addEventListener('pointerdown', refit, {capture: true, passive: true});
function scheduleFit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (!autoFitOn() || split.live || splitReturns() || !ready() || !canManage() || document.visibilityState !== 'visible') return;
    if (window.visualViewport && visualViewport.scale !== 1) return;  // magnification is local
    const stage = $('stage'); if ($('pane').hidden) return;
    const d = term.proposeDimensions(stage.clientWidth - 2, stage.clientHeight);
    if (!d || (d.cols === state.cols && d.rows === state.rows)) return;
    const key = d.cols + 'x' + d.rows; if (key === lastFit) return;     // asked already; do not repeat
    lastFit = key; send({t: 'fit', cols: d.cols, rows: d.rows, session: state.current.session, block: state.current.block});
  }, 350);
}
function layout() {
  const stage = $('stage');
  if ($('pane').hidden) return;
  if (split.live && split.body) {
    // A pane of a live split: drawn at Rex's size, the font fitted to its box (never resized from here).
    term.fitFont(state.fontSize, split.body.w, split.body.h);
    for (const v of split.views.values()) fitPaneView(v);
    return;
  }
  if (autoFitOn() && splitReturns()) {
    // Its split comes back when the keyboard closes or the screen turns: until then only the width is fitted.
    $('term').style.transform = ''; term.fitFont(state.fontSize, stage.clientWidth - 2);
    requestAnimationFrame(() => { if (splitReturns() && !split.live) term.followCursor(); });
    return;
  }
  if (autoFitOn()) { $('term').style.transform = ''; term.setFontPx(state.fontSize); scheduleFit(); return; }
  if (termKind === 'wterm') {
    // No CSS scaling for wterm (it would break its cell measuring and typing overlay): the font shrinks instead.
    $('term').style.transform = '';
    term.fitFont(state.fontSize, stage.clientWidth - 2, stage.clientHeight);
    return;
  }
  const screen = term.element && term.element.querySelector('.xterm-screen');
  if (!screen) return;
  const scale = K.fitScale(stage.clientWidth, screen.offsetWidth);
  $('term').style.transform = scale < 1 ? `scale(${scale})` : '';
}
new ResizeObserver(() => { renderSplit(); layout(); }).observe($('stage'));
// Toasts keep clear of the key bar and the banner, which they would otherwise cover (app.css).
for (const [id, name] of [['keys', '--keys-height'], ['banner', '--banner-height']])
  new ResizeObserver(() => document.documentElement.style.setProperty(name, $(id).offsetHeight + 'px')).observe($(id));

// The visible height changes when a soft keyboard opens: follow it so the cursor stays in view.
// Not while a key bar or joystick gesture is in progress: the reflow moves the pressed control
// under the finger, which cancels the tap on the key bar and makes the captured joystick read the
// moved centre as a drag into a wrong arrow. Hold the height; catch up when the gesture ends.
let viewportPending = false;
let pasteDown = null;
let gestureBusy = () => false;
function followViewport() {
  const vv = window.visualViewport;
  if (vv && vv.scale !== 1) return;  // let the browser pan the magnified page
  if (vv && gestureBusy()) { viewportPending = true; return; }
  const root = document.documentElement, height = vv ? Math.round(vv.height) : innerHeight;
  root.style.setProperty('--vh', height + 'px');
  if (!vv) return;
  root.style.setProperty('--viewport-bottom', Math.max(0, innerHeight - vv.offsetTop - height) + 'px');
  const field = document.activeElement, settings = $('settings-body');
  if (root.dataset.view === 'phone' && field instanceof HTMLInputElement && settings.contains(field)) {
    // The keyboard shrinks the sheet. Bring the focused field back into its own scroller.
    const bounds = field.getBoundingClientRect(), area = settings.getBoundingClientRect();
    if (bounds.bottom > area.bottom) settings.scrollTop += bounds.bottom - area.bottom + 8;
    else if (bounds.top < area.top) settings.scrollTop += bounds.top - area.top - 8;
    return;
  }
  scrollTo(0, 0);
}
function catchUpViewport() {
  if (!viewportPending) return;
  viewportPending = false;
  followViewport();
}
if (window.visualViewport) { visualViewport.addEventListener('resize', followViewport); visualViewport.addEventListener('scroll', followViewport); }
followViewport();

const PREFERS_LIGHT = matchMedia('(prefers-color-scheme: light)');
const XTERM_ANSI = ['black','red','green','yellow','blue','magenta','cyan','white','brightBlack','brightRed','brightGreen','brightYellow','brightBlue','brightMagenta','brightCyan','brightWhite'];
function applyChromePalette(p) {
  const r = document.documentElement;
  r.setAttribute('data-scheme', p.scheme);
  const vars = {
    '--canvas': p.canvas, '--panel': p.panel, '--panel-subtle': p.panelSubtle, '--raised': p.raised,
    '--term-bg': p.termBg, '--term-fg': p.termFg, '--term-cursor': p.termCursor,
    '--line-subtle': p.lineSubtle, '--line': p.line,
    '--control': p.control, '--control-hover': p.controlHover, '--control-active': p.controlActive,
    '--fg': p.fg, '--dim': p.dim, '--dim-2': p.dim2,
    '--accent': p.accent, '--accent-solid': p.accentSolid, '--accent-on-solid': p.accentOnSolid, '--accent-container': p.accentContainer,
    '--good': p.good, '--warn': p.warn, '--bad': p.bad,
    '--banner-bg': p.bannerBg, '--banner-fg': p.bannerFg, '--banner-line': p.bannerLine,
    '--bad-banner-bg': p.badBannerBg, '--bad-banner-fg': p.badBannerFg, '--bad-banner-line': p.badBannerLine,
    '--selection-bg': p.selectionBg,
  };
  for (const [k, v] of Object.entries(vars)) r.style.setProperty(k, v);
  $('theme-color').setAttribute('content', p.panelSubtle);
  if (termKind === 'wterm') {
    state.termTheme = {
      foreground: p.termFg, background: p.termBg, cursor: p.termCursor,
      palette: p.palette.map((c, i) => `${i}=${String(c).replace(/^#/, '')}`),
    };
    term.options.theme = state.termTheme;
    for (const v of split.views.values()) if (v.term) v.term.options.theme = state.termTheme;
  } else {
    const xt = {foreground: p.termFg, background: p.termBg, cursor: p.termCursor, selectionBackground: p.selectionBg};
    p.palette.forEach((c, i) => { if (XTERM_ANSI[i]) xt[XTERM_ANSI[i]] = c; });
    term.options.theme = xt;
  }
}
function applyActiveTheme() {
  const fallback = PREFERS_LIGHT.matches ? 'merino-light' : 'merino-dark';
  const p = state.themeMode === 'rex'
    ? K.deriveRexChrome(state.rexTheme, fallback)
    : K.REX_THEMES[state.themeMode] || K.REX_THEMES[fallback];
  applyChromePalette(p);
}
function applyTheme(t) {
  state.rexTheme = t;
  if (state.themeMode === 'rex') applyActiveTheme();
}
if (PREFERS_LIGHT.addEventListener) PREFERS_LIGHT.addEventListener('change', () => { if (state.themeMode === 'rex' && !state.rexTheme) applyActiveTheme(); });
applyActiveTheme();

function setFontSize(n) {
  state.fontSize = K.clampFont(n); LS.set('fontSize', state.fontSize);
  if (termKind === 'xterm') term.options.fontSize = state.fontSize;
  lastFit = '';
  requestAnimationFrame(layout);
  const el = $('font-now'); if (el) el.textContent = state.fontSize + ' px';
}

// ---- status and alerts ----
const ALERT_CLICK_GUARD_MS = 600;
function hideNotice() {
  const n = $('notice');
  n.hidden = true;
  n.classList.remove('alert-toast');
  n.replaceChildren();
  clearTimeout(notice.t);
}
// A modal dialog covers the page and everything in it, so a notice raised under one is shown inside it.
function homeNotice() {
  const dialogs = [...document.querySelectorAll('dialog[open]')], home = dialogs.at(-1) || document.body;
  if ($('notice').parentNode !== home) home.append($('notice'));
}
document.addEventListener('close', e => { if (e.target.contains($('notice'))) homeNotice(); }, true);
function notice(text) {
  homeNotice();
  const n = $('notice');
  n.classList.remove('alert-toast');
  n.replaceChildren(document.createTextNode(text));
  n.hidden = false;
  clearTimeout(notice.t);
  notice.t = setTimeout(hideNotice, 4500);
}
// Distinct, rweb-framed toast for terminal alerts: top-anchored, explicit Open button, and ignores
// clicks for ALERT_CLICK_GUARD_MS after appearing or changing so background output cannot hijack a
// click into an attacker's terminal.
function alertNotice(summary, onOpen) {
  if ($('notice').parentNode !== document.body) document.body.append($('notice'));   // not over a question
  const n = $('notice');
  const shownAt = Date.now();
  n.classList.add('alert-toast');
  const body = el('div', 'alert-body');
  body.append(el('span', 'alert-head', `Terminal alert \u00b7 ${summary.where}`));
  body.append(el('span', 'alert-msg', summary.body));
  const btn = el('button', 'alert-open', 'Open');
  btn.type = 'button';
  btn.onclick = () => {
    if (Date.now() - shownAt < ALERT_CLICK_GUARD_MS) return;
    hideNotice();
    onOpen();
  };
  n.replaceChildren(body, btn);
  n.hidden = false;
  clearTimeout(notice.t);
  notice.t = setTimeout(hideNotice, 4500);
}

// Synthesized chime via Web Audio API: zero audio files, works under the page's strict CSP.
// Unlocked on the first user gesture or when Alert sound is toggled on.
let audioCtx = null;
function ensureAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) { try { audioCtx = new AC(); } catch { return null; } }
  if (audioCtx.state === 'suspended') { try { audioCtx.resume().catch(() => {}); } catch {} }
  return audioCtx;
}
function unlockAudioOnce() { if (state.alertSound) ensureAudio(); }
document.addEventListener('pointerdown', unlockAudioOnce, {passive: true});
document.addEventListener('keydown', unlockAudioOnce, {passive: true});

function playAlertChime(kind) {
  const ctx = ensureAudio();
  if (!ctx || ctx.state !== 'running') return;
  try {
    const now = ctx.currentTime;
    const notes = kind === 'error' ? [[440, 0, 0.14], [329.63, 0.12, 0.16]]
      : kind === 'bell' ? [[493.88, 0, 0.18]]
      : [[523.25, 0, 0.13], [659.25, 0.11, 0.18]];
    const peak = kind === 'bell' ? 0.11 : 0.14;
    for (const [freq, off, dur] of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + off);
      gain.gain.setValueAtTime(0.0001, now + off);
      gain.gain.linearRampToValueAtTime(peak, now + off + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + off + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + off);
      osc.stop(now + off + dur + 0.02);
    }
  } catch {}
}

function termLabels(session, block) {
  for (const s of state.tree) if (s.id === session) {
    const b = s.blocks.find(x => x.id === block);
    return {session: sessionPath(s), block: b ? b.label : ''};
  }
  return {session: '', block: ''};
}

function hostName() {
  // Loopback tunnels commonly differ only by port. Do not display or save the token path.
  return (multiHost() && (hostLabel(currentInfo()?.s.host) || browsingHost()?.name)) || state.hostAlias || K.hostLabel(location.hostname) || location.host;
}
function renderHost() {
  const host = hostName();
  const info = currentInfo();
  $('list-title').textContent = host;
  // The desktop crumb's title carries the host now; the subtitle carries the session.
  $('ph-host').textContent = info ? host : '';
  $('crumb-details').querySelector('.terminal-context').title = info ? `${host} / ${info.s.label}` : host;
}
function actionable(a) { return !!a && (a.kind === 'error' || a.kind === 'blocked'); }
function updateTitleAndAlertDots() {
  const info = currentInfo();
  const names = info ? {session: info.s.label, block: info.b.label} : null;
  document.title = K.pageTitle(names, [...state.alerts.values()].filter(actionable).length) + ' · ' + hostName();
  let otherAlert = false;
  for (const a of state.alerts.values()) {
    if (!sameTerm(a, state.current)) { otherAlert = true; break; }
  }
  const menu = $('menu');
  if (menu) {
    menu.classList.toggle('has-alert', otherAlert);
    const label = isPhone() ? 'Back to sessions' : 'Sessions and terminals';
    menu.setAttribute('aria-label', label + (otherAlert ? ' (terminal alerts)' : ''));
  }
}

let alertRenderRaf = 0;
function scheduleAlertRender() {
  if (alertRenderRaf) return;
  alertRenderRaf = requestAnimationFrame(() => {
    alertRenderRaf = 0;
    renderTree(); renderCrumb(); updateTitleAndAlertDots();
  });
}

function clearAlert(session, block, resolved = false) {
  const key = K.alertKey(session, block);
  if (!resolved && actionable(state.alerts.get(key))) return;
  if (!state.alerts.delete(key)) return;
  scheduleAlertRender();
}

function clearAllAlerts() {
  state.attentionSnapshot = false; state.attentionPending = true; state.attentionPartial = false;
  state.alerts.clear(); state.paneStates.clear();
  scheduleAlertRender();
}

function knownInTree(session, block) {
  return state.tree.some(s => s.id === session && s.blocks.some(b => b.id === block));
}

function pruneAlerts() {
  for (const [key, p] of state.paneStates) if (!knownInTree(p.session, p.block)) state.paneStates.delete(key);
  if (!state.alerts.size) return;
  let changed = false;
  for (const [key, a] of state.alerts) {
    if (!knownInTree(a.session, a.block)) { state.alerts.delete(key); changed = true; }
  }
  if (changed) updateTitleAndAlertDots();
}

function fireDesktopNotification(a, summary) {
  if (!state.alertNotify || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(summary.title, {
      body: summary.body,
      tag: 'rweb:' + K.alertKey(a.session, a.block),
      renotify: true,
      silent: state.alertSound,
    });
    n.onclick = () => {
      try { window.focus(); } catch {}
      openAlert(a);
      try { n.close(); } catch {}
    };
  } catch {}
}

function storeAlert(m, summary) {
  state.alerts.set(K.alertKey(m.session, m.block), {
    session: m.session, block: m.block, kind: m.kind, detail: m.detail || null,
    title: summary.title, body: summary.body,
  });
}
function reconcileAttention(m) {
  if (!Array.isArray(m.items)) return;
  state.attentionSnapshot = true; state.attentionPending = m.pending === true; state.attentionPartial = m.truncated === true;
  state.paneStates.clear();
  for (const p of Array.isArray(m.statuses) ? m.statuses : []) {
    if (!p || !p.session || !p.block) continue;
    if (!['blocked', 'error', 'working', 'done', 'passed', 'failed'].includes(p.state)) continue;
    if (['passed', 'failed'].includes(p.state) && (!Number.isSafeInteger(p.exit_code) || (p.state === 'passed') !== (p.exit_code === 0))) continue;
    state.paneStates.set(K.alertKey(p.session, p.block), p);
  }
  for (const [key, a] of state.alerts) if (actionable(a)) state.alerts.delete(key);
  for (const a of m.items) {
    if (!actionable(a) || !a.session || !a.block) continue;
    storeAlert(a, K.alertSummary(a, termLabels(a.session, a.block)));
  }
  scheduleAlertRender();
}
// Track which panes are currently visible in this window (focused + live split panes) and in any
// other visible same-origin rweb tab/window so terminal bell notifications are suppressed for panes
// the user is already looking at.
const peerId = Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
const peerVisiblePanes = new Map();
let visiblePaneChannel = null;
function visiblePaneKeysHere() {
  const keys = [];
  if (document.visibilityState !== 'visible' || $('pane').hidden || (isPhone() && phoneScreen() !== 'term')) return keys;
  if (state.current && !$('term').hidden) keys.push(K.alertKey(state.current.session, state.current.block));
  if (split.live) {
    for (const v of split.views.values()) {
      if (!v.parked) {
        const k = K.alertKey(v.sid, v.bid);
        if (!keys.includes(k)) keys.push(k);
      }
    }
  }
  return keys;
}
function broadcastVisiblePanes() {
  if (!visiblePaneChannel) return;
  try { visiblePaneChannel.postMessage({t: 'vis', id: peerId, panes: visiblePaneKeysHere()}); } catch {}
}
function isPaneVisible(session, block) {
  const key = K.alertKey(session, block);
  if (visiblePaneKeysHere().includes(key)) return true;
  for (const panes of peerVisiblePanes.values()) if (panes.has(key)) return true;
  return false;
}
if (typeof BroadcastChannel !== 'undefined') {
  try {
    visiblePaneChannel = new BroadcastChannel('rweb-visible-panes');
    visiblePaneChannel.onmessage = ev => {
      const d = ev.data;
      if (!d || d.id === peerId) return;
      if (d.t === 'who') { broadcastVisiblePanes(); return; }
      if (d.t === 'bye') { peerVisiblePanes.delete(d.id); return; }
      if (d.t === 'vis' && Array.isArray(d.panes)) {
        if (d.panes.length) peerVisiblePanes.set(d.id, new Set(d.panes));
        else peerVisiblePanes.delete(d.id);
      }
    };
    visiblePaneChannel.postMessage({t: 'who', id: peerId});
    document.addEventListener('visibilitychange', broadcastVisiblePanes);
    window.addEventListener('pagehide', () => { try { visiblePaneChannel.postMessage({t: 'bye', id: peerId}); } catch {} });
  } catch { visiblePaneChannel = null; }
}

function openAlert(a) {
  if (knownInTree(a.session, a.block)) openBlock(a.session, a.block, false, true); else notice('That terminal has closed');
}
function onAlert(m) {
  if (!m) return;
  if (m.kind === 'reset') { clearAllAlerts(); return; }
  if (!m.session || !m.block) return;
  const key = K.alertKey(m.session, m.block);
  // A live clear can remove just one of several records for the pane. Once the
  // bridge supplies snapshots, only its reconciled state resolves a waiting pane.
  if (m.kind === 'clear') { clearAlert(m.session, m.block, !state.attentionSnapshot); return; }
  if (state.tree.length > 0 && !knownInTree(m.session, m.block)) return;
  if (m.kind === 'bell' && isPaneVisible(m.session, m.block)) return;
  const fire = K.shouldFireAlert(m.kind, {sound: state.alertSound, notify: state.alertNotify});
  if (!fire.visual) return;
  const now = Date.now();
  const allowed = K.alertCooldownOk(state.alertLastFire, key, m.kind, now);
  const summary = K.alertSummary(m, termLabels(m.session, m.block));
  // A bell can notify without replacing the reason a program is blocked. Cooldowns
  // govern interruptions, not the current status shown in the sidebar.
  if (actionable(m) ? !state.attentionSnapshot : !actionable(state.alerts.get(key))) storeAlert(m, summary);
  scheduleAlertRender();
  if (!allowed) return;
  if (!sameTerm(m, state.current)) {
    alertNotice(summary, () => openAlert(m));
  }
  if (fire.sound) playAlertChime(m.kind);
  if (fire.notify) fireDesktopNotification(m, summary);
}

async function toggleDesktopNotify() {
  if (state.alertNotify) {
    state.alertNotify = false; LS.set('alertNotify', false);
    notice('Browser notifications off');
    return;
  }
  if (typeof Notification === 'undefined') {
    notice('This browser does not support notifications.');
    return;
  }
  let perm = Notification.permission;
  if (perm === 'default') {
    try { perm = await Promise.resolve(Notification.requestPermission()); } catch { perm = 'denied'; }
  }
  if (perm === 'granted') {
    state.alertNotify = true; LS.set('alertNotify', true);
    notice('Browser notifications on');
  } else {
    state.alertNotify = false; LS.set('alertNotify', false);
    notice('Notifications are blocked in your browser settings.');
  }
}
function renderStatus() {
  if ($('find-dialog').open && !sameView(findView)) $('find-dialog').close();
  const dot = $('dot');
  let cls = 'good', label = 'connected', banner = null, bad = false;
  const waiting = state.link.phase === 'waiting';
  if (waiting) { cls = 'bad'; label = 'disconnected'; banner = K.waitText(state.link.why); bad = true; }
  else if (!state.ws || state.ws.readyState !== 1) { cls = 'warn'; label = 'reconnecting'; banner = 'Reconnecting…'; }
  else if (!link.healthy) { cls = 'warn'; label = 'connection stalled'; banner = 'Connection stalled: typing is paused until it recovers.'; }
  else if (!state.rexUp) { cls = 'bad'; label = 'Rex unreachable'; banner = 'Rex is not reachable. This page will reconnect when it is back.'; bad = true; }
  else if (state.current && !sessionOnline(state.current.session)) { cls = 'warn'; label = 'Session unavailable'; banner = state.hostLost ? `${hostLabel(state.hostLost)} is offline. This terminal reopens when it is back.` : 'The selected session is unavailable. Pick a terminal from the list.'; }
  else if (state.observe) { banner = state.locked ? 'View only (locked by the server): nothing you do here changes anything.' : 'View only: typing and changes are off.'; }
  else if (state.exited !== null) { banner = `The program in this terminal exited (${state.exited}).`; }
  dot.className = 'dot ' + cls; dot.setAttribute('aria-label', label); dot.title = label;
  dot.hidden = cls === 'good' && state.opened;
  const b = $('banner'); b.hidden = banner === null; $('banner-text').textContent = banner || ''; b.className = bad ? 'bad' : '';
  $('banner-act').hidden = !waiting;
  $('list-reconnect').hidden = !waiting;
  updateWriteDialogs();
  const rail = $('list-health'); rail.hidden = available() || !state.haveTree && !state.tree.length && !waiting;
  rail.textContent = rail.hidden ? '' : label + ' · changes not sent';
  updateControls();
  if (state.uiWritable !== canManage() || state.uiAvailable !== available()) {
    const lostWrite = state.uiWritable && !canManage();
    state.uiWritable = canManage(); state.uiAvailable = available();
    if (lostWrite) {
      dropGestures();
      closePop();
      forgetPaste(); state.pendingSize = null; state.pendingNew = null;
      state.writeGen++;
    }
    renderTree(); renderCrumb();
  }
  updateWorkspace();
  requestAnimationFrame(layout);
}

// ---- connection ----
// A phone's connection through Tailscale Serve can go silently dead. So: ask for a reply every
// 3 s, and if nothing has come back for 8 s give the socket up and open a new one at once. Typing
// is refused until something arrives, so no keystroke is sent into a dead connection.
// In token mode (an SSH tunnel) each request (loading the page, a tap on Reconnect) makes one
// connection attempt and nothing reconnects by itself: whatever answers on this origin once the
// tunnel is down may not be rweb, and would get the page's cookie (E4, M2: keys.js `linkStep`). The
// page says why it stopped and reconnects when the person taps Reconnect.
function step(ev) { const r = K.linkStep(state.link, ev, state.tokenMode); state.link = {phase: r.phase, why: r.why}; return r.act; }
function stopRetry() { clearTimeout(state.retryTimer); state.retryTimer = 0; }
function dropped(delay) {
  stopRetry();
  if (step('close') !== 'retry') { state.ws = null; link.healthy = false; renderStatus(); return; }
  if (delay > 0) {
    const ws = state.ws;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = 0;
      if (state.ws !== ws) return;
      // Token mode became known meanwhile: never a connection from a timer then.
      if (state.tokenMode) { dropped(0); return; }
      connect();
    }, delay);
    state.retry = Math.min(state.retry * 2, 4000);
  } else { state.retry = 500; connect(); }
}
// The person asked for a new connection (the banner's button, the menu's Reconnect): one attempt in
// token mode; in Tailscale mode the usual backoff follows if it fails.
function reconnectNow() {
  stopRetry(); step('ask'); state.retry = 500;
  if (state.ws) { const w = state.ws; state.ws = null; try { w.close(); } catch {} }
  interruptHostRequest(); handleUploadSocketClose();
  connect();
}
$('banner-act').onclick = $('list-reconnect').onclick = reconnectNow;
// Its first message was not rweb's (token mode): close it and show nothing it sent.
function notRweb(ws) {
  stopRetry();
  state.ws = null; try { ws.close(); } catch {}
  step('foreign'); link.healthy = false; renderStatus();
}
function connect() {
  stopRetry();
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}ws${location.search}`);
  state.ws = ws; ws.binaryType = 'arraybuffer'; state.firstCreate = null; state.rexUp = false; state.haveTree = false;
  state.manageHosts = false;
  interruptHostRequest();
  // A new connection invalidates anything that was waiting on the previous one (paste, dialogs,
  // copy/clip replies, pending terminal creation, alerts, downloads and unstarted uploads).
  // An upload PUT already in flight (`xf.xhr`) stays running so the bridge can finish saving it.
  state.opened = false; state.openedFromAlert = false; state.viewGen++; state.pendingNew = null;
  if (split.pendingSwitch) { clearTimeout(split.pendingSwitch.timer); split.pendingSwitch = null; }
  state.awaitSnapshot = false; state.scrollToBottom = true; lastFit = '';
  forgetPaste(); copyPendingView = null; if (!xf.xhr) xf.current = null; xf.dlPending = 0; clearAllAlerts();
  const mine = () => state.ws === ws;          // a socket we abandoned must not act
  // Token mode: nothing is sent (see `send`) and nothing received is used until the first message
  // passed keys.js `looksLikeRweb`.
  state.linkChecked = !state.tokenMode;
  const restore = () => { if (state.wantObserve) send({t: 'observe', on: true}); if (state.current) { startRestore(); send({t: 'open', session: state.current.session, block: state.current.block}); } };
  link.lastRx = link.since = performance.now(); link.healthy = false; renderStatus();
  ws.onopen = () => {
    if (!mine()) return;
    state.retry = 500; link.lastRx = performance.now();
    step('open');
    if (state.linkChecked) restore();
    renderStatus();
  };
  ws.onclose = () => {
    if (!mine()) return;
    link.healthy = false; interruptHostRequest(); handleUploadSocketClose(); renderStatus();
    dropped(state.retry);
  };
  ws.onmessage = ev => {
    if (!mine()) return;
    if (!state.linkChecked) {
      if (!state.tokenMode || K.looksLikeRweb(ev.data)) { state.linkChecked = true; restore(); }
      else { notRweb(ws); return; }
    }
    link.lastRx = performance.now();
    if (!link.healthy) { link.healthy = true; renderStatus(); }
    // Output is drawn only once the bridge has said it shows this page's terminal (see `ready`).
    if (typeof ev.data !== 'string') {
      if (ready()) {
        const sw = split.pendingSwitch;
        if (sw && sw.to === state.current?.block) {
          sw.frames.push(new Uint8Array(ev.data));
          sw.readyTo = true;
          tryFinishSplitSwitch(false);
        } else if (state.awaitSnapshot) {
          state.awaitSnapshot = false;
          state.scrollToBottom = false;
          term.reset();
          term.write(new Uint8Array(ev.data));
          term.scrollToBottom?.();
          requestAnimationFrame(() => term.scrollToBottom?.());
        } else {
          term.write(new Uint8Array(ev.data));
          if (!split.live && autoFitOn() && splitReturns()) requestAnimationFrame(() => term.followCursor());
          if (state.scrollToBottom) {
            state.scrollToBottom = false;
            term.scrollToBottom?.();
            requestAnimationFrame(() => term.scrollToBottom?.());
          }
        }
      }
      return;
    }
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    try { handleMessage(m); } catch (e) { if (dbgOn) dbgSend({ev: 'handler-threw', mt: m.t, msg: String(e && e.stack || e).slice(0, 300)}); }
  };
}
setInterval(() => send({t: 'ping'}), 3000);
// A browser runs a hidden page's timers as seldom as once a minute. A check that comes late has not been
// listening, so the silence is its own: ask again and give the answer its time.
const CONNECT_MAX_MS = 12000;
function lateTimer(period) {
  let last = performance.now();
  return () => { const now = performance.now(), late = now - last > period + 2000; last = now; return late; };
}
const watchLate = lateTimer(1000);
setInterval(() => {
  const ws = state.ws, late = watchLate();
  if (!ws) return;
  if (late) { link.lastRx = link.since = performance.now(); send({t: 'ping'}); return; }
  // Neither accepted nor refused (a phone that changed networks): give it up like a refused one.
  if (ws.readyState === 0 && performance.now() - link.since > CONNECT_MAX_MS) {
    state.ws = null; try { ws.close(); } catch {}
    renderStatus(); dropped(state.retry); return;
  }
  if (ws.readyState !== 1) return;
  const quiet = performance.now() - link.lastRx;
  if (quiet > 5000 && link.healthy) { link.healthy = false; renderStatus(); }
  if (quiet > 8000) {
    state.ws = null; try { ws.close(); } catch {}
    link.healthy = false; interruptHostRequest(); handleUploadSocketClose(); renderStatus();
    dropped(0);
  }
}, 1000);

function handleMessage(m) {
  switch (m.t) {
    case 'mode':
      state.tokenMode = K.tokenModeFrom(state.tokenMode, m);
      setDebug(K.debugOn(dbgAsked, m));
      state.canDownload = !!m.download; state.canUpload = !!m.upload;
      state.manageHosts = m.manage_hosts === true;
      const observe = m.observe || state.wantObserve;
      if (observe && !state.observe) stopUploadsForObserve();
      state.observe = observe; state.locked = m.locked; state.rexUp = m.rex_up;
      state.update = K.updateVersion(m); state.version = K.pageVersion(m);
      renderUpdate(); updateControls(); renderStatus(); renderSplit();
      break;
    case 'host_result': finishHostRequest(m); break;
    case 'rex': state.rexUp = m.up; if (!m.up) clearAllAlerts(); renderStatus(); if (m.up) retryOpenNow(); break;
    case 'tree': {
      state.haveTree = true;
      const prevTree = state.tree;
      noteWindow();
      const selectedHost = currentInfo()?.s.host;
      const previousHost = hostById(selectedHost);
      const previousLocal = state.hosts[0];
      state.tree = m.sessions; state.hosts = m.hosts || []; pruneAlerts();
      if (state.browseHost && !hostById(state.browseHost)) state.browseHost = null;
      const selected = hostById(selectedHost);
      if (previousHost && previousHost !== previousLocal && !selected) {
        const edit = state.hostRequest;
        showHostUnavailable(previousHost.name, edit?.action === 'edit' && edit.host === selectedHost && edit.endpointChanged);
      } else if (multiHost() && selected?.down && state.current) {
        // Its sessions leave the tree with it. Keep the terminal on screen, and open it again when it returns.
        closePop(); dropGestures(); state.hostLost = selectedHost; state.opened = false;
        notice(selected.name + ' is offline'); renderStatus();
      } else if (state.hostLost && state.current) {
        const lost = hostById(state.hostLost);
        if (!lost) showHostUnavailable('');
        else if (!lost.down && state.haveTree) {
          state.hostLost = null;
          if (knownInTree(state.current.session, state.current.block)) {
            state.scrollToBottom = state.awaitSnapshot = true;
            startRestore(); send({t: 'open', session: state.current.session, block: state.current.block});
          } else { showEmpty('That terminal was closed.'); notice('That terminal was closed.'); }
        }
        renderStatus();
      }
      renderManagedHosts();
      renderAll(); maybeRestore();
      // Thumbnails and pane sizes of terminals that are gone are dropped, so neither grows without bound.
      for (const k of [...peeks.keys()]) { let sb = null; try { sb = JSON.parse(k); } catch {} if (!Array.isArray(sb) || !knownInTree(sb[0], sb[1])) peeks.delete(k); }
      for (const key of pausedPanes.keys()) if (!knownInTree(...JSON.parse(key))) pausedPanes.delete(key);
      for (const key of split.sizes.keys()) if (!knownInTree(...JSON.parse(key))) split.sizes.delete(key);
      sizeChangedPanes();
      const pn = state.pendingNew;                               // a terminal was just added with +: switch to it
      if (pn) {
        if (Date.now() - pn.at > 5000 || pn.viewGen !== state.viewGen) {
          state.pendingNew = null;
        } else {
          const s = state.tree.find(x => x.id === pn.session);
          if (s && s.blocks.length > pn.count) {
            state.pendingNew = null;
            // A split: the pane Rex focused, which is the new one; otherwise the last terminal.
            const w = pn.anchor ? K.windowOf(s, pn.anchor) : null;
            const fresh = w && w.focused && w.focused !== pn.anchor && s.blocks.some(b => b.id === w.focused) ? w.focused : s.blocks[s.blocks.length - 1].id;
            openBlock(s.id, fresh, false, false, pn.left);
          }
        }
      } else {
        followRexFocus(prevTree);
      }
      break;
    }
    case 'session_created': {
      const first = state.firstCreate === state.viewGen && !state.current;
      state.firstCreate = null;
      if (first && typeof m.session === 'string' && typeof m.block === 'string') openBlock(m.session, m.block);
      break;
    }
    case 'opened':
      // Another terminal's (the bridge had not switched yet, or has left this one): not drawn here, and
      // nothing is typed until this terminal's own `opened` arrives.
      if (!sameTerm(m, state.current)) { state.opened = false; break; }
      const fromAlert = state.openedFromAlert;
      state.opened = true; state.openedFromAlert = false; stopRestore();
      state.info = null; renderInfo(); pollInfo();
      state.cols = m.cols; state.rows = m.rows; state.historyRows = m.history_rows;
      state.exited = (m.exited !== undefined && m.exited !== null) ? m.exited : null;
      $('empty').hidden = true; $('pane').hidden = false; $('keys').hidden = false;
      renderPhoneChrome();
      split.sizes.set(K.alertKey(m.session, m.block), {cols: m.cols, rows: m.rows});
      if (split.pendingSwitch && split.pendingSwitch.to === m.block) {
        split.pendingSwitch.cols = m.cols; split.pendingSwitch.rows = m.rows;
      } else {
        term.resize(m.cols, m.rows);
      }
      renderSplit(); layout(); updateControls(); renderStatus();
      // Once per open: the bridge also says `opened` with every redraw and resize.
      if (state.focusOpened && !fromAlert) focusTerm();
      state.focusOpened = false;
      pumpUploads(); resumeFiles();
      break;
    case 'peek': if (typeof m.session === 'string' && typeof m.block === 'string') showPeek(m); break;
    case 'theme': if (ready()) applyTheme(m); break;
    case 'info':
      if (ready() && K.aboutTerm(m, state.current)) {
        state.info = m;
        // Reconcile any stale blocked/error alert badge for the active terminal against live info.
        const curKey = K.alertKey(state.current.session, state.current.block);
        const curAlert = state.alerts.get(curKey);
        if (!state.attentionSnapshot && actionable(curAlert) && ['working', 'idle', 'done'].includes(m.state)) {
          clearAlert(state.current.session, state.current.block, true);
        } else if (!state.attentionSnapshot && actionable({kind: m.state})) {
          const a = {...state.current, kind: m.state, detail: m.status_kind, msg: m.status_msg};
          const summary = K.alertSummary(a, termLabels(a.session, a.block));
          if (!curAlert || curAlert.kind !== a.kind || curAlert.detail !== (a.detail || null) || curAlert.body !== summary.body) {
            storeAlert(a, summary); scheduleAlertRender();
          }
        }
        renderInfo();
        renderHeaderStatus();
      }
      break;
    case 'attention': reconcileAttention(m); break;
    case 'alert': onAlert(m); break;
    case 'exited': if (ready()) { state.exited = m.code; renderStatus(); } break;
    // A late `closed` for a terminal the page has left since is not about the one it shows (H3).
    case 'closed':
      if (K.aboutTerm(m, state.current)) {
        noteWindow();
        if (m.reason === 'host_removed' || m.reason === 'host_changed') {
          showHostUnavailable(hostLabel(currentInfo()?.s.host), m.reason === 'host_changed');
        } else {
          const nextBid = remainingSplitPane(m.session, m.block);
          if (nextBid) {
            forgetLast(state.current);
            openBlock(m.session, nextBid, false, false, true);
          } else {
            showEmpty('That terminal was closed.');
            if (isPhone() && phoneScreen() === 'term') phoneBack();    // its empty screen offers nothing to do
            notice('That terminal was closed.');
          }
        }
      }
      break;
    case 'notice': notice(m.msg); break;
    case 'error': onError(m); break;
    case 'text': {
      const v = copyPendingView; copyPendingView = null;
      if (ready() && stillView(v)) openCopy(m.text, m.truncated);
      break;
    }
    case 'clip': {
      const v = copyPendingView; copyPendingView = null;
      if (!ready() || !stillView(v)) break;
      // A program chose this text: shown and copied without control characters, and labelled as its.
      const t = typeof m.text === 'string' ? K.cleanClip(m.text) : '';
      if (t) openCopy(t, false, true); else notice('Nothing has been copied by a program in this terminal yet.');
      break;
    }
    case 'ls': if (takeListing()) renderDir(m); break;
    case 'xfer': onXfer(m); break;
    case 'pong': break;
  }
}

// A refusal names the message it refuses (`for`); a rate refusal also says `rate: true`. An older
// bridge said `for: 'rate'` without naming the message. Whatever was waiting on the refused message is
// let go here, so nothing waits for an answer that will not come.
function onError(m) {
  const f = m.for, msg = String(m.msg || 'refused');
  // A refused open names the terminal it asked for; one for a terminal the page has left since is
  // ignored (H3). An old bridge's unnamed rate refusal while a terminal is opening is taken as that
  // open's: it is the only message sent then.
  // A thumbnail that could not be read stays blank: nothing to tell the person.
  if (f === 'peek') return;
  if (f === 'open') { openRefused(m, msg); return; }
  if (f === 'rate' && state.current && !state.opened) { openRefused({for: 'open', rate: true}, msg); return; }
  if (f === 'paste' && m.code === 'confirm_multiline') { askMultiline(msg); return; }
  // The bridge closes the connection after this one; the page reconnects as usual (in token mode,
  // on a tap: see `dropped`).
  if (f === 'message') { notice(`Not sent: the message was ${msg}`); return; }
  if (typeof f === 'string' && f.startsWith('host_')) {
    finishHostRequest({action: f.slice(5), error: msg});
    return;
  }
  switch (f) {
    case 'rate':                                     // an older bridge: it could be any of these
      ulRefused(msg, true); state.pendingNew = null; xf.dlPending = 0; lastFit = ''; $('xf-list').setAttribute('aria-busy', 'false');
      notice(`Refused: ${msg}`); return;
    case 'ls':
      if (!takeListing()) return;
      $('xf-list').setAttribute('aria-busy', 'false');
      if (m.code === 'stale' || m.code === 'reload') { if ($('xferdlg').open) $('xferdlg').close(); break; }
      xfNote(`Cannot list that folder: ${msg}`); return;
    case 'dl':
      xf.dlPending = Math.max(0, xf.dlPending - 1);
      if (m.code === 'stale' || m.code === 'reload') { if ($('xferdlg').open) $('xferdlg').close(); break; }
      xfNote(`Cannot download: ${msg}`); notice(`Cannot download: ${msg}`); return;
    case 'ul': ulRefused(m.code === 'stale' ? 'the terminal on screen changed' : msg, m.rate === true); return;
    case 'new_terminal': case 'new_session': case 'manage': state.firstCreate = null; state.pendingNew = null; break;
    case 'fit': lastFit = ''; break;                 // the next layout may ask again
    case 'focus_block': if (m.rate) return; break;   // several quick switches: the last one still opens
    case 'info': return;                             // a background poll: the next one tries again
    case 'paste': forgetPaste(); break;
  }
  // The bridge has another terminal open for this page than the one the message named, or the page
  // is one an earlier rweb served (it names none).
  if (m.code === 'stale') { notice(VIEW_CHANGED); return; }
  if (m.code === 'reload') { notice('This page is from an earlier rweb: reload it'); return; }
  switch (f) {
    case 'manage': case 'input': notice(msg); return;
  }
  notice(`${f}: ${msg}`);
}
// The bridge left the terminal it was on, so the page shows none, unless the refusal is for another
// terminal (ignored) or one that may pass while the terminal is restored after a (re)connect (retried,
// keeping the terminal and the one this device remembers: H4).
function openRefused(m, msg) {
  const what = K.openRefusal(m, state.current, !!state.restore);
  if (what === 'ignore') return;
  if (what === 'retry') { openRetry(m); return; }
  forgetLast(state.current);
  clearView('Pick a terminal from the list.');
  notice(`Cannot open that terminal: ${msg}`);
}
// Restoring `current` after a (re)connect: a transient or rate refusal of its open is retried with
// backoff (keys.js `openRetryDelay`) while the socket is up. It stops on success (`opened`), on a
// refusal that will not pass, when the person picks a terminal, or when the view is cleared.
function startRestore() { stopRestore(); state.restore = {attempt: 0, timer: 0}; }
function stopRestore() { if (state.restore) clearTimeout(state.restore.timer); state.restore = null; }
function openRetry(m) {
  const r = state.restore; clearTimeout(r.timer);
  const text = m.transient !== true && m.rate === true ? 'Too many requests; retrying…' : 'Rex is not answering; retrying…';
  notice(text);
  if ($('pane').hidden) $('empty-message').textContent = text;
  r.timer = setTimeout(() => { r.timer = 0; retryOpen(r); }, K.openRetryDelay(r.attempt++));
}
function retryOpen(r) {
  if (state.restore !== r || !state.current || state.opened) return;
  if (!state.ws || state.ws.readyState !== 1) return;     // the next connection opens it again
  send({t: 'open', session: state.current.session, block: state.current.block});
}
// Someone typing in a field, answering a dialog or using a menu keeps the focus: a terminal that opens by
// itself (its neighbour closed, Rex's focus moved, a redraw) must not collect the rest of what they type.
function focusBusy() {
  const a = document.activeElement;
  return !!popFor || !!a?.closest('input, textarea, select, [contenteditable="true"], dialog') && !$('term').contains(a);
}
// What is typed shows at the bottom: go there from the history.
function showInput() {
  const t = $('term');
  if (termKind === 'wterm') { if (t.scrollHeight - t.scrollTop - t.clientHeight > 2) term.scrollToBottom(); }
  else if (term.buffer.active.viewportY < term.buffer.active.baseY) term.scrollToBottom();
}
function focusTerm() { if (focusOnOpen() && !focusBusy()) term.focus(); }
// Rex is back: a waiting retry goes now.
function retryOpenNow() { const r = state.restore; if (r && r.timer) { clearTimeout(r.timer); r.timer = 0; retryOpen(r); } }
function sameTerm(a, b) { return K.sameTerm(a, b); }
// The terminal this device reopens on load is forgotten when it is `t`.
function tabLast() {
  try { const v = sessionStorage.getItem('rweb.last'); if (v !== null) return JSON.parse(v); } catch {}
  return LS.get('last', null);
}
function setTabLast(t) { try { sessionStorage.setItem('rweb.last', JSON.stringify(t)); } catch {} }
function forgetLast(t) {
  if (t && sameTerm(tabLast(), t)) setTabLast(null);
  if (t && sameTerm(LS.get('last', null), t)) LS.set('last', null);
}

function showEmpty(text) { forgetLast(state.current); clearView(text); }
function showHostUnavailable(name, changed) {
  closePop();
  const message = changed ? 'Host endpoint changed' : 'Host removed';
  showEmpty(message);
  if (isPhone()) phoneShow('list');
  notice(name ? (changed ? 'Endpoint changed for ' + name : name + ' was removed') : message);
}
function clearView(text) {
  dropGestures();
  state.info = null; renderInfo(); forgetPaste(); stopRestore(); copyPendingView = null;
  state.pendingNew = null; state.current = null; state.opened = false; state.openedFromAlert = false; state.exited = null; state.viewGen++; state.openGen++; state.hostLost = null;
  if (split.pendingSwitch) { clearTimeout(split.pendingSwitch.timer); split.pendingSwitch = null; }
  state.awaitSnapshot = false; state.scrollToBottom = false;
  dropForeignUploads();
  $('pane').hidden = true; $('keys').hidden = true; $('empty').hidden = false; $('empty-message').textContent = text;
  renderAll(); updateControls(); renderStatus();
}

// ---- the tree, tabs and controls ----
function currentInfo() {
  if (!state.current) return null;
  const s = state.tree.find(s => s.id === state.current.session);
  const b = s?.blocks.find(b => b.id === state.current.block);
  return b ? {s, b} : null;
}
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

function listEmptyText(q) {
  if (state.link.phase === 'waiting' || !available() && (state.haveTree || link.healthy)) return 'Disconnected. Session list unavailable.';
  if (!state.haveTree) return 'Loading sessions…';
  return q ? 'Nothing matches.' : 'No sessions yet.';
}
function updateWorkspace() {
  if (state.current) return;
  const host = multiHost() ? browsingHost() : null;
  const hasSessions = host ? state.tree.some(s => s.host === hostId(host)) : state.tree.length > 0;
  const empty = state.haveTree && !hasSessions && available() && !host?.down;
  $('empty-title').textContent = !state.haveTree || !available() ? 'Terminal workspace' : host?.down ? 'Host offline' : hasSessions ? 'Open a terminal' : 'Start a session';
  $('empty-message').textContent = !state.haveTree || !available() ? listEmptyText('') : host?.down ? host.name + ' is offline.'
    : hasSessions ? 'Choose a pane in the sidebar, or search for a terminal by name.' : host ? 'No sessions on ' + host.name + '.' : listEmptyText('');
  $('find-terminal').hidden = !hasSessions || !!host?.down;
  $('empty-create').hidden = !empty || $('new-session').disabled;
  const placeholder = $('tree').querySelector('.pempty');
  if (placeholder && !state.tree.length) placeholder.textContent = listEmptyText($('list-search').value.trim());
}
function renderAll() { renderTree(); renderCrumb(); updateControls(); updateWorkspace(); updateTitleAndAlertDots(); }

// Show live terminal details beside the host and session on wider screens.
function shortPath(p) { return K.shortPwd(p); }
$('ports').onkeydown = e => {
  if (e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const ports = e.currentTarget;
  if (ports.scrollWidth <= ports.clientWidth) return;
  e.preventDefault();
  if (e.key === 'Home' || e.key === 'End') ports.scrollLeft = e.key === 'Home' ? 0 : ports.scrollWidth;
  else ports.scrollLeft += (e.key === 'ArrowRight' ? 1 : -1) * Math.max(32, ports.clientWidth / 2);
};
function renderInfo() {
  const i = state.opened ? state.info : null, sub = $('crumb-sub'), ports = $('ports');
  const listeners = (i?.ports || []).map(p => ':' + p).join(' ');
  if (ports.textContent !== listeners) {
    ports.textContent = listeners;
    ports.title = listeners ? 'Listening ports: ' + listeners : '';
  }
  sub.replaceChildren();
  if (!i) return;
  const bits = [];
  const statusMsg = K.cleanAlertText(i.status_msg, 160);
  if (statusMsg) bits.push(statusMsg + (Number.isInteger(i.progress) ? ` ${i.progress}%` : ''));
  else if (i.state === 'blocked') bits.push(K.detailLabel(i.status_kind));
  const what = !statusMsg && K.cleanAlertText(i.program || i.title, 120);
  if (what && what !== currentInfo()?.b.label) bits.push(what);
  const where = K.cleanAlertText(shortPath(i.pwd), 160); if (where) bits.push(where);
  if (bits.length) sub.append(bits.join(' · '));
  if (i.exit_code) { const x = el('span', 'bad', ` exit ${i.exit_code}`); sub.append(x); }
}
let infoTimer = 0;
function pollInfo() {
  clearTimeout(infoTimer);
  if (ready() && link.healthy && document.visibilityState === 'visible') send({t: 'info'});
  infoTimer = setTimeout(pollInfo, 4000);
}
function renderCrumb() {
  if (pressed) { pressDirty = true; return; }
  renderHost();
  const info = currentInfo();
  // Title = the workspace host; the session name goes in the subtitle. Panes and windows stay
  // the pane manager's business (the tab row below the crumb).
  $('crumb-pane').textContent = hostName();
  $('crumb-pane').title = hostName();
  $('crumb-session').textContent = info?.s.label || '';
  renderHeaderStatus(info);
  const tabs = $('tabs'), focused = tabs.contains(document.activeElement) && document.activeElement.dataset.block;
  const scrolled = tabs.scrollLeft;
  tabs.replaceChildren();
  $('tabsel').hidden = true;
  $('tabrow').hidden = !info;
  if (info) {
    function makeTab(b, w) {
      const t = paneChip(info.s, b);
      if (b.id === state.current.block) t.querySelector('.tab-label').id = 'crumb-term';
      t.dataset.win = w?.id || b.window || '';
      t.dataset.block = b.id;
      const hint = t.title || (!state.observe && 'Drag along the tabs to reorder, or onto a terminal edge to split');
      t.title = hint ? b.label + '\n' + hint : b.label;
      paneGesture(t, () => { if (suppressTabClick) return; openBlock(info.s.id, b.id); });
      return t;
    }
    for (const {w, blocks} of sessionEntries(info.s)) {
      let parent = tabs;
      if (blocks.length > 1) {
        parent = el('div', 'split-tabs'); parent.setAttribute('role', 'group');
        parent.setAttribute('aria-label', 'Split view' + (w.label ? ': ' + w.label : '') + ', ' + blocks.length + ' panes');
        parent.append(splitTag()); tabs.append(parent);
      }
      for (const b of blocks) {
        const t = makeTab(b, w); parent.append(t);
        if (b.id === focused) t.focus({preventScroll: true});
      }
    }
    tabs.scrollLeft = scrolled;
    const active = K.alertKey(info.s.id, info.b.id), moved = active !== tabs.dataset.revealed;
    tabs.dataset.revealed = active;
    requestAnimationFrame(() => revealActiveTab(moved));
    $('tab-add').disabled = !canManage();
    $('tab-add').onclick = () => { state.pendingNew = {session: info.s.id, count: info.s.blocks.length, viewGen: state.viewGen, at: Date.now()}; send({t: 'new_terminal', session: info.s.id}); };
  }
  renderPhoneChrome(); renderSwitcher(); renderSplit();
  requestAnimationFrame(layout);
}

function revealActiveTab(reveal = true) {
  const tabs = $('tabs');
  const switcher = $('tabsel');
  // A visible switcher takes space from the strip. Hide it if the tabs fit without it.
  const freed = switcher.hidden ? 0 : switcher.offsetWidth + parseFloat(getComputedStyle($('tabrow')).columnGap);
  switcher.hidden = !tabs.clientWidth || tabs.scrollWidth <= tabs.clientWidth + freed + 1;
  if (!tabs.clientWidth || !reveal) return;
  const active = tabs.querySelector('[aria-current="true"]');
  if (active) active.scrollIntoView({block: 'nearest', inline: 'nearest'});
}
new ResizeObserver(() => revealActiveTab()).observe($('tabs'));

function toggleSession(id) {
  const folded = new Set(LS.get('folded', []));
  if (folded.has(id)) folded.delete(id); else folded.add(id);
  LS.set('folded', [...folded].filter(k => state.tree.some(s => s.id === k)));
  renderTree();
}
function listTargetInfo(target) {
  if (!target || !canManage() || !sessionOnline(target.session)) return null;
  const s = state.tree.find(s => s.id === target.session && s.host === target.host);
  const b = s?.blocks.find(b => b.id === target.block);
  return s && (target.block === null || b) ? {s, b} : null;
}
const railActionPaths = {
  add: 'M10 4v12M4 10h12',
  rename: 'm12.5 4.5 3 3M4 16l3.7-.8 8.8-8.8a2.1 2.1 0 0 0-3-3l-8.8 8.8L4 16Z',
  close: 'M4 5.5h12M7.5 5.5V3h5v2.5m2.5 0-.7 10a1.5 1.5 0 0 1-1.5 1.5H7.2a1.5 1.5 0 0 1-1.5-1.5L5 5.5M8.5 8.5v5m3-5v5',
};
function railIconButton(action, label) {
  const button = el('button', 'rail-action');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  icon.setAttribute('viewBox', '0 0 20 20');
  icon.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', railActionPaths[action]);
  icon.append(path); button.append(icon);
  return button;
}
function railAction(target, action, label) {
  const button = railIconButton(action, label);
  button.dataset.listAction = JSON.stringify([target.session, target.block, action]);
  button.disabled = !listTargetInfo(target);
  return button;
}
function restoreListAction(key) {
  if (!$('list').classList.contains('open')) {
    $('menu').focus({preventScroll: true});
    return;
  }
  const tree = $('tree'), edit = $('list-edit');
  const button = !tree.hidden && [...tree.querySelectorAll('[data-list-action]:enabled')].find(b => b.dataset.listAction === key);
  const fallback = !edit.hidden && !edit.disabled ? edit : $('list-search');
  (button || fallback).focus({preventScroll: true});
}
function newTerminalButton(s) {
  const target = {session: s.id, block: null, host: s.host};
  const button = railAction(target, 'add', 'New terminal in ' + sessionPath(s));
  button.onclick = () => {
    if (listTargetInfo(target)) send({t: 'new_terminal', session: target.session});
  };
  return button;
}
function listActions(s, b = null, editing = false) {
  const target = {session: s.id, block: b?.id ?? null, host: s.host};
  const kind = b ? 'pane' : 'session';
  const subject = b ? sessionPath(s) + ' › ' + b.label : sessionPath(s);
  const group = el('div', isPhone() ? 'phone-edit-actions' : 'row-actions');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Actions for ' + subject);
  const ids = b ? {session: s.id, block: b.id} : {session: s.id};
  function currentTarget() {
    if (editing && !state.listEditing) return null;
    return listTargetInfo(target);
  }
  function submit(message) {
    if (currentTarget()) send(message);
    else notice('The edit target is no longer available. Nothing was changed.');
  }
  function action(glyph, label, fn) {
    const button = railAction(target, glyph, label);
    button.onclick = async () => {
      if (!currentTarget()) return;
      button.focus({preventScroll: true});
      await fn();
      // A tree refresh can replace the button while its dialog has focus.
      if (document.activeElement === document.body) restoreListAction(button.dataset.listAction);
    };
    group.append(button);
  }
  action('rename', 'Rename', async () => {
    const name = await ask({title: 'Rename ' + kind, label: 'Name for ' + subject, value: (b || s).label, ok: 'Rename'});
    if (name) submit({t: b ? 'rename_block' : 'rename_session', ...ids, label: name});
  });
  action('close', 'Close ' + kind + '…', async () => {
    const message = b ? 'The program running in "' + subject + '" will end.' : 'Every pane in "' + subject + '" and its running programs will end.';
    if (await confirmAction({title: 'Close ' + kind + '?', message, ok: 'Close ' + kind}))
      submit({t: b ? 'close_block' : 'destroy_session', ...ids});
  });
  return group;
}
// Group only terminals placed in the tiled layout. Keep unplaced blocks reachable.
function sessionEntries(s) {
  const remaining = new Map(s.blocks.map(b => [b.id, b])), entries = [];
  for (const w of s.windows || []) {
    const tiled = K.splitPanes(w).tiled.filter(p => p.t !== false && remaining.has(p.b)).map(p => remaining.get(p.b));
    if (tiled.length) entries.push({w, blocks: tiled});
    for (const b of tiled) remaining.delete(b.id);
    for (const p of w.panes || []) {
      if (remaining.has(p.b)) entries.push({w, blocks: [remaining.get(p.b)]});
      remaining.delete(p.b);
    }
  }
  for (const b of remaining.values()) entries.push({w: (s.windows || []).find(w => w.id === b.window), blocks: [b]});
  return entries;
}
function matchingEntries(s, q) {
  return sessionEntries(s).map(entry => ({...entry, hits: entry.blocks.filter(b => K.matchesFilter(q, sessionPath(s), entry.w?.label, b.label))})).filter(entry => entry.hits.length);
}
function searchPath(q, entries, w, b) {
  if (!q || !w?.label) return '';
  return entries.some(entry => entry.w !== w && entry.hits.some(hit => hit.label === b.label)) ? w.label : '';
}
function splitTag() {
  const tag = el('span', 'split-tag'); tag.setAttribute('aria-hidden', 'true'); return tag;
}
function paneSignal(sid, bid) {
  if (!available()) return null;
  const key = K.alertKey(sid, bid), p = state.paneStates.get(key), a = state.alerts.get(key);
  if (p) return p;
  return a ? {state: a.kind} : null;
}
const signalNames = {blocked: 'Needs input', error: 'Failed', failed: 'Failed', passed: 'Passed', done: 'Done', working: 'Working', bell: 'Terminal bell', notify: 'Notification'};
function markPane(button, sid, bid, signal = paneSignal(sid, bid)) {
  if (!signal) { button.removeAttribute('aria-description'); button.removeAttribute('title'); button.classList.remove('needs-input'); return; }
  const alert = state.alerts.get(K.alertKey(sid, bid));
  const label = [signalNames[signal.state], ['passed', 'failed'].includes(signal.state) ? 'pane process exited ' + signal.exit_code : '', alert?.kind === signal.state ? alert.body : ''].filter(Boolean).join(' · ');
  const dot = el('span', 'sdot ' + signal.state); dot.setAttribute('aria-hidden', 'true'); button.prepend(dot);
  button.setAttribute('aria-description', label); button.title = label;
  button.classList.toggle('needs-input', signal.state === 'error' || signal.state === 'blocked');
}
function renderHeaderStatus(info = currentInfo()) {
  let signal = null;
  if (info && available() && sessionOnline(info.s.id)) {
    signal = paneSignal(info.s.id, info.b.id);
    if (signal?.state === 'bell' || signal?.state === 'notify') signal = null;
    const live = state.opened && state.info;
    if (!signal && live && (!state.attentionSnapshot || state.attentionPending || state.attentionPartial) &&
        Object.hasOwn(signalNames, live.state) && live.state !== 'bell' && live.state !== 'notify') signal = live;
  }
  for (const id of ['crumb-status', 'ph-status']) {
    const status = $(id);
    status.replaceChildren();
    status.hidden = !signal;
    markPane(status, info?.s.id, info?.b.id, signal);
    if (signal) status.setAttribute('aria-label', signalNames[signal.state]);
    else status.removeAttribute('aria-label');
  }
}
function statusSummary(sid, blocks) {
  const counts = new Map();
  for (const b of blocks) {
    const st = paneSignal(sid, b.id)?.state;
    const kind = st === 'error' ? 'failed' : st;
    if (['failed', 'blocked', 'working', 'passed', 'done'].includes(kind)) counts.set(kind, 1 + (counts.get(kind) || 0));
  }
  if (!counts.size) return null;
  const summary = el('span', 'status-summary');
  const reported = [...counts.values()].reduce((a, b) => a + b, 0);
  if (reported < blocks.length) counts.set('unknown', blocks.length - reported);
  for (const k of ['failed', 'blocked', 'working', 'passed', 'done', 'unknown']) {
    const n = counts.get(k); if (!n) continue;
    const part = el('span', 'status-part');
    if (k !== 'unknown') {
      const dot = el('span', 'sdot ' + k); dot.setAttribute('aria-hidden', 'true'); part.append(dot);
    }
    const label = k === 'blocked' ? (n === 1 ? 'needs input' : 'need input') : k === 'unknown' ? 'idle or unknown' : k;
    if (summary.childNodes.length) summary.append(' · ');
    part.append(n + ' ' + label); summary.append(part);
  }
  return summary;
}
function paneChip(s, b) {
  const btn = el('button', 'pane-tab'); btn.type = 'button';
  markPane(btn, s.id, b.id);
  btn.append(el('span', 'tab-label', b.label));
  if (state.current?.session === s.id && state.current.block === b.id) btn.setAttribute('aria-current', 'true');
  return btn;
}
function paneGesture(button, open) {
  let typing = false;
  button.onpointerdown = () => { typing = !!term.textarea && document.activeElement === term.textarea; };
  button.onpointercancel = () => { typing = false; };
  button.onclick = e => {
    open();
    if (typing && e.detail && !state.observe) term.focus();
    typing = false;
  };
}
// A click needs its button to still be there on release: an update from Rex that lands during a press on
// the list or the tabs is drawn right after it. A press that never ends holds nothing back for long.
let pressTimer = 0, pressed = false, pressDirty = false;
function endPress() {
  clearTimeout(pressTimer); pressed = false;
  if (pressDirty) { pressDirty = false; renderAll(); }
}
document.addEventListener('pointerdown', e => {
  if (!e.target.closest?.('#tree, #tabs, #attention-list')) return;
  pressed = true; clearTimeout(pressTimer); pressTimer = setTimeout(endPress, 1000);
}, true);
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (pressed) { clearTimeout(pressTimer); pressTimer = setTimeout(endPress, 0); } }, true);
document.addEventListener('click', () => { if (pressed) { pressed = false; clearTimeout(pressTimer); pressTimer = setTimeout(endPress, 0); } }, true);
function renderTree() {
  if (pressed) { pressDirty = true; return; }
  const edit = $('list-edit'), tree = $('tree');
  const active = tree.contains(document.activeElement) ? document.activeElement.dataset : null;
  edit.hidden = desktopRowActions() || state.attentionOnly;
  if (!canManage() || edit.hidden) state.listEditing = false;
  $('list-edit-label').textContent = state.listEditing ? 'Done' : 'Edit';
  edit.setAttribute('aria-pressed', String(state.listEditing));
  const q = $('list-search').value.trim();
  edit.disabled = !state.listEditing && (!canManage() || !state.tree.some(s => sessionOnline(s.id) &&
    (!multiHost() || q || s.host === hostId(browsingHost()))));
  tree.classList.toggle('editing', state.listEditing);
  renderSessionTree(); renderAttention();
  if (active?.listAction) {
    restoreListAction(active.listAction);
  } else if (active?.fold) {
    const fold = [...tree.querySelectorAll('[data-fold]')].find(button => button.dataset.fold === active.fold);
    fold?.focus({preventScroll: true});
  }
}
$('list-edit').onclick = () => { state.listEditing = !state.listEditing; renderTree(); };
$('list').addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !state.listEditing || e.target === $('list-search')) return;
  e.preventDefault(); e.stopPropagation(); state.listEditing = false; renderTree(); $('list-edit').focus();
});
function renderAttention() {
  const list = $('attention-list'), toggle = $('attention-toggle');
  const pending = [...state.alerts.values()].filter(actionable);
  for (const fold of $('tree').querySelectorAll('[data-fold][aria-expanded="false"]')) {
    const s = state.tree.find(s => s.id === fold.dataset.fold);
    const summary = s && statusSummary(s.id, s.blocks);
    if (summary) {
      summary.classList.add('session-status');
      fold.parentNode.after(summary); fold.setAttribute('aria-description', summary.textContent);
    }
  }
  const toggleFocused = document.activeElement === toggle;
  toggle.hidden = !pending.length;
  toggle.classList.toggle('has-waiting', pending.length > 0);
  $('attention-count').textContent = String(pending.length);
  toggle.title = multiHost() ? 'Blocked and failed panes across all hosts' : 'Blocked and failed panes';
  toggle.setAttribute('aria-pressed', String(state.attentionOnly));
  list.hidden = !state.attentionOnly; $('tree').hidden = state.attentionOnly;
  $('rail-heading').textContent = state.attentionOnly ? 'Panes needing attention' : multiHost() && $('list-search').value.trim() ? 'Results across hosts' : 'Sessions';
  if (!state.attentionOnly) {
    list.replaceChildren();
    if (toggleFocused && toggle.hidden) $('list-search').focus({preventScroll: true});
    return;
  }
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.target : null;
  const frag = document.createDocumentFragment(), q = $('list-search').value;
  let back = null;
  for (const a of pending) {
    const s = state.tree.find(s => s.id === a.session), b = s?.blocks.find(b => b.id === a.block);
    if (!b) continue;
    const windowLabel = K.windowOf(s, b.id)?.label;
    const path = [sessionPath(s), ...(windowLabel && windowLabel !== b.label ? [windowLabel] : []), b.label].join(' › ');
    const reason = a.kind === 'error' ? 'Program error' : K.detailLabel(a.detail);
    if (!K.matchesFilter(q, path, reason, a.body)) continue;
    const row = el('button', 'attention-row'); row.type = 'button'; row.dataset.target = K.alertKey(s.id, b.id);
    row.append(el('strong', '', path), el('span', '', a.body && a.body !== reason ? reason + ': ' + a.body : reason));
    if (sameTerm(a, state.current)) row.setAttribute('aria-current', 'true');
    row.onclick = () => { if (knownInTree(s.id, b.id)) openBlock(s.id, b.id, false, true); };
    frag.append(row); if (row.dataset.target === focused) back = row;
  }
  const status = !link.healthy || !state.rexUp ? 'Waiting for connection.'
    : state.attentionPartial ? 'Only part of this workspace has status coverage.'
    : state.attentionPending ? 'Waiting for pane status…' : '';
  if (status || !frag.childElementCount) frag.append(el('div', 'dim pempty', status || (pending.length ? 'No matching panes.' : 'All caught up.')));
  let all = null;
  if (!pending.length) {
    all = el('button', 'show-sessions', 'Show all sessions'); all.type = 'button'; all.dataset.target = 'all';
    all.onclick = () => {
      state.attentionOnly = false; $('list-search').value = ''; renderTree();
      $('list-search').focus({preventScroll: true});
    };
    frag.append(all);
  }
  list.replaceChildren(frag);
  if (focused || (toggleFocused && toggle.hidden)) (back || all || toggle).focus({preventScroll: true});
}
// The machines behind the sessions, in the order the bridge listed them. One server gets no
// folders: the sidebar stays flat, exactly as it was.
function hostGroups() {
  const groups = new Map(state.hosts.map(h => [hostId(h), {...h, sessions: []}]));
  for (const s of state.tree) {
    const id = s.host || hostId(state.hosts[0]) || '';
    if (!groups.has(id)) groups.set(id, {id, name: id, sessions: []});
    groups.get(id).sessions.push(s);
  }
  return [...groups.values()];
}
function multiHost() { return state.hosts.length > 1; }
function browsingHost() {
  return hostById(state.browseHost) || state.hosts.find(h => !h.down) || state.hosts[0];
}
function pickHost(id) {
  if (!hostById(id)) return;
  const changed = state.browseHost !== id;
  state.listEditing = false;
  state.browseHost = id; state.firstCreate = null; state.attentionOnly = false; $('list-search').value = '';
  closePop();
  // Switching hosts lands on that host's workspace: the terminal this device last opened
  // there, or the empty state for that host.
  if (changed) restoreHostWorkspace(id);
  renderAll();
}
// Per-host memory of the last terminal opened on this device, so a host switch is a workspace
// switch and not just a sidebar re-scope.
function lastByHost() { return LS.get('lastByHost', {}) || {}; }
function rememberHostTerm(host, term) {
  if (!host || !term) return;
  const map = lastByHost(); map[host] = term; LS.set('lastByHost', map);
}
function restoreHostWorkspace(id) {
  const host = hostById(id);
  const home = hostId(state.hosts[0]) || '';
  const live = state.tree.filter(s => (s.host || home) === id && sessionOnline(s.id) && s.blocks.length);
  const remembered = lastByHost()[id];
  const term = remembered && live.some(s => s.id === remembered.session && s.blocks.some(b => b.id === remembered.block))
    ? remembered : null;
  if (term) { openBlock(term.session, term.block, false); return; }
  // A host this device never opened gets the empty state, never the previous host's terminal.
  if (!state.current && $('pane').hidden) return;
  const text = host && host.down ? host.name + ' is offline.'
    : !live.length ? 'No sessions on ' + (host ? host.name : id) + '.'
    : 'Choose a pane in the sidebar, or search for a terminal by name.';
  clearView(text);
}
$('host-picker').onclick = () => openPop($('host-picker'), pop => {
  const selected = hostId(browsingHost());
  for (const [i, host] of state.hosts.entries()) {
    const id = hostId(host), local = i === 0, row = item(pop, '', () => pickHost(id));
    const icon = hostTypeIcon(local), dot = hostConnectionDot(host);
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(id === selected));
    row.setAttribute('aria-label', `${host.name} ${icon.getAttribute('aria-label')}, ${dot.getAttribute('aria-label')}`);
    row.classList.add('host-choice');
    row.append(dot, icon, el('span', 'host-choice-name', host.name));
  }
});
function sessionPath(s) { return multiHost() && s.host ? `${hostLabel(s.host)} › ${s.label}` : s.label; }
function canCreateOn(host) {
  const target = host ? hostById(host) : state.hosts[0];
  return canManage() && (!state.hosts.length || (!!target && !target.down));
}

function sessionExpanded(s, q, folded) {
  return !!q || !folded.has(s.id);
}
function sessionBox(s, q, folded, entries) {
  const box = el('div', 'session'); box.dataset.session = s.id;
  const name = el('div', 'name');
  const expanded = sessionExpanded(s, q, folded);
  const fold = el('button', 'label'); fold.append(el('span', '', s.label)); fold.type = 'button'; fold.dataset.fold = s.id;
  if (multiHost()) fold.setAttribute('aria-label', 'Session ' + s.label);
  fold.setAttribute('aria-expanded', String(expanded)); fold.onclick = () => toggleSession(s.id);
  name.append(fold);
  if (desktopRowActions() || state.listEditing) name.append(listActions(s, null, state.listEditing));
  name.append(newTerminalButton(s));
  box.append(name);
  function blockRow(b, path) {
    const cur = !state.listEditing && state.current?.session === s.id && state.current.block === b.id;
    const a = state.alerts.get(K.alertKey(s.id, b.id));
    const row = el('div', 'block' + (cur ? ' current' : '') + (a ? ' needs-input' : ''));
    const open = el(state.listEditing ? 'span' : 'button', 'label');
    markPane(open, s.id, b.id);
    // The owner marker (a `•` for blocks another client sizes) read as noise next to every name;
    // ownership still shows in the row's tooltip.
    const label = el('span', 'tab-label', b.label);
    if (path) label.append(el('span', 'dim', ' · ' + path));
    open.append(label);
    if (cur) open.setAttribute('aria-current', 'true');
    if (b.owner) open.title = [open.title, 'Size controlled by another client'].filter(Boolean).join(' · ');
    if (multiHost() && s.host) open.title = [hostLabel(s.host), open.title].filter(Boolean).join(' · ');
    if (!state.listEditing) paneGesture(open, () => openBlock(s.id, b.id));
    row.append(open);
    if (desktopRowActions() || state.listEditing) row.append(listActions(s, b, state.listEditing));
    return row;
  }
  for (const {w, blocks, hits} of expanded ? entries : []) {
    if (blocks.length === 1) {
      for (const b of hits) box.append(blockRow(b, searchPath(q, entries, w, b)));
      continue;
    }
    const group = el('div', 'pane-group'); group.setAttribute('role', 'group');
    const name = w.label || blocks.map(b => b.label).join(', ');
    group.setAttribute('aria-label', 'Joined panes: ' + name);
    for (const b of hits) group.append(blockRow(b, searchPath(q, entries, w, b)));
    group.append(paneLink()); box.append(group);
  }
  return box;
}

function renderSessionTree() {
  const root = $('tree'); root.replaceChildren();
  const q = $('list-search').value.trim(), folded = new Set(LS.get('folded', []));
  const many = multiHost(), scope = browsingHost();
  $('host-picker').hidden = !many; $('list-brand').hidden = many;
  $('list-search').placeholder = many ? 'Search all hosts' : 'Search sessions';
  $('list-search').setAttribute('aria-label', many ? 'Search sessions and terminals across all hosts' : 'Search sessions and terminals');
  if (many) {
    const icon = $('browse-host-icon'), local = scope === state.hosts[0];
    const kind = local ? 'local' : 'remote';
    if (icon.dataset.kind !== kind) {
      icon.replaceChildren(hostTypeIcon(local));
      icon.dataset.kind = kind;
    }
    $('browse-host').textContent = scope.name;
    $('host-picker').setAttribute('aria-label', 'Switch host: ' + scope.name);
    $('host-picker').title = 'Browse hosts (currently ' + scope.name + ')';
  }
  for (const g of hostGroups()) {
    if (many && !q && hostId(scope) !== hostId(g)) continue;
    const boxes = [];
    for (const s of g.sessions) {
      const entries = matchingEntries(s, q);
      if (entries.length || K.matchesFilter(q, sessionPath(s))) boxes.push(isPhone() ? phoneSessionBox(s, q, folded, entries) : sessionBox(s, q, folded, entries));
    }
    if (!many) { for (const box of boxes) root.append(box); continue; }
    if (!boxes.length && q && !K.matchesFilter(q, g.name)) continue;
    const group = el('div', 'hostfolder'); group.dataset.host = hostId(g);
    group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Host ' + g.name);
    if (q) group.append(el('h3', 'search-host', g.name));
    if (g.down || !boxes.length) group.append(el('p', 'host-note', g.down ? 'Sessions unavailable · host offline' : 'No sessions on this host.'));
    if (g.down) for (const box of boxes) for (const button of box.querySelectorAll('button:not([data-fold])')) button.disabled = true;
    group.append(...boxes); root.append(group);
  }
  if (!root.childElementCount) root.append(el('div', 'dim pempty', listEmptyText(q)));
}

function paneLink() {
  const rail = el('span', 'pane-link'); rail.setAttribute('aria-hidden', 'true');
  rail.append(splitTag()); return rail;
}
function phoneSessionBox(s, q, folded, entries) {
  const open = sessionExpanded(s, q, folded);
  const box = el('section', 'psession'), head = el('div', 'phead');
  box.dataset.session = s.id;
  const fold = el('button', 'pfold', '');
  fold.append(el('span', 'plabel', s.label));
  fold.setAttribute('aria-expanded', String(open));
  fold.setAttribute('aria-label', `${multiHost() ? 'Session ' : ''}${s.label}, ${s.blocks.length} terminals`);
  fold.dataset.fold = s.id; fold.onclick = () => toggleSession(s.id);
  head.append(fold);
  if (state.listEditing) head.append(listActions(s, null, true));
  head.append(newTerminalButton(s)); box.append(head);
  if (open) {
    const card = el('div', 'pcard');
    for (const {w, blocks, hits} of entries) {
      let parent = card;
      if (blocks.length > 1) {
        parent = el('div', 'pane-group phone-group'); parent.setAttribute('role', 'group');
        parent.setAttribute('aria-label', 'Joined panes: ' + (w.label || blocks.map(b => b.label).join(', ')));
        parent.append(paneLink()); card.append(parent);
      }
      for (const b of hits) {
        const a = state.alerts.get(K.alertKey(s.id, b.id));
        const row = el(state.listEditing ? 'span' : 'button', 'prow' + (a ? ' needs-input' : ''));
        const text = el('span', 'ptext'); text.append(el('span', 'pname', b.label));
        const path = searchPath(q, entries, w, b);
        if (path) text.append(el('span', 'psub', path));
        row.append(text);
        markPane(row, s.id, b.id);
        if (!state.listEditing) {
          if (state.current?.session === s.id && state.current.block === b.id) row.setAttribute('aria-current', 'true');
          paneGesture(row, () => openBlock(s.id, b.id));
        }
        const pane = el('div', 'phone-pane-row');
        pane.append(row);
        if (state.listEditing) pane.append(listActions(s, b, true));
        parent.append(pane);
      }
    }
    box.append(card);
  }
  return box;
}
// ---- the phone's terminal screen: header, pane pill, switcher, ⋯ menu, swipes (V3) ----
// What Rex for iOS does, as observed (docs/split-layout.md "Observed in the app"): the pill steps
// through the panes of the tab on screen and moves Rex's focus to the one picked
// (`session.focus_block`); the switcher steps through the session's tabs and makes the one picked Rex's
// active window (`session.focus_window`); the page dots are the sessions. Opening from the list moves
// nothing, and focus moved elsewhere does not move this page. In View only nothing is moved.
function currentTab() {
  const info = currentInfo(); if (!info) return null;
  const tabs = K.phoneTabs(info.s);
  return {info, tabs, tab: K.tabOf(tabs, info.b.id)};
}
function currentPaneInWindow(s, bid) {
  const w = K.windowOf(s, bid);
  if (!w) return {w: null, p: null};
  return {w, p: (w.panes || []).find(x => x.b === bid) || null};
}
function raiseIfFloating(sid, bid) {
  if (!canManage()) return;
  const s = state.tree.find(x => x.id === sid);
  const {w, p} = s ? currentPaneInWindow(s, bid) : {w: null, p: null};
  if (!w || !p || !p.f || p.m) return;
  const vis = K.floatingLayers(w).visible;
  const top = vis.length ? vis[vis.length - 1] : null;
  if (!top || top.i !== p.y) send({t: 'layer', session: sid, block: bid, action: 'raise'});
}
function pickPane(sid, bid) {
  raiseIfFloating(sid, bid);
  if (state.current && state.current.session === sid && state.current.block === bid) return;
  openBlock(sid, bid);
  if (canManage()) {
    state.ownFocus = {session: sid, block: bid, at: Date.now()};
    send({t: 'focus_block', session: sid, block: bid});
  }
}
function pickTab(sid, tab) {
  openBlock(sid, tab.open);
  if (canManage() && String(tab.id).startsWith('window:')) {
    state.ownFocus = {session: sid, block: tab.open, at: Date.now()};
    send({t: 'focus_window', session: sid, window: tab.id});
  }
}
function followRexFocus(prevTree) {
  const d = K.followFocusDecision({
    enabled: state.followFocus,
    prevTree,
    nextTree: state.tree,
    current: state.current,
    ownFocus: state.ownFocus,
    lastKeyMs: state.lastKeyAt,
    nowMs: Date.now(),
  });
  if (d.clearOwn) state.ownFocus = null;
  if (d.act === 'switch') {
    openBlock(d.session, d.block, false, false, true);
  } else if (d.act === 'notice') {
    const s = state.tree.find(x => x.id === d.session);
    const name = s ? (blockLabel(s, d.block) || 'another pane') : 'another pane';
    notice(`Rex focused "${name}" (staying here while you type)`);
  }
}
function blockLabel(s, id) { const b = s.blocks.find(x => x.id === id); return b ? b.label : ''; }
function renderPhoneChrome() {
  const ct = isPhone() ? currentTab() : null;
  const info = ct?.info, count = ct?.tab?.blocks.length || 0;
  const picker = $('pane-picker');
  picker.hidden = !count || $('pane').hidden;
  $('pane-count').textContent = count || '';
  picker.setAttribute('aria-label', count ? 'Panes, ' + count + ' open' : 'Panes');
  if (picker.hidden && picker.getAttribute('aria-expanded') === 'true') closePop(false);
  $('ph-tab').textContent = info?.b.label || '';
  $('ph-ses').textContent = info?.s.label || '';
}

// Suppress the synthesized mouse focus change, leaving the touch click available in WebKit.
function keepPaneTyping(event) {
  if (isTouchClick(event) && document.activeElement === term.textarea) {
    event.preventDefault();
  }
}
function phonePanePicker(pop, typing) {
  const ct = currentTab();
  if (!ct?.tab) return;
  const {s, b} = ct.info, held = holdView();
  for (const id of ct.tab.blocks) {
    const choice = item(pop, '', () => {
      closePop(!typing);
      if (!stillView(held) || !available() || !sessionOnline(s.id) || !currentTab()?.tab?.blocks.includes(id)) return;
      pickPane(s.id, id);
      if (typing && !state.observe) term.focus();
    });
    choice.classList.add('pane-choice');
    choice.setAttribute('role', 'menuitemradio');
    choice.setAttribute('aria-checked', String(id === b.id));
    choice.append(el('span', 'pane-picker-label', blockLabel(s, id)));
    markPane(choice, s.id, id);
    if (typing) choice.onmousedown = keepPaneTyping;
  }
  pop.append(el('div', 'pop-rule'));
  for (const [label, below] of [['Split right', false], ['Split below', true]]) {
    const action = item(pop, label, () => {
      closePop(!typing);
      if (stillView(held)) splitPane(below);
    });
    action.dataset.paneWrite = '';
    action.disabled = !canManage() || !sessionOnline(s.id);
    if (typing) action.onmousedown = keepPaneTyping;
  }
  const manage = paneAction(pop, 'Manage pane…', () => {
    if (!stillView(held) || !canType()) return;
    openPaneActions(buildPhonePaneActions);
  });
  if (typing) manage.onmousedown = keepPaneTyping;
}
function openPaneActions(build) {
  closePop(false);
  openPop($('pane-picker'), build);
}
$('pane-picker').onmousedown = keepPaneTyping;
$('pane-picker').onclick = event => {
  const typing = isTouchClick(event) && document.activeElement === term.textarea;
  openPop($('pane-picker'), pop => phonePanePicker(pop, typing), undefined, !typing);
};

// After a split or a border moved from this page, the panes it touched are sized to their new rects
// (owner, 2026-12-05; keys.js `paneSizeRequests`). Rex applies a size only when no other client owns
// the terminal, so a layout Rex.app shows keeps Rex.app's sizes.
function paneSizes(s) {
  const sizes = new Map();
  for (const b of s.blocks) {
    const size = split.sizes.get(K.alertKey(s.id, b.id));
    if (size) sizes.set(b.id, size);
  }
  return sizes;
}
function notePaneChange(ses, w) {
  if (!ses || !w || !canManage()) { state.pendingSize = null; return; }
  const sizes = paneSizes(ses);
  if (state.current && state.current.session === ses.id && state.cols > 0 && state.rows > 0) sizes.set(state.current.block, {cols: state.cols, rows: state.rows});
  const grid = K.windowGrid(w, sizes);
  state.pendingSize = grid ? {session: ses.id, win: w.id, rects: K.paneRects(w), grid, at: Date.now()} : null;
}
function sizeChangedPanes() {
  const ps = state.pendingSize; if (!ps) return;
  if (Date.now() - ps.at > 5000 || !canManage()) { state.pendingSize = null; return; }
  const ses = state.tree.find(x => x.id === ps.session);
  const w = ses && (ses.windows || []).find(x => x.id === ps.win);
  if (!w) return;
  const reqs = K.paneSizeRequests(ps.rects, w, ps.grid);
  if (!reqs.length) return;                                  // Rex has not changed the layout yet
  state.pendingSize = null;
  // The sizes known for these panes are from before the change. Judge the split by the ones asked for until
  // each pane says its own: Rex says nothing when a pane already had that size.
  for (const r of reqs) { split.sizes.set(K.alertKey(ps.session, r.b), {cols: r.cols, rows: r.rows}); send({t: 'size_pane', session: ps.session, block: r.b, cols: r.cols, rows: r.rows}); }
}
function splitPane(below) {
  const info = currentInfo(); if (!info || !canManage() || !sessionOnline(info.s.id)) return;
  state.pendingNew = {session: info.s.id, count: info.s.blocks.length, viewGen: state.viewGen, at: Date.now(), anchor: info.b.id};
  notePaneChange(info.s, K.windowOf(info.s, info.b.id));
  send({t: 'split', session: info.s.id, block: info.b.id, below: !!below});
}
function newTab() {
  const info = currentInfo(); if (!info || !canManage()) return;
  state.pendingNew = {session: info.s.id, count: info.s.blocks.length, viewGen: state.viewGen, at: Date.now()};
  send({t: 'new_terminal', session: info.s.id});
}

// The switcher: the session's tabs in a two-column grid, the current one outlined; under it the
// session's name and a dot per session. Choosing a dot (or swiping the grid) shows that session's tabs.
const sw = {session: null};
function switcherSessions() {
  return state.tree.filter(s => s.blocks.length && sessionOnline(s.id));
}
function openSwitcher(touch = false) {
  const dialog = $('switcher'), trigger = $('list-tabs');
  if (!isPhone() || phoneScreen() !== 'list' || !available() || dialog.open) return;
  const sessions = switcherSessions();
  const session = sessions.find(s => s.id === state.current?.session) ||
    sessions.find(s => s.host === hostId(browsingHost())) || sessions[0];
  if (!session) return;
  if (!history.state?.switcher || history.state.rweb !== 'list') {
    if (history.state?.rweb !== 'list') history.replaceState({rweb: 'list'}, '');
    history.pushState({rweb: 'list', switcher: true}, '');
  }
  closePop(false);
  sw.session = session.id;
  trigger.focus({preventScroll: true});
  trigger.setAttribute('aria-expanded', 'true');
  dialog.showModal();
  renderSwitcher();
  // Keep the active thumbnail's selection border clear after a tap. Keyboard users land on a card.
  const current = $('sw-grid').querySelector('[aria-current="true"]') || $('sw-close');
  (touch ? dialog : current).focus({preventScroll: true});
}
function hideSwitcher(touch = false) {
  if (!$('switcher').open) return;
  const trigger = $('list-tabs');
  $('switcher').close();
  trigger.setAttribute('aria-expanded', 'false');
  if (touch && document.activeElement === trigger) trigger.blur();
  clearTimeout(peekTimer);
}
function closeSwitcher(touch = false) {
  if (!$('switcher').open) return;
  hideSwitcher(touch);
  if (history.state?.switcher) history.back();
}
function renderSwitcher() {
  if (!$('switcher').open) return;
  const sessions = switcherSessions();
  const s = sessions.find(x => x.id === sw.session) || sessions[0];
  if (!s) { closeSwitcher(); return; }
  sw.session = s.id;
  const focused = document.activeElement.dataset.switchTarget;
  const grid = $('sw-grid'); grid.replaceChildren();
  for (const t of K.phoneTabs(s)) {
    const cur = !!state.current && state.current.session === s.id && t.blocks.includes(state.current.block);
    const card = el('button', 'swcard'); card.type = 'button'; card.dataset.switchTarget = t.id;
    const peek = el('div', 'peek'); peek.dataset.session = s.id; peek.dataset.block = t.open; peek.append(el('div', 'ptxt'));
    peek.setAttribute('aria-hidden', 'true');
    const caption = el('span', 'sw-caption');
    let label = t.label?.trim() || 'Terminal';
    if (t.blocks.length > 1) {
      label = t.blocks.map((id, i) => blockLabel(s, id)?.trim() || `Pane ${i + 1}`).join(' · ');
      caption.append(splitTag());
      card.setAttribute('aria-description', `${t.blocks.length} panes`);
    }
    caption.append(el('span', 'pname', label));
    card.append(peek, caption);
    if (t.blocks.some(b => state.alerts.has(K.alertKey(s.id, b)))) card.classList.add('needs-input');
    if (cur) card.setAttribute('aria-current', 'true');
    card.onclick = e => {
      if (!available() || !sessionOnline(s.id)) return notice('Not connected: terminal not opened');
      // Closing the dialog returns focus to Tabs. Only keyboard picks carry it into the terminal.
      hideSwitcher(e.detail > 0);
      pickTab(s.id, t);
    };
    grid.append(card);
  }
  const local = !multiHost() || s.host === hostId(state.hosts[0]);
  $('sw-session').replaceChildren(hostTypeIcon(local), el('span', '', sessionPath(s)));
  const dots = $('sw-dots'); dots.replaceChildren();
  sessions.forEach((x, i) => {
    const d = el('button', 'swdot'); d.type = 'button'; d.setAttribute('role', 'tab');
    d.dataset.switchTarget = 'session:' + x.id;
    d.setAttribute('aria-label', `${sessionPath(x)} (session ${i + 1} of ${sessions.length})`);
    d.setAttribute('aria-selected', String(x.id === s.id));
    d.onclick = () => { sw.session = x.id; renderSwitcher(); };
    dots.append(d);
  });
  if (focused) {
    const buttons = $('switcher').querySelectorAll('[data-switch-target]');
    ([...buttons].find(b => b.dataset.switchTarget === focused) || $('sw-close')).focus({preventScroll: true});
  }
  requestPeeks();
}
function switcherStep(dir) {
  const sessions = switcherSessions();
  const i = sessions.findIndex(x => x.id === sw.session), n = sessions[i + dir];
  if (n) { sw.session = n.id; renderSwitcher(); }
}
// Thumbnails: the last lines of each card's terminal (`peek`), asked for when the switcher shows them
// and again every few seconds while it stays open, each card at most once in PEEK_EVERY_MS.
const PEEK_EVERY_MS = 3000, PEEK_MAX = 12;
const peeks = new Map();                 // alertKey(session, block) -> {text, at}
let peekTimer = 0;
function requestPeeks() {
  clearTimeout(peekTimer);
  if (!$('switcher').open || !link.healthy) return;
  const now = Date.now();
  // At most PEEK_MAX cards a round: a session with many tabs costs no more than a few reads a second.
  const area = $('sw-grid').getBoundingClientRect();
  const shown = [...$('sw-grid').querySelectorAll('.peek')].filter(p => { const r = p.getBoundingClientRect(); return r.bottom > area.top && r.top < area.bottom; });
  for (const p of shown.slice(0, PEEK_MAX)) {
    const key = K.alertKey(p.dataset.session, p.dataset.block), got = peeks.get(key);
    if (got) peekText(p, got.text);
    if (!got || now - got.at >= PEEK_EVERY_MS) { peeks.set(key, {text: got ? got.text : '', at: now}); send({t: 'peek', session: p.dataset.session, block: p.dataset.block}); }
  }
  peekTimer = setTimeout(requestPeeks, PEEK_EVERY_MS);
}
function showPeek(m) {
  const key = K.alertKey(m.session, m.block);
  peeks.set(key, {text: String(m.text || ''), at: (peeks.get(key) || {at: Date.now()}).at});
  for (const p of $('sw-grid').querySelectorAll('.peek')) if (p.dataset.session === m.session && p.dataset.block === m.block) peekText(p, m.text || '');
}
// The text sits in a block pinned to the card's bottom: a bare text node in a bottom-justified flex box
// drew nothing in Mobile Safari (iPhone simulator, 2026-12-05).
function peekText(p, text) { const t = p.querySelector('.ptxt'); if (t) t.textContent = text; }
let peekScroll = 0;
$('sw-grid').addEventListener('scroll', () => { clearTimeout(peekScroll); peekScroll = setTimeout(requestPeeks, 150); }, {passive: true});
$('list-tabs').onclick = e => openSwitcher(isTouchClick(e));
$('sw-close').onclick = e => closeSwitcher(isTouchClick(e));
$('switcher').addEventListener('cancel', e => { e.preventDefault(); closeSwitcher(); });
$('switcher').addEventListener('keydown', e => {
  if (e.key !== 'Tab') return;
  const buttons = $('switcher').querySelectorAll('button'), first = buttons[0], last = buttons[buttons.length - 1];
  if (e.target === $('switcher') || (e.shiftKey ? e.target === first : e.target === last)) {
    e.preventDefault(); (e.shiftKey ? last : first).focus();
  }
});

// The phone's ⋯ menu, grouped as Rex for iOS groups it: the pane, the tab, the terminal's text and
// files, settings, the session.
function dockPane(s, w, bid) {
  if (!s || !w || !canManage()) return;
  const anchor = K.splitPanes(w).tiled[0];
  if (!anchor || anchor.b === bid) return;
  notePaneChange(s, w);
  send({t: 'move_pane', session: s.id, block: bid, anchor: anchor.b, side: 'right'});
}
function newFloatingPane(s, w) {
  if (!s || !canManage()) return;
  state.pendingNew = {session: s.id, count: s.blocks.length, viewGen: state.viewGen, at: Date.now()};
  notePaneChange(s, w);
  send({t: 'float_new', session: s.id, ...(w ? {window: w.id} : {})});
}
function paneAction(pop, label, action) {
  const button = item(pop, label, action);
  button.dataset.paneWrite = '';
  button.disabled = !canType();
  return button;
}
function buildMovePaneMenu(pop, s, b) {
  item(pop, '‹ Back to pane actions', () => openPaneActions(buildPhonePaneActions));
  pop.append(el('div', 'pop-rule'));
  const w = K.windowOf(s, b.id), held = holdView();
  for (const other of s.blocks.filter(o => o.id !== b.id)) {
    paneAction(pop, `Swap with ${other.label}`, () => {
      closePop(); if (!stillView(held) || !canType()) return;
      notePaneChange(s, w);
      send({t: 'swap_panes', session: s.id, block: b.id, other: other.id});
    });
    for (const [side, direction] of [['right', 'right of'], ['bottom', 'below']]) {
      paneAction(pop, `Move ${direction} ${other.label}`, () => {
        closePop(); if (!stillView(held) || !canType()) return;
        notePaneChange(s, w);
        send({t: 'move_pane', session: s.id, block: b.id, anchor: other.id, side});
      });
    }
  }
}
function buildPhonePaneActions(pop) {
  item(pop, '‹ Back to panes', () => openPaneActions(menu => phonePanePicker(menu, false)));
  const info = currentInfo();
  if (!info) return;
  pop.append(el('div', 'pop-rule'));
  const {s, b} = info, held = holdView();
  const {w, p} = currentPaneInWindow(s, b.id);
  paneAction(pop, 'Rename pane…', async () => {
    closePop();
    const label = await ask({title: 'Rename pane', label: 'Name', value: b.label, ok: 'Rename'});
    if (label && stillView(held) && canType()) send({t: 'rename_block', session: s.id, block: b.id, label});
  });
  if (s.blocks.length > 1) {
    paneAction(pop, 'Move pane…', () => openPaneActions(menu => buildMovePaneMenu(menu, s, b)));
  }
  if (p?.f) {
    if (K.splitPanes(w).tiled.length) {
      paneAction(pop, 'Dock pane', () => { closePop(); dockPane(s, w, b.id); });
    }
    paneAction(pop, p.m ? 'Restore floating pane' : 'Minimize floating pane', () => {
      closePop(); send({t: 'layer', session: s.id, block: b.id, action: p.m ? 'restore' : 'minimize'});
    });
  } else if (p) {
    paneAction(pop, 'Float pane', () => { closePop(); notePaneChange(s, w); send({t: 'float', session: s.id, block: b.id}); });
  }
  if (w) {
    for (const layer of K.floatingLayers(w).minimized) {
      const first = layer.panes.find(x => x.t !== false) || layer.panes[0];
      if (!first || first.b === b.id) continue;
      const name = first.l || blockLabel(s, first.b) || 'floating pane';
      paneAction(pop, `Restore ${name}`, () => {
        closePop(); send({t: 'layer', session: s.id, block: first.b, action: 'restore'}); openBlock(s.id, first.b);
      });
    }
  }
  paneAction(pop, 'New floating pane', () => { closePop(); newFloatingPane(s, w); });
  paneAction(pop, 'Close pane…', async () => {
    closePop();
    const confirmed = await confirmAction({title: 'Close this pane?', message: `The program running in "${b.label}" will end.`, ok: 'Close pane'});
    if (confirmed && stillView(held) && canType()) send({t: 'close_block', session: s.id, block: b.id});
  }).classList.add('danger');
}

// Swipes, as Rex for iOS takes them: across the terminal to the next or previous pane of the tab,
// across the header to the next or previous tab; across the switcher's grid to another session.
// Only a quick, clearly sideways, one-finger stroke counts (keys.js `swipeDir`), not one from the
// screen's edge (the browser's back gesture) and not while text is selected. A swipe on past the tab's
// last pane splits it to the right (Rex for iOS, checked 2026-12-05); otherwise
// it moves no further than the first or last.
// A redraw can take the touched text out of the page, and its `touchend` with it: that is heard on the text.
function onSwipe(elm, step) {
  let t0 = null;
  const end = e => {
    if (!t0 || e.changedTouches.length !== 1) { t0 = null; return; }
    const c = e.changedTouches[0], sel = String(window.getSelection ? window.getSelection() : '');
    const dir = K.swipeDir(t0.x, t0.y, c.clientX, c.clientY, performance.now() - t0.at, innerWidth, sel.length > 0);
    t0 = null;
    if (dir) step(dir);
  };
  elm.addEventListener('touchstart', e => {
    const target = e.target;
    target.addEventListener('touchend', ev => { if (!elm.contains(target)) end(ev); }, {passive: true, once: true});
    t0 = e.touches.length === 1 && isPhone() ? {x: e.touches[0].clientX, y: e.touches[0].clientY, at: performance.now()} : null;
  }, {passive: true});
  elm.addEventListener('touchmove', e => { if (e.touches.length !== 1) t0 = null; }, {passive: true});
  elm.addEventListener('touchcancel', () => { t0 = null; }, {passive: true});
  elm.addEventListener('touchend', end, {passive: true});
}
onSwipe($('stage'), dir => {
  const ct = currentTab(); if (!ct || !ct.tab) return;
  const i = ct.tab.blocks.indexOf(ct.info.b.id), n = ct.tab.blocks[i + dir];
  if (n) pickPane(ct.info.s.id, n);
  else if (dir > 0 && !(state.pendingNew && Date.now() - state.pendingNew.at < 5000)) splitPane(false);
});
onSwipe($('bar'), dir => {
  const ct = currentTab(); if (!ct || !ct.tab) return;
  const i = ct.tabs.indexOf(ct.tab), n = ct.tabs[i + dir];
  if (n) pickTab(ct.info.s.id, n);
});
onSwipe($('sw-grid'), dir => switcherStep(dir));

function updateControls() {
  const target = multiHost() ? browsingHost() : null;
  $('list-tabs').disabled = !isPhone() || !available() || !switcherSessions().length;
  $('new-session').disabled = !canCreateOn(hostId(target));
  $('new-session').setAttribute('aria-label', target ? 'New session on ' + target.name : 'New session');
  $('new-session').title = $('new-session').disabled ? 'Session creation unavailable' : $('new-session').getAttribute('aria-label');
  const paneOnline = sessionOnline(state.current?.session);
  $('tab-add').disabled = !canManage() || !paneOnline;
  const picker = $('pane-picker');
  picker.disabled = !available() || !paneOnline;
  if (picker.getAttribute('aria-expanded') === 'true') {
    if (picker.hidden || picker.disabled) closePop(false);
    else {
      for (const action of $('pop').querySelectorAll('[data-pane-write]')) action.disabled = !canType();
    }
  }
  const canToggleObserve = !state.locked && (available() || (state.manageHosts && bridgeAvailable()));
  { const eye = $('list-eye'); eye.setAttribute('aria-pressed', String(state.observe)); eye.disabled = !canToggleObserve; eye.title = state.locked ? 'View only (locked by the server)' : 'View only'; }
  $('menu').setAttribute('aria-expanded', String($('list').classList.contains('open')));
  const keysEnabled = ready() && canType();
  $('key-compose').disabled = !keysEnabled;
  const comboItem = $('pop-key-combos');
  if (comboItem) comboItem.disabled = !keysEnabled;
  if (!keysEnabled || (isPhone() && phoneScreen() !== 'term')) {
    setKeyCombos(false);
    if (usesTouchKeys()) setMoreKeys(false);
  }
  const download = $('pop-dl'), upload = $('pop-ul');
  if (download && upload) {
    const focused = document.activeElement;
    download.hidden = !state.canDownload; upload.hidden = !state.canUpload || !localFiles();
    download.disabled = upload.disabled = !keysEnabled;
    const empty = $('tool-files-empty'), filesTab = $('tool-tab-files');
    empty.hidden = !download.hidden || !upload.hidden;
    if (empty.hidden) filesTab.removeAttribute('aria-describedby');
    else filesTab.setAttribute('aria-describedby', empty.id);
    if (popFor === $('more') && [download, upload].includes(focused) && (focused.hidden || focused.disabled)) filesTab.focus();
  }
  for (const id of ['pop-copy', 'pop-clip', 'pop-find']) if ($(id)) $(id).disabled = !ready();
  if ($('pop-paste')) $('pop-paste').disabled = !ready() || !canManage();
  const fit = $('pop-fit'); if (fit) fit.disabled = !ready() || !canManage();
  const ro = $('pop-ro'); if (ro) { ro.setAttribute('aria-pressed', String(state.observe)); ro.disabled = !canToggleObserve; ro.textContent = state.locked ? 'View only (locked by the server)' : 'View only'; }
  const hi = $('pop-hist'); if (hi) hi.disabled = !ready() || state.historyRows === 0;
  updateHostControls();
}

// `restoring`: reopening the terminal this device had open (see `openRetry`), not the person's choice.
// `fromAlert`: switched from an alert toast; do not auto-focus and wait for `opened` before typing.
// `auto`: the page chose it (a neighbour closed, Rex's focus moved): someone on the phone's list stays there.
function openBlock(session, block, restoring, fromAlert, auto) {
  if (!available() || (state.tree.some(s => s.id === session) && !sessionOnline(session))) { notice('Not connected: terminal not opened'); return; }
  const host = state.tree.find(s => s.id === session)?.host;
  if (host) state.browseHost = host;
  lastFit = '';
  startRestore();                          // a refusal that will pass (too many at once) is asked again
  settleComposition(); dropGestures();     // a held key or a half-typed word is for the terminal being left
  const prevCurrent = state.current;
  const sameSplit = split.live && prevCurrent && prevCurrent.session === session && prevCurrent.block !== block && split.views.has(block);
  state.pendingNew = null;
  state.current = {session, block}; state.opened = false; state.openedFromAlert = !!fromAlert; state.exited = null; state.viewGen++; state.openGen++; state.hostLost = null; setTabLast(state.current); LS.set('last', state.current);
  rememberHostTerm(host || hostId(state.hosts[0]) || '', state.current);
  state.info = null; renderInfo();
  const existingAlert = state.alerts.get(K.alertKey(session, block));
  if (existingAlert && (existingAlert.kind === 'bell' || existingAlert.kind === 'notify')) state.alerts.delete(K.alertKey(session, block));
  forgetPaste(); copyPendingView = null;
  dropForeignUploads();
  if (split.pendingSwitch) { clearTimeout(split.pendingSwitch.timer); split.pendingSwitch = null; }
  if (sameSplit) {
    state.awaitSnapshot = true;
    state.scrollToBottom = true;
    const from = prevCurrent.block;
    const sw = {from, to: block, frames: [], readyTo: false, cols: null, rows: null, timer: 0};
    sw.timer = setTimeout(() => tryFinishSplitSwitch(true), 2000);
    split.pendingSwitch = sw;
    const fv = ensurePaneView(session, from);
    if (split.body) { fv.body = split.body; place(fv.host, split.body, 0); }
    setPaneViewParked(fv, true);
  } else {
    state.awaitSnapshot = false;
    state.scrollToBottom = true;
    term.reset();
  }
  virtualChords.clear(); clearLatched(); softReset();
  send({t: 'open', session, block});
  // On a wide screen typing goes to the terminal at once (on a phone this would pop up the keyboard):
  // what is typed right after a switch reaches the terminal just opened, as the bridge keeps the order.
  if (isPhone() && !(auto && phoneScreen() === 'list')) phoneToTerm(restoring);
  if (!auto || !isPhone()) closePop(false);
  if (!isPhone()) {
    closeListIfNarrow();
    state.focusOpened = !fromAlert;
    if (!restoring && !fromAlert) focusTerm();
  }
  renderAll(); renderStatus();
}
// Reopen the terminal this device had open last, once the tree says it still exists.
function maybeRestore() {
  if (state.tried || !available()) return;
  state.tried = true;
  if (isPhone() && history.state?.switcher) openSwitcher();
  const last = tabLast();
  if (!last || state.current) return;
  const exists = state.tree.some(s => s.id === last.session && s.blocks.some(b => b.id === last.block));
  if (exists) openBlock(last.session, last.block, true);
}

// ---- S4: the live split on tablet and desktop (keys.js `splitDecision`, docs/split-layout.md) ----
// A window with several panes is drawn as Rex lays it out where every pane can be read: the focused
// pane is the page's own terminal (typing, selection and the key bar work as before), each other
// terminal pane is a view on its own pane socket (`{t:'pane'}`: output only; the bridge refuses
// anything else on it), a pane that is not a terminal is a labelled placeholder, floating panes are
// drawn above at their rects. Clicking a pane focuses it (and Rex's focus, as `pickPane` does);
// Ctrl+Alt+arrow moves by direction; a header's ⤢ or a double-click enlarges a pane to today's
// single-terminal view. Panes are drawn at Rex's sizes: nothing here resizes Rex.
function layoutSetting() { return K.normalizeLayoutSetting(LS.get('layout', 'auto')); }
function splitWindow() { const info = currentInfo(); return info ? {info, w: K.windowOf(info.s, info.b.id)} : null; }
function splitEnlarge(bid) {
  split.enlarged = bid;
  if (bid && state.current && bid !== state.current.block) pickPane(state.current.session, bid);
  renderSplit(); layout(); focusTerm();
}
function splitMove(dir) {
  const sw = splitWindow(); if (!sw || !sw.w) return;
  const {tiled} = K.splitPanes(sw.w);
  const to = K.paneToward(tiled.filter(p => p.t !== false), state.current.block, dir);
  if (to) pickPane(sw.info.s.id, to);
}
function splitSwap(dir) {
  if (!canManage()) return;
  const sw = splitWindow(); if (!sw || !sw.w) return;
  const {tiled} = K.splitPanes(sw.w);
  const to = K.paneToward(tiled.filter(p => p.t !== false), state.current.block, dir);
  if (!to) return;
  notePaneChange(sw.info.s, sw.w);
  send({t: 'swap_panes', session: sw.info.s.id, block: state.current.block, other: to});
}
let suppressHdrClick = false, suppressTabClick = false;
function renderSplit() {
  const stage = $('stage');
  const sw = (views.now && !isPhone()) ? splitWindow() : null;
  const w = sw && sw.w;
  // While a pane of the same window opens, the split stays as drawn (its view keeps showing it).
  const winKey = w && JSON.stringify([sw.info.s.id, w.id]);
  if (!ready() && split.live && w && winKey === split.win && !split.enlarged) return;
  let live = false;
  if (w) {
    if (split.win !== winKey) {
      split.win = winKey; split.enlarged = null;
      // Rex's own zoom is where the page starts, once per window.
      const z = K.rexZoom(w);
      if (z && !split.zoomSeen.has(winKey)) { split.zoomSeen.add(winKey); split.enlarged = z; if (z !== sw.info.b.id && w.panes.some(p => p.b === z && p.t !== false)) { pickPane(sw.info.s.id, z); return; } }
    }
    if (split.enlarged && !w.panes.some(p => p.b === split.enlarged)) split.enlarged = null;
    // The open pane is minimized in Rex. If it was on screen until now, go to one that still is: keys must
    // not reach a pane nobody can see. If the person chose it, show it by itself.
    const cur = sw.info.b.id, min = w.panes.some(p => p.b === cur && p.m);
    if (split.enlargedMin && (!min || split.enlargedMin !== cur)) {
      if (split.enlarged === split.enlargedMin) split.enlarged = null;
      split.enlargedMin = null;
    }
    if (min && !split.enlargedMin) {
      const next = split.shown === cur && w.panes.find(p => p.t !== false && !p.m);
      split.shown = null;
      if (next) { pickPane(sw.info.s.id, next.b); return; }
      split.enlarged = split.enlargedMin = cur;
    }
    if (!min) split.shown = cur;
    const d = K.splitDecision({w, setting: layoutSetting(), view: views.now.view, kindOk: termKind === 'wterm', W: stage.clientWidth, H: stage.clientHeight, sizes: paneSizes(sw.info.s)});
    split.why = d.why;
    live = d.live && !split.enlarged && ready();
  } else split.win = null;
  split.live = live;
  if (live) split.fitted = winKey;
  document.documentElement.toggleAttribute('data-split', live);
  // Why a split window is shown one pane at a time (keys.js `splitDecision`), for tests and diagnostics.
  if (w && !live) document.documentElement.dataset.splitWhy = split.enlarged ? 'enlarged' : split.why; else delete document.documentElement.dataset.splitWhy;
  const sp = w ? K.splitPanes(w) : null;
  const fl = w ? K.floatingLayers(w) : {visible: [], minimized: []};
  const fallback = $('tab-split');
  fallback.hidden = !(w && !live && sp.tiled.length + sp.floating.length > 1);
  if (!fallback.hidden) {
    const why = split.enlarged ? 'enlarged' : split.why;
    const reason = {setting: 'One-pane layout is selected.', terminal: 'This renderer shows one pane at a time.',
      small: 'The available space is too small to show every pane.', many: 'This window has too many panes to show at once.',
      enlarged: 'This pane is enlarged.', unknown: 'Waiting for pane sizes.'}[why] || 'Waiting for the terminal.';
    fallback.title = 'Joined in Rex. ' + reason;
    fallback.setAttribute('aria-label', fallback.title + ' Show options');
  }
  const keep = new Set();
  let placedCur = false;
  if (live) {
    const W = stage.clientWidth, H = stage.clientHeight, sid = sw.info.s.id, cur = sw.info.b.id;
    const swPending = split.pendingSwitch && split.pendingSwitch.to === cur ? split.pendingSwitch : null;
    const {tiled} = sp;
    const drawPane = (p, z, layer) => {
      const box = K.paneBox(p.r, W, H);
      keep.add(p.b);
      const hdr = splitPart(stage, 'phdr', p.b, () => {
        const h = el('div', 'phdr');
        const minb = el('button', 'pbtn pmin', '—');
        minb.type = 'button'; minb.setAttribute('aria-label', 'Minimize floating pane'); minb.title = 'Minimize';
        const dockb = el('button', 'pbtn pdock', '⬓');
        dockb.type = 'button'; dockb.setAttribute('aria-label', 'Dock pane into tiled layout'); dockb.title = 'Dock';
        const big = el('button', 'pbig', '⤢');
        big.type = 'button'; big.setAttribute('aria-label', 'Enlarge this pane'); big.title = 'Enlarge (double-click a header)';
        h.append(el('span', 'plabel'), minb, dockb, big);
        return h;
      });
      hdr._pane = p; hdr._sid = sid; hdr._layer = layer || null; hdr._box = box;
      hdr.querySelector('.plabel').textContent = p.l || blockLabel(sw.info.s, p.b) || 'pane';
      const minb = hdr.querySelector('.pmin'), dockb = hdr.querySelector('.pdock');
      minb.hidden = !p.f || !canManage();
      minb.onclick = e => { e.stopPropagation(); send({t: 'layer', session: sid, block: p.b, action: 'minimize'}); };
      dockb.hidden = !p.f || !canManage() || tiled.length === 0;
      dockb.onclick = e => { e.stopPropagation(); dockPane(sw.info.s, w, p.b); };
      hdr.querySelector('.pbig').onclick = e => { e.stopPropagation(); splitEnlarge(p.b); };
      if (p.t !== false) paneGesture(hdr, () => { if (suppressHdrClick) return; pickPane(sid, p.b); focusTerm(); });
      hdr.ondblclick = () => { if (p.t !== false) splitEnlarge(p.b); };
      hdr.classList.toggle('focused', p.b === cur);
      hdr.classList.toggle('floating', !!p.f);
      place(hdr, {x: box.x, y: box.y, w: box.w, h: K.SPLIT_HEADER_PX}, z + 1);
      if (p.b === cur) {
        placedCur = true;
        split.body = box.body;
        if (swPending && split.views.has(p.b)) {
          // Keep the destination pane's live pview visible until both panes are ready to swap.
          const v = split.views.get(p.b);
          setPaneViewParked(v, false);
          v.body = box.body; place(v.host, box.body, z); fitPaneView(v);
        } else {
          if (split.views.has(p.b)) {
            const pv = split.views.get(p.b);
            pv.body = box.body; place(pv.host, box.body, 0);
            setPaneViewParked(pv, true);
          }
          $('term').hidden = false;
          placeTerm(stage, keep, box.body, z);
        }
      } else if (p.t === false) {
        const ph = splitPart(stage, 'pholder', p.b, () => el('div', 'pholder'));
        ph.textContent = `${p.l || 'pane'}: not a terminal (shown in Rex)`;
        place(ph, box.body, z);
      } else {
        const v = ensurePaneView(sid, p.b);
        const holdingFrom = !!(swPending && p.b === swPending.from);
        setPaneViewParked(v, holdingFrom);
        v.body = box.body; place(v.host, box.body, holdingFrom ? Math.max(0, z - 1) : z); fitPaneView(v);
        if (holdingFrom) {
          $('term').hidden = false;
          placeTerm(stage, keep, box.body, z);
        }
      }
    };
    for (const p of tiled) drawPane(p, 1, null);
    for (const layer of fl.visible) {
      const lx = Math.round(layer.b[0] * W), ly = Math.round(layer.b[1] * H);
      const lw = Math.round((layer.b[0] + layer.b[2]) * W) - lx, lh = Math.round((layer.b[1] + layer.b[3]) * H) - ly;
      const fkey = 'flayer:' + layer.i;
      keep.add(fkey);
      const frame = splitPart(stage, 'flayer', fkey, () => el('div', 'flayer'));
      frame.classList.toggle('focused', layer.panes.some(p => p.b === cur));
      const rzEl = [...stage.getElementsByClassName('fresize')].find(n => n.dataset.b === 'fresize:' + layer.i);
      if (!rzEl?.dataset.dragging) place(frame, {x: lx, y: ly, w: Math.max(0, lw), h: Math.max(0, lh)}, layer.z);
      for (const p of layer.panes) drawPane(p, layer.z + 1, layer);
      if (canManage() && layer.panes.length) {
        const rkey = 'fresize:' + layer.i;
        keep.add(rkey);
        const rz = splitPart(stage, 'fresize', rkey, () => el('div', 'fresize'));
        rz.title = 'Drag to resize floating pane';
        rz._layer = layer; rz._sid = sid; rz._frame = frame;
        if (!rz.dataset.dragging) place(rz, {x: lx + Math.max(0, lw) - 14, y: ly + Math.max(0, lh) - 14, w: 14, h: 14}, layer.z + 3);
      }
    }
    if (!placedCur) {
      split.body = null;
      $('term').hidden = true;
    }
    // The tiled layer's borders, to drag (S6). Not in observe mode.
    if (canManage()) for (const spItem of w.splits || []) {
      if (spItem.layer) continue;
      const sides = K.splitSides(spItem, tiled); if (!sides) continue;
      const key = 'border:' + spItem.id;
      keep.add(key);
      const bd = splitPart(stage, 'pborder', key, () => el('div', 'pborder'));
      bd.classList.toggle('v', !!spItem.v);
      bd.setAttribute('role', 'separator'); bd.setAttribute('aria-orientation', spItem.v ? 'horizontal' : 'vertical');
      bd.title = 'Drag to move the border';
      bd._sp = spItem; bd._sides = sides; bd._sid = sid;
      if (!bd.dataset.dragging) place(bd, K.borderBox(spItem, W, H), 5);
    }
  } else {
    if (split.pendingSwitch) tryFinishSplitSwitch(true);
    split.body = null;
    $('term').hidden = false;
    $('term').classList.remove('in-split'); for (const k of ['left', 'top', 'width', 'height', 'max-height', 'z-index']) $('term').style.removeProperty(k);
    if (termKind === 'wterm' && term && term.wt && term.wt._lockHeight) term.wt._lockHeight();
  }
  // Minimized floating layers: shown as chips at the bottom-left of the stage on desktop/tablet.
  if (w && !isPhone() && fl.minimized.length) {
    keep.add('fchips');
    const bar = splitPart(stage, 'fchips', 'fchips', () => el('div', 'fchips'));
    bar.replaceChildren();
    for (const layer of fl.minimized) {
      const first = layer.panes.find(p => p.t !== false) || layer.panes[0];
      const names = layer.panes.map(p => p.l || blockLabel(sw.info.s, p.b) || 'pane').join(' · ');
      const chip = el('button', 'fchip', names);
      chip.type = 'button';
      chip.title = `Restore floating pane: ${names}`;
      chip.onclick = () => {
        if (!first) return;
        if (canManage()) {
          notePaneChange(sw.info.s, w);
          send({t: 'layer', session: sw.info.s.id, block: first.b, action: 'restore'});
        }
        if (first.t !== false) openBlock(sw.info.s.id, first.b);
      };
      bar.append(chip);
    }
  }
  for (const n of [...stage.querySelectorAll('.phdr, .pholder, .pborder, .flayer, .fresize, .fchips, .dropzone, .pbg')]) if (!keep.has(n.dataset.b)) n.remove();
  for (const [bid, v] of split.views) if (!live || !keep.has(bid) || (sw && v.sid !== sw.info.s.id)) closePaneView(v);
  broadcastVisiblePanes();
}
// The open terminal's window, kept for when it closes: the tree without it can arrive before `closed`.
function noteWindow() {
  const sw = splitWindow();
  if (sw?.w) split.lastWindow = {sid: sw.info.s.id, open: sw.info.b.id, panes: sw.w.panes.filter(p => p.t !== false && !p.m).map(p => p.b)};
}
function remainingSplitPane(sid, closedBid) {
  const s = state.tree.find(x => x.id === sid);
  const exists = bid => !!bid && bid !== closedBid && (!s || s.blocks.some(b => b.id === bid));
  const w = s && K.windowOf(s, closedBid);
  const fromWin = w?.panes.find(p => p.t !== false && !p.m && exists(p.b));
  if (fromWin) return fromWin.b;
  for (const v of split.views.values()) if (v.sid === sid && exists(v.bid)) return v.bid;
  if (split.lastWindow && split.lastWindow.sid === sid && split.lastWindow.open === closedBid) {
    const fromLast = split.lastWindow.panes.find(exists);
    if (fromLast) return fromLast;
  }
  return null;
}
function setPaneViewParked(v, parked) {
  const wasParked = !!v.parked;
  v.parked = parked;
  v.host.hidden = false;
  v.host.classList.toggle('pview', !parked);
  v.host.classList.toggle('pview-parked', parked);
  v.cover.classList.toggle('pcover', !parked);
  if (parked) {
    // Keep parked views pinned to bottom so live output arriving while parked follows output.
    if (v.term?.wt) v.term.wt._pinnedToBottom = true;
  } else if (wasParked) {
    fitPaneView(v);
    const pin = () => { if (!v.closed && !v.parked) v.term?.scrollToBottom?.(); };
    pin();
    requestAnimationFrame(() => { pin(); requestAnimationFrame(pin); });
  }
}
function tryFinishSplitSwitch(force) {
  const sw = split.pendingSwitch;
  if (!sw) return;
  if (!force && !sw.readyTo) return;
  const fromView = split.views.get(sw.from);
  const fromReady = !fromView || (fromView.opened && fromView.awaitSnapshot === null);
  if (!force && !fromReady) return;
  clearTimeout(sw.timer);
  split.pendingSwitch = null;
  if (sw.cols && sw.rows) term.resize(sw.cols, sw.rows);
  if (sw.frames.length) {
    state.awaitSnapshot = false;
    state.scrollToBottom = false;
    term.reset();
    for (const chunk of sw.frames) term.write(chunk);
  } else if (force) {
    // Destination redraw hasn't arrived yet: keep awaitSnapshot/scrollToBottom armed so the
    // first frame that arrives resets and scrolls cleanly instead of leaving #term stale.
    state.awaitSnapshot = true;
    state.scrollToBottom = true;
    term.reset();
  }
  renderSplit(); layout();
  term.scrollToBottom?.();
  requestAnimationFrame(() => term.scrollToBottom?.());
}
function splitPart(stage, cls, bid, make) {
  let n = [...stage.getElementsByClassName(cls)].find(x => x.dataset.b === bid);
  if (!n) { n = make(); n.dataset.b = bid; stage.append(n); }
  return n;
}
// Important: the page's terminal has a full-stage size in the style sheet outside a split.
function place(n, b, z) {
  for (const [k, v] of [['left', b.x + 'px'], ['top', b.y + 'px'], ['width', b.w + 'px'], ['height', b.h + 'px'], ['z-index', String(z)]]) n.style.setProperty(k, v, 'important');
}
// For wterm in a split, let _lockHeight() own #term's height (rows * rowHeight, capped by max-height)
// so extra vertical pixels never expose scrollback rows above row 0 after `clear`, while .pbg fills the pane rect.
function placeTerm(stage, keep, b, z) {
  const t = $('term');
  t.classList.add('in-split');
  if (termKind !== 'wterm') { place(t, b, z); return; }
  keep.add('term-bg');
  const bg = splitPart(stage, 'pbg', 'term-bg', () => { const d = el('div', 'pbg'); d.style.cssText = 'position:absolute;background:var(--term-bg);pointer-events:none'; return d; });
  if (bg.nextSibling !== t) stage.insertBefore(bg, t);
  place(bg, b, z);
  t.style.removeProperty('height');
  for (const [k, v] of [['left', b.x + 'px'], ['top', b.y + 'px'], ['width', b.w + 'px'], ['max-height', b.h + 'px'], ['z-index', String(z)]]) t.style.setProperty(k, v, 'important');
  if (term && term.wt && term.wt._lockHeight) term.wt._lockHeight();
}
// ---- pane views: one pane socket and one wterm each ----
const pausedPanes = new Map(); // Token streams need a tap even if the layout is redrawn.
function ensurePaneView(sid, bid) {
  const had = split.views.get(bid);
  if (had && had.sid === sid) return had;
  if (had) closePaneView(had);
  const host = el('div', 'pview'), body = el('div', 'pterm'), cover = el('div', 'pcover');
  host.dataset.b = bid; host.append(body, cover); $('stage').append(host);
  cover.title = 'Click to type here';
  // The cover goes away with this view as the pane becomes the page's own: keep the keyboard on it.
  // On a touch screen the keyboard stays up when it was up (iPad simulator, 2026-12-05: a tap on another
  // pane used to drop it): the page's input box is focused again inside the tap, which iOS requires.
  let typing = false;
  cover.addEventListener('pointerdown', () => { typing = !!term.textarea && document.activeElement === term.textarea; });
  cover.onclick = () => {
    pickPane(sid, bid);
    if (focusOnOpen()) requestAnimationFrame(() => term.focus());
    else if (typing) term.focus();
  };
  cover.ondblclick = () => splitEnlarge(bid);
  const badge = el('div', 'pane-health'), label = el('span'), retry = el('button', '', 'Retry pane');
  badge.hidden = true; label.setAttribute('role', 'status'); retry.type = 'button'; badge.append(label, retry); host.append(badge);
  const key = JSON.stringify([sid, bid]);
  const v = {sid, bid, key, host, cover, badge, label, retryButton: retry, body: null, el: body, term: null, ws: null, opened: false, retry: 0, timer: 0, closed: false, received: pausedPanes.get(key) || 0};
  retry.onclick = () => { if (v.term && !v.ws) paneConnect(v); };
  split.views.set(bid, v);
  // wterm takes the keyboard as it starts, before its promise settles: give it back to the focused pane,
  // and never take it. On a touch screen it is given back only when the page's input box is what lost
  // it, so a tap on another pane keeps the keyboard up (iPad simulator, 2026-12-05).
  body.addEventListener('focusin', e => {
    const previous = e.relatedTarget;
    try { e.target.blur(); } catch {}
    if (split.live && previous?.isConnected && !host.contains(previous)) previous.focus({preventScroll: true});
  });
  window.makeWtermTerminal(body, {fontSize: state.fontSize}).then(t => {
    if (v.closed) { try { t.dispose ? t.dispose() : t.wt.destroy(); } catch {} return; }
    v.term = t; t.onData(() => {});                      // nothing typed here: typing goes to the focused pane
    if (t.textarea) { t.textarea.tabIndex = -1; t.textarea.readOnly = true; }
    if (state.termTheme) t.options.theme = state.termTheme;
    fitPaneView(v);
    if (state.tokenMode && (pausedPanes.has(key) || !available())) panePaused(v);
    else paneConnect(v);
  }).catch(e => { console.warn('pane view', e); });
  return v;
}
function panePaused(v) {
  v.opened = false; v.badge.hidden = false; v.retryButton.disabled = false;
  v.label.textContent = v.received ? 'Paused · last received ' + new Date(v.received).toLocaleTimeString() : 'Paused · no snapshot received';
  if (state.tokenMode) pausedPanes.set(v.key, v.received);
}
function paneConnect(v) {
  clearTimeout(v.timer); v.timer = 0;
  if (v.closed) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}ws${location.search}`);
  ws.binaryType = 'arraybuffer'; v.ws = ws; v.opened = false; v.checked = false;
  v.retryButton.disabled = true; v.lastRx = performance.now(); v.awaitSnapshot = v.lastRx;
  let first = true;
  ws.onmessage = ev => {
    if (v.ws !== ws || v.closed) return;
    v.lastRx = performance.now();
    if (first) {
      first = false;
      if (state.tokenMode && !K.looksLikeRweb(ev.data)) { ws.close(); return; }
      v.checked = true;
      ws.send(JSON.stringify({t: 'pane'})); ws.send(JSON.stringify({t: 'open', session: v.sid, block: v.bid}));
    }
    if (typeof ev.data !== 'string') {
      if (v.opened) {
        const firstSnap = v.awaitSnapshot !== null;
        if (firstSnap) v.term.reset();
        v.term.write(new Uint8Array(ev.data)); v.received = Date.now();
        v.awaitSnapshot = null; v.badge.hidden = true; v.retry = 0; pausedPanes.delete(v.key);
        if (firstSnap) {
          const pin = () => { if (!v.closed) v.term?.scrollToBottom?.(); };
          pin();
          requestAnimationFrame(() => { pin(); requestAnimationFrame(pin); });
        }
        tryFinishSplitSwitch(false);
      }
      return;
    }
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'opened' && m.session === v.sid && m.block === v.bid) {
      v.opened = true; v.awaitSnapshot = performance.now();
      split.sizes.set(v.key, {cols: m.cols, rows: m.rows});
      v.term.resize(m.cols, m.rows); fitPaneView(v);
    } else if (m.t === 'closed' || m.t === 'error' && m.for === 'open' || m.t === 'rex' && !m.up) ws.close();
  };
  ws.onclose = () => {
    if (v.ws !== ws || v.closed) return;
    v.ws = null; panePaused(v);
    if (state.tokenMode) return;
    v.retry = Math.min(8000, (v.retry || 250) * 2);
    v.timer = setTimeout(() => { if (!state.tokenMode) paneConnect(v); else panePaused(v); }, v.retry);
  };
}
function fitPaneView(v) { if (v.term && v.body) v.term.fitFont(state.fontSize, v.body.w, v.body.h); }
function closePaneView(v) {
  v.closed = true; clearTimeout(v.timer);
  if (v.ws) { const ws = v.ws; v.ws = null; try { ws.close(); } catch {} }
  if (v.term) { try { v.term.dispose ? v.term.dispose() : v.term.wt.destroy(); } catch {} }
  v.host.remove();
  if (split.views.get(v.bid) === v) split.views.delete(v.bid);
}
const paneWatchLate = lateTimer(3000);
setInterval(() => {
  const now = performance.now(), late = paneWatchLate();
  for (const v of split.views.values()) {
    if (!v.ws) continue;
    if (late) { v.lastRx = now; if (v.awaitSnapshot !== null) v.awaitSnapshot = now; }
    if (now - v.lastRx > 8000 || v.awaitSnapshot !== null && now - v.awaitSnapshot > 8000) v.ws.close();
    else if (v.checked && v.ws.readyState === 1) v.ws.send('{"t":"ping"}');
  }
}, 3000);
$('tab-split').onclick = () => openPop($('tab-split'), pop => {
  const btn = $('tab-split'); pop.append(el('p', 'split-reason', btn.title));
  if (split.enlarged) item(pop, 'Show the split', () => { closePop(); splitEnlarge(null); });
  else if (split.why === 'setting' || split.why === 'terminal') item(pop, 'Open settings', () => { closePop(); showSettings(btn); });
  else if (split.why === 'small' && $('list').classList.contains('open')) item(pop, 'Hide sidebar for more space', () => { closePop(); setList(false); });
  const sw = splitWindow();
  for (const p of sw?.w?.panes || []) if (p.t !== false && p.b !== sw.info.b.id) item(pop, 'View ' + blockLabel(sw.info.s, p.b), () => { closePop(); openBlock(sw.info.s.id, p.b); });
});
// Dragging a border: the handle follows the pointer and the ratio goes to Rex on release
// (`resize_split`, `session.resize_pane`); the next tree draws the panes at their new rects.
$('stage').addEventListener('pointerdown', e => {
  const bd = e.target.closest && e.target.closest('.pborder'); if (!bd || !canManage()) return;
  e.preventDefault();
  const sp = bd._sp, stage = $('stage'), rect = stage.getBoundingClientRect();
  const W = stage.clientWidth, H = stage.clientHeight, id = e.pointerId;
  try { bd.setPointerCapture(id); } catch {}
  bd.dataset.dragging = '1';
  let ratio = sp.ratio;
  const move = ev => {
    if (ev.pointerId !== id) return;
    const pos = sp.v ? ev.clientY - rect.top : ev.clientX - rect.left;
    ratio = K.dragRatio(sp, pos, W, H);
    place(bd, K.borderBox({...sp, ratio}, W, H), 5);
  };
  const end = ev => {
    if (ev.type !== 'blur' && ev.pointerId !== id) return;
    bd.removeEventListener('pointermove', move); bd.removeEventListener('pointerup', end); bd.removeEventListener('pointercancel', end); bd.removeEventListener('lostpointercapture', end);
    window.removeEventListener('blur', end);
    delete bd.dataset.dragging;
    if (ev.type === 'pointerup' && Math.abs(ratio - sp.ratio) >= 0.005) {
      const ses = state.tree.find(x => x.id === bd._sid);
      notePaneChange(ses, ses && K.windowOf(ses, bd._sides.before));
      send({t: 'resize_split', session: bd._sid, before: bd._sides.before, after: bd._sides.after, v: !!sp.v, ratio});
    } else place(bd, K.borderBox(sp, W, H), 5);
  };
  bd.addEventListener('pointermove', move); bd.addEventListener('pointerup', end); bd.addEventListener('pointercancel', end); bd.addEventListener('lostpointercapture', end);
  window.addEventListener('blur', end);
});

// C3: dragging a floating layer's corner handle resizes the layer (`place_layer`).
$('stage').addEventListener('pointerdown', e => {
  const rz = e.target.closest && e.target.closest('.fresize'); if (!rz || !canManage()) return;
  e.preventDefault();
  const layer = rz._layer, frame = rz._frame, sid = rz._sid;
  const stage = $('stage'), W = stage.clientWidth, H = stage.clientHeight, id = e.pointerId;
  if (!(W > 0 && H > 0) || !layer || !layer.panes.length) return;
  try { rz.setPointerCapture(id); } catch {}
  rz.dataset.dragging = '1';
  const x0 = e.clientX, y0 = e.clientY;
  let bounds = layer.b;
  const move = ev => {
    if (ev.pointerId !== id) return;
    bounds = K.resizeLayerBounds(layer.b, (ev.clientX - x0) / W, (ev.clientY - y0) / H);
    const lx = Math.round(bounds[0] * W), ly = Math.round(bounds[1] * H);
    const lw = Math.round(bounds[2] * W), lh = Math.round(bounds[3] * H);
    place(frame, {x: lx, y: ly, w: lw, h: lh}, layer.z);
    place(rz, {x: lx + lw - 14, y: ly + lh - 14, w: 14, h: 14}, layer.z + 3);
  };
  const end = ev => {
    if (ev.type !== 'blur' && ev.pointerId !== id) return;
    rz.removeEventListener('pointermove', move); rz.removeEventListener('pointerup', end); rz.removeEventListener('pointercancel', end); rz.removeEventListener('lostpointercapture', end);
    window.removeEventListener('blur', end);
    delete rz.dataset.dragging;
    if (ev.type === 'pointerup' && bounds.some((v, i) => Math.abs(v - layer.b[i]) >= 0.005)) {
      const ses = state.tree.find(x => x.id === sid);
      notePaneChange(ses, ses && K.windowOf(ses, layer.panes[0].b));
      send({t: 'place_layer', session: sid, block: layer.panes[0].b, bounds});
    } else renderSplit();
  };
  rz.addEventListener('pointermove', move); rz.addEventListener('pointerup', end); rz.addEventListener('pointercancel', end); rz.addEventListener('lostpointercapture', end);
  window.addEventListener('blur', end);
});

// C2 & C3: dragging a pane header. Floating headers move the floating layer (`place_layer`);
// tiled headers move or swap panes (`move_pane` / `swap_panes`) when dropped on another pane or tab.
$('stage').addEventListener('pointerdown', e => {
  if (e.button && e.button !== 0) return;
  if (e.target.closest && e.target.closest('.phdr button')) return;
  const hdr = e.target.closest && e.target.closest('.phdr'); if (!hdr || !canManage() || !hdr._pane) return;
  const p = hdr._pane, sid = hdr._sid, layer = hdr._layer;
  const stage = $('stage'), rect = stage.getBoundingClientRect();
  const W = stage.clientWidth, H = stage.clientHeight, id = e.pointerId;
  if (!(W > 0 && H > 0)) return;
  const x0 = e.clientX, y0 = e.clientY;
  let started = false, dropEl = null, hitPane = null, hitTab = null, nextBounds = layer ? layer.b : null;
  const clearTabMarks = () => { for (const b of $('tabs').querySelectorAll('button.drop-onto')) b.classList.remove('drop-onto'); };
  const move = ev => {
    if (ev.pointerId !== id) return;
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!started) {
      if (Math.hypot(dx, dy) < 8) return;
      started = true;
      try { hdr.setPointerCapture(id); } catch {}
      hdr.classList.add('dragging');
      if (layer) raiseIfFloating(sid, p.b);
    }
    if (layer) {
      nextBounds = K.moveLayerBounds(layer.b, dx / W, dy / H);
      const frame = [...stage.getElementsByClassName('flayer')].find(n => n.dataset.b === 'flayer:' + layer.i);
      if (frame) place(frame, {x: Math.round(nextBounds[0] * W), y: Math.round(nextBounds[1] * H), w: Math.round(nextBounds[2] * W), h: Math.round(nextBounds[3] * H)}, layer.z);
      return;
    }
    clearTabMarks();
    hitPane = null; hitTab = null;
    const sw = splitWindow();
    const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
    if (sw && sw.w && px >= 0 && px <= W && py >= 0 && py <= H) {
      for (const cand of K.splitPanes(sw.w).tiled) {
        if (cand.b === p.b) continue;
        const box = K.paneBox(cand.r, W, H);
        const zone = K.dropZone(px, py, box);
        if (zone) { hitPane = {anchor: cand.b, zone, box}; break; }
      }
    }
    if (hitPane) {
      if (!dropEl) { dropEl = el('div', 'dropzone'); dropEl.append(el('span', 'drop-caption')); dropEl.dataset.b = 'dropzone'; }
      if (!dropEl.isConnected) stage.append(dropEl);
      dropEl.firstChild.textContent = hitPane.zone === 'center' ? 'Swap panes' : 'Split ' + hitPane.zone;
      place(dropEl, K.dropHighlightBox(hitPane.box, hitPane.zone), 95);
    } else {
      if (dropEl) { dropEl.remove(); dropEl = null; }
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const tb = under && under.closest ? under.closest('#tabs button') : null;
      if (tb && tb.dataset.block && tb.dataset.block !== p.b && (!sw || !sw.w || tb.dataset.win !== sw.w.id)) {
        tb.classList.add('drop-onto');
        hitTab = {anchor: tb.dataset.block};
      }
    }
  };
  const cancel = ev => { if (ev.key === 'Escape') end({type: 'cancel', pointerId: id}); };
  const stale = ev => { if (ev.isPrimary) end({type: 'cancel', pointerId: id}); };   // the release was lost
  const end = ev => {
    if (ev.type !== 'blur' && ev.pointerId !== id) return;
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
    window.removeEventListener('blur', end); window.removeEventListener('keydown', cancel); window.removeEventListener('pointerdown', stale, true);
    hdr.classList.remove('dragging');
    if (dropEl) { dropEl.remove(); dropEl = null; }
    clearTabMarks();
    if (!started) return;
    suppressHdrClick = true; setTimeout(() => { suppressHdrClick = false; }, 50);
    if (ev.type !== 'pointerup') { renderSplit(); return; }
    if (layer) {
      if (nextBounds && nextBounds.some((v, i) => Math.abs(v - layer.b[i]) >= 0.005)) {
        send({t: 'place_layer', session: sid, block: p.b, bounds: nextBounds});
      } else renderSplit();
      return;
    }
    const ses = state.tree.find(x => x.id === sid);
    const w = ses && K.windowOf(ses, p.b);
    if (hitPane) {
      notePaneChange(ses, w);
      if (hitPane.zone === 'center') send({t: 'swap_panes', session: sid, block: p.b, other: hitPane.anchor});
      else send({t: 'move_pane', session: sid, block: p.b, anchor: hitPane.anchor, side: hitPane.zone});
    } else if (hitTab) {
      notePaneChange(ses, w);
      send({t: 'move_pane', session: sid, block: p.b, anchor: hitTab.anchor, side: 'right'});
    }
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
  window.addEventListener('blur', end); window.addEventListener('keydown', cancel); window.addEventListener('pointerdown', stale, true);
});

// A tab represents a terminal block. Reordering on the strip moves its window,
// but dropping onto the stage moves only that block, leaving its siblings in place.
function tabSplitTarget(stage, under, x, y, sw, source) {
  if (!sw.w || !stage.contains(under) || under.closest('.fchips, .fresize, .pborder')) return null;
  const cur = sw.info.b.id, W = stage.clientWidth, H = stage.clientHeight;
  const pane = under.closest('.pview, .phdr, .pholder');
  const bid = split.live ? (pane ? pane.dataset.b : $('term').contains(under) ? cur : null) : cur;
  if (!bid || bid === source) return null;
  const anchor = K.splitPanes(sw.w).tiled.find(p => p.b === bid && p.t !== false);
  if (!anchor) return null;
  const box = split.live ? K.paneBox(anchor.r, W, H) : {x: 0, y: 0, w: W, h: H};
  const rect = stage.getBoundingClientRect(), side = K.dropZone(x - rect.left, y - rect.top, box);
  return side && side !== 'center' ? {anchor: bid, side, box} : null;
}
$('tabs').addEventListener('pointerdown', e => {
  const btn = e.target.closest('button[data-block]'), info = currentInfo();
  if (!btn || !e.isPrimary || e.button !== 0 || !canManage() || !info || !btn.dataset.win) return;
  const sid = info.s.id, source = btn.dataset.block, draggedWin = btn.dataset.win;
  const viewGen = state.viewGen, stage = $('stage'), id = e.pointerId;
  let started = false, preview = null, marked = null, cancelled = false;
  function clear() {
    if (marked) { marked.classList.remove('drop-before', 'drop-after'); marked = null; }
    $('tab-destination').textContent = '';
    if (preview) { preview.remove(); preview = null; }
  }
  function target(ev) {
    const sw = splitWindow();
    if (cancelled || !sw || !ready() || !canManage() || state.viewGen !== viewGen || sw.info.s.id !== sid || isPhone()) return null;
    if (K.windowOf(sw.info.s, source)?.id !== draggedWin) return null;
    const under = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!under) return null;
    const over = under.closest('#tabs button') || under.closest('#tabs .split-tabs')?.querySelector('button');
    if (over) {
      const r = over.getBoundingClientRect(), after = ev.clientX > r.left + r.width / 2;
      const tab = K.tabReorderTarget(sw.info.s.windows.map(w => w.id), draggedWin, over.dataset.win, after);
      if (!tab) return null;
      const members = [...$('tabs').querySelectorAll('[data-win]')].filter(t => t.dataset.win === over.dataset.win);
      const edge = after ? members.at(-1) : members[0];
      const label = sw.info.s.windows.find(w => w.id === over.dataset.win)?.label || members.map(t => t.textContent).join(', ');
      return {tab, edge: edge.closest('.split-tabs') || edge, after, caption: `Move window ${after ? 'after' : 'before'} ${label}`};
    }
    const pane = tabSplitTarget(stage, under, ev.clientX, ev.clientY, sw, source);
    return pane && {pane, sw};
  }
  function move(ev) {
    if (ev.pointerId !== id || cancelled) return;
    if (!started && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 8) return;
    started = true;
    const to = target(ev); if (!to) { clear(); return; }
    if (to.tab) {
      const cls = to.after ? 'drop-after' : 'drop-before';
      if (marked !== to.edge || !marked.classList.contains(cls)) {
        clear(); marked = to.edge; marked.classList.add(cls); $('tab-destination').textContent = to.caption;
      }
      return;
    }
    if (marked) clear();
    if (!preview || !preview.isConnected) { preview = el('div', 'dropzone tab-dropzone'); preview.append(el('span', 'drop-caption')); stage.append(preview); }
    preview.firstChild.textContent = 'Split ' + to.pane.side;
    place(preview, K.dropHighlightBox(to.pane.box, to.pane.side), 95);
  }
  function cancel(ev) { if (ev.key === 'Escape') { cancelled = true; clear(); } }
  function stale(ev) { if (ev.isPrimary) end({type: 'cancel', pointerId: id}); }
  function end(ev) {
    if (ev.pointerId !== id && ev.type !== 'blur') return;
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end); window.removeEventListener('keydown', cancel); window.removeEventListener('blur', end); window.removeEventListener('pointerdown', stale, true);
    clear(); if (!started) return;
    suppressTabClick = true; setTimeout(() => { suppressTabClick = false; }, 50);
    const to = ev.type === 'pointerup' && target(ev); if (!to) return;
    if (to.tab) {
      send({t: 'move_tab', session: sid, window: to.tab.window, ...(to.tab.before ? {before: to.tab.before} : {})}); return;
    }
    if (termKind !== 'wterm' || layoutSetting() === 'one') {
      notice('To see both panes, select wterm and Auto layout in Settings.'); return;
    }
    notePaneChange(to.sw.info.s, to.sw.w); split.enlarged = null;
    send({t: 'move_pane', session: sid, block: source, anchor: to.pane.anchor, side: to.pane.side});
  }
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end); window.addEventListener('keydown', cancel); window.addEventListener('blur', end); window.addEventListener('pointerdown', stale, true);
});

// ---- the three views: phone, tablet and desktop (keys.js `viewMode`, docs/split-layout.md) ----
// The View item in the ⋯ menu chooses, remembered on this device; `?view=phone|tablet|desktop|auto`
// chooses for that page load only. The root element carries `data-view`, and `data-narrow` /
// `data-overlay` for the compact sizing and the list drawn over the terminal (keys.js `viewLayout`).
const viewParam = new URLSearchParams(location.search).get('view');
const views = {setting: K.normalizeViewSetting(viewParam || LS.get('view', 'auto')), now: null};
function measureView() {
  // A touch screen is judged by the screen, not the window, so a soft keyboard that shortens the
  // window does not turn a tablet into a phone; a narrow window (Slide Over) still counts.
  const coarse = COARSE.matches, short = Math.min(screen.width || 0, screen.height || 0);
  const h = coarse && short ? Math.max(innerHeight, short) : innerHeight;
  return K.viewLayout(K.viewMode(views.setting, innerWidth, h, coarse), innerWidth);
}
function applyView(force) {
  const next = measureView(), prev = views.now;
  const phone = next.view === 'phone';
  const touchKeys = phone || next.view === 'tablet';
  if (prev && (prev.view === 'phone' || prev.view === 'tablet') !== touchKeys) {
    setMoreKeys(false);
    setKeyCombos(false);
  }
  $('key-compose').setAttribute('aria-controls', touchKeys ? 'keys-main' : 'key-combos');
  const root = document.documentElement;
  root.dataset.view = next.view;
  root.toggleAttribute('data-narrow', next.narrow);
  root.toggleAttribute('data-overlay', next.overlay);
  views.now = next;
  // A different view (or a desktop window crossing the narrow width) sets the list up as that view
  // starts it; anything else leaves the list as the person left it.
  const changed = force || !prev || prev.view !== next.view || prev.overlay !== next.overlay;
  const menu = $('menu');
  menu.setAttribute('aria-label', phone ? 'Back to sessions' : 'Sessions and terminals');
  renderHost();
  if (!phone) {
    $('workspace').inert = false;
    closeSwitcher();
    delete root.dataset.screen;
  }
  if (changed) {
    if (phone) phoneShow(state.current && prev && prev.view === 'phone' ? phoneScreen() : (state.current ? 'term' : 'list'));
    else showList(K.listOpenAtStart(next, LS.get('list', null), LS.get('listTablet', null)));
    if (!prev || prev.view !== next.view) {
      renderTree();
      renderPhoneChrome();
    }
  }
  updateControls(); requestAnimationFrame(layout);
}
function focusOnOpen() { return views.now.view === 'desktop' && !views.now.overlay; }
function isPhone() { return !!views.now && views.now.view === 'phone'; }
function desktopRowActions() { return views.now?.view === 'desktop'; }

// ---- the phone's two screens: the session list, and a terminal pushed over it ----
// Going to a terminal adds a history entry, so the browser's back (the phone's back gesture) returns to
// the list, and forward goes back to the terminal, which stays open behind the list.
function phoneShow(screen) {
  const list = screen === 'list', workspace = $('workspace');
  const active = document.activeElement;
  const focusMoves = phoneScreen() !== screen &&
    ($(list ? 'workspace' : 'list').contains(active) || $('pop').contains(active));
  const keyboardFocus = active?.matches('button:focus-visible, a:focus-visible');
  if (phoneScreen() !== screen) closePop(false);
  if (focusMoves) active.blur();
  document.documentElement.dataset.screen = screen;
  $('list').classList.toggle('open', list);
  workspace.inert = list;
  if (list && state.pendingNew) state.pendingNew.left = true;
  if (list) { term.blur(); renderTree(); }
  if (focusMoves && keyboardFocus) $(list ? 'rail-heading' : 'ph-title').focus({preventScroll: true});
  updateControls(); requestAnimationFrame(layout);
}
function phoneScreen() { return document.documentElement.dataset.screen || 'list'; }
function phoneToTerm(restoring) {
  if (phoneScreen() === 'term') return;
  const entry = history.state;
  if (restoring && entry?.rweb === 'list') return; // Restore the terminal behind Sessions.
  if (entry?.switcher && entry.rweb === 'list') {
    // Choosing a tab replaces the overview entry, so Back goes directly to Sessions.
    hideSwitcher();
    history.replaceState({rweb: 'term'}, '');
  } else {
    // A reload keeps history.state, so the entry may already say 'term'.
    const rw = entry?.rweb;
    const step = K.phoneTermStep(rw, restoring);
    if (step === 'replace-push' || (step === 'push' && !rw)) history.replaceState({rweb: 'list'}, '');
    if (step !== 'show') history.pushState({rweb: 'term'}, '');
  }
  phoneShow('term');
}
function phoneBack() {
  if (history.state && history.state.rweb === 'term') history.back();
  else { history.replaceState({rweb: 'list'}, ''); phoneShow('list'); }
}
addEventListener('popstate', e => {
  if (!isPhone()) return;
  if (!e.state?.switcher) hideSwitcher();
  phoneShow(e.state?.rweb === 'term' && !e.state.switcher && state.current ? 'term' : 'list');
  // Old pages pushed a terminal over an unmarked Sessions entry.
  if (!e.state?.rweb) history.replaceState({rweb: 'list'}, '');
  if (e.state?.switcher) openSwitcher();
});
function setViewSetting(v) {
  views.setting = K.normalizeViewSetting(v); LS.set('view', views.setting);
  if (viewParam) {                                       // a ?view= would override it on reload
    const q = new URLSearchParams(location.search); q.delete('view');
    history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
  }
  applyView(true);
}
addEventListener('resize', () => applyView(false));
COARSE.addEventListener('change', () => applyView(false));

// ---- list drawer ----
function showList(open) {
  const list = $('list');
  const hidingFocus = !open && (list.contains(document.activeElement) || list.contains(popFor));
  if (!open && list.contains(popFor)) closePop(false);
  list.classList.toggle('open', open);
  if (hidingFocus) $('menu').focus({preventScroll: true});
}
function setList(open) {
  if (isPhone()) { if (open) phoneBack(); else if (state.current) phoneToTerm(false); return; }
  showList(open);
  const v = views.now;
  if (v.view === 'tablet') LS.set('listTablet', open); else if (!v.overlay) LS.set('list', open);
  updateControls(); requestAnimationFrame(layout);
}
function closeListIfNarrow() { if (views.now.overlay) setList(false); }
$('menu').onclick = () => setList(!$('list').classList.contains('open'));
$('scrim').onclick = () => setList(false);
async function createSessionOn(host, trigger, touch) {
  if (!canCreateOn(host)) return notice('Session creation is unavailable');
  const emptyHost = host ? !state.tree.some(s => s.host === host) : !state.tree.length;
  const first = emptyHost && !state.current ? state.viewGen : null;
  const l = await ask({title: host ? `New session on ${hostLabel(host)}` : 'New session', label: 'Name (optional)', value: '', ok: 'Create', optional: true});
  // Safari can carry the name field's focus ring back to a button after a tap.
  if (touch && document.activeElement === trigger) trigger.blur();
  if (l === null) return;
  if (!canCreateOn(host)) return notice('Session creation is unavailable');
  if (send({t: 'new_session', ...(l ? {label: l} : {}), ...(host ? {host} : {})})) {
    state.firstCreate = first;
  }
}
for (const id of ['new-session', 'empty-create']) {
  $(id).onclick = e => {
    const trigger = e.currentTarget;
    const touch = isTouchClick(e);
    // Explicit focus gives the dialog a stable trigger, including in Safari.
    trigger.focus({preventScroll: true});
    createSessionOn(multiHost() ? hostId(browsingHost()) : null, trigger, touch);
  };
}

// ---- popovers: the ... menu and the terminal switcher ----
let popFor = null;
function closePop(restore = true) {
  const anchor = popFor; popFor = null;
  if (anchor) anchor.setAttribute('aria-expanded', 'false');
  $('pop').hidden = true;
  if (anchor && restore) anchor.focus({preventScroll: true});
}
// A dropdown from `anchor`, or with a `title` a sheet from the bottom of the screen (the phone's
// settings, as Rex for iOS shows them).
function openPop(anchor, build, title, focusFirst = true) {
  if (popFor === anchor) return closePop(focusFirst);
  closePop(focusFirst);
  const pop = $('pop'); pop.replaceChildren();
  const sheet = typeof title === 'string';
  const tools = build === buildTools;
  pop.classList.toggle('tools-pop', tools);
  pop.setAttribute('role', tools ? 'dialog' : 'menu');
  if (tools) pop.setAttribute('aria-labelledby', 'more');
  else pop.removeAttribute('aria-labelledby');
  pop.classList.toggle('sheet', sheet);
  pop.classList.toggle('host-pop', anchor === $('host-picker'));
  pop.classList.toggle('pane-pop', anchor === $('pane-picker'));
  if (sheet) {
    pop.style.top = ''; pop.style.left = '';
    const t = el('div', 'sheet-title');
    t.append(el('b', '', title));
    const done = el('button', 'sheet-done', 'Done'); done.onclick = closePop;
    t.append(done); pop.append(t);
  }
  build(pop);
  pop.hidden = false;
  if (!sheet) placePop(anchor);
  popWidth = innerWidth;
  anchor.setAttribute('aria-expanded', 'true'); popFor = anchor;
  if (focusFirst) pop.querySelector('button:not(:disabled)')?.focus();
}
let popWidth = 0;
function placePop(anchor) {
  const pop = $('pop'), tools = pop.classList.contains('tools-pop');
  const r = anchor.getBoundingClientRect(), h = pop.offsetHeight;
  // Below the button, or above it when it sits low (the phone list's bottom bar).
  const gap = tools ? 6 : 4;
  const below = tools || r.bottom + gap + h <= innerHeight || r.top < innerHeight / 2;
  pop.style.top = Math.round(below ? r.bottom + gap : Math.max(6, r.top - gap - h)) + 'px';
  pop.style.left = Math.max(6, Math.min(innerWidth - pop.offsetWidth - 6, anchor === $('host-picker') ? r.left : r.right - pop.offsetWidth)) + 'px';
}
document.addEventListener('pointerdown', e => {
  if (popFor && !$('pop').contains(e.target) && !popFor.contains(e.target)) closePop(false);
});
document.addEventListener('focusin', e => { if (popFor && !popFor.contains(e.target) && !$('pop').contains(e.target)) closePop(false); });
document.addEventListener('keydown', e => {
  if (!['ArrowDown', 'ArrowUp'].includes(e.key) || !e.target.matches('#more, button[aria-haspopup="menu"]')) return;
  e.preventDefault();
  if (popFor !== e.target) e.target.click();
  const pop = $('pop');
  const buttons = pop.classList.contains('tools-pop')
    ? toolActions(pop) : [...pop.querySelectorAll('button:not(:disabled)')];
  if (popFor && buttons.length) buttons[e.key === 'ArrowDown' ? 0 : buttons.length - 1].focus();
});
$('pop').addEventListener('keydown', e => {
  if (e.currentTarget.classList.contains('tools-pop')) { toolKeydown(e); return; }
  if (e.key === 'Tab') { closePop(); return; }  // continue from the trigger in document order
  if (e.key === 'Escape') { e.preventDefault(); closePop(); return; }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const buttons = [...$('pop').querySelectorAll('button:not(:disabled)')];
  if (!buttons.length) return;
  e.preventDefault();
  const i = buttons.indexOf(document.activeElement), n = buttons.length;
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
  buttons[next].focus();
});
// Opening a menu takes the focus, so an Android keyboard closes and the window grows: the menu stays.
addEventListener('resize', () => {
  if (!popFor) return;
  if (innerWidth !== popWidth || !popFor.getClientRects().length) closePop();
  else if (!$('pop').classList.contains('sheet')) requestAnimationFrame(() => { if (popFor) placePop(popFor); });
});
function item(pop, text, on, id) {
  const button = el('button', '', text); button.type = 'button';
  if (!pop.closest('.tools-pop')) button.setAttribute('role', 'menuitem');
  if (id) button.id = id;
  button.onclick = () => on(button);
  pop.append(button);
  return button;
}
// The view is set up once the popovers it may close exist.
applyView(true);

// Announce the update without replacing the visible trigger name.
function renderUpdate() {
  const more = $('more');
  more.classList.toggle('has-update', !!state.update);
  if (state.update) more.setAttribute('aria-label', `Tools (rweb ${state.update} is available)`);
  else more.removeAttribute('aria-label');
}
$('more').onclick = () => openPop($('more'), buildTools);
$('list-settings').onclick = () => showSettings($('list-settings'));
$('list-eye').onclick = toggleObserve;
$('attention-toggle').onclick = () => { state.attentionOnly = !state.attentionOnly; renderTree(); };
$('list-search').oninput = () => renderTree();
$('find-terminal').onclick = () => {
  if (state.attentionOnly) { state.attentionOnly = false; renderTree(); }
  setList(true); $('list-search').focus();
};
function toolActions(pop) {
  return [...pop.querySelectorAll('button:not(:disabled, [hidden], [role="tab"])')].filter(button => !button.closest('[hidden]'));
}
function selectToolTab(pop, selected) {
  const tabs = pop.querySelectorAll('[role="tab"]');
  for (const tab of tabs) {
    const current = tab === selected;
    tab.setAttribute('aria-selected', String(current));
    tab.tabIndex = current ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !current;
  }
}
function toolKeydown(e) {
  const pop = e.currentTarget, tabs = [...pop.querySelectorAll('[role="tab"]')];
  const active = e.target, current = tabs.find(tab => tab.tabIndex === 0);
  const actions = toolActions(pop);
  if (e.key === 'Escape') { e.preventDefault(); closePop(); return; }
  if (e.key === 'Tab') {
    // macOS Safari can skip buttons in its default Tab order. Keep the panel traversable.
    const order = [current, ...actions];
    const next = order[order.indexOf(active) + (e.shiftKey ? -1 : 1)];
    if (next) { e.preventDefault(); next.focus(); }
    else closePop();
    return;
  }
  const index = tabs.indexOf(active);
  if (index >= 0 && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1
      : (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    selectToolTab(pop, tabs[next]);
    tabs[next].focus();
  }
  if (actions.length && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    const index = actions.indexOf(active);
    const next = index === -1 ? (e.key === 'ArrowDown' ? 0 : actions.length - 1)
      : index + (e.key === 'ArrowDown' ? 1 : -1);
    (actions[next] || current).focus();
  }
}
function buildTools(pop) {
  const tablist = el('div', 'tool-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Tool categories');
  pop.append(tablist);
  for (const [id, label, build] of [
    ['clipboard', 'Clipboard', buildToolClipboard],
    ['files', 'Files', buildToolFiles],
    ['terminal', 'Terminal', buildToolTerminal],
  ]) {
    const tab = el('button', '', label);
    const panel = el('div', 'tool-panel');
    tab.type = 'button'; tab.id = 'tool-tab-' + id; panel.id = 'tool-panel-' + id;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tab.onclick = () => { selectToolTab(pop, tab); tab.focus(); };
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tablist.append(tab); pop.append(panel);
    build(panel);
  }
  selectToolTab(pop, tablist.firstElementChild);
  const shared = el('div', 'tool-shared');
  pop.append(shared);
  const held = holdView();
  item(shared, 'Find in this pane…', () => {
    closePop();
    if (ready() && stillView(held)) openPaneFind(held);
  }, 'pop-find').disabled = !ready();
  item(shared, 'Settings…', () => showSettings($('more')), 'pop-settings');
  updateControls();
}
function buildToolClipboard(pop) {
  item(pop, 'Copy text…', () => { closePop(); requestCopy(); }, 'pop-copy').disabled = !ready();
  item(pop, 'Paste…', () => { closePop(); focusTerm(); doPaste(); }, 'pop-paste').disabled = !ready() || !canManage();
  const clip = item(pop, 'Text copied in the terminal…', () => { closePop(); copyPendingView = holdView(); try { term.blur(); } catch {} send({t: 'clip'}); }, 'pop-clip');
  clip.disabled = !ready(); clip.title = 'Shows the last text a program such as vim or tmux copied inside the terminal, so you can copy it to your phone';
  clip.append(el('small', 'hint', 'What vim, tmux or similar last copied'));
}
function buildToolFiles(pop) {
  item(pop, 'Download a file…', () => { closePop(); openFiles(); }, 'pop-dl');
  item(pop, 'Upload files…', () => { closePop(); xf.pick = holdView(); $('upfile').click(); }, 'pop-ul');
  const empty = el('p', 'tool-empty dim', 'File transfer is unavailable for this terminal.');
  empty.id = 'tool-files-empty'; empty.setAttribute('role', 'status');
  pop.append(empty);
}
function buildToolTerminal(pop) {
  item(pop, 'Load all scrollback', () => { closePop(); send({t: 'more_history'}); }, 'pop-hist');
  item(pop, 'Fit terminal to this window…', async () => {
    closePop();
    const d = fitAddon.proposeDimensions(), held = holdView();
    if (!d || !held || !await confirmAction({title: 'Resize the terminal?', message: `Resize it to ${d.cols} × ${d.rows}. It changes for everyone viewing it, including the desktop.`, ok: 'Resize'})) return;
    if (!stillView(held)) { notice(VIEW_CHANGED); return; }
    if (canType()) send({t: 'fit', cols: d.cols, rows: d.rows, session: held.session, block: held.block}); else notice(whyNot());
  }, 'pop-fit');
  if (!usesTouchKeys() && !$('key-compose').getClientRects().length) {
    item(pop, $('key-combos').hidden ? 'Key combinations' : 'Hide key combinations', () => {
      closePop(false);
      const show = $('key-combos').hidden;
      setKeyCombos(show);
      if (show) $('key-combos').querySelector('button').focus({preventScroll: true});
      else term.focus();
    }, 'pop-key-combos').disabled = !ready() || !canType();
  }
  item(pop, 'Clear screen', () => { closePop(); focusTerm(); if (ready()) send({t: 'term_action', action: 'clear', session: state.current.session, block: state.current.block}); }).disabled = !ready() || !canManage();
  const reset = item(pop, 'Reset terminal…', async () => {
    closePop();
    const held = holdView();                         // the terminal the question is about
    if (!await confirmAction({title: 'Reset the terminal?', message: 'It returns to its starting state and the screen and scrollback are cleared. Programs keep running.', ok: 'Reset'})) return;
    if (!stillView(held)) { notice(VIEW_CHANGED); return; }
    if (!canType() || !ready()) { notice(whyNot()); return; }
    send({t: 'term_action', action: 'reset', session: held.session, block: held.block});
  });
  reset.disabled = !ready() || !canManage();
  reset.classList.add('danger');
  if (isPhone() && currentInfo()) {
    pop.append(el('div', 'pop-rule'));
    item(pop, 'New tab', () => { closePop(); newTab(); }).disabled = !canManage();
  }
}
// Freeze the local renderer's text on open. No bridge request competes with Copy text.
let findView = null, findText = '', findHits = [], findIndex = 0, findPage = null;
function startFindPages(view) {
  stopFindPages();
  let buf;
  if (termKind === 'wterm') buf = term.findBuffer();
  else {
    const active = term.buffer.active;
    buf = {length: active.length, width: () => term.cols, line(row) {
      const l = active.getLine(row);
      return {text: l.translateToString(false), wrapped: l.isWrapped};
    }};
  }
  const ws = state.ws, cols = term.cols, rows = term.rows;
  const s = state.tree.find(s => s.id === view.session);
  const name = s ? `${s.label} / ${blockLabel(s, view.block) || view.block}` : view.block;
  const p = findPage = {buf, name, first: buf.length, stale: false, timer: 0};
  const changed = () => {
    if (p !== findPage || p.stale) return;
    p.stale = true; clearTimeout(p.timer);
    $('find-older').disabled = true; $('find-restart').disabled = false;
    $('find-progress').textContent = 'Terminal output changed. This snapshot is frozen. Restart to search another page.';
  };
  // wterm writes in the socket callback. xterm can still have a parse queued when Find opens.
  const received = e => { if (typeof e.data !== 'string' || cols !== term.cols || rows !== term.rows) changed(); };
  ws?.addEventListener('message', received);
  const parsed = term.onWriteParsed?.(changed);
  ws?.addEventListener('close', changed);
  p.dispose = () => { ws?.removeEventListener('close', changed); ws?.removeEventListener('message', received); parsed?.dispose(); clearTimeout(p.timer); };
  findView = view; readFindPage(true);
}
function stopFindPages() { findPage?.dispose(); findPage = null; }
function readFindPage(initial) {
  const p = findPage;
  if (!p || p.stale || !sameView(findView)) return;
  const end = p.first;
  let first = end, cells = 0;
  while (first > 0 && end - first < 500) {
    const width = p.buf.width(first - 1);
    if (first < end && cells + width > 65536) break;
    first--; cells += width;
  }
  $('find-older').disabled = true; $('find-restart').disabled = initial;
  $('find-progress').textContent = 'Reading older rows…';
  const lines = [];
  let row = first, line = '';
  function readChunk() {
    if (findPage !== p || p.stale || !sameView(findView) || !initial && !$('find-dialog').open) return;
    let budget = 4096;
    while (row < end && (initial || budget > 0)) {
      const r = p.buf.line(row);
      if (row > first && !r.wrapped) { lines.push(line.trimEnd()); line = ''; }
      line += r.text; budget -= Math.max(1, p.buf.width(row++));
    }
    if (row < end) { p.timer = setTimeout(readChunk, 0); return; }
    lines.push(line.trimEnd()); findText = lines.join('\n'); p.first = first;
    $('find-scope').textContent = `${p.name}: snapshot of rows ${first + 1}–${end} of ${p.buf.length} retained in this browser.`;
    $('find-older').disabled = first === 0;
    $('find-progress').textContent = first === 0 ? 'Reached the oldest retained row.' : '';
    updateFindHits();
  }
  readChunk();
}
function openPaneFind(view) {
  $('find-query').value = ''; startFindPages(view);
  $('more').focus(); $('find-dialog').showModal();
}
function updateFindHits() {
  const q = $('find-query').value;
  findHits = []; findIndex = 0;
  if (q) for (let at = findText.indexOf(q); at !== -1; at = findText.indexOf(q, at + q.length)) findHits.push(at);
  renderFindHit();
}
function renderFindHit() {
  const q = $('find-query').value, count = findHits.length, ctx = $('find-context');
  $('find-prev').disabled = $('find-next').disabled = count < 2;
  $('find-status').textContent = count ? `Match ${findIndex + 1} of ${count}` : (q ? 'No matches' : 'Enter text to search.');
  ctx.replaceChildren();
  if (!count) return;
  const at = findHits[findIndex], end = at + q.length;
  const before = findText.slice(Math.max(0, at - 100), at).split('\n').pop();
  const after = findText.slice(end, end + 100).split('\n')[0];
  ctx.append(before, el('mark', '', q), after);
}
function moveFindHit(step) {
  if (!findHits.length) return;
  findIndex = (findIndex + step + findHits.length) % findHits.length; renderFindHit();
}
$('find-query').oninput = updateFindHits;
$('find-query').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); moveFindHit(e.shiftKey ? -1 : 1); }
};
$('find-prev').onclick = () => moveFindHit(-1);
$('find-next').onclick = () => moveFindHit(1);
$('find-older').onclick = () => readFindPage(false);
$('find-restart').onclick = () => { if (ready() && sameView(findView)) startFindPages(findView); };
$('find-close').onclick = () => $('find-dialog').close();
$('find-dialog').onclose = () => {
  if ($('find-dialog').open) return;
  stopFindPages(); findView = null; findHits = []; findText = ''; $('find-query').value = '';
  $('find-progress').textContent = '';
  $('find-context').replaceChildren(); $('find-status').textContent = ''; $('find-scope').textContent = '';
};
function showSettings(anchor) {
  closePop();
  // Return focus to a permanent control, not the menu item that opened the dialog.
  anchor.focus();
  const root = $('settings-body'); root.replaceChildren();
  buildSettings(root);
  followViewport();                        // the page can still settle after its last resize event
  $('settings-dialog').showModal();
}
$('settings-done').onclick = () => $('settings-dialog').close();
function buildSettings(root) {
  function section(title) {
    const group = el('section', 'settings-group');
    group.append(el('h3', '', title)); root.append(group); return group;
  }
  function button(group, label, action, id) {
    const b = el('button', '', label); if (id) b.id = id;
    b.onclick = action; group.append(b); return b;
  }
  function toggle(group, label, read, change, id) {
    const b = button(group, label, async () => {
      await change(); b.setAttribute('aria-pressed', String(read()));
    }, id);
    b.setAttribute('aria-pressed', String(read())); return b;
  }
  function choice(group, label, id, values, names, value, change) {
    const row = el('label', 'setting-choice', label), select = el('select');
    select.id = id; row.htmlFor = id;
    for (const v of values) select.add(new Option(names[v], v));
    select.value = value; select.onchange = () => change(select.value);
    row.append(select); group.append(row);
  }
  const display = section('Workspace');
  choice(display, 'Theme', 'pop-theme', K.THEME_MODES, K.THEME_LABELS, state.themeMode, value => {
    state.themeMode = value; LS.set('themeMode', value); applyActiveTheme();
  });
  choice(display, 'View', 'pop-view', K.VIEW_SETTINGS, {...K.VIEW_LABELS, auto: 'Auto (' + K.VIEW_LABELS[views.now.view] + ')'}, views.setting, value => {
    $('settings-dialog').close(); setViewSetting(value);
  });
  if (!isPhone()) choice(display, 'Layout', 'pop-layout', K.LAYOUT_SETTINGS, {auto: 'Auto', one: 'One pane at a time'}, layoutSetting(), value => {
    LS.set('layout', value); split.enlarged = null; renderSplit(); layout();
  });
  const sz = el('div', 'sizer'); sz.append(el('span', '', 'Text size'));
  button(sz, '−', () => setFontSize(state.fontSize - 1)).setAttribute('aria-label', 'Smaller text');
  const size = el('output', '', state.fontSize + ' px'); size.id = 'font-now'; sz.append(size);
  button(sz, '+', () => setFontSize(state.fontSize + 1)).setAttribute('aria-label', 'Larger text'); display.append(sz);

  const alerts = section('Notifications');
  toggle(alerts, 'Alert sound', () => state.alertSound, () => {
    state.alertSound = !state.alertSound; LS.set('alertSound', state.alertSound);
    if (state.alertSound) { ensureAudio(); setTimeout(() => playAlertChime('blocked'), 20); }
  }, 'pop-sound');
  toggle(alerts, 'Browser notifications', () => state.alertNotify, () => {
    $('settings-dialog').close(); return toggleDesktopNotify();
  }, 'pop-notify');

  const terminal = section('Terminal');
  choice(terminal, 'Wheel speed', 'pop-wheel', ['slow', 'normal', 'fast'],
    {slow: 'Slow (default)', normal: 'Normal', fast: 'Fast'}, state.wheelSpeed, value => {
    state.wheelSpeed = value; LS.set('wheelSpeed', value);
  });
  button(terminal, 'View only', toggleObserve, 'pop-ro');
  if (termKind === 'wterm') toggle(terminal, 'Fit Rex to this screen', autoFitOn, () => {
    LS.set('autofit', !autoFitOn()); lastFit = ''; layout();
  });
  toggle(terminal, 'Follow Rex focus', () => state.followFocus, () => {
    state.followFocus = !state.followFocus; LS.set('followFocus', state.followFocus);
  }, 'pop-follow').title = 'Open the pane focused in another Rex client unless you are typing';
  toggle(terminal, 'Touch diagnostics', () => LS.get('diag', false), () => { LS.set('diag', !LS.get('diag', false)); location.reload(); });
  choice(terminal, 'Renderer', 'setting-renderer', ['wterm', 'xterm'], {wterm: 'wterm', xterm: 'xterm.js'}, termKind, value => {
    LS.set('term', value);
    const q = new URLSearchParams(location.search); q.delete('term');
    history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
    location.reload();
  });
  const connection = section('Connection');
  const name = el('label', 'setting-choice', 'Host alias'); name.htmlFor = 'setting-host';
  const input = el('input'); input.id = 'setting-host'; input.type = 'text'; input.maxLength = 48;
  input.placeholder = K.hostLabel(location.hostname) || location.host; input.value = state.hostAlias;
  input.onchange = () => {
    state.hostAlias = K.cleanAlertText(input.value, 48); LS.set('hostAlias', state.hostAlias);
    input.value = state.hostAlias; renderHost(); updateTitleAndAlertDots();
  };
  name.append(input); connection.append(name);
  button(connection, 'Manage hosts…', showHostManager, 'manage-hosts');
  button(connection, 'Reconnect', () => { $('settings-dialog').close(); reconnectNow(); });
  const href = $('crumb-home').href;
  if (state.update) button(connection, `rweb ${state.update} is available`, () => window.open(K.releaseUrl(href, state.update), '_blank', 'noopener,noreferrer'), 'pop-update');
  const about = button(connection, 'About rweb', () => window.open(href, '_blank', 'noopener,noreferrer'), 'pop-about');
  if (state.version) about.append(el('small', 'hint', `Version ${state.version}`));
  updateControls();
}
// ---- SSH host management (authenticated bridge, independent of the Rex connection) ----
function hostTypeIcon(local) {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  const title = document.createElementNS(ns, 'title');
  const label = local ? 'Local Rex' : 'Remote host';
  icon.classList.add('host-source-icon');
  icon.setAttribute('viewBox', '0 0 20 20');
  icon.setAttribute('role', 'img');
  icon.setAttribute('aria-label', label);
  title.textContent = label;
  path.setAttribute('d', local
    ? 'M3.5 4.5h13v9h-13zM10 13.5v3m-3 0h6'
    : 'M3.5 4.5h13v5h-13zM3.5 11.5h13v5h-13zM6.5 7h1m-1 7h1');
  icon.append(title, path);
  return icon;
}
function hostConnectionDot(host) {
  const dot = el('span', host.down ? 'dot offline' : 'dot good');
  const status = host.down ? 'Offline' : 'Connected';
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', status);
  dot.title = status;
  return dot;
}
function showHostManager() {
  if (!state.manageHosts || !bridgeAvailable()) return;
  $('manage-hosts').focus();
  $('hosts-dialog').showModal();
  renderManagedHosts();
}
$('hosts-done').onclick = () => $('hosts-dialog').close();
$('hosts-dialog').addEventListener('close', () => {
  if ($('hosts-dialog').open) return;
  if (state.hostRequest?.action === 'info') state.hostRequest.discard = true;
  resetHostEdit();
});

function updateHostControls() {
  const entry = $('manage-hosts');
  if (entry) {
    entry.hidden = !state.manageHosts;
    entry.disabled = !bridgeAvailable();
  }
  if (!$('hosts-dialog').open) return;
  const writable = canEditHosts() && !state.hostRequest;
  $('hosts-fields').disabled = !writable;
  $('hosts-submit').disabled = !writable;
  $('hosts-cancel').disabled = !!state.hostRequest;
  for (const button of $('hosts-list').querySelectorAll('button')) button.disabled = !writable || !!state.hostEdit;
  const note = !bridgeAvailable() ? 'Reconnect to manage hosts.'
    : !state.manageHosts ? 'Host management is unavailable.'
    : state.observe || state.locked ? 'View only is on.' : '';
  $('hosts-note').textContent = note;
  $('hosts-note').hidden = !note;
}
function renderManagedHosts() {
  if (!$('hosts-dialog').open) return;
  const list = $('hosts-list');
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  const rows = state.hosts.map((host, i) => {
    const row = el('li');
    const name = el('span', 'host-manager-name');
    name.append(hostConnectionDot(host), hostTypeIcon(i === 0), el('strong', '', host.name));
    row.append(name);
    if (i > 0) {
      const id = hostId(host), actions = el('div', 'host-manager-actions');
      const edit = hostAction(id, 'edit', 'rename', 'Edit ' + host.name, () => sendHostRequest('info', {host: id}));
      const remove = hostAction(id, 'remove', 'close', 'Remove ' + host.name, () => confirmHostRemoval(id));
      actions.append(edit, remove);
      row.append(actions);
    }
    return row;
  });
  list.replaceChildren(...rows);
  $('hosts-empty').hidden = !!rows.length;
  if (state.hostEdit && !state.hostRequest && !hostById(state.hostEdit.host)) {
    resetHostEdit();
    $('hosts-result').textContent = 'That remote host is no longer listed.';
    $('hosts-done').focus({preventScroll: true});
  }
  updateHostControls();
  if (focused?.hostId) focusHostAction(focused.hostId, focused.hostAction, true);
}
function hostAction(id, action, icon, label, run) {
  const button = railIconButton(icon, label);
  button.dataset.hostId = id;
  button.dataset.hostAction = action;
  button.onclick = () => {
    // WebKit does not focus a button when clicked. Focus it before a dialog can open.
    button.focus({preventScroll: true});
    run();
  };
  return button;
}
function focusHostAction(id, action = 'edit', preventScroll = false) {
  if (!$('hosts-dialog').open) return;
  const button = [...$('hosts-list').querySelectorAll('button:enabled')].find(
    item => item.dataset.hostId === id && item.dataset.hostAction === action);
  (button || $('hosts-done')).focus({preventScroll});
}
async function confirmHostRemoval(id) {
  const host = hostById(id);
  if (!host || host === state.hosts[0] || !canEditHosts() || state.hostRequest) return;
  const confirmed = await confirmAction({
    title: 'Remove remote host?',
    message: `Remove ${host.name} from this bridge? Its Rex sessions keep running.`,
    ok: 'Remove host',
    mutates: false,
  });
  const current = hostById(id);
  if (confirmed && current && current !== state.hosts[0]) sendHostRequest('remove', {host: id});
}
$('hosts-form').onsubmit = e => {
  e.preventDefault();
  const edit = state.hostEdit;
  const name = $('host-name').value.trim(), value = $('host-endpoint').value, endpoint = value.trim();
  if (!name || (!endpoint && (!edit || value !== edit.endpoint))) {
    $('hosts-result').textContent = 'Enter a name and an SSH endpoint.';
    return;
  }
  if (edit) {
    sendHostRequest('edit', {host: edit.host, name, ...(value !== edit.endpoint && {endpoint})});
    return;
  }
  sendHostRequest('add', {name, endpoint});
};
$('hosts-cancel').onclick = () => {
  const id = state.hostEdit?.host;
  resetHostEdit();
  $('hosts-result').textContent = '';
  updateHostControls();
  focusHostAction(id);
};
function setHostForm(editing) {
  $('hosts-form-title').textContent = editing ? 'Edit host' : 'Add an SSH host';
  $('host-endpoint-label').textContent = editing ? 'Endpoint' : 'SSH endpoint';
  $('hosts-submit').textContent = editing ? 'Save changes' : 'Add host';
  $('hosts-cancel').hidden = !editing;
}
function startHostEdit(result) {
  const name = $('host-name'), endpoint = $('host-endpoint');
  const draft = {name: name.value, endpoint: endpoint.value};
  name.value = result.name;
  endpoint.value = typeof result.endpoint === 'string' ? result.endpoint : '';
  state.hostEdit = {host: result.host, endpoint: endpoint.value, draft};
  setHostForm(true);
  endpoint.required = endpoint.value !== '';
  if (!endpoint.required) endpoint.placeholder = 'Leave blank to keep the current endpoint';
}
function resetHostEdit() {
  if (!state.hostEdit) return;
  $('host-name').value = state.hostEdit.draft.name;
  $('host-endpoint').value = state.hostEdit.draft.endpoint;
  $('host-endpoint').required = true;
  $('host-endpoint').placeholder = 'ssh://user@example.com';
  state.hostEdit = null;
  setHostForm(false);
}
function sendHostRequest(action, fields) {
  if (state.hostRequest || !send({t: 'host_' + action, ...fields})) return;
  state.hostRequest = {action, host: fields.host, endpointChanged: action === 'edit' && fields.endpoint !== undefined};
  $('hosts-result').textContent = action === 'info' ? 'Loading host…' : action === 'remove' ? 'Removing host…' : 'Saving host…';
  updateHostControls();
}
function finishHostRequest(result) {
  const request = state.hostRequest;
  if (!request || request.action !== result.action) return;
  const {action, host} = request;
  if (action !== 'edit' && host && result.host && host !== result.host) return;
  state.hostRequest = null;
  let message = result.error ? K.cleanAlertText(result.error, 160) : '';
  if (!result.error) {
    if (action === 'info') {
      if (request.discard) {
        message = '';
      } else if ($('hosts-dialog').open && canEditHosts() && hostById(host) && typeof result.name === 'string') {
        startHostEdit({...result, host});
      } else {
        message = 'Host details are unavailable.';
      }
    } else if (action === 'edit') {
      resetHostEdit();
      message = 'Host updated.';
    } else if (action === 'add') {
      $('hosts-form').reset();
      message = 'Host saved.';
    } else if (action === 'remove') {
      message = 'Host removed.';
    }
  }
  $('hosts-result').textContent = message;
  updateHostControls();
  if (action === 'info' && state.hostEdit) {
    $('hosts-form').scrollIntoView({block: 'nearest'});
    const focus = isPhone() ? $('hosts-form-title') : $('host-name');
    focus.focus({preventScroll: true});
    if (!isPhone()) focus.select();
  } else if ((action === 'info' && !request.discard) || (action === 'edit' && !result.error)) {
    focusHostAction(result.host || host);
  }
}
function interruptHostRequest() {
  if (!state.hostRequest) return;
  const read = state.hostRequest.action === 'info';
  state.hostRequest = null;
  $('hosts-result').textContent = read ? 'Connection lost. Reconnect to load host details.'
    : 'Connection lost. Reconnect to check whether the change was saved.';
}

$('tab-menu').onclick = () => openPop($('tab-menu'), pop => {
  const info = currentInfo(); if (!info) return; const {s, b} = info;
  const {w, p} = currentPaneInWindow(s, b.id);
  item(pop, 'Split right', () => { closePop(); splitPane(false); }).disabled = !canManage();
  item(pop, 'Split below', () => { closePop(); splitPane(true); }).disabled = !canManage();
  if (p && p.f) {
    if (w && K.splitPanes(w).tiled.length > 0) item(pop, 'Dock pane', () => { closePop(); dockPane(s, w, b.id); }).disabled = !canManage();
    item(pop, p.m ? 'Restore floating pane' : 'Minimize floating pane', () => {
      closePop(); send({t: 'layer', session: s.id, block: b.id, action: p.m ? 'restore' : 'minimize'});
    }).disabled = !canManage();
  } else if (p) {
    item(pop, 'Float pane', () => { closePop(); notePaneChange(s, w); send({t: 'float', session: s.id, block: b.id}); }).disabled = !canManage();
  }
  item(pop, 'New floating pane', () => { closePop(); newFloatingPane(s, w); }).disabled = !canManage();
  if (split.live) item(pop, 'Enlarge this pane', () => { closePop(); splitEnlarge(b.id); });
  else if (split.enlarged) item(pop, 'Show the split', () => { closePop(); splitEnlarge(null); });
  item(pop, 'Rename terminal…', async () => { closePop(); const l = await ask({title: 'Rename terminal', label: 'Name', value: b.label, ok: 'Rename'}); if (l) send({t: 'rename_block', session: s.id, block: b.id, label: l}); }).disabled = !canManage();
  item(pop, 'New terminal', () => { closePop(); state.pendingNew = {session: s.id, count: s.blocks.length, viewGen: state.viewGen, at: Date.now()}; send({t: 'new_terminal', session: s.id}); }).disabled = !canManage();
  item(pop, 'Close terminal…', async () => { closePop(); if (await confirmAction({title: 'Close terminal?', message: `The program running in "${b.label}" will end.`, ok: 'Close terminal'})) send({t: 'close_block', session: s.id, block: b.id}); }).disabled = !canManage();
});
$('tabsel').onclick = () => openPop($('tabsel'), pop => {
  const info = currentInfo(); if (!info) return;
  info.s.blocks.forEach(b => { const x = item(pop, b.label, () => openBlock(info.s.id, b.id)); if (b.id === state.current.block) x.setAttribute('aria-current', 'true'); });
});

// ---- dialogs (in the page, so nothing depends on the browser's own pop-ups) ----
// A question whose answer changes something stays open with its draft while the connection is away, and
// says why it cannot be answered yet. In token mode only the person may reconnect, so the button is here.
function updateWriteDialogs() {
  for (const [id, button] of [['dlg', 'dlg-ok'], ['mldlg', 'ml-ok'], ['pastedlg', 'paste-send']]) {
    const dlg = $(id); if (!dlg.open) continue;
    const blocked = dlg.dataset.reads !== '1' && !(id === 'dlg' ? canManage() : canType() && ready());
    $(button).disabled = blocked;
    let note = dlg.querySelector('.dlg-wait');
    if (!note) {
      note = el('p', 'dlg-wait dim'); note.setAttribute('role', 'status');
      const again = el('button', '', 'Reconnect'); again.type = 'button'; again.onclick = reconnectNow;
      note.append(el('span'), again); dlg.querySelector('.buttons').before(note);
    }
    note.hidden = !blocked;
    note.lastChild.hidden = state.link.phase !== 'waiting';
    note.firstChild.textContent = !blocked ? '' : state.observe && available() ? 'View only is on.' : 'Not connected. Nothing here is lost.';
  }
}
function dialogResult(dlg, setup) {
  if (dlg.open) return Promise.resolve(null);        // already showing another question
  return new Promise(resolve => {
    let value = null;
    const done = v => { value = v; if (dlg.open) dlg.close(); };
    const focus = setup(done);
    focus.autofocus = true;
    dlg.addEventListener('close', () => resolve(value), {once: true});
    dlg.showModal();
    focus.autofocus = false;
    updateWriteDialogs();
  });
}
function ask({title, label, value, ok, optional}) {
  if (!canManage()) { notice(whyNot()); return Promise.resolve(null); }
  const dlg = $('dlg'), inp = $('dlg-input'); dlg.dataset.reads = '';
  return dialogResult(dlg, done => {
    $('dlg-title').textContent = title; $('dlg-msg').textContent = ''; $('dlg-msg').hidden = true;
    $('dlg-label').textContent = label; $('dlg-label').hidden = false; inp.hidden = false; inp.value = value || '';
    const okb = $('dlg-ok'); okb.textContent = ok || 'OK'; okb.className = '';
    $('dlg-form').onsubmit = e => { e.preventDefault(); const v = inp.value.trim(); if (v || optional) done(v); };
    $('dlg-cancel').onclick = () => done(null);
    inp.setSelectionRange(0, inp.value.length);
    return inp;
  });
}
async function confirmAction({title, message, ok, mutates = true}) {
  if (mutates && !canManage()) { notice(whyNot()); return false; }
  const dlg = $('dlg'); dlg.dataset.reads = mutates ? '' : '1';
  const r = await dialogResult(dlg, done => {
    $('dlg-title').textContent = title; $('dlg-msg').textContent = message; $('dlg-msg').hidden = false;
    $('dlg-label').hidden = true; $('dlg-input').hidden = true;
    const okb = $('dlg-ok'); okb.textContent = ok || 'OK'; okb.className = 'danger';
    $('dlg-form').onsubmit = e => { e.preventDefault(); done('yes'); };
    $('dlg-cancel').onclick = () => done(null);
    return $('dlg-cancel');
  });
  return r === 'yes';
}

// ---- copy and paste ----
let copyPendingView = null;
function requestCopy() {
  copyPendingView = holdView(); try { term.blur(); } catch {}
  if (!send({t: 'text'})) { copyPendingView = null; notice('Not connected: nothing to copy yet'); }
}
let copyFull = '', copyLines = [], copySel = null, copyNative = false;
function copyToClipboard(text) {
  // The clipboard API needs a secure page and a user action; the old way is the fallback.
  const old = () => new Promise((ok, no) => {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    const focus = document.activeElement;
    (document.querySelector('dialog:modal') || document.body).append(ta);
    let good = false;
    try {
      ta.focus({preventScroll: true}); ta.select();
      good = document.activeElement === ta && ta.selectionStart === 0 && ta.selectionEnd === ta.value.length && document.execCommand('copy');
    } finally {
      ta.remove(); if (focus && focus.isConnected) focus.focus({preventScroll: true});
    }
    good ? ok() : no(new Error('copy refused'));
  });
  return (navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(text) : Promise.reject()).catch(old);
}
function renderCopySelection() {
  const r = K.selectedRange(copySel);
  const rows = $('copytext').children;
  for (let i = 0; i < rows.length; i++) {
    rows[i].classList.toggle('sel', !!r && i >= r.from && i <= r.to);
    rows[i].classList.toggle('mark', !!copySel && i === copySel.end);
    rows[i].setAttribute('aria-selected', String(!!r && i >= r.from && i <= r.to));
  }
  if (copySel) $('copytext').setAttribute('aria-activedescendant', rows[copySel.end].id);
  else $('copytext').removeAttribute('aria-activedescendant');
  const n = r ? r.to - r.from + 1 : 0;
  $('copy-sel').disabled = !n; $('copy-clear').disabled = !n;
  $('copy-sel').textContent = n ? `Copy ${n} line${n === 1 ? '' : 's'}` : 'Copy selected';
  $('copy-help').textContent = (n ? `${n} line${n === 1 ? '' : 's'} selected. ` : '') +
    'Tap the first and last lines, or select a line with Up or Down. Hold Shift and press Up or Down to extend the selection.';
}
// `fromProgram`: the text a program put on the terminal's clipboard (already cleaned, keys.js
// `cleanClip`), labelled as such so it is not mistaken for the terminal's own text.
function openCopy(text, truncated, fromProgram) {
  const dlg = $('copydlg'), box = $('copytext');
  $('copy-title').textContent = fromProgram ? 'Text copied in the terminal' : 'Copy text';
  const view = K.copyView(text, truncated);           // a node per line: only the last COPY_MAX_LINES
  copyFull = text; copyLines = view.lines; copySel = null;
  const build = () => {
    box.replaceChildren();
    const frag = document.createDocumentFragment();
    copyLines.forEach((l, i) => { const d = document.createElement('div'); d.className = 'ln'; d.dataset.i = i; d.id = 'copy-line-' + i; d.setAttribute('role', 'option'); d.textContent = l === '' ? ' ' : l; frag.append(d); });
    box.append(frag);
    renderCopySelection();
  };
  build();
  // "Use handles": the text becomes editable but locked (no edits, no keyboard), because Chrome on
  // Android reliably shows its selection handles and toolbar on editable text and not always on plain text.
  const setNative = on => {
    copyNative = on; box.contentEditable = on ? 'true' : 'false'; box.classList.toggle('native', on);
    box.setAttribute('inputmode', 'none'); box.setAttribute('spellcheck', 'false'); box.setAttribute('autocapitalize', 'off'); box.setAttribute('autocorrect', 'off');
    $('copy-native').setAttribute('aria-pressed', String(on)); $('copy-native').textContent = on ? 'Tap lines instead' : 'Use handles';
    copySel = null; renderCopySelection();
    if (on) { $('copy-help').textContent = 'Long-press a word, then drag the handles. Your device\u2019s own Copy button appears above the selection.'; }
  };
  // Locked: nothing can be typed, pasted, cut or dropped, and if anything gets through anyway the
  // original text is put back.
  box.onbeforeinput = e => e.preventDefault();
  box.onpaste = box.oncut = box.ondrop = e => e.preventDefault();
  box.oninput = () => { if (box.textContent !== copyLines.map(l => l === '' ? ' ' : l).join('')) { build(); if (copyNative) box.focus(); } };
  box.onkeydown = e => {
    if (copyNative) { if (!(e.ctrlKey || e.metaKey) && e.key.length === 1) e.preventDefault(); return; }
    if (e.altKey || e.ctrlKey || e.metaKey || !copyLines.length) return;
    let i = copySel ? copySel.end : -1;
    if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = copyLines.length - 1;
    else if (e.key === 'ArrowDown') i = Math.min(i + 1, copyLines.length - 1);
    else if (e.key === 'ArrowUp') i = i < 0 ? copyLines.length - 1 : Math.max(0, i - 1);
    else return;
    e.preventDefault();
    copySel = {anchor: e.shiftKey && copySel ? copySel.anchor : i, end: i, open: false};
    renderCopySelection(); box.children[i].scrollIntoView({block: 'nearest'});
  };
  $('copy-native').onclick = () => setNative(!copyNative);
  setNative(false);
  box.onclick = e => { if (copyNative) return; const row = e.target.closest('.ln'); if (!row) return; copySel = K.tapLine(copySel, Number(row.dataset.i)); renderCopySelection(); };
  $('copy-note').textContent = fromProgram ? 'Set by a program in this terminal' + (view.note ? '. ' + view.note : '') : view.note;
  const done = what => () => notice(what), fail = () => notice('Could not copy: your browser refused');
  $('copy-all').onclick = () => copyToClipboard(copyFull).then(done('Copied everything'), fail);
  $('copy-last').onclick = () => copyToClipboard(K.lastLines(copyFull, 100)).then(done('Copied the last 100 lines'), fail);
  $('copy-sel').onclick = () => { const t = K.selectedText(copyLines, copySel); if (copySel) copyToClipboard(t).then(done('Copied the selected lines'), fail); };
  $('copy-clear').onclick = () => { copySel = null; renderCopySelection(); };
  const share = $('copy-share'); share.hidden = !navigator.share;
  share.onclick = () => navigator.share({text: copySel ? K.selectedText(copyLines, copySel) : copyFull}).catch(() => {});
  $('copy-close').onclick = () => dlg.close();
  dlg.onclose = focusTerm;
  renderCopySelection();
  // The terminal's hidden input box must not keep the focus (and the soft keyboard connection): on
  // Android that stops Chrome from offering selection handles on the text below. Give the text the focus.
  try { term.blur(); if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch {}
  if (!dlg.open) dlg.showModal();
  box.focus({preventScroll: true});
  box.scrollTop = box.scrollHeight;
}
// The clipboard can take a while (the browser may ask first), and so can the box: the text is for the
// terminal on screen when Paste was chosen, and goes there or nowhere.
async function doPaste() {
  if (!canType()) return;
  const held = holdView(), gen = state.writeGen;
  let text = null, image = null;
  try {
    const items = await navigator.clipboard.read();
    const plain = items.find(it => it.types.includes('text/plain'));
    if (plain) text = await (await plain.getType('text/plain')).text();
    else {
      for (const it of items) {
        const type = it.types.find(t => t.startsWith('image/'));
        if (type) { image = await it.getType(type); break; }
      }
    }
  } catch { /* Try the text-only API or the manual paste dialog below. */ }
  if (text === null && !image) {
    try { text = await navigator.clipboard.readText(); } catch { /* Manual paste. */ }
  }
  if (gen !== state.writeGen) return notice('Connection or write access changed: paste not sent');
  if (!stillView(held)) return notice(VIEW_CHANGED);
  if (image) return sendImagePaste(image, held);
  if (text) return sendPaste(text, held);
  if (text === '') return notice('The clipboard is empty');
  const dlg = $('pastedlg'), ta = $('pastetext'); ta.value = '';
  const r = await dialogResult(dlg, done => {
    $('paste-cancel').onclick = () => done(null);
    dlg.querySelector('form').onsubmit = e => { e.preventDefault(); done(ta.value); };
    return ta;
  });
  if (r) sendPaste(r, sameView(held) ? holdView() : held);
}

// ---- the key row ----
function setKeyCombos(show) {
  const row = $('key-combos');
  if (row.hidden === !show) return;
  const latches = $('keys-latches');
  const mods = (show ? latches : row).querySelectorAll('[data-latch]:not([data-latch="super"])');
  if (show) row.prepend(...mods);
  else {
    latches.append(...mods);
    clearLatched();
  }
  row.hidden = !show;
  $('key-compose').setAttribute('aria-expanded', String(show));
}

function usesTouchKeys() { return isPhone() || views.now?.view === 'tablet'; }
function setMoreKeys(open) {
  const more = $('keys-more');
  if (open === !more.hidden) return;
  const keys = $('keys'), mods = $('keys-mods'), compose = $('key-compose');
  const pad = $('keys-pad'), kbd = $('kbd-key');
  const toggle = pad.querySelector('[data-pos="toggle"]');
  const home = keys.querySelector('[data-home]'), end = keys.querySelector('[data-end]');
  const paste = keys.querySelector('[data-paste]'), meta = keys.querySelector('[data-latch="super"]');
  const phone = usesTouchKeys();

  more.hidden = !open;
  keys.classList.toggle('expanded', open);
  $('keys-tray-close').hidden = !(open && phone);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.textContent = open ? '⌄' : '⌃';

  if (!open) {
    more.prepend(home, end);
    more.append(paste);
    $('joy').after(compose, kbd);
  } else if (phone) {
    mods.append(home, end, meta);
    pad.append(kbd);
  } else {
    mods.append(home, end, paste);
    more.prepend(compose);
  }

  if (phone) {
    compose.setAttribute('aria-expanded', String(open));
    if (!open) {
      $('key-combos').prepend(meta);
      clearLatched();
    }
  }
  requestAnimationFrame(layout);
}

(function buildKeys() {
  const main = $('keys-main'), more = $('keys-more');
  const svgEl = (tag, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    return node;
  };
  const make = (k, parent) => {
    const b = el('button', '', k.label);
    if (k.label.length >= 5) b.dataset.w = 'wide';
    if (k.title) { b.title = k.title; b.setAttribute('aria-label', k.title); }
    if (k.latch) { b.dataset.latch = k.latch; b.setAttribute('aria-pressed', 'false'); }
    if (k.tone) b.dataset.tone = k.tone;
    if (['enter', 'tab', 'home', 'end'].includes(k.key)) b.dataset[k.key] = '';
    if (k.po) { b.style.setProperty('--po', k.po); b.dataset.po = k.po; }
    if (k.sym) b.dataset.sym = k.sym;
    if (k.icon) {
      const icon = svgEl('svg', {
        viewBox: '0 0 20 20', width: 20, height: 20, 'aria-hidden': 'true', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      });
      icon.append(svgEl('path', {d: k.icon}));
      b.replaceChildren(el('span', '', k.label), icon);
    }
    b._k = k; parent.append(b); return b;
  };
  const combos = $('key-combos');
  const compose = $('key-compose');
  const closeTray = $('keys-tray-close');
  compose.onclick = event => {
    if (!ready() || !canType()) return;
    if (usesTouchKeys()) {
      setMoreKeys(true);
      if (event.detail === 0) closeTray.focus({preventScroll: true});
      return;
    }
    setKeyCombos(combos.hidden);
    if (combos.hidden) return;
    if (event.detail === 0) combos.querySelector('button').focus({preventScroll: true});
    else term.focus();
  };
  make({label: 'Meta', latch: 'super', sym: '⌘', title: 'Meta (Command)'}, combos);
  make({label: 'F6', key: 'f6'}, combos).id = 'key-combos-f6';
  const close = el('button', '', '×'); close.id = 'key-combos-close';
  close.setAttribute('aria-label', 'Hide key combinations');
  close.onclick = () => { setKeyCombos(false); term.focus(); };
  combos.append(close);
  combos.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); setKeyCombos(false);
    if (compose.getClientRects().length) compose.focus({preventScroll: true});
    else term.focus();
  });
  closeTray.onclick = event => {
    setMoreKeys(false);
    if (event.detail === 0) compose.focus({preventScroll: true});
  };
  K.ROW_MAIN.forEach(k => make(k, main));
  const toggle = el('button', '', '⌃');
  toggle.title = 'More keys';
  toggle.setAttribute('aria-label', 'More keys');
  toggle.setAttribute('aria-controls', 'keys-more');
  toggle.setAttribute('aria-expanded', 'false');
  const toggleKeys = () => setMoreKeys(more.hidden);
  toggle.onclick = e => { if (!e.detail) toggleKeys(); };
  let toggleDown = null;
  toggle.onpointerdown = e => { if (e.pointerType !== 'touch') e.preventDefault(); toggleDown = {id: e.pointerId, x: e.clientX, y: e.clientY}; };
  toggle.onpointercancel = () => { toggleDown = null; };
  toggle.onpointerup = e => {
    if (!toggleDown || toggleDown.id !== e.pointerId) return;
    const tap = K.isKeyTap(toggleDown.x, toggleDown.y, e.clientX, e.clientY);
    toggleDown = null;
    if (tap) { e.preventDefault(); toggleKeys(); }
  };
  // The arrows and the toggle sit in one pad: in a line when collapsed, an inverted T when expanded.
  const pad = el('div', 'pad'); pad.id = 'keys-pad';
  const pos = {'↑': 'up', '↓': 'down', '←': 'left', '→': 'right'};
  for (const b of [...main.querySelectorAll('button')]) if (pos[b.textContent]) { b.dataset.pos = pos[b.textContent]; pad.append(b); }
  toggle.dataset.pos = 'toggle'; pad.append(toggle, closeTray);
  // The modifier keys get their own box so the expanded bar can put them beside the arrow pad.
  const mods = el('div', ''); mods.id = 'keys-mods'; mods.append(...main.querySelectorAll(':scope > button'));
  const latches = el('div', ''); latches.id = 'keys-latches';
  latches.append(...mods.querySelectorAll('[data-latch]'));
  mods.append(latches);
  main.append(mods, pad);
  K.ROW_MORE.forEach(k => make(k, more));
  // Paste opens a dialog, so it acts on a completed tap that ends on it, not on a horizontal swipe.
  const paste = el('button', '', 'Paste'); paste.dataset.paste = ''; paste.type = 'button';
  paste.onpointerdown = e => { if (e.pointerType !== 'touch') e.preventDefault(); pasteDown = {id: e.pointerId, x: e.clientX, y: e.clientY}; };
  paste.onpointercancel = () => { pasteDown = null; catchUpViewport(); };
  paste.onpointerup = e => {
    if (!pasteDown || pasteDown.id !== e.pointerId) return;
    const tap = K.isKeyTap(pasteDown.x, pasteDown.y, e.clientX, e.clientY);
    pasteDown = null;
    catchUpViewport();
    const on = document.elementFromPoint(e.clientX, e.clientY);
    if (tap && on && on.closest('button') === paste) doPaste();
  };
  paste.onclick = e => { if (e.detail === 0) doPaste(); };
  more.append(paste);
  // The phone keeps the joystick, extra keys, and keyboard toggle together at the right end.
  const joy = el('button', 'joy'); joy.id = 'joy'; joy.type = 'button';
  joy.setAttribute('aria-label', 'Arrow keys: drag up, down, left or right; hold to repeat');
  joy.append(el('span', 'knob'));
  const kbd = el('button', ''); kbd.id = 'kbd-key'; kbd.type = 'button';
  // A keyboard with a down chevron, as Rex for iOS draws it (built node by node: the page sets no HTML).
  const icon = svgEl('svg', {viewBox: '0 0 26 22', width: 26, height: 22, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round'});
  icon.append(svgEl('rect', {x: 1.5, y: 1.5, width: 23, height: 13, rx: 2.5}),
    svgEl('path', {d: 'M5.5 5.5h1M9.5 5.5h1M13.5 5.5h1M17.5 5.5h1M5.5 8.5h1M9.5 8.5h1M13.5 8.5h1M17.5 8.5h1M8 11.5h10M10 18l3 2.5 3-2.5'}));
  kbd.append(icon);
  kbd.setAttribute('aria-label', 'Hide or show the keyboard');
  kbd.onclick = () => {
    const t = $('term');
    if (t && t.contains(document.activeElement)) document.activeElement.blur();
    else if (term && canType()) term.focus();
  };
  const right = el('div', ''); right.id = 'keys-right'; right.append(joy, compose, kbd);
  main.append(right);
})();

// ---- the arrow joystick (keys.js `joyDir`, `joyCount`) ----
// Drag from its centre: the arrow of the main direction is pressed, held it repeats with Rex for iOS's
// timings, and moving to another direction switches arrow. Latched or held Ctrl, Alt and Shift apply
// as on the other keys. A tap without a drag does nothing.
const joy = {id: null, x: 0, y: 0, p: null, timer: 0, iv: 0};
function joyStop(sendRelease) {
  clearTimeout(joy.timer); clearInterval(joy.iv); joy.timer = 0; joy.iv = 0;
  if (sendRelease && joy.p && joy.p.fired && canType()) send({t: 'key', key: {...joy.p.chord, action: 'release'}});
  joy.p = null;
}
function joyPress(dir) {
  joyStop(true);
  const p = {k: {key: dir}, fired: false, chord: null};
  if (!fireKeyPress(p)) return;
  joy.p = p;
  joy.timer = setTimeout(() => {
    const rep = () => { if (joy.p === p && canType()) send({t: 'key', key: {...p.chord, action: 'repeat'}}); };
    rep();
    joy.iv = setInterval(rep, K.joyInterval(dir));
  }, K.JOY_DELAY_MS);
}
function joyKnob(dx, dy) {
  const r = Math.hypot(dx, dy), m = r > 12 ? 12 / r : 1;
  $('joy').firstChild.style.transform = r ? `translate(${Math.round(dx * m)}px, ${Math.round(dy * m)}px)` : '';
}
$('joy').addEventListener('pointerdown', e => {
  e.preventDefault();
  joyStop(true);
  joy.id = e.pointerId; joy.x = e.clientX; joy.y = e.clientY;
  try { $('joy').setPointerCapture(e.pointerId); } catch {}
  $('joy').classList.add('active');
});
$('joy').addEventListener('pointermove', e => {
  if (e.pointerId !== joy.id) return;
  const dx = e.clientX - joy.x, dy = e.clientY - joy.y, dir = K.joyDir(dx, dy);
  joyKnob(dx, dy);
  if (dir && (!joy.p || joy.p.k.key !== dir)) joyPress(dir);
  else if (!dir && joy.p) joyStop(true);
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) $('joy').addEventListener(type, e => {
  if (e.pointerId !== joy.id) return;
  joy.id = null; joyStop(true); joyKnob(0, 0); $('joy').classList.remove('active');
  catchUpViewport();
});

// Per-pointer tracking on #keys: separates taps from horizontal swipes on the collapsed key bar
// (so swiping across Shift or Tab never fires accidental keys or drops a latched
// modifier) and supports both tap-to-latch and multi-touch hold-and-tap chords (hold Shift + tap ←).
const activeKeyPointers = new Map();
gestureBusy = () => activeKeyPointers.size > 0 || joy.id !== null || pasteDown !== null;
function markHeldChordsUsed() {
  for (const p of activeKeyPointers.values()) {
    if (p.k && p.k.latch && !p.moved) p.chordUsed = true;
  }
}
function fireKeyPress(p) {
  const k = p.k;
  if (!canType()) { notice(whyNot()); return false; }
  settleComposition();
  const held = Object.fromEntries(Object.entries(state.heldMods).map(([mod, count]) => [mod, count > 0]));
  const merged = K.mergeKeyMods(k.mods, state.latched, held);
  p.chord = K.syntheticKey(k.key, merged.mods);
  p.fired = true;
  showInput(); state.lastKeyAt = Date.now(); clearAlert(state.current.session, state.current.block);
  send({t: 'key', key: p.chord});
  if (merged.usedHeld) markHeldChordsUsed();
  if (merged.usedLatched) clearLatched();
  return true;
}
function cancelKeyPointer(p, sendRelease) {
  clearTimeout(p.timer); clearInterval(p.iv); p.timer = 0; p.iv = 0;
  p.moved = true;
  const stillHeld = [...activeKeyPointers.values()].some(other => other.btn === p.btn && !other.moved);
  p.btn.classList.toggle('key-down', stillHeld);
  if (p.k.latch && p.holding) {
    p.holding = false;
    state.heldMods[p.k.latch] = Math.max(0, (state.heldMods[p.k.latch] || 1) - 1);
    syncLatchButtons();
  }
  if (sendRelease && p.fired && !p.k.latch && canType()) {
    send({t: 'key', key: {...p.chord, action: 'release'}});
  }
}
// Keep keyboard focus in the terminal on mouse clicks without blocking native touch pan-x scrolling.
$('keys').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
$('keys').addEventListener('pointerdown', e => {
  const b = e.target.closest('button');
  if (!b || !b._k) return;
  if (e.pointerType !== 'touch') e.preventDefault();
  const prev = activeKeyPointers.get(e.pointerId);
  if (prev) { cancelKeyPointer(prev, true); activeKeyPointers.delete(e.pointerId); }
  const k = b._k;
  const p = {id: e.pointerId, btn: b, k, startX: e.clientX, startY: e.clientY, moved: false, fired: false, holding: false, chordUsed: false, chord: null, timer: 0, iv: 0};
  if (k.latch) {
    p.holding = true;
    state.heldMods[k.latch] = (state.heldMods[k.latch] || 0) + 1;
    syncLatchButtons();
  } else if (k.repeat) {
    // Wait for either a stationary hold (auto-repeat) or a clean tap-up so horizontal swipes never fire.
    p.timer = setTimeout(() => {
      if (p.moved || !activeKeyPointers.has(p.id)) return;
      if (!fireKeyPress(p)) return;
      p.iv = setInterval(() => {
        if (!p.moved && canType()) send({t: 'key', key: {...p.chord, action: 'repeat'}});
      }, 70);
    }, 420);
  }
  activeKeyPointers.set(e.pointerId, p);
  b.classList.add('key-down');
});
$('keys').addEventListener('pointermove', e => {
  const p = activeKeyPointers.get(e.pointerId);
  if (!p || p.moved) return;
  if (!K.isKeyTap(p.startX, p.startY, e.clientX, e.clientY)) cancelKeyPointer(p, true);
});
function endKeyPointer(e, canceled) {
  const p = activeKeyPointers.get(e.pointerId);
  if (!p) return;
  activeKeyPointers.delete(e.pointerId);
  if (!activeKeyPointers.size) catchUpViewport();
  const tap = !canceled && !p.moved && K.isKeyTap(p.startX, p.startY, e.clientX, e.clientY);
  if (p.k.latch) {
    const chord = p.chordUsed;
    cancelKeyPointer(p, false);
    if (tap && !chord) {
      e.preventDefault();
      state.latched[p.k.latch] = !state.latched[p.k.latch];
      syncLatchButtons();
    }
    return;
  }
  if (p.fired) {
    cancelKeyPointer(p, true);
    return;
  }
  cancelKeyPointer(p, false);
  if (tap) {
    e.preventDefault();
    if (fireKeyPress(p)) {
      send({t: 'key', key: {...p.chord, action: 'release'}});
    }
  }
}
$('keys').addEventListener('click', e => {
  const b = e.target.closest('button');
  const k = b?._k;
  if (e.detail !== 0 || !k || !canType()) return; // Pointer input is already handled on release.
  if (k.latch) {
    state.latched[k.latch] = !state.latched[k.latch];
    syncLatchButtons();
  } else if (k.key) {
    const p = {k};
    if (fireKeyPress(p)) send({t: 'key', key: {...p.chord, action: 'release'}});
  }
});
$('keys').addEventListener('pointerup', e => endKeyPointer(e, false));
$('keys').addEventListener('pointercancel', e => endKeyPointer(e, true));
window.addEventListener('pointerup', e => { if (activeKeyPointers.has(e.pointerId)) endKeyPointer(e, false); });
window.addEventListener('pointercancel', e => { if (activeKeyPointers.has(e.pointerId)) endKeyPointer(e, true); });
// Let go of every key bar, paste and joystick pointer, without acting on a tap.
function dropGestures() {
  for (const p of activeKeyPointers.values()) cancelKeyPointer(p, true);
  activeKeyPointers.clear();
  pasteDown = null;
  // The joystick keeps its own state: release its arrow too, or it keeps repeating.
  if (joy.id !== null) {
    joy.id = null; joyStop(true); joyKnob(0, 0); $('joy').classList.remove('active');
  }
  catchUpViewport();
  state.heldMods = {ctrl: 0, alt: 0, shift: 0, super: 0};
  syncLatchButtons();
}
// A pointerup or pointercancel can go missing on a phone, leaving a key down and the height frozen.
// No finger left on the screen, or a new first finger, means whatever is still tracked is stale.
for (const type of ['touchend', 'touchcancel']) window.addEventListener(type, e => {
  if (!e.touches.length && gestureBusy()) dropGestures();
}, {capture: true, passive: true});
window.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch' && e.isPrimary && gestureBusy()) dropGestures();
}, true);
window.addEventListener('blur', () => {
  clipboardKeys.clear();
  dropGestures();
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') dropGestures(); });

// ---- diagnostics: open with ?dbg=1 and start the bridge with --debug-input ----
// Nothing is sent unless the bridge's `mode` message allows it (`debug: true`).
function dbgSend(o) { if (dbgOn) send({ms: Math.round(performance.now()), ...o, t: 'dbg'}); }
let dbgStarted = false;
function setDebug(on) {
  dbgOn = on;
  if (!on || dbgStarted || !term.textarea) return;
  dbgStarted = true;
  setInterval(() => dbgSend({ev: 'hb', vis: document.visibilityState}), 1000);
  const ta = term.textarea;
  for (const ev of ['keydown', 'keyup']) document.addEventListener(ev, e => { if ($('term').contains(e.target)) dbgSend({ev, key: e.key, code: e.code, kc: e.keyCode, comp: e.isComposing}); }, true);
  for (const ev of ['beforeinput', 'input']) ta.addEventListener(ev, e => dbgSend({ev, it: e.inputType, data: e.data, comp: e.isComposing, val: ta.value}), true);
  for (const ev of ['compositionstart', 'compositionupdate', 'compositionend']) ta.addEventListener(ev, e => dbgSend({ev, data: e.data}), true);
  addEventListener('error', e => dbgSend({ev: 'jserror', msg: String(e.message), line: e.lineno, col: e.colno}));
}

// ---- file transfer state (declared before connect() runs) ----
const xf = {dir: '', home: '', entries: [], hidden: LS.get('showHidden', false), queue: [], current: null, xhr: null, pick: null, view: null, dlPending: 0, listing: null, wanted: null, retry: 0};
function stopUploadsForObserve() {
  const pending = xf.pick || xf.queue.length || xf.current;
  xf.pick = null; xf.queue = []; clearTimeout(xf.retry); xf.retry = 0;
  // Keep the slot until its token or HTTP result arrives. A late reply must not
  // start a PUT or schedule a retry after the page becomes writable again.
  if (xf.current) xf.current.cancelled = true;
  if (pending) notice(xf.xhr ? 'View only: the current upload can finish. Pending uploads were canceled.' : 'View only: pending uploads were canceled.');
}
function handleUploadSocketClose() {
  clearTimeout(xf.retry); xf.retry = 0;
  // Files picked while the connection was away were never asked for on it: they keep waiting.
  const waiting = xf.queue.filter(u => u.waiting);
  const act = K.uploadOnSocketClose({hasXhr: !!xf.xhr, hasCurrent: !!xf.current, queueLen: xf.queue.length - waiting.length});
  if (act.dropCurrent) xf.current = null;
  else if (xf.current) xf.current.socketClosed = true;
  if (act.dropQueue) xf.queue = waiting;
  if (act.notice) notice(act.notice);
  if ($('xferdlg').open) { $('xf-list').setAttribute('aria-busy', 'false'); xfNote('Not connected. The folder is listed again when the connection is back.'); }
}
function dropForeignUploads() {
  if (!xf.queue.length) return false;
  const keep = [], drop = [];
  for (const u of xf.queue) (u && sameView(u.view) ? keep : drop).push(u);
  if (!drop.length) return false;
  xf.queue = keep;
  notice('Upload stopped: you switched terminals');
  return true;
}

// Test hooks: what the terminal shows, for automated checks.
window.rweb = {
  term, state, soft,
  kind: termKind,
  screen() { if (termKind === 'wterm') return term.screenRows(); const b = term.buffer.active, out = []; for (let i = 0; i < term.rows; i++) out.push(b.getLine(b.viewportY + i).translateToString(true)); return out; },
};
setFontSize(state.fontSize);
renderStatus();
connect();
if (startupNote) notice(startupNote);

// ---- file transfer ----
// Only offered when the bridge was started with it on. A download is asked for over the socket; the
// answer is a one-time address the page opens as an ordinary download. An upload sends the file in
// one request to a one-time address; the bridge saves it in its upload folder and pastes the path.
// Each queued upload is {file, term, view}: `view` is the view shown when the files were chosen
// (`pick`, set when Upload is chosen from the menu), and the file goes to that view or nowhere (H6).

function fmtSize(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
  return (n / 1073741824).toFixed(1) + ' GB';
}
function joinPath(dir, name) { return K.joinPath(dir, name); }
function parentOf(dir) { return K.parentOf(dir); }
function xfNote(text) { $('xf-note').textContent = text || ''; }

// The picker is for the terminal on screen when it was opened (`xf.view`): it lists and downloads
// through that terminal, and is closed if another is on screen by the time something in it is asked.
function xfAsk(msg) {
  if (sameView(xf.view) && !stillView(xf.view)) xf.view = holdView();
  if (!stillView(xf.view)) { if ($('xferdlg').open) $('xferdlg').close(); notice(VIEW_CHANGED); return false; }
  if (!canType()) { xfNote(whyNot()); return false; }
  return send({...msg, session: xf.view.session, block: xf.view.block});
}
// The terminal is back after a reconnect: the open picker lists its folder again.
function resumeFiles() {
  if (!$('xferdlg').open || !sameView(xf.view) || stillView(xf.view)) return;
  xf.view = holdView();
  listDir(xf.wanted ? xf.wanted.path : xf.dir);
}
function openFiles() {
  xf.view = holdView(); if (!xf.view) return;
  $('xf-hidden').checked = xf.hidden; $('xf-filter').value = ''; xfNote('');
  $('xferdlg').showModal();
  listDir('');
}
function listDir(path) {
  xf.dir = ''; xf.home = ''; xf.entries = [];
  $('xf-path').textContent = ''; $('xf-up').disabled = true;
  $('xf-list').replaceChildren(); $('xf-list').setAttribute('aria-busy', 'true');
  xfNote('Loading folder…');
  xf.wanted = {path, ws: state.ws};
  // The bridge sends no listing ID. Keep one request outstanding per socket
  // and replace the desired path on navigation or reopen.
  if (!xf.listing || xf.listing.ws !== state.ws) sendListing();
}
function sendListing() {
  xf.listing = null;
  if (!$('xferdlg').open || !xf.wanted) return;
  if (xfAsk({t: 'ls', path: xf.wanted.path})) xf.listing = xf.wanted;
  else $('xf-list').setAttribute('aria-busy', 'false');
}
function takeListing() {
  const req = xf.listing; xf.listing = null;
  if (!req || !$('xferdlg').open || !ready() || !stillView(xf.view)) return false;
  if (req !== xf.wanted) { sendListing(); return false; }
  xf.wanted = null;
  return true;
}

function renderDir(m) {
  xf.dir = m.path || xf.dir; xf.home = m.home || xf.home; xf.entries = m.status === 'ok' ? m.entries || [] : [];
  $('xf-path').textContent = K.shortDirPath(xf.dir, xf.home);
  $('xf-up').disabled = K.isRootPath(xf.dir);
  $('xf-list').setAttribute('aria-busy', 'false');
  xfNote(m.status === 'ok' ? (m.truncated ? 'A long folder: type in the filter to find the rest.' : '')
    : m.status === 'denied' ? 'That folder cannot be read.' : m.status === 'missing' ? 'That folder is not there.' : 'That is not a folder.');
  drawDir();
}
function drawDir() {
  const list = $('xf-list'); list.replaceChildren();
  if (xf.wanted) return;
  const q = $('xf-filter').value.trim().toLowerCase();
  const rows = xf.entries.filter(e => (xf.hidden || !e.n.startsWith('.')) && (!q || e.n.toLowerCase().includes(q)))
    .sort((a, b) => (b.d - a.d) || a.n.localeCompare(b.n, undefined, {sensitivity: 'base'}));
  for (const e of rows) {
    const b = el('button', 'xf-row' + (e.d ? ' dir' : ''));
    b.setAttribute('role', 'listitem');
    const shownName = K.cleanAlertText(e.n, 200) || e.n;
    b.append(el('span', 'xf-ico', e.d ? '\u{1F4C1}' : '\u{1F4C4}'), el('span', 'xf-name', shownName));
    b.onclick = () => {
      if (xf.wanted || !b.isConnected) return;
      const full = joinPath(xf.dir, e.n);
      if (e.d) { $('xf-filter').value = ''; listDir(full); }
      else if (xfAsk({t: 'dl', path: full})) { xf.dlPending++; xfNote(`Asking for ${shownName}…`); }
    };
    list.append(b);
  }
  if (!rows.length) list.append(el('div', 'dim xf-empty', q ? 'No names match.' : 'Nothing here.'));
}
$('xf-close').onclick = () => $('xferdlg').close();
let xfPress = null;
$('xferdlg').addEventListener('pointerdown', e => { xfPress = e.target; });
$('xferdlg').addEventListener('click', e => { if (e.target === $('xferdlg') && xfPress === $('xferdlg')) $('xferdlg').close(); });
$('xf-up').onclick = () => listDir(parentOf(xf.dir));
$('xf-home').onclick = () => listDir('~');
$('xf-filter').oninput = drawDir;
// A path typed in the filter box (starting with /, ~, or a Windows drive letter) and Enter goes there.
$('xf-filter').onkeydown = e => {
  const v = $('xf-filter').value.trim();
  if (e.key === 'Enter' && K.isJumpPath(v)) { e.preventDefault(); $('xf-filter').value = ''; listDir(v); }
};
$('xf-hidden').onchange = e => { xf.hidden = e.target.checked; LS.set('showHidden', xf.hidden); drawDir(); };

function onXfer(m) {
  if (!m || typeof m.token !== 'string' || !/^[0-9a-f]{32}$/.test(m.token)) return;
  if (m.kind === 'download') {
    if (xf.dlPending <= 0) return;
    xf.dlPending--;
    const a = document.createElement('a');
    a.href = 'xfer/' + m.token; a.download = K.cleanAlertText(m.name, 200) || 'download'; a.hidden = true;
    document.body.append(a); a.click(); a.remove();
    notice(`Downloading ${K.cleanAlertText(m.name, 200) || 'file'} (${fmtSize(m.size)})`);
    if ($('xferdlg').open) { $('xferdlg').close(); }
  } else if (m.kind === 'upload' && xf.current) {
    // The token is good only for the view of the terminal it was asked for; the page has switched since.
    if (xf.current.cancelled || state.observe) { xf.current = null; return pumpUploads(); }
    if (!sameView(xf.current.view)) { xf.current = null; return pumpUploads(true); }
    putFile(xf.current.file, m.token);
  }
}

$('upfile').onchange = e => {
  const view = xf.pick;
  xf.pick = null;
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length || !view) return;
  if (!sameView(view)) { notice(VIEW_CHANGED); return; }
  if (state.observe) { notice(whyNot()); return; }
  const waiting = !canType() || !ready();
  for (const file of files) xf.queue.push({file, term: {session: view.session, block: view.block}, view, waiting});
  if (waiting) notice('Not connected: the upload starts when the connection is back');
  pumpUploads();
};
$('upfile').addEventListener('cancel', () => { xf.pick = null; });
// `stopped`: an upload was already dropped for another terminal (say so even if none is queued).
function pumpUploads(stopped) {
  if (xf.current || xf.retry) return;
  if (xf.queue.length) {
    const keep = [], drop = [];
    for (const u of xf.queue) (u && sameView(u.view) ? keep : drop).push(u);
    if (drop.length) { xf.queue = keep; stopped = true; }
  }
  if (stopped) notice('Upload stopped: you switched terminals');
  if (!xf.queue.length || !canType()) return;
  xf.current = xf.queue.shift(); xf.current.waiting = false;
  send({t: 'ul', name: xf.current.file.name, size: xf.current.file.size, session: xf.current.term.session, block: xf.current.term.block});
}
// The bridge refused the upload waiting for its token. Refused for the rate, the file goes back to the
// front of the queue and is asked for again a second later (three times at most); otherwise it is
// dropped. Either way the queue moves on.
function ulRefused(msg, rate) {
  if (xf.xhr) return;
  const f = xf.current; xf.current = null;
  if (!f) return;
  if (f.cancelled || state.observe) {
    notice(`Upload of ${f.file.name} did not finish. It will not be retried.`); pumpUploads(); return;
  }
  if (f.socketClosed) {
    ulRefused.tries.delete(f);
    notice(`Cannot upload ${f.file.name}: connection dropped`);
    pumpUploads();
    return;
  }
  const tries = (ulRefused.tries.get(f) || 0) + 1;
  if (rate && tries <= 3) { ulRefused.tries.set(f, tries); xf.queue.unshift(f); xf.retry = setTimeout(() => { xf.retry = 0; pumpUploads(); }, 1100); return; }
  ulRefused.tries.delete(f);
  notice(`Cannot upload ${f.file.name}: ${msg}`);
  pumpUploads();
}
ulRefused.tries = new WeakMap();
function putFile(file, token) {
  const req = new XMLHttpRequest();
  xf.xhr = req;
  req.open('PUT', 'xfer/' + token);
  req.upload.onprogress = ev => { if (ev.lengthComputable) notice(`Uploading ${file.name} ${Math.round(100 * ev.loaded / ev.total)}%`); };
  const done = msg => { if (xf.xhr === req) xf.xhr = null; notice(msg); xf.current = null; pumpUploads(); };
  req.onload = () => {
    const out = K.uploadPutOutcome(req.status);
    if (out === 'retry') {
      if (xf.xhr === req) xf.xhr = null;
      return ulRefused(req.status === 429 ? 'too many transfers' : 'upload failed', true);
    }
    if (out !== 'ok') return done(`Upload of ${file.name} failed (${req.status})`);
    let name = file.name, pasted = true; try { const r = JSON.parse(req.responseText); name = r.name || name; pasted = r.pasted !== false; } catch {}
    done(pasted ? `Uploaded ${name}: its path is at the prompt` : `Uploaded ${name} to the upload folder; its path was not typed (this page no longer writes to that terminal)`);
  };
  req.onerror = () => {
    if (xf.xhr === req) xf.xhr = null;
    ulRefused('upload failed', true);
  };
  req.onabort = () => {
    if (xf.xhr === req) xf.xhr = null;
    if (xf.current) { xf.current = null; pumpUploads(); }
  };
  req.send(file);
}
}
main().catch(e => { console.error(e); const el = document.getElementById('empty-message'); if (el) el.textContent = 'The page failed to start: ' + e.message; });


