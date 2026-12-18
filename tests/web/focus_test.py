"""Keyboard and viewport checks against the synthetic workspace in layout_test."""

import os
import re
import unittest

from playwright.sync_api import expect

import layout_test


class FocusTest(unittest.TestCase):
    setUpClass = classmethod(layout_test.LayoutTest.setUpClass.__func__)
    start = layout_test.LayoutTest.start
    tearDown = layout_test.LayoutTest.tearDown
    input_frames = layout_test.LayoutTest.input_frames

    def open_build(self):
        self.loc('#tree').get_by_role('button', name=re.compile('^Build')).first.click()
        expect(self.loc('#term textarea')).to_be_attached()

    def keyboard_path(self, xterm):
        self.start('desktop', 1360, 900, xterm=xterm)
        self.open_build()
        field = self.loc('#term textarea')
        field.focus()
        expect(field).to_have_accessible_description(re.compile('F6'))
        for key, code in [('a', 'key_a'), ('Escape', 'escape'), ('Tab', 'tab'), ('Shift+Tab', 'tab')]:
            self.main_sent.clear()
            self.page.keyboard.press(key)
            expect(field).to_be_focused()
            actions = [m['key']['action'] for m in self.input_frames() if m['t'] == 'key' and m['key']['key'] == code]
            self.assertEqual(actions, ['press', 'release'], key)
        self.main_sent.clear()
        self.page.keyboard.press('F6')
        expect(self.loc('#more')).to_be_focused()
        self.page.keyboard.press('Enter')
        items = self.loc('#pop button:enabled')
        expect(items.first).to_be_focused()
        self.page.keyboard.press('ArrowDown')
        expect(items.nth(1)).to_be_focused()
        self.page.keyboard.press('ArrowUp')
        expect(items.first).to_be_focused()
        self.page.keyboard.press('Escape')
        expect(self.loc('#more')).to_be_focused()
        self.page.keyboard.press('F6')
        expect(field).to_be_focused()
        self.assertEqual(self.input_frames(), [])
        self.loc('#more').click()
        self.page.get_by_role('menuitem', name='Send F6', exact=True).click()
        self.assertEqual([(m['key']['key'], m['key']['action']) for m in self.input_frames() if m['t'] == 'key'],
                         [('f6', 'press'), ('f6', 'release')])

    def test_wterm_workspace_key(self):
        self.keyboard_path(False)

    def test_xterm_workspace_key(self):
        self.keyboard_path(True)

    def test_menu_focus(self):
        self.start('desktop', 1360, 900)
        self.open_build()
        for key in ('Tab', 'Shift+Tab'):
            self.loc('#more').click()
            self.page.keyboard.press(key)
            expect(self.loc('#pop')).to_be_hidden()
        self.loc('#more').focus()
        self.page.keyboard.press('ArrowUp')
        expect(self.loc('#pop button:enabled').last).to_be_focused()
        self.page.get_by_role('menuitem', name=re.compile('Reset terminal')).click()
        expect(self.loc('#dlg-cancel')).to_be_focused()
        self.page.keyboard.press('Escape')
        expect(self.loc('#more')).to_be_focused()
        self.loc('#more').click()
        self.page.set_viewport_size({'width': 900, 'height': 700})
        expect(self.loc('#pop')).to_be_hidden()
        expect(self.loc('#more')).to_be_focused()

    def test_phone_switcher_back(self):
        self.start('phone', 390, 844)
        self.open_build()
        self.loc('#ph-title').click()
        expect(self.loc('#switcher:modal')).to_be_visible()
        self.loc('#sw-close').focus()
        self.main_sent.clear()
        self.page.keyboard.press('Shift+Tab')
        expect(self.loc('#switcher button').last).to_be_focused()
        self.page.keyboard.press('Tab')
        expect(self.loc('#sw-close')).to_be_focused()
        self.loc('#term textarea').evaluate('e => e.focus()')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.page.keyboard.press('x')
        self.assertEqual(self.input_frames(), [])
        self.page.go_back()
        expect(self.loc('#switcher')).to_be_hidden()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#ph-title')).to_be_focused()
        self.page.go_forward()
        expect(self.loc('#switcher:modal')).to_be_visible()
        self.page.keyboard.press('Escape')
        expect(self.loc('#switcher')).to_be_hidden()
        self.page.wait_for_function('!history.state?.switcher')
        expect(self.loc('#ph-title')).to_be_focused()
        self.page.go_back()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')

    @unittest.skipUnless(os.getenv('RWEB_BROWSER', 'chromium') == 'chromium', 'Chromium page scale emulation')
    def test_zoom_does_not_fit_rex(self):
        self.start('phone', 390, 844)
        self.open_build()
        self.page.wait_for_timeout(550)  # fit is debounced by 350ms
        self.assertTrue(any(m['t'] == 'fit' for m in self.main_sent))
        self.main_sent.clear()
        cdp = self.page.context.new_cdp_session(self.page)
        cdp.send('Emulation.setPageScaleFactor', {'pageScaleFactor': 2})
        self.page.wait_for_function('visualViewport.scale > 1.9')
        self.page.wait_for_timeout(550)
        self.assertFalse(any(m['t'] == 'fit' for m in self.main_sent))


if __name__ == '__main__':
    unittest.main()
