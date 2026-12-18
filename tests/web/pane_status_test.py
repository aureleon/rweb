"""Reported status, confirmed exits, and unknown panes in the workspace."""
import json
import unittest

from playwright.sync_api import expect
from layout_test import WorkspaceFixture


class PaneStatusTest(WorkspaceFixture):
    def snapshot(self, states):
        statuses = [dict(session='s1', block=bid, state=kind, **extra) for bid, kind, extra in states]
        items = [dict(session='s1', block=p['block'], kind=p['state']) for p in statuses
                 if p['state'] in ('error', 'blocked')]
        self.sockets[0].send(json.dumps(dict(t='attention', items=items, statuses=statuses)))

    def test_working_blocked_and_reported_completion(self):
        self.start('desktop', 1360, 900)
        editor = self.loc('#tree').get_by_role('button', name='Editor', exact=True)
        editor.click()
        self.snapshot([('b1', 'working', {}), ('b3', 'blocked', {}), ('b2', 'done', {})])
        for root in ['#tabs', '#tree']:
            for name, desc in [('Editor', 'Working'), ('Watcher', 'Needs input'), ('Build', 'Done')]:
                button = self.loc(root).get_by_role('button', name=name, exact=True)
                expect(button).to_have_accessible_description(desc if name != 'Watcher' else 'Needs input · Waiting for input')
        expect(self.loc('#attention-count')).to_have_text('1')
        expect(self.loc('#tabs .sdot.working')).to_have_css('animation-name', 'pane-spin')
        expect(self.loc('#tabs .sdot.blocked')).to_have_css('animation-name', 'none')
        self.loc('#tree [data-fold="s1"]').click()
        expect(self.loc('.session-status')).to_have_text('1 needs input · 1 working · 1 done')
        self.snapshot([('b1', 'working', {}), ('b3', 'blocked', {}), ('b2', 'failed', {'exit_code': 2})])
        expect(self.loc('.session-status')).to_have_text('1 failed · 1 needs input · 1 working')
        expect(self.loc('.session-status .sdot.working')).to_be_visible()
        self.snapshot([('b2', 'done', {})])
        expect(self.loc('.session-status')).to_have_text('1 done · 2 idle or unknown')
        self.snapshot([])
        expect(self.loc('.session-status')).to_have_count(0)
        expect(self.loc('#tabs .sdot')).to_have_count(0)

    def test_phone_reports_exit_outcome_without_guessing(self):
        self.start('phone', 390, 844)
        self.snapshot([('b1', 'failed', {'exit_code': 2}), ('b3', 'working', {}), ('b2', 'passed', {'exit_code': 0})])
        group = self.loc('.phone-group').first
        expect(group.locator('.status-summary')).to_have_count(0)
        expect(group.get_by_role('button', name='Editor', exact=True)).to_have_accessible_description('Failed · pane process exited 2')
        expect(self.loc('#tree').get_by_role('button', name='Build', exact=True)).to_have_accessible_description('Passed · pane process exited 0')
        self.snapshot([('b2', 'passed', {})])
        expect(self.loc('#tree .sdot')).to_have_count(0)

    def test_phone_edit_actions_reclaim_empty_status_space(self):
        self.start('phone', 320, 750)
        tree = self.loc('#tree')
        editor = tree.get_by_role('button', name='Editor', exact=True)
        dot = editor.locator('.sdot')
        build_dot = tree.get_by_role('button', name='Build', exact=True).locator('.sdot')
        actions = tree.get_by_role('group', name='Actions for Workbench › Editor', exact=True)
        other_statuses = [('b2', 'passed', {'exit_code': 0}), ('b3', 'working', {})]
        self.snapshot(other_statuses)
        expect(tree.locator('.sdot.error')).to_have_count(0)
        self.loc('#list-edit').tap()
        editor.tap()
        expect(actions).to_be_visible()

        def trailing_edge(locator):
            box = locator.bounding_box()
            return box['x'] + box['width']

        expect(dot).to_have_count(0)
        self.assertAlmostEqual(trailing_edge(actions), trailing_edge(editor), delta=1)
        self.assertLessEqual(trailing_edge(editor.locator('.ptext')), actions.bounding_box()['x'])
        self.shot('edit-pane-without-status')

        self.snapshot([*other_statuses, ('b1', 'passed', {'exit_code': 0})])
        expect(dot).to_be_visible()
        self.assertAlmostEqual(dot.bounding_box()['x'], build_dot.bounding_box()['x'], delta=1)
        self.assertLess(trailing_edge(actions), dot.bounding_box()['x'])
        self.assertLessEqual(trailing_edge(editor.locator('.ptext')), actions.bounding_box()['x'])
        self.shot('edit-pane-with-status')

        self.snapshot(other_statuses)
        expect(dot).to_have_count(0)
        self.assertAlmostEqual(trailing_edge(actions), trailing_edge(editor), delta=1)

    def test_status_disappears_while_offline(self):
        self.start('desktop', 1360, 900, locked=True)
        self.snapshot([('b1', 'working', {})])
        expect(self.loc('#tree .sdot.working')).to_be_visible()
        self.page.emulate_media(reduced_motion='reduce')
        spinner = self.loc('#tree .sdot.working')
        expect(spinner).to_have_css('animation-name', 'none')
        expect(spinner).to_have_css('border-top-color', 'rgba(0, 0, 0, 0)')
        self.sockets[0].send(json.dumps(dict(t='rex', up=False)))
        expect(self.loc('#tree .sdot.working')).to_have_count(0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
