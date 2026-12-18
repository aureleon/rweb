"""Keyboard and viewport checks against the synthetic workspace in layout_test."""

import json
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
        tools = self.loc('#pop')
        expect(tools).to_have_accessible_name('Tools')
        clipboard = tools.get_by_role('tab', name='Clipboard')
        files = tools.get_by_role('tab', name='Files')
        terminal = tools.get_by_role('tab', name='Terminal')
        expect(clipboard).to_be_focused()
        self.page.keyboard.press('ArrowRight')
        expect(files).to_be_focused()
        expect(files).to_have_attribute('aria-selected', 'true')
        expect(tools.get_by_role('tabpanel', name='Files')).to_contain_text('File transfer is unavailable')
        self.page.keyboard.press('End')
        expect(terminal).to_be_focused()
        expect(terminal).to_have_attribute('aria-selected', 'true')
        self.page.keyboard.press('Home')
        expect(clipboard).to_be_focused()
        self.page.keyboard.press('Tab')
        expect(self.loc('#pop-copy')).to_be_focused()
        self.page.keyboard.press('ArrowDown')
        expect(self.loc('#pop-paste')).to_be_focused()
        self.page.keyboard.press('ArrowUp')
        expect(self.loc('#pop-copy')).to_be_focused()
        self.page.keyboard.press('Escape')
        expect(self.loc('#more')).to_be_focused()
        self.page.keyboard.press('F6')
        expect(field).to_be_focused()
        self.assertEqual(self.input_frames(), [])
        self.loc('#more').click()
        self.page.get_by_role('tab', name='Terminal').click()
        self.page.get_by_role('button', name='Key combinations', exact=True).click()
        row = self.loc('#key-combos')
        expect(row).to_be_visible()
        expect(row.get_by_role('button', name='Control', exact=True)).to_be_focused()
        row.get_by_role('button', name='F6', exact=True).press('Enter')
        self.assertEqual([(m['key']['key'], m['key']['action']) for m in self.input_frames() if m['t'] == 'key'],
                         [('f6', 'press'), ('f6', 'release')])
        row.get_by_role('button', name='Hide key combinations').press('Enter')
        expect(field).to_be_focused()
        expect(row).to_be_hidden()

    def test_wterm_workspace_key(self):
        self.keyboard_path(False)

    def test_xterm_workspace_key(self):
        self.keyboard_path(True)

    def mobile_modifier_path(self, xterm):
        self.start('phone', 393, 852, xterm=xterm, platform='iPhone')
        self.open_build()
        field = self.loc('#term textarea')
        field.focus()
        self.loc('#key-compose').tap()
        ctrl = self.loc('#keys-mods [data-latch=ctrl]')
        alt = self.loc('#keys-mods [data-latch=alt]')

        def latch():
            ctrl.tap()
            alt.tap()
            expect(ctrl).to_have_attribute('aria-pressed', 'true')
            expect(alt).to_have_attribute('aria-pressed', 'true')
            expect(field).to_be_focused()

        def assert_chord(key, mods, text, actions):
            frames = [frame for frame in self.input_frames() if frame.get('key', {}).get('key') not in ('control_left', 'control_right')]
            self.assertEqual([f['t'] for f in frames], ['key'] * len(actions), frames)
            self.assertEqual([(f['key']['key'], f['key']['mods'], f['key']['text'],
                               f['key']['unshifted_codepoint'], f['key']['action']) for f in frames],
                             [('key_' + key, mods, text, ord(key), a) for a in actions])
            self.main_sent.clear()

        self.main_sent.clear()
        latch()
        self.page.keyboard.down('j')
        self.page.keyboard.down('j')
        self.page.keyboard.up('j')
        assert_chord('j', 'ctrl+alt', 'j', ('press', 'repeat', 'release'))
        expect(ctrl).to_have_attribute('aria-pressed', 'false')
        expect(alt).to_have_attribute('aria-pressed', 'false')
        self.page.keyboard.press('j')
        assert_chord('j', '', 'j', ('press', 'release'))
        self.page.keyboard.press('Control+i')
        assert_chord('i', 'ctrl', 'i', ('press', 'release'))

        # This feeds the same committed-text path as a software keyboard and carries no keydown.
        latch()
        self.page.keyboard.insert_text('j')
        assert_chord('j', 'ctrl+alt', 'j', ('press', 'release'))
        self.page.keyboard.insert_text('q')
        self.assertEqual(self.input_frames(), [{'t': 'in', 'd': 'q'}])
        self.main_sent.clear()

        # An Option-produced glyph is still text but it must not replace the base key codepoint.
        for event in ('keydown', 'keyup'):
            field.evaluate('''(target, type) => target.dispatchEvent(new KeyboardEvent(type, {
                key: '∆', code: 'KeyJ', altKey: true, bubbles: true, cancelable: true,
            }))''', event)
        assert_chord('j', 'alt', '∆', ('press', 'release'))
        for event in ('keydown', 'keyup'):
            field.evaluate('''(target, type) => target.dispatchEvent(new KeyboardEvent(type, {
                key: '∆', code: 'KeyJ', altKey: true, ctrlKey: true, bubbles: true, cancelable: true,
            }))''', event)
        assert_chord('j', 'ctrl+alt', 'j', ('press', 'release'))

    def test_phone_wterm_modifiers(self):
        self.mobile_modifier_path(False)

    def test_phone_xterm_modifiers(self):
        self.mobile_modifier_path(True)

    def test_menu_focus(self):
        self.start('desktop', 1360, 900)
        self.open_build()
        for key in ('Tab', 'Shift+Tab'):
            self.loc('#more').click()
            if key == 'Tab':
                self.loc('#pop-settings').focus()
            self.page.keyboard.press(key)
            expect(self.loc('#pop')).to_be_hidden()
        self.loc('#more').focus()
        self.page.keyboard.press('ArrowUp')
        expect(self.loc('#pop-settings')).to_be_focused()
        self.page.get_by_role('tab', name='Terminal').click()
        self.page.get_by_role('button', name=re.compile('Reset terminal')).click()
        expect(self.loc('#dlg-cancel')).to_be_focused()
        self.page.keyboard.press('Escape')
        expect(self.loc('#more')).to_be_focused()
        self.loc('#more').click()
        self.page.set_viewport_size({'width': 900, 'height': 700})
        expect(self.loc('#pop')).to_be_hidden()
        expect(self.loc('#more')).to_be_focused()

    def test_phone_reload_in_sessions_restores_terminal_without_opening_it(self):
        self.start('phone', 390, 844)
        self.page.evaluate("history.pushState({rweb: 'term'}, '')")  # Legacy terminal over an unmarked Sessions entry.
        self.page.reload()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.page.go_back()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.assertEqual(self.page.evaluate('history.state'), {'rweb': 'list'})
        self.open_build()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.loc('#menu').tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.main_sent.clear()

        self.page.reload()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(self.loc('#workspace')).to_have_attribute('inert', '')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.assertEqual(self.page.evaluate('history.state'), {'rweb': 'list'})
        self.assertIn({'t': 'open', 'session': 's1', 'block': 'b2'}, self.main_sent)
        self.page.go_forward()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#ph-tab')).to_have_text('Build')

    def test_phone_reload_in_terminal_preserves_back_to_sessions(self):
        self.start('phone', 390, 844)
        self.open_build()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        history_size = self.page.evaluate('history.length')
        self.page.reload()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.assertEqual(self.page.evaluate('history.length'), history_size)
        self.loc('#menu').tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.assertEqual(self.page.evaluate('history.state'), {'rweb': 'list'})

    def test_phone_reload_with_tabs_open_preserves_overview(self):
        self.start('phone', 390, 844)
        self.open_build()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.loc('#menu').tap()
        self.loc('#list-tabs').tap()
        expect(self.loc('#switcher')).to_be_visible()
        self.page.reload()
        expect(self.loc('#switcher')).to_be_visible()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.loc('#sw-close').tap()
        expect(self.loc('#switcher')).to_be_hidden()
        self.page.wait_for_function('!history.state?.switcher')
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')

    def test_phone_switcher_back(self):
        self.start('phone', 390, 844)
        opener, dialog = self.loc('#list-tabs'), self.loc('#switcher')
        self.open_build()
        self.loc('#menu').tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        opener.focus()
        self.page.keyboard.press('Enter')
        expect(self.loc('#switcher:modal')).to_be_visible()
        expect(opener).to_have_attribute('aria-expanded', 'true')
        expect(dialog.locator('[aria-current="true"]')).to_be_focused()
        self.loc('#sw-close').focus()
        self.main_sent.clear()
        self.page.keyboard.press('Shift+Tab')
        expect(dialog.locator('button').last).to_be_focused()
        self.page.keyboard.press('Tab')
        expect(self.loc('#sw-close')).to_be_focused()
        self.loc('#term textarea').evaluate('e => e.focus()')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.page.keyboard.press('x')
        self.assertEqual(self.input_frames(), [])
        self.page.go_back()
        expect(dialog).to_be_hidden()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(opener).to_have_attribute('aria-expanded', 'false')
        expect(opener).to_be_focused()
        self.page.go_forward()
        expect(self.loc('#switcher:modal')).to_be_visible()
        self.page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        self.page.wait_for_function('!history.state?.switcher')
        expect(opener).to_be_focused()

        self.page.go_forward()
        expect(self.loc('#switcher:modal')).to_be_visible()
        dialog.get_by_role('button', name='Build', exact=True).focus()
        self.page.keyboard.press('Enter')
        expect(dialog).to_be_hidden()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#ph-title')).to_be_focused()
        self.assertEqual(self.page.evaluate('history.state'), {'rweb': 'term'})
        self.page.go_back()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(dialog).to_be_hidden()

    def test_phone_touch_switcher_keeps_the_active_card_unfocused(self):
        self.start('phone', 390, 844)
        self.open_build()
        self.loc('#menu').tap()
        opener, dialog = self.loc('#list-tabs'), self.loc('#switcher')
        opener.tap()
        expect(dialog).to_be_focused()
        expect(dialog.locator('[aria-current="true"]')).not_to_be_focused()
        expect(dialog).to_have_css('outline-style', 'none')
        self.loc('#sw-close').tap()
        expect(dialog).to_be_hidden()
        expect(opener).not_to_be_focused()
        self.page.wait_for_function('!history.state?.switcher')

        opener.tap()
        expect(dialog).to_be_focused()
        self.page.keyboard.press('Tab')
        expect(self.loc('#sw-close')).to_be_focused()
        self.page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        expect(opener).to_be_focused()

    def test_phone_switcher_before_opening_a_terminal(self):
        self.start('phone', 390, 844)
        self.main_sent.clear()
        self.loc('#list-tabs').tap()
        dialog = self.loc('#switcher')
        expect(dialog).to_be_visible()
        expect(dialog.locator('#sw-grid')).to_contain_text('Build')
        expect(dialog.locator('#sw-session').get_by_role('img', name='Local Rex')).to_be_visible()
        self.assertFalse(any(m['t'] == 'open' for m in self.main_sent))
        dialog.get_by_role('button', name='Build', exact=True).tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#term')).to_contain_text('All tests passed')
        expect(self.loc('#ph-title')).not_to_be_focused()
        self.page.go_back()
        expect(dialog).to_be_hidden()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')

    def test_touch_new_session_field_and_focus(self):
        for view, width, height in (('phone', 390, 844), ('tablet', 820, 1180)):
            with self.subTest(view=view):
                self.start(view, width, height, platform='iPhone' if view == 'phone' else 'iPad')
                new_session, dialog = self.loc('#new-session'), self.loc('#dlg')
                name, create, cancel = (self.loc('#' + ident) for ident in ('dlg-input', 'dlg-ok', 'dlg-cancel'))
                expect(self.loc('#list-search')).to_have_css('font-size', '16px')
                self.main_sent.clear()
                new_session.tap()
                expect(dialog).to_have_accessible_name('New session')
                expect(name).to_be_focused()
                expect(name).to_have_css('font-size', '16px')
                name.fill('Ops')
                create.tap()
                expect(dialog).to_be_hidden()
                expect(new_session).not_to_be_focused()
                self.page.evaluate('() => new Promise(requestAnimationFrame)')
                self.assertEqual([message for message in self.main_sent if message['t'] == 'new_session'],
                                 [{'t': 'new_session', 'label': 'Ops'}])
                self.assertAlmostEqual(self.page.evaluate('visualViewport.scale'), 1, delta=.02)
                self.assertNotRegex(self.loc('meta[name=viewport]').get_attribute('content'), r'user-scalable|maximum-scale')

                new_session.tap()
                expect(name).to_be_empty()
                expect(name).to_be_focused()
                name.fill('Unused draft')
                cancel.tap()
                expect(dialog).to_be_hidden()
                expect(new_session).not_to_be_focused()
                self.assertEqual(len([message for message in self.main_sent if message['t'] == 'new_session']), 1)

                new_session.focus()
                self.page.keyboard.press('Enter')
                expect(name).to_be_focused()
                self.page.keyboard.press('Escape')
                expect(dialog).to_be_hidden()
                expect(new_session).to_be_focused()

    def test_phone_host_alias_stays_above_soft_keyboard(self):
        self.start('phone', 390, 844)
        self.loc('#list-settings').tap()
        dialog = self.loc('#settings-dialog')
        alias = dialog.get_by_label('Host alias')
        alias.tap()
        expect(alias).to_be_focused()
        # Simulate Safari shrinking and panning the visual viewport without
        # changing the layout viewport when the keyboard opens.
        self.page.evaluate('''() => {
            const vv = window.visualViewport;
            Object.defineProperties(vv, {height: {get: () => 460}, offsetTop: {get: () => 35}});
            vv.dispatchEvent(new Event('resize'));
        }''')
        viewport = self.page.evaluate('() => ({top: visualViewport.offsetTop, bottom: visualViewport.offsetTop + visualViewport.height})')
        sheet = dialog.bounding_box()
        field = alias.bounding_box()
        self.assertGreaterEqual(sheet['y'], viewport['top'] - 1)
        self.assertLessEqual(sheet['y'] + sheet['height'], viewport['bottom'] + 1)
        self.assertGreaterEqual(field['y'], dialog.locator('header').bounding_box()['height'] + sheet['y'] - 1)
        self.assertLessEqual(field['y'] + field['height'], viewport['bottom'] + 1)
        expect(alias).to_be_focused()
        alias.fill('Build host')
        dialog.get_by_role('button', name='Done').tap()
        expect(dialog).to_be_hidden()
        self.assertEqual(self.page.evaluate("localStorage.getItem('rweb.hostAlias')"), '"Build host"')

    def test_phone_first_session_moves_focus_off_list(self):
        self.start('phone', 390, 844)
        self.sockets[0].send(json.dumps({'t': 'tree', 'sessions': []}))
        expect(self.loc('#tree')).not_to_contain_text('Workbench')
        self.loc('#new-session').tap()
        expect(self.loc('#dlg-input')).to_be_focused()
        self.loc('#dlg-ok').tap()  # The name is optional.
        expect(self.loc('#dlg')).to_be_hidden()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertIn({'t': 'new_session'}, self.main_sent)
        self.sockets[0].send(json.dumps({'t': 'tree', 'sessions': layout_test.SESSIONS}))
        self.sockets[0].send(json.dumps({'t': 'session_created', 'session': 's1', 'block': 'b2'}))
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.assertFalse(self.loc('#list').evaluate('list => list.contains(document.activeElement)'))
        expect(self.loc('#term textarea')).not_to_be_focused()
        expect(self.loc('#ph-title')).not_to_be_focused()

    def test_phone_releases_focus_between_screens(self):
        self.start('phone', 390, 844)
        workspace, search = self.loc('#workspace'), self.loc('#list-search')
        expect(workspace).to_have_attribute('inert', '')
        self.loc('#more').evaluate('control => control.focus()')
        expect(self.loc('#more')).not_to_be_focused()

        search.fill('Build')
        self.loc('#tree').get_by_role('button', name='Build', exact=True).tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        self.assertFalse(workspace.evaluate('node => node.inert'))
        expect(search).not_to_be_focused()
        expect(self.loc('#term textarea')).not_to_be_focused()

        self.loc('#more').tap()
        expect(self.loc('#pop')).to_be_visible()
        self.loc('#pane').tap(position={'x': 8, 'y': 16})
        expect(self.loc('#pop')).to_be_hidden()
        expect(self.loc('#more')).not_to_be_focused()
        expect(self.loc('#more')).to_have_attribute('aria-expanded', 'false')

        menu = self.loc('#menu')
        menu.focus()
        self.page.keyboard.press('Enter')
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(self.loc('#workspace')).to_have_attribute('inert', '')
        expect(self.loc('#rail-heading')).to_be_focused()
        expect(self.loc('#term textarea')).not_to_be_focused()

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
