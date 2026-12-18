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

    def check_status_column(self):
        badge = self.loc('#attention-count').bounding_box()
        center = badge['x'] + badge['width'] / 2
        for marker in self.loc('#tree .block .sdot').all():
            dot = marker.bounding_box()
            self.assertAlmostEqual(center, dot['x'] + dot['width'] / 2, delta=1)

    def test_desktop_groups(self):
        self.named_windows()
        self.start('desktop', 1360, 900)
        self.check_status_column()
        groups = self.loc('.session[data-session="s1"] .pane-group')
        expect(groups).to_have_count(2)
        expect(groups.nth(0)).to_contain_text('Watcher')
        expect(groups.nth(1)).to_contain_text('Logs')
        expect(groups.nth(1)).not_to_contain_text('Notes')
        folder = self.loc('[data-fold="s1"]').bounding_box()
        joined = groups.first.locator('.tab-label').first.bounding_box()
        single = self.loc('.session[data-session="s1"] > .block .tab-label').first.bounding_box()
        self.assertGreaterEqual(joined['x'] - folder['x'], 16)
        self.assertEqual(joined['x'], single['x'])
        self.loc('#list-search').fill('development watcher')
        expect(self.loc('#tree .block .label')).to_have_text(['Watcher'])

    def test_tree_updates_after_move(self):
        self.start('desktop', 1440, 900, separate_tabs=True)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#tree .pane-group')).to_have_count(0)
        self.drag_build(preview=True)
        group = self.loc('#tree .pane-group')
        rows = group.locator('.block .label')
        expect(rows).to_have_text(['Editor', 'Build'])
        icon = group.locator('.pane-link .split-tag').bounding_box()
        first, second = [row.bounding_box() for row in rows.all()]
        self.assertEqual(first['x'], second['x'])
        self.assertLessEqual(icon['x'] + icon['width'], first['x'])
        self.assertAlmostEqual(icon['y'] + icon['height'] / 2, (first['y'] + first['height'] + second['y']) / 2, delta=1)
        expect(group.locator('.label[aria-current=true]')).to_have_text('Editor')
        group.get_by_role('button', name='Build', exact=True).click()
        expect(self.loc('#tabs [aria-current=true]')).to_have_text('Build')
        expect(group.locator('.label[aria-current=true]')).to_have_text('Build')
        active = group.locator('.block.current')
        expect(active).to_have_css('background-color', 'rgba(0, 0, 0, 0)')
        button = active.locator('.label')
        expect(button).not_to_have_css('background-color', 'rgba(0, 0, 0, 0)')
        highlight = button.bounding_box()
        dot = button.locator('.sdot').bounding_box()
        end = highlight['x'] + highlight['width']
        self.assertLessEqual(dot['x'] + dot['width'], end)
        self.assertLessEqual(end, active.locator('button.small').bounding_box()['x'])
        self.sockets[0].send('{"t":"attention","items":[],"statuses":[]}')
        expect(button.locator('.sdot')).to_have_count(0)
        self.assertEqual(button.bounding_box()['width'], highlight['width'])
        group.get_by_role('button', name='Editor', exact=True).hover()
        group.get_by_role('button', name='Terminal actions for Editor').click()
        expect(self.page.get_by_role('menuitem', name='Rename terminal…')).to_be_visible()

    def test_phone_group_and_exact_search(self):
        self.named_windows()
        self.start('phone', 390, 844)
        groups = self.loc('.psession[data-session="s1"] .phone-group')
        expect(groups).to_have_count(2)
        expect(self.loc('.pcard > .prow').filter(has_text='Notes')).to_be_visible()
        expect(groups.first.locator('.pname')).to_have_text(['Editor', 'Watcher'])
        expect(groups.first.locator('.pane-link')).to_have_count(1)
        row = groups.first.get_by_role('button', name='Watcher', exact=True)
        self.assertGreaterEqual(row.bounding_box()['height'], 44)
        badge = self.loc('#attention-count').bounding_box()
        dot = row.locator('.sdot').bounding_box()
        self.assertAlmostEqual(badge['x'] + badge['width'] / 2, dot['x'] + dot['width'] / 2, delta=1)
        self.shot('phone-list')
        row.tap()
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
        self.check_status_column()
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
