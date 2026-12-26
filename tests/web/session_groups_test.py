"""Session navigation with synthetic Rex windows. Run like layout_test.py."""

from copy import deepcopy
import re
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
        button = active.locator('.label')
        # The highlight is the row itself, so it paints under the rename/close buttons too. Move the
        # pointer off the row first: where the click left it decides whether the label's own hover
        # tint is up, and that tint is the row's colour — the mechanism is what is being tested.
        self.page.mouse.move(1, 1)
        expect(active).not_to_have_css('background-color', 'rgba(0, 0, 0, 0)')
        expect(button).to_have_css('background-color', 'rgba(0, 0, 0, 0)')
        highlight = button.bounding_box()
        dot = button.locator('.sdot').bounding_box()
        end = highlight['x'] + highlight['width']
        self.assertLessEqual(dot['x'] + dot['width'], end)
        bounds = active.bounding_box()
        self.assertLessEqual(end, bounds['x'] + bounds['width'])
        expect(self.loc('#list-edit')).to_be_hidden()
        actions = group.get_by_role('group', name='Actions for Workbench › Editor', exact=True)
        abox = actions.bounding_box()
        self.assertGreaterEqual(abox['x'], bounds['x'])
        self.assertLessEqual(abox['x'] + abox['width'], bounds['x'] + bounds['width'] + 1)
        rename = actions.get_by_role('button', name='Rename', exact=True)
        rename.focus()
        expect(actions).to_have_css('opacity', '1')
        self.check_status_column()
        self.sockets[0].send('{"t":"attention","items":[],"statuses":[]}')
        expect(button.locator('.sdot')).to_have_count(0)
        expect(rename).to_be_focused()
        self.assertEqual(button.bounding_box()['width'], highlight['width'])
        actions.get_by_role('button', name='Close pane…', exact=True).click()
        dlg = self.page.get_by_role('dialog', name='Close pane?', exact=True)
        dlg.get_by_role('button', name='Close pane', exact=True).click()
        expect(dlg).to_be_hidden()
        expect(self.loc('#crumb-term')).to_have_text('Build')
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertEqual([m for m in self.sent if m['t'] == 'close_block'],
                         [{'t': 'close_block', 'session': 's1', 'block': 'b1'}])

    def test_phone_group_and_exact_search(self):
        self.named_windows()
        self.start('phone', 390, 844)
        groups = self.loc('.psession[data-session="s1"] .phone-group')
        expect(groups).to_have_count(2)
        expect(self.loc('.pcard > .phone-pane-row .prow').filter(has_text='Notes')).to_be_visible()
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
        self.loc('#pane-picker').tap()
        expect(self.loc('#term textarea')).to_be_focused()
        self.loc('#pop').get_by_role('menuitemradio', name='Editor', exact=True).tap()
        expect(self.loc('#ph-tab')).to_have_text('Editor')
        expect(self.loc('#term textarea')).to_be_focused()
        self.page.keyboard.type('z')
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertTrue(any(m['t'] in ('key', 'in') for m in self.main_sent))

    def check_inline_actions(self, row, actions):
        bounds = row.bounding_box()
        boxes = [button.bounding_box() for button in actions.get_by_role('button').all()]
        self.assertEqual(len(boxes), 2)
        for box in boxes:
            self.assertGreaterEqual(box['height'], 44)
            self.assertGreaterEqual(box['width'], 44)
            self.assertAlmostEqual(box['y'] + box['height'] / 2,
                                   bounds['y'] + bounds['height'] / 2, delta=1)
        left, right = sorted(boxes, key=lambda box: box['x'])
        self.assertGreaterEqual(right['x'] - (left['x'] + left['width']), 6)

    def test_phone_edit_session(self):
        self.start('phone', 320, 750)
        tree, edit = self.loc('#tree'), self.loc('#list-edit')
        session = tree.get_by_role('button', name='Workbench, 3 terminals', exact=True)
        editor = tree.locator('.prow').filter(has_text='Editor')
        expect(edit).to_have_accessible_name('Edit')
        expect(edit.locator('.edit-icon')).to_be_visible()
        self.assertGreaterEqual(edit.bounding_box()['height'], 44)
        add = tree.get_by_role('button', name='New terminal in Workbench', exact=True)
        expect(add).to_be_enabled()
        self.assertGreaterEqual(add.bounding_box()['height'], 44)
        plus_x = add.bounding_box()['x']
        add.tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        edit.tap()
        expect(edit).to_have_accessible_name('Done')
        expect(edit.locator('.done-icon')).to_be_visible()
        expect(edit.locator('.edit-icon')).to_be_hidden()
        actions = tree.get_by_role('group', name='Actions for Workbench', exact=True)
        pane_actions = tree.get_by_role('group', name='Actions for Workbench › Editor', exact=True)
        expect(tree.get_by_role('group', name='Actions for Continuous integration › Unit tests', exact=True)).to_be_visible()
        expect(pane_actions).to_be_visible()
        self.check_inline_actions(session, actions)
        self.assertEqual(add.bounding_box()['x'], plus_x)
        expect(self.loc('#notice')).to_be_hidden(timeout=7000)
        self.shot('edit-list')
        expect(add).to_be_enabled()
        actions.get_by_role('button', name='Rename', exact=True).tap()
        dlg = self.loc('#dlg')
        expect(dlg).to_have_accessible_name('Rename session')
        expect(dlg.get_by_role('textbox')).to_have_value('Workbench')
        dlg.get_by_role('textbox').fill('Dev')
        dlg.get_by_role('button', name='Rename', exact=True).tap()
        actions.get_by_role('button', name='Close session…', exact=True).tap()
        expect(dlg).to_have_accessible_name('Close session?')
        dlg.get_by_role('button', name='Close session', exact=True).tap()
        editor.tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(actions).to_be_visible()
        expect(pane_actions.get_by_role('button', name='Close pane…', exact=True)).to_be_visible()
        self.check_inline_actions(editor, pane_actions)
        self.shot('edit-pane')
        pane_actions.get_by_role('button', name='Close pane…', exact=True).tap()
        expect(self.loc('#dlg')).to_have_accessible_name('Close pane?')
        self.loc('#dlg-cancel').tap()
        expect(self.loc('#dlg')).to_be_hidden()
        self.assertFalse(any(m['t'] == 'close_block' for m in self.main_sent))
        self.assertEqual([m for m in self.main_sent if m['t'] in ('new_terminal', 'rename_session', 'destroy_session', 'open')], [
            {'t': 'new_terminal', 'session': 's1'},
            {'t': 'rename_session', 'session': 's1', 'label': 'Dev'},
            {'t': 'destroy_session', 'session': 's1'},
        ])
        edit.tap()
        expect(edit).to_have_accessible_name('Edit')
        expect(edit.locator('.edit-icon')).to_be_visible()
        expect(pane_actions).to_have_count(0)
        session.tap()
        expect(editor).to_be_hidden()
        edit.tap()
        expect(pane_actions).to_have_count(0)
        session.tap()
        expect(pane_actions).to_be_visible()
        edit.tap()
        editor.tap()
        expect(self.loc('#ph-tab')).to_have_text('Editor')
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        self.assertEqual([m for m in self.main_sent if m['t'] == 'open'],
                         [{'t': 'open', 'session': 's1', 'block': 'b1'}])

    def test_view_change_exits_edit_mode(self):
        self.start('desktop', 1360, 900)
        root, tree, edit = self.loc('html'), self.loc('#tree'), self.loc('#list-edit')
        expect(edit).to_be_hidden()
        self.loc('#list-settings').click()
        self.loc('#pop-view').select_option('phone')
        expect(self.loc('#settings-dialog')).to_be_hidden()
        expect(root).to_have_attribute('data-view', 'phone')
        edit.click()
        expect(edit).to_have_accessible_name('Done')
        self.loc('#list-settings').click()
        self.loc('#pop-view').select_option('desktop')
        expect(self.loc('#settings-dialog')).to_be_hidden()
        expect(root).to_have_attribute('data-view', 'desktop')
        expect(edit).to_be_hidden()
        expect(tree).not_to_have_class(re.compile(r'\bediting\b'))
        actions = tree.get_by_role('group', name='Actions for Workbench', exact=True)
        expect(actions.get_by_role('button', name='Rename')).to_be_enabled()

    def test_tablet_edit_actions_are_inline(self):
        self.start('tablet', 820, 1180)
        tree = self.loc('#tree')
        edit = self.loc('#list-edit')
        edit.tap()
        names = [r.get_attribute('aria-label') for r in tree.locator('.row-actions').all()]
        self.assertEqual(names, [
            'Actions for Workbench', 'Actions for Workbench › Editor', 'Actions for Workbench › Watcher',
            'Actions for Workbench › Build', 'Actions for Continuous integration',
            'Actions for Continuous integration › Unit tests',
        ])
        pane = tree.get_by_role('group', name='Actions for Workbench › Build', exact=True)
        expect(pane).to_have_css('opacity', '1')
        rename = pane.get_by_role('button', name='Rename', exact=True).bounding_box()
        row = pane.locator('..').bounding_box()
        self.assertGreaterEqual(rename['width'], 44)
        self.assertAlmostEqual(rename['y'] + rename['height'] / 2, row['y'] + row['height'] / 2, delta=1)
        edit.tap()
        expect(pane).to_have_count(0)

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
