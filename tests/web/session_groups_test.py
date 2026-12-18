"""Session navigation with synthetic Rex windows. Run like layout_test.py."""

from copy import deepcopy
import unittest
from unittest.mock import patch

from playwright.sync_api import expect
import layout_test as fixture


class SessionGroupsTest(unittest.TestCase):
    setUpClass = classmethod(fixture.LayoutTest.setUpClass.__func__)
    start = fixture.LayoutTest.start
    tearDown = fixture.LayoutTest.tearDown
    drag_build = fixture.LayoutTest.drag_build
    shot = fixture.LayoutTest.shot

    def named_windows(self, extra=0):
        sessions = deepcopy(fixture.SESSIONS)
        s = sessions[0]
        s['windows'][0]['label'] = 'Development'
        s['windows'][1]['label'] = 'Background'
        for bid, label, floating in [('logs', 'Logs', False), ('notes', 'Notes', True)]:
            s['blocks'].append({'id': bid, 'label': label, 'window': 'w2'})
            s['windows'][1]['panes'].append({'b': bid, 'r': [0.5, 0, 0.5, 1], 'f': floating})
        for i in range(extra):
            bid = 'extra' + str(i)
            s['blocks'].append({'id': bid, 'label': 'Long terminal name ' + str(i)})
        self.enterContext(patch.object(fixture, 'SESSIONS', sessions))
        self.enterContext(patch.dict(fixture.OUTPUT, {b['id']: b'$ ' for b in s['blocks'] if b['id'] not in fixture.OUTPUT}))

    def test_desktop_groups(self):
        self.named_windows()
        self.start('desktop', 1360, 900)
        groups = self.loc('.session[data-session="s1"] .pane-group')
        expect(groups).to_have_count(2)
        expect(groups.nth(0)).to_contain_text('Watcher')
        expect(groups.nth(1)).to_contain_text('Logs')
        expect(groups.nth(1)).not_to_contain_text('Notes')
        self.loc('#list-search').fill('development watcher')
        expect(self.loc('#tree .block .label')).to_have_text(['Watcher'])

    def test_tree_updates_after_move(self):
        self.start('desktop', 1440, 900, separate_tabs=True)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#tree .pane-group')).to_have_count(0)
        self.drag_build(preview=True)
        expect(self.loc('#tree .pane-group .block .label')).to_have_text(['Editor', 'Build'])

    def test_phone_group_and_exact_search(self):
        self.named_windows()
        self.start('phone', 390, 844)
        groups = self.loc('.psession[data-session="s1"] .phone-group')
        expect(groups).to_have_count(2)
        expect(self.loc('.pcard > .prow').filter(has_text='Notes')).to_be_visible()
        groups.first.locator('.group-toggle').tap()
        expect(groups.first.locator('.group-panes .pname')).to_have_text(['Editor', 'Watcher'])
        self.shot('phone-list')
        groups.first.locator('.group-panes').get_by_role('button', name='Watcher').tap()
        expect(self.loc('#ph-tab')).to_have_text('Watcher')
        self.loc('#menu').tap()
        self.loc('#list-search').fill('Development')
        expect(self.loc('#tree .prow .pname')).to_have_text(['Editor', 'Watcher'])
        self.loc('#list-search').fill('Watcher')
        self.loc('#tree .prow').tap()
        expect(self.loc('#ph-tab')).to_have_text('Watcher')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.assertEqual([m['block'] for m in self.main_sent if m['t'] == 'open'], ['b3', 'b3'])
        self.loc('#term textarea').focus()
        self.loc('#pill-marks button').first.tap()
        expect(self.loc('#ph-tab')).to_have_text('Editor')
        expect(self.loc('#term textarea')).to_be_focused()
        self.page.keyboard.type('z')
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertTrue(any(m['t'] in ('key', 'in') for m in self.main_sent))

    def test_tablet_typing(self):
        self.start('tablet', 820, 1180)
        tree = self.loc('#tree')
        tree.get_by_role('button', name='Build', exact=True).tap()
        ta = self.loc('#term textarea')
        expect(ta).not_to_be_focused()
        ta.focus()
        tree.get_by_role('button', name='Watcher', exact=True).tap()
        expect(self.loc('#crumb-term')).to_have_text('Watcher')
        expect(ta).to_be_focused()

    def test_window_boundary_and_fallback(self):
        self.start('desktop', 1360, 900, xterm=True)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#tab-split')).to_be_visible()
        self.loc('#tab-split').click()
        expect(self.loc('#pop')).to_contain_text('This renderer shows one pane at a time')
        self.loc('#pop').get_by_role('menuitem', name='Open settings').click()
        expect(self.loc('#settings-dialog')).to_be_visible()
        self.loc('#settings-done').click()
        build = self.loc('#tabs [data-block="b2"]').bounding_box()
        watcher = self.loc('#tabs [data-block="b3"]').bounding_box()
        mouse = self.page.mouse
        mouse.move(build['x'] + 8, build['y'] + 9)
        mouse.down()
        try:
            mouse.move(watcher['x'] + 4, watcher['y'] + 9, steps=8)
            expect(self.loc('.split-tabs.drop-before')).to_be_visible()
            expect(self.loc('#tab-destination')).to_have_text('Move window before Editor')
        finally:
            mouse.up()
        expect(self.loc('#tab-destination')).to_be_empty()
        self.assertIn({'t': 'move_tab', 'session': 's1', 'window': 'w2', 'before': 'w1'}, self.main_sent)

    def test_overflow_reveals_active_tab(self):
        self.named_windows(extra=25)
        self.start('desktop', 1360, 900)
        self.loc('#tree').get_by_role('button', name='Long terminal name 24', exact=True).click()
        expect(self.loc('#tabsel')).to_be_visible()
        expect(self.loc('#term textarea')).to_be_focused()
        self.page.wait_for_function('''() => {
            const tabs = document.querySelector('#tabs');
            const active = tabs.querySelector('[aria-current=true]').getBoundingClientRect();
            const strip = tabs.getBoundingClientRect();
            return active.left >= strip.left - 1 && active.right <= strip.right + 1;
        }''')


if __name__ == '__main__':
    unittest.main(verbosity=2)
