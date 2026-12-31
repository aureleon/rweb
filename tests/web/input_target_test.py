"""Input reaches the terminal it is meant for, or says why not. Run with python3 -B tests/web/input_target_test.py."""
import copy
import json
import os
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class InputTargetTest(fixture.WorkspaceFixture):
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

    def go(self, view='desktop', width=1360, height=900):
        self.start(view, width, height)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#term')).to_contain_text('git status')
        self.page.wait_for_timeout(300)

    def settle(self, ms=150):
        self.page.wait_for_timeout(ms)
        self.page.evaluate('() => new Promise(requestAnimationFrame)')

    def presses(self):
        return [m['key'].get('text') or m['key']['key'] for m in self.main_sent
                if m['t'] == 'key' and m['key'].get('action', 'press') == 'press']

    def opens(self):
        return [m['block'] for m in self.main_sent if m['t'] == 'open']

    def touch(self, kind, *points):
        self.cdp.send('Input.dispatchTouchEvent', {'type': 'touch' + kind, 'touchPoints': [
            {'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)]})

    def test_view_only_survives_a_reconnect(self):
        self.go()
        self.loc('#list-eye').click()
        self.settle()
        self.assertIn({'t': 'observe', 'on': True}, self.main_sent)
        self.feed(t='mode', rex_up=True, observe=True, locked=False)
        expect(self.loc('#list-eye')).to_have_attribute('aria-pressed', 'true')
        before = len(self.main_sent)
        self.sockets[0].close()
        self.page.wait_for_timeout(2000)
        again = [m for m in self.main_sent[before:] if m['t'] in ('observe', 'open')]
        self.assertEqual([m['t'] for m in again[:2]], ['observe', 'open'], 'asked for before the terminal opens')
        # The fake bridge always says `observe: false` first, as the real one does.
        expect(self.loc('#list-eye')).to_have_attribute('aria-pressed', 'true')
        self.loc('#term').click()
        self.page.keyboard.type('x')
        self.settle()
        self.assertEqual(self.presses(), [])
        expect(self.loc('#notice')).to_contain_text('View only')

    def test_attention_bar_does_not_move_the_list(self):
        for view, width in (('phone', 390), ('tablet', 900), ('desktop', 1360)):
            with self.subTest(view=view):
                self.start(view, width, 844)
                row = self.loc('#tree').get_by_role('button', name='Editor', exact=True)
                expect(self.loc('#attention-toggle')).to_be_visible()
                before = row.bounding_box()['y']
                self.feed(t='attention', items=[], statuses=[])
                expect(self.loc('#attention-toggle')).to_be_hidden()
                self.assertEqual(row.bounding_box()['y'], before)

    def test_tablet_toast_clears_the_key_bar(self):
        for width, height in ((820, 1180), (1180, 820)):
            for tray in (False, True):
                with self.subTest(width=width, tray=tray):
                    self.go('tablet', width, height)
                    if tray:
                        self.loc('#key-compose').tap()
                    self.feed(t='alert', session='s2', block='b4', kind='notify')
                    expect(self.loc('#notice')).to_be_visible()
                    self.settle()
                    toast, keys = self.loc('#notice').bounding_box(), self.loc('#keys').bounding_box()
                    self.assertLessEqual(toast['y'] + toast['height'], keys['y'])

    def test_search_keeps_the_keys_when_the_pane_closes(self):
        self.go()
        self.loc('#list-search').click()
        self.page.keyboard.type('un')
        self.feed(t='closed', session='s1', block='b1')
        self.settle(300)
        self.page.keyboard.type('it')
        self.settle()
        self.assertEqual(self.opens(), ['b1', 'b3'])
        expect(self.loc('#list-search')).to_have_value('unit')
        self.assertEqual(self.presses(), [])

    def test_redraw_leaves_an_open_menu_alone(self):
        self.go()
        self.loc('#more').click()
        self.feed(t='opened', session='s1', block='b1', cols=60, rows=24, history_rows=0)
        self.settle()
        expect(self.loc('#pop')).to_be_visible()

    def test_typing_after_a_selection_or_a_header_click(self):
        self.go()
        box = self.page.get_by_text('git status --short').first.bounding_box()
        x, y = box['x'] + 40, box['y'] + 6
        stage = self.loc('#stage').bounding_box()
        for name, act in {
            'word': lambda: self.page.mouse.dblclick(x, y),
            'header': lambda: self.loc('.phdr.focused .plabel').click(),
            'below': lambda: self.page.mouse.click(x, stage['y'] + stage['height'] - 20),
        }.items():
            with self.subTest(name):
                self.page.mouse.click(x, y)
                self.settle()
                act()
                self.settle()
                before = len(self.presses())
                self.page.keyboard.type('ab')
                self.settle()
                self.assertEqual(self.presses()[before:], ['a', 'b'])

    def test_a_minimized_pane_is_never_typed_into_unseen(self):
        def layout(minimized):
            tree = copy.deepcopy(fixture.SESSIONS)
            tree[0]['windows'] = [{'id': 'w1', 'label': 'Editor', 'focused': 'b1', 'active': True, 'panes': [
                {'b': 'b3', 'r': [0, 0, 0.5, 1]}, {'b': 'b2', 'r': [0.5, 0, 0.5, 1]},
                {'b': 'b1', 'r': [0.2, 0.2, 0.5, 0.5], 'f': 1, 'm': minimized}]}]
            tree[0]['blocks'][2]['window'] = 'w1'
            self.feed(t='tree', sessions=tree)
            self.settle(400)

        self.go('tablet', 1180, 820)
        layout(False)
        layout(True)
        self.assertEqual(self.opens()[-1], 'b3', 'minimizing the open pane moves to a visible one')
        expect(self.loc('.phdr.focused')).to_contain_text('Watcher')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        self.settle(400)
        expect(self.loc('#term')).to_be_visible()
        expect(self.loc('#term')).to_contain_text('git status')
        layout(False)
        expect(self.loc('.phdr.focused')).to_contain_text('Editor')

    def compose(self, text):
        self.loc('#term').tap()
        self.settle()
        self.cdp.send('Input.imeSetComposition', {'text': text, 'selectionStart': len(text), 'selectionEnd': len(text)})
        self.settle()

    def stream(self):
        """What reaches the terminals, in order."""
        self.settle()
        out = []
        for m in self.main_sent:
            if m['t'] == 'open':
                out.append('open ' + m['block'])
            elif m['t'] == 'in':
                out.append(m['d'])
            elif m['t'] == 'key' and m['key'].get('action', 'press') == 'press':
                out.append(m['key'].get('text') or m['key']['key'])
        return out

    def test_a_key_does_not_overtake_the_word_being_composed(self):
        for key in ('tab', 'enter'):
            with self.subTest(key):
                self.go('phone', 390, 844)
                self.compose('ls')
                self.loc(f'#keys [data-{key}]').tap()
                self.assertEqual(self.stream()[-2:], ['ls', key])
                expect(self.loc('#term textarea')).to_be_focused()

    def test_switching_panes_mid_word_keeps_the_keyboard_working(self):
        self.go('phone', 390, 844)
        self.compose('rm')
        self.loc('#pane-picker').tap()
        self.loc('#pop').get_by_text('Watcher').tap()
        self.settle(400)
        self.assertEqual(self.stream()[-2:], ['rm', 'open b3'], 'the word goes to the pane it was typed in')
        self.loc('#term').tap()
        self.cdp.send('Input.insertText', {'text': 'x'})
        self.assertEqual(self.stream()[-1], 'x')

    def hold_up(self):
        box = self.loc('#joy').bounding_box()
        x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
        self.touch('Start', (x, y))
        self.touch('Move', (x, y - 20))
        self.page.wait_for_timeout(600)

    def test_a_held_arrow_stops_with_its_pane(self):
        def switch():
            self.page.evaluate("""() => [...document.querySelectorAll('#tree button')]
                .find(b => b.textContent.includes('Build')).click()""")

        def drop():
            self.feed(t='rex', up=False)
            self.settle()
            self.feed(t='rex', up=True)

        def hide():
            self.page.evaluate("""() => {
                Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true});
                document.dispatchEvent(new Event('visibilitychange'));
            }""")

        for act in (switch, drop, hide):
            with self.subTest(act.__name__):
                self.go('phone', 390, 844)
                self.hold_up()
                act()
                self.settle(500)
                last = [m for m in self.main_sent if m['t'] in ('key', 'open')]
                repeats = [i for i, m in enumerate(last) if m.get('key', {}).get('action') == 'repeat']
                self.assertTrue(repeats)
                if act is switch:
                    self.assertEqual([last[-2]['key']['action'], last[-1]['block']], ['release', 'b2'])
                count = len(last)
                self.settle(500)
                self.assertEqual(len([m for m in self.main_sent if m['t'] in ('key', 'open')]), count)
                self.touch('End')

    def test_a_click_survives_an_update_mid_press(self):
        self.go()
        for name, button in {
            'row': self.loc('#tree').get_by_role('button', name='Build', exact=True),
            'tab': self.loc('#tabs').get_by_role('button', name='Editor'),
        }.items():
            with self.subTest(name):
                before = len(self.opens())
                button.hover()
                self.page.mouse.down()
                self.feed(t='tree', sessions=fixture.SESSIONS)
                self.settle()
                self.page.mouse.up()
                self.settle()
                self.assertEqual(len(self.opens()), before + 1)


if __name__ == '__main__':
    unittest.main()
