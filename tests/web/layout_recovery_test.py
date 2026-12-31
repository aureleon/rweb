"""Layout and scrolling recover by themselves. Run with python3 -B tests/web/layout_recovery_test.py."""
import copy
import json
import os
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class LayoutRecoveryTest(fixture.WorkspaceFixture):
    def feed(self, **message):
        self.sockets[0].send(json.dumps(message))

    @property
    def cdp(self):
        """Real touches and composition. Chromium only."""
        if os.getenv('RWEB_BROWSER', 'chromium') != 'chromium':
            self.skipTest('needs CDP')
        if getattr(self, 'session', (None,))[0] is not self.page:
            self.session = (self.page, self.page.context.new_cdp_session(self.page))
        return self.session[1]

    def go(self, view='desktop', width=1360, height=900, block='Editor'):
        self.start(view, width, height)
        self.loc('#tree').get_by_role('button', name=block, exact=True).click()
        self.page.wait_for_function('rweb.state.opened')
        self.page.wait_for_timeout(600)

    def sent_of(self, kind, wait=150):
        self.page.wait_for_timeout(wait)
        return [m for m in self.main_sent if m['t'] == kind]

    def opened(self, cols, rows, block='b1'):
        self.feed(t='opened', session='s1', block=block, cols=cols, rows=rows, history_rows=0)
        self.sockets[0].send(fixture.OUTPUT[block])
        self.page.wait_for_timeout(500)

    def resize(self, width, height):
        """Turn the screen, or open or close the keyboard, answering a fit as the bridge does."""
        before = len(self.sent_of('fit'))
        self.page.set_viewport_size({'width': width, 'height': height})
        fits = self.sent_of('fit', 800)
        if len(fits) > before:
            self.opened(fits[-1]['cols'], fits[-1]['rows'])

    def touch(self, kind, *points):
        self.cdp.send('Input.dispatchTouchEvent', {'type': 'touch' + kind, 'touchPoints': [
            {'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)]})

    def test_tablet_split_returns(self):
        for name, away in {'keyboard': (1180, 420), 'turned': (820, 1180)}.items():
            with self.subTest(name):
                self.go('tablet', 1180, 820)
                expect(self.loc('.phdr')).to_have_count(2)
                if name == 'keyboard':      # a keyboard shortens the window, not the screen; the emulation shortens both
                    self.page.evaluate("() => Object.defineProperty(screen, 'height', {value: 820, configurable: true})")
                fits = len(self.sent_of('fit'))
                self.resize(*away)
                expect(self.loc('html')).to_have_attribute('data-view', 'tablet')
                if name == 'keyboard':
                    stage = self.loc('#stage').bounding_box()
                    for text in ('2 files changed', 'typed here'):       # before any output, and after
                        if text == 'typed here':
                            self.sockets[0].send(text.encode())
                            self.page.wait_for_timeout(200)
                        line = self.loc('#term').get_by_text(text).bounding_box()
                        self.assertGreaterEqual(line['y'], stage['y'], 'the prompt is above the keyboard')
                        self.assertLessEqual(line['y'] + line['height'], stage['y'] + stage['height'])
                self.resize(1180, 820)
                expect(self.loc('.phdr')).to_have_count(2)
                self.assertEqual(len(self.sent_of('fit')), fits, "the split's panes keep their size in Rex")
        with self.subTest('enlarged'):
            self.loc('.phdr.focused .pbig').click()
            expect(self.loc('.phdr')).to_have_count(0)
            self.page.wait_for_timeout(600)
            self.loc('#tab-split').click()
            self.page.get_by_role('menuitem', name='Show the split').click()
            expect(self.loc('.phdr')).to_have_count(2)

    def test_phone_fits_again_after_the_desktop_used_the_pane(self):
        self.go('phone', 390, 844)
        first = self.sent_of('fit')[-1]
        self.opened(first['cols'], first['rows'])
        count = len(self.sent_of('fit'))
        self.opened(200, 50)
        self.assertEqual(len(self.sent_of('fit', 600)), count, 'not while the desktop may be in use')
        self.loc('#stage').tap()
        self.assertEqual(self.sent_of('fit', 600)[count:], [first])
        self.opened(first['cols'], first['rows'])
        self.loc('#stage').tap()
        self.assertEqual(len(self.sent_of('fit', 600)), count + 1)

    def test_quick_pane_switching_recovers(self):
        self.go('phone', 390, 844)
        self.page.evaluate("""() => { const s = rweb.state.ws, send = s.send.bind(s); window.refuse = true;
            s.send = d => { const m = JSON.parse(d);
                if (m.t === 'open' && window.refuse) { window.refuse = false;
                    s.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({t: 'error', for: 'open',
                        session: m.session, block: m.block, rate: true, msg: 'too many requests'})}));
                } else send(d); }; }""")
        self.loc('#pane-picker').tap()
        self.loc('#pop').get_by_text('Watcher').tap()
        self.page.wait_for_timeout(200)
        expect(self.loc('#pane')).to_be_visible()
        expect(self.loc('#term')).to_contain_text('make watch', timeout=3000)
        self.assertEqual(self.page.evaluate("JSON.parse(sessionStorage['rweb.last']).block"), 'b3')

    def without_editor(self):
        tree = copy.deepcopy(fixture.SESSIONS)
        tree[0]['blocks'].pop(0)
        tree[0]['windows'][0].update(focused='b3', panes=[{'b': 'b3', 'r': [0, 0, 1, 1]}])
        return dict(t='tree', sessions=tree)

    def test_phone_pane_closes_under_the_list(self):
        self.go('phone', 390, 844)
        self.loc('#menu').tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.feed(t='closed', session='s1', block='b1')
        self.feed(**self.without_editor())
        self.page.wait_for_timeout(300)
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')

    def test_phone_pane_closes_on_screen(self):
        for order in ((0, 1), (1, 0)):
            with self.subTest(order=order):
                self.go('phone', 390, 844)
                frames = [dict(t='closed', session='s1', block='b1'), self.without_editor()]
                for i in order:
                    self.feed(**frames[i])
                expect(self.loc('#ph-tab')).to_have_text('Watcher')
                expect(self.loc('#term')).to_contain_text('make watch')
        with self.subTest('nothing left beside it'):
            self.feed(t='closed', session='s1', block='b3')
            expect(self.loc('html')).to_have_attribute('data-screen', 'list')
            expect(self.loc('#notice')).to_have_text('That terminal was closed.')

    def test_menus_stay_when_the_keyboard_closes(self):
        self.go('phone', 390, 844)
        self.page.set_viewport_size({'width': 390, 'height': 500})
        self.loc('#more').tap()
        expect(self.loc('#pop')).to_be_visible()
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.wait_for_timeout(200)
        expect(self.loc('#pop')).to_be_visible()
        self.page.set_viewport_size({'width': 844, 'height': 390})
        expect(self.loc('#pop')).to_be_hidden()

    def test_tools_fit_above_the_keyboard(self):
        self.go('phone', 390, 844)
        self.page.set_viewport_size({'width': 390, 'height': 440})
        self.loc('#more').tap()
        self.page.get_by_role('tab', name='Terminal').tap()
        panel = self.loc('.tool-panel:not([hidden])')
        self.assertLessEqual(panel.evaluate('e => e.scrollHeight - e.clientHeight'), 1)

    def drag_rows(self, dx, redraw):
        """Drag down one row at a time from a line of text; returns what each step has sent so far."""
        spot = self.page.evaluate("""() => { const r = [...document.querySelectorAll('#term .term-row')]
            .find(n => /row 3/.test(n.textContent)).getBoundingClientRect(); return [r.x + 60, r.y + 5]; }""")
        self.touch('Start', spot)
        counts = []
        for i in range(1, 7):
            if redraw:
                self.sockets[0].send(b'\x1b[2J\x1b[H' + b''.join(
                    b'\x1b[3%dmnew %d %d\x1b[0m\r\n' % (i, i, j) for j in range(20)))
                self.page.wait_for_timeout(60)
            self.touch('Move', (spot[0] + dx * i, spot[1] + 20 * i))
            counts.append(len(self.sent_of('in', 40)))
        self.touch('End')
        return counts

    def test_touch_scroll_survives_a_redraw(self):
        for redraw in (False, True):
            with self.subTest(redraw=redraw):
                self.go('phone', 390, 844)
                self.sockets[0].send(b'\x1b[?1049h\x1b[?1000h\x1b[?1006h' + b''.join(b'row %d\r\n' % i for i in range(20)))
                self.page.wait_for_timeout(300)
                counts = self.drag_rows(0, redraw)
                self.assertGreaterEqual(counts[-1], 5, counts)
                self.assertEqual(counts, sorted(counts))

    def test_a_sideways_drag_types_nothing(self):
        self.go('phone', 390, 844)
        self.sockets[0].send(b'\x1b[?1049h' + b''.join(b'row %d\r\n' % i for i in range(20)))
        self.page.wait_for_timeout(300)
        self.assertEqual(self.drag_rows(30, False)[-1], 0)

    def test_wheel_scrolls_a_full_screen_program_without_a_mouse(self):
        self.go(block='Build')
        self.sockets[0].send(b'\x1b[?1049h' + b''.join(b'row %d\r\n' % i for i in range(20)))
        self.page.wait_for_timeout(300)
        box = self.loc('#term').bounding_box()
        self.page.mouse.move(box['x'] + 80, box['y'] + 80)
        self.page.mouse.wheel(0, -400)
        up = ''.join(m['d'] for m in self.sent_of('in'))
        self.assertIn('\x1b[A', up)
        self.assertNotIn('\x1b[B', up)

    def test_typing_returns_to_the_bottom(self):
        gap = "() => { const t = document.getElementById('term'); return t.scrollHeight - t.scrollTop - t.clientHeight; }"
        for view, width, type_key in (('desktop', 1360, lambda: self.page.keyboard.type('x')),
                                      ('phone', 390, lambda: self.loc('#keys [data-enter]').tap())):
            with self.subTest(view):
                self.go(view, width, 844, block='Build')
                self.sockets[0].send(b''.join(b'line %d\r\n' % i for i in range(300)))
                self.page.wait_for_timeout(300)
                self.loc('#term').click()
                self.page.evaluate("() => { document.getElementById('term').scrollTop = 200; }")
                self.page.wait_for_timeout(200)
                self.assertGreater(self.page.evaluate(gap), 500)
                type_key()
                self.page.wait_for_timeout(200)
                self.assertLessEqual(self.page.evaluate(gap), 2)

    def on_top(self, selector):
        return self.page.evaluate("""s => { const n = document.querySelector(s), r = n.getBoundingClientRect();
            n.style.pointerEvents = 'auto';
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            n.style.pointerEvents = ''; return n.contains(hit); }""", selector)

    def test_copy_says_it_copied(self):
        self.go('phone', 390, 844)
        self.loc('#more').tap()
        self.loc('#pop-copy').tap()
        self.feed(t='text', text='one\ntwo', truncated=False)
        self.loc('#copy-all').tap()
        expect(self.loc('#notice')).to_have_text('Copied everything')
        self.assertTrue(self.on_top('#notice'))
        self.loc('#copy-close').tap()
        expect(self.loc('body > #notice')).to_be_visible()

    def test_phone_toast_leaves_the_banner_readable(self):
        self.go('phone', 390, 844)
        self.feed(t='alert', session='s2', block='b4', kind='notify')
        self.feed(t='rex', up=False)
        self.page.wait_for_timeout(200)
        banner, toast = self.loc('#banner').bounding_box(), self.loc('#notice').bounding_box()
        self.assertGreaterEqual(toast['y'], banner['y'] + banner['height'])

    def test_settings_sheet_sits_at_the_bottom(self):
        for width, height in ((320, 568), (375, 667)):
            with self.subTest(width=width):
                self.start('phone', width, height)
                self.loc('#list-settings').tap()
                box = self.loc('#settings-dialog').bounding_box()
                self.assertGreaterEqual(box['y'], 0)
                self.assertAlmostEqual(box['y'] + box['height'], height, delta=1)

    def test_tablet_header_drag(self):
        self.go('tablet', 1180, 820)
        header, stage = self.loc('.phdr').nth(1).bounding_box(), self.loc('#stage').bounding_box()
        x, y = header['x'] + 40, header['y'] + header['height'] / 2
        to = stage['x'] + stage['width'] / 4, stage['y'] + stage['height'] / 2
        self.touch('Start', (x, y))
        for i in range(1, 11):
            self.touch('Move', (x + (to[0] - x) * i / 10, y + (to[1] - y) * i / 10))
            self.page.wait_for_timeout(16)
        expect(self.loc('.dropzone')).to_be_visible()
        self.touch('End')
        self.assertEqual(len(self.sent_of('swap_panes')), 1)
        # A release that never comes: the next touch ends the drag.
        self.page.evaluate("""() => { const h = document.querySelectorAll('.phdr')[1], r = h.getBoundingClientRect(),
            o = {pointerId: 77, pointerType: 'touch', bubbles: true, isPrimary: true};
            h.dispatchEvent(new PointerEvent('pointerdown', {...o, clientX: r.x + 20, clientY: r.y + 8}));
            window.dispatchEvent(new PointerEvent('pointermove', {...o, clientX: r.x + 80, clientY: r.y + 200})); }""")
        expect(self.loc('.phdr.dragging')).to_have_count(1)
        self.loc('#ph-title, #crumb').last.tap()
        expect(self.loc('.phdr.dragging')).to_have_count(0)

    def test_tab_strip_keeps_its_place(self):
        self.go('tablet', 820, 1180)
        tree = copy.deepcopy(fixture.SESSIONS)
        for i in range(12):
            tree[0]['blocks'].append({'id': f'x{i}', 'label': f'Tab number {i}', 'window': f'wx{i}'})
            tree[0]['windows'].append({'id': f'wx{i}', 'label': f'Tab number {i}', 'focused': f'x{i}',
                                       'panes': [{'b': f'x{i}', 'r': [0, 0, 1, 1]}]})
        self.feed(t='tree', sessions=tree)
        self.page.wait_for_timeout(200)
        self.loc('#tabs').evaluate('e => { e.scrollLeft = 400; }')
        self.feed(t='tree', sessions=tree)
        self.page.wait_for_timeout(200)
        self.assertEqual(self.loc('#tabs').evaluate('e => e.scrollLeft'), 400)

    def test_equal_panes_stay_split_after_a_swap(self):
        self.go('desktop', 1360, 900)
        expect(self.loc('.phdr')).to_have_count(2)
        self.page.keyboard.press('Control+Alt+Shift+ArrowRight')
        self.assertEqual(len(self.sent_of('swap_panes')), 1)
        tree = copy.deepcopy(fixture.SESSIONS)
        left, right = tree[0]['windows'][0]['panes']
        left['r'], right['r'] = right['r'], left['r']
        for _ in range(2):                  # Rex reports no new size: both panes already had it
            self.feed(t='tree', sessions=tree)
            self.page.wait_for_timeout(300)
        expect(self.loc('.phdr')).to_have_count(2)


if __name__ == '__main__':
    unittest.main()
