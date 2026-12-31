'use strict';
// Makes wterm (DOM text rows, native selection, libghostty core) look like the small part of
// xterm.js's API that app.js uses, so the page can run on either terminal.
//
// Differences from xterm.js that matter here:
// - wterm answers terminal queries itself ("host responses") and hands the replies to onData as
//   if typed. Rex's own terminal already answered the program, so every reply is dropped.
// - Soft-keyboard text, composition and Backspace on touch screens are wterm's own business
//   (it keeps a placeholder in its input box so Backspace works). Only physical keys are taken
//   over by the page, to be sent to Rex as key events.
window.makeWtermTerminal = async function (host, {fontSize, wheelSensitivity}) {
  const {WTerm, GhosttyCore} = window.RwebWterm;
  // One core per terminal: a GhosttyCore owns one VT screen, so sharing it between the page
  // terminal and the pane views made them overwrite each other's content (git status showing up
  // in the Build pane and vice versa, 2026-12-25).
  const core = await GhosttyCore.load({wasmPath: 'vendor/ghostty-vt.wasm'});
  const ac = new AbortController();
  const {signal} = ac;
  // No auto-sizing: the grid is Rex's, and changes only when Rex says so.
  const handlers = {data: () => {}};
  let writing = 0;
  const wt = new WTerm(host, {core, cols: 80, rows: 24, autoResize: false, cursorBlink: true, scrollbackLines: 10000, onData: d => { if (writing === 0) handlers.data(d); }, onBinary: () => {}});
  await wt.init();
  // Drop wterm's replies to terminal queries (see above), draining them so they cannot pile up.
  // This is a security rule, not a nicety: a program's query ("report the title") answered by the
  // browser and typed into the shell would let program output type commands. If the hook this
  // relies on is missing (a different wterm), refuse to run: the page then uses xterm.js.
  if (!wt.bridge || typeof wt.bridge.getResponse !== 'function') {
    try { wt.destroy && wt.destroy(); } catch {}
    throw new Error('wterm: cannot silence terminal replies on this build');
  }
  const orig = wt.bridge.getResponse.bind(wt.bridge);
  wt.bridge.getResponse = () => { while (orig() !== null) {} return null; };
  host.classList.add('rweb-wterm');

  // Touch drags over a full-screen program (feedback 2; the rules are in keys.js `dragMode`). Over the
  // terminal's own history nothing is done here and the browser scrolls natively. A drag is decided
  // once it has moved 8 px, so a tap still focuses the terminal and opens the keyboard.
  const K = window.RwebKeys;
  let drag = null, touch = null;
  host.addEventListener('touchstart', e => {
    drag = e.touches.length === 1 ? {y: e.touches[0].clientY, startY: e.touches[0].clientY, startX: e.touches[0].clientX, acc: 0, mode: null} : null;
    // A touch belongs to the text it began on. A redraw that takes that text out of the page takes the rest
    // of the touch with it, so the text itself is listened to as well.
    touch?.abort();
    const target = e.target, once = touch = new AbortController();
    const gone = fn => ev => { if (!host.contains(target)) fn(ev); };
    signal.addEventListener('abort', () => once.abort(), {once: true, signal: once.signal});
    target.addEventListener('touchmove', gone(move), {passive: false, signal: once.signal});
    for (const type of ['touchend', 'touchcancel']) target.addEventListener(type, ev => { gone(end)(ev); once.abort(); }, {passive: true, signal: once.signal});
  }, {passive: true, signal});
  const end = () => { drag = null; };
  const move = e => {
    if (!drag || e.touches.length !== 1) { drag = null; return; }
    const t = e.touches[0], b = wt.bridge;
    if (drag.mode === null) {
      const dx = Math.abs(t.clientX - drag.startX), dy = Math.abs(t.clientY - drag.startY);
      if (Math.max(dx, dy) < 8 || !b) return;
      if (dx > dy) { drag.mode = 'side'; return; }          // a swipe to another pane, not a scroll
      drag.mode = K.dragMode({altScreen: b.usingAltScreen(), mouseTracking: b.mouseTracking() !== 0, scrollable: host.scrollHeight - host.clientHeight > 1});
    }
    if (drag.mode === 'native' || drag.mode === 'side') return;
    e.preventDefault();
    const m = cell(), rh = (m && m.rowHeight) || 17;
    const {rows, rest} = K.dragRows(drag.acc + t.clientY - drag.y, rh);
    drag.acc = rest; drag.y = t.clientY;
    if (!rows) return;
    if (drag.mode === 'wheel') {
      // wterm turns a wheel event into the report the program asked for (its own mouse encoding). It
      // hands each report to onData on its own; they are gathered here and sent as one message, so a
      // fast flick is one message per touch move, not one per row (the bridge caps messages a second).
      const send = handlers.data;
      let reports = '';
      handlers.data = d => { reports += d; };
      try {
        for (let i = 0; i < Math.min(Math.abs(rows), 100); i++)
          host.dispatchEvent(new WheelEvent('wheel', {deltaY: rows > 0 ? -rh : rh, deltaMode: 0, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true}));
      } finally { handlers.data = send; }
      if (reports) send(reports);
    } else handlers.data(K.scrollKeys(rows, b.cursorKeysApp()));
  };
  host.addEventListener('touchmove', move, {passive: false, signal});
  for (const type of ['touchend', 'touchcancel']) host.addEventListener(type, end, {passive: true, signal});

  // The font size the grid is drawn at now. The page asks for a preferred size; when the grid would
  // be wider than the screen the size is reduced to fit. wterm measures cells and places its typing
  // overlay from on-screen coordinates, so shrinking with a CSS scale would put text in the wrong
  // place: the font itself is made smaller instead.
  let applied = fontSize;
  const setFont = px => { applied = px; host.style.setProperty('--term-font-size', px + 'px'); host.style.setProperty('--term-row-height', Math.round(px * 1.2) + 'px'); try { wt._measureCharSize && wt._measureCharSize(); wt._lockHeight && wt._lockHeight(); } catch {} };
  setFont(fontSize);
  const cell = () => { try { return wt._measureCharSize(); } catch { return null; } };

  if (wheelSensitivity) {
    let lastTop, remainder = 0;
    // wterm handles program mouse reports first. Scale only the unclaimed native history scroll.
    // A synthetic wheel has no browser default action and cannot scroll this viewport.
    host.addEventListener('wheel', ev => {
      if (!ev.isTrusted || !ev.cancelable || ev.defaultPrevented ||
          ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const mode = ev.deltaMode;
      if (!ev.deltaY || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) return;
      const factor = wheelSensitivity(), limit = host.scrollHeight - host.clientHeight;
      if (factor === 1 || limit <= 0 || !wt.bridge || wt.bridge.usingAltScreen()) return;
      const unit = mode === WheelEvent.DOM_DELTA_LINE ? cell()?.rowHeight || 16
        : mode === WheelEvent.DOM_DELTA_PAGE ? host.clientHeight : 1;
      const top = host.scrollTop;
      const target = Math.max(0, Math.min(limit, top + ev.deltaY * unit * factor + (top === lastTop ? remainder : 0)));
      ev.preventDefault();
      host.scrollTop = target;
      lastTop = host.scrollTop;
      // Some browsers round scrollTop to whole pixels. Carry the difference to the next tick.
      remainder = target - lastTop;
    }, {passive: false, signal});

    // A trackpad sends wheel scrolling as a stream of tiny deltas, and wterm turns every event it
    // sees into one report for a mouse-tracking program: a flick would scroll dozens of lines while
    // the history above scrolls at the setting's pace. Accumulate the stream into whole rows at the
    // same sensitivity and hand wterm one wheel event per row, like a touch drag does; one report
    // batch leaves per gesture tick, not per event.
    let rows = 0;
    const flush = (clientX, clientY) => {
      const whole = Math.trunc(rows);
      if (!whole) return;
      rows -= whole;
      const m = cell(), rh = (m && m.rowHeight) || 17;
      const send = handlers.data;
      let reports = '';
      handlers.data = d => { reports += d; };
      try {
        for (let i = 0; i < Math.min(Math.abs(whole), 100); i++)
          host.dispatchEvent(new WheelEvent('wheel', {deltaY: whole > 0 ? -rh : rh, deltaMode: 0, clientX, clientY, bubbles: true, cancelable: true}));
      } finally { handlers.data = send; }
      if (reports) send(reports);
    };
    document.addEventListener('wheel', ev => {
      if (!ev.isTrusted || !ev.cancelable || ev.defaultPrevented) return;
      if (!host.contains(ev.target)) return;   // the dialog and the page around it scroll natively
      if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;   // modifiers stay wterm's
      const b = wt.bridge;
      // No program mouse: history scrolls natively above. A full-screen program has none, and takes arrows
      // (`less`, `man`), as other terminals send it.
      const arrows = !!b && !b.mouseTracking() && b.usingAltScreen();
      if (!b || !b.mouseTracking() && !arrows) return;
      if (!ev.deltaY || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) return;
      const f = host.scrollHeight - host.clientHeight;
      if (f > 0 && f - host.scrollTop > 3) return;                        // wterm claims these itself
      const m = cell(), rh = (m && m.rowHeight) || 17;
      const unit = ev.deltaMode === WheelEvent.DOM_DELTA_LINE ? rh
        : ev.deltaMode === WheelEvent.DOM_DELTA_PAGE ? host.clientHeight : 1;
      rows += -ev.deltaY * unit * wheelSensitivity() / rh;
      ev.preventDefault();
      ev.stopPropagation();
      if (arrows) {
        const whole = Math.trunc(rows);
        if (whole) { rows -= whole; handlers.data(K.scrollKeys(whole, b.cursorKeysApp())); }
        return;
      }
      flush(ev.clientX, ev.clientY);
    }, {capture: true, passive: false, signal});
  }

  let followed = -1;                      // where `scrollToBottom` last left the view
  const theme = {base: null, cur: null};
  const term = {
    kind: 'wterm', wt,
    element: host,
    get textarea() { return wt.input && wt.input.textarea; },
    get cols() { return wt.cols; }, get rows() { return wt.rows; },
    write(data) { writing++; try { wt.write(data); } finally { writing--; } },
    reset() { writing++; try { wt.write('\x1bc'); } finally { writing--; } },
    resize(c, r) { wt.resize(c, r); },
    // The bottom, or the cursor's row when the screen is taller than its place on the page and mostly empty
    // (a new shell in a tall pane, above the soft keyboard): its last rows alone would show nothing.
    scrollToBottom() {
      const max = host.scrollHeight - host.clientHeight;
      let up = 0;
      try { up = Math.max(0, (wt.rows - wt.bridge.getCursor().row + 1) * cell().rowHeight - host.clientHeight); } catch {}
      up = Math.min(up, max);
      try { wt._pinnedToBottom = up === 0; } catch {}
      host.scrollTop = max - up;
      try { if (!up && wt._scrollToBottom) wt._scrollToBottom(); } catch {}
      host.dispatchEvent(new Event('scroll'));
      followed = host.scrollTop;
    },
    // The same after output or a resize, unless the person has scrolled away since.
    followCursor() {
      if (wt._pinnedToBottom || Math.abs(host.scrollTop - followed) <= 2) term.scrollToBottom();
    },
    dispose() { ac.abort(); try { wt.destroy && wt.destroy(); } catch {} },
    focus() { wt.focus(); },
    blur() { const t = term.textarea; if (t) t.blur(); },
    onData(cb) { handlers.data = cb; },
    onBinary() {},
    hasSelection() { try { return (window.getSelection().toString() || '').length > 0 && host.contains(window.getSelection().anchorNode); } catch { return false; } },
    // xterm.js lets the page see a key first and say "not yours" by returning false. Same here:
    // a capture listener on the terminal element runs before wterm's own handler on its input box.
    attachCustomKeyEventHandler(fn) {
      for (const type of ['keydown', 'keyup']) host.addEventListener(type, e => { if (fn(e) === false) { e.stopImmediatePropagation(); e.stopPropagation(); } }, {capture: true, signal});
    },
    options: {
      set fontSize(px) { setFont(px); },
      get fontSize() { return applied; },
      // Rex sends colours as "RRGGBB" or "#RRGGBB" and a palette as "index=RRGGBB" for the entries it
      // changed. wterm wants 24-bit numbers and all 16 palette entries, so fill in what Rex left out.
      set theme(t) {
        const num = v => { const m = /^#?([0-9a-fA-F]{6})$/.exec(String(v || '')); return m ? parseInt(m[1], 16) : null; };
        if (!theme.base) {
          const css = name => num(getComputedStyle(host).getPropertyValue(name).trim());
          theme.base = {foreground: css('--term-fg') ?? 0xd4d4d4, background: css('--term-bg') ?? 0x1e1e1e, cursor: css('--term-cursor') ?? 0xaeafad,
            palette: Array.from({length: 16}, (_, i) => css('--term-color-' + i) ?? 0)};
          theme.cur = {...theme.base, palette: theme.base.palette.slice()};
        }
        const c = theme.cur;
        if (num(t.foreground) !== null) c.foreground = num(t.foreground);
        if (num(t.background) !== null) c.background = num(t.background);
        if (num(t.cursor) !== null) c.cursor = num(t.cursor);
        for (const entry of Array.isArray(t.palette) ? t.palette : []) {
          const m = /^(\d+)=([0-9a-fA-F]{6})$/.exec(String(entry || ''));
          if (m && Number(m[1]) < 16) c.palette[Number(m[1])] = parseInt(m[2], 16);
        }
        try { wt.setThemeColors({foreground: c.foreground, background: c.background, cursor: c.cursor, palette: c.palette.slice()}); }
        catch (e) { console.warn('theme', e); }
      },
    },
    parser: {registerCsiHandler() {}, registerDcsHandler() {}, registerOscHandler() {}},
    loadAddon() {},
    // The grid that fits `width` x `height` pixels, for "fit terminal to this window".
    proposeDimensions(width, height) {
      const m = cell(); if (!m || !m.charWidth || !m.rowHeight) return null;
      return {cols: Math.max(2, Math.floor(width / m.charWidth)), rows: Math.max(1, Math.floor(height / m.rowHeight))};
    },
    // Draw at `preferred` px, or smaller so that all columns fit in `stageWidth` pixels (never below
    // 5 px). Returns the size used.
    fitFont(preferred, stageWidth, stageHeight) {
      const m = cell();
      const ratio = m && m.charWidth && applied ? m.charWidth / applied : 0.6;   // glyph width per px of font
      let px = Math.min(preferred, stageWidth / (ratio * wt.cols), stageHeight ? Math.floor(stageHeight / wt.rows) / 1.2 : Infinity);   // whole-pixel rows, which setFont rounds up
      px = Math.max(5, Math.floor(px * 10) / 10);
      if (stageHeight) while (px > 5 && Math.round(px * 1.2) * wt.rows > stageHeight) px = Math.round((px - 0.1) * 10) / 10;
      if (Math.abs(px - applied) > 0.05) setFont(px);
      return px;
    },
    // Draw at exactly px (no shrinking); the page then resizes Rex's terminal to fit.
    setFontPx(px) { if (Math.abs(px - applied) > 0.05) setFont(px); return px; },
    // Width in pixels of the whole grid, for shrink-to-fit.
    screenWidth() { const m = cell(); return m && m.charWidth ? Math.ceil(m.charWidth * wt.cols) : host.scrollWidth; },
    // Off-screen scrollback rows need not have DOM nodes. Read the same cells as the renderer.
    findBuffer() {
      const b = wt.bridge, history = b.getScrollbackCount();
      return {
        length: history + b.getRows(),
        width(row) { return row < history ? b.getScrollbackLineLen(history - 1 - row) : b.getCols(); },
        line(row) {
          const back = history - 1 - row, live = row - history;
          const width = back >= 0 ? b.getScrollbackLineLen(back) : b.getCols();
          const meta = back >= 0 ? b.getScrollbackRowMetadata(back) : b.getRowMetadata(live);
          let text = '';
          for (let col = 0; col < width; col++) {
            const c = back >= 0 ? b.getScrollbackCell(back, col) : b.getCell(live, col);
            if (c.width !== 0 && !c.spacerHead) text += c.chars ?? String.fromCodePoint(c.char || 32);
          }
          return {text, wrapped: !!meta?.continuesPrevious};
        },
      };
    },
    // Text of the visible rows, for tests.
    screenRows() { return [...host.querySelectorAll('.term-row:not(.term-scrollback-row)')].map(r => r.textContent.replace(/ /g, ' ').replace(/\s+$/, '')); },
    selectionText() { try { return wt.getSelectionText(); } catch { return ''; } },
  };
  return term;
};
