"""The wheel-speed setting scales wheel scrolling inside the terminal."""

import re
import unittest
from unittest.mock import patch

from playwright.sync_api import expect

import layout_test


class WheelTest(layout_test.WorkspaceFixture):
    def open_settings(self):
        self.loc('#more').click()
        self.loc('#pop-settings').click()
        dialog = self.loc('#settings-dialog')
        expect(dialog).to_be_visible()
        return dialog

    def test_wheel_speed_setting_persists(self):
        self.start('desktop', 1200, 800)
        dialog = self.open_settings()
        combo = dialog.get_by_role('combobox', name=re.compile('wheel speed', re.I))
        expect(combo).to_be_visible()
        expect(combo).to_have_value('slow')          # slower than the raw wheel is the default
        combo.select_option('fast')
        self.assertEqual(self.page.evaluate("localStorage.getItem('rweb.wheelSpeed')"), '"fast"')
        combo.select_option('slow')
        self.assertEqual(self.page.evaluate("localStorage.getItem('rweb.wheelSpeed')"), '"slow"')
        self.loc('#settings-done').click()
        expect(dialog).to_be_hidden()

    def check_history_scrolling(self, xterm):
        history = ''.join(f'line {i:03d}\r\n' for i in range(300)).encode()
        with patch.dict(layout_test.OUTPUT, b2=history):
            self.start('desktop', 1200, 800, xterm=xterm)
            self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
            expect(self.loc('#term')).to_contain_text('line 299')
        position = 'rweb.term.buffer.active.viewportY' if xterm else "document.getElementById('term').scrollTop"
        self.page.wait_for_function(f'{position} > 25')
        target = self.loc('.xterm-screen' if xterm else '#term')

        def movement(delta, count=1):
            target.hover()
            start = self.page.evaluate(position)
            for _ in range(count):
                self.page.mouse.wheel(0, delta)
            self.page.wait_for_function(f'start => {position} < start', arg=start)
            return start - self.page.evaluate(position)

        slow = movement(-300)
        if not xterm:
            self.assertGreaterEqual(movement(-1, 10), 2)
        dialog = self.open_settings()
        dialog.get_by_role('combobox', name=re.compile('wheel speed', re.I)).select_option('fast')
        self.loc('#settings-done').click()
        self.assertGreater(movement(-300), slow)

    def test_wterm_wheel_moves_history(self):
        self.check_history_scrolling(xterm=False)

    def test_xterm_wheel_moves_history(self):
        self.check_history_scrolling(xterm=True)

    def test_wheel_stream_to_a_tracking_program_accumulates(self):
        # A trackpad sends wheel as many tiny deltas; a program with the mouse asked for used to get
        # one report per event and fly. The stream accumulates into whole rows at the wheel setting.
        with patch.dict(layout_test.OUTPUT, b2=b'\x1b[?1049h\x1b[?1000h\x1b[?1006hMouse tracking'):
            self.start('desktop', 1200, 800)
            self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
            expect(self.loc('#term')).to_contain_text('Mouse tracking')
            self.loc('#term').hover(position={'x': 60, 'y': 60})
            ups = lambda: len(re.findall(r'\x1b\[<64;', ''.join(m['d'] for m in self.main_sent if m['t'] == 'in')))
            for _ in range(30):
                self.page.mouse.wheel(0, -12)
            self.page.evaluate('() => new Promise(requestAnimationFrame)')
            streamed = ups()
            self.assertGreater(streamed, 0)
            # 30 events totalling ~360 px: whole rows at slow sensitivity, not 30 reports.
            self.assertLessEqual(streamed, 12)
            self.page.mouse.wheel(0, -300)
            self.page.evaluate('() => new Promise(requestAnimationFrame)')
            self.assertGreaterEqual(ups() - streamed, 1)
            self.assertLessEqual(ups() - streamed, 12)

    def test_wheel_over_the_copy_dialog_stays_native(self):
        # The dialog sits outside the terminal: with a program's mouse asked for, a wheel there must
        # still scroll the dialog and never become a report (a trackpad flick used to be swallowed).
        with patch.dict(layout_test.OUTPUT, b2=b'\x1b[?1049h\x1b[?1000h\x1b[?1006hMouse tracking'):
            self.start('desktop', 1200, 800)
            self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
            expect(self.loc('#term')).to_contain_text('Mouse tracking')
            self.loc('#term').hover(position={'x': 60, 'y': 60})
            self.page.evaluate('''() => {
                const box = document.getElementById('copytext');
                box.replaceChildren();
                for (let i = 0; i < 400; i++) {
                    const d = document.createElement('div');
                    d.className = 'ln'; d.textContent = 'line ' + i;
                    box.append(d);
                }
                document.getElementById('copydlg').showModal();
                box.scrollTop = 2000;
            }''')
            bb = self.loc('#copytext').bounding_box()
            self.page.mouse.move(bb['x'] + bb['width'] / 2, bb['y'] + bb['height'] / 2)
            before = self.page.evaluate("() => document.getElementById('copytext').scrollTop")
            self.page.mouse.wheel(0, -240)
            self.page.evaluate('() => new Promise(requestAnimationFrame)')
            after = self.page.evaluate("() => document.getElementById('copytext').scrollTop")
            self.assertLess(after, before)
            reports = ''.join(m['d'] for m in self.main_sent if m['t'] == 'in')
            self.assertNotIn('\x1b[<64;', reports)

    def test_wheel_preserves_mouse_reporting(self):
        for xterm in (False, True):
            with self.subTest(xterm=xterm), patch.dict(layout_test.OUTPUT, b2=b'\x1b[?1049h\x1b[?1000h\x1b[?1006hMouse tracking'):
                self.start('desktop', 1200, 800, xterm=xterm)
                self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
                expect(self.loc('#term')).to_contain_text('Mouse tracking')
                self.loc('.xterm-screen' if xterm else '#term').hover(position={'x': 60, 'y': 60})
                self.page.keyboard.down('Alt')
                try:
                    self.page.mouse.wheel(0, -300)
                    self.page.evaluate('() => new Promise(requestAnimationFrame)')
                finally:
                    self.page.keyboard.up('Alt')
                reports = ''.join(m['d'] for m in self.main_sent if m['t'] == 'in')
                self.assertRegex(reports, r'\x1b\[<72;\d+;\d+M')  # Wheel up (64) with Alt (8).

if __name__ == "__main__":
    unittest.main()
