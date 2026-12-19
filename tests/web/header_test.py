"""Workspace header and tab strip with synthetic pane metadata."""

import json
import unittest
from copy import deepcopy
from unittest.mock import patch

from playwright.sync_api import expect

import layout_test


class HeaderTest(layout_test.WorkspaceFixture):
    def check_header(self, view, width):
        sessions = deepcopy(layout_test.SESSIONS)
        session = 'Workspace ' + 'long-session-name-' * 5
        pane = 'Editor ' + 'long-pane-name-' * 6
        sessions[0]['label'] = session
        sessions[0]['blocks'][0]['label'] = pane
        self.enterContext(patch.object(layout_test, 'SESSIONS', sessions))
        self.start(view, 1200, 800)
        self.loc('#tree').get_by_role('button', name=pane, exact=True).click()
        self.page.set_viewport_size({'width': width, 'height': 800})
        self.sockets[0].send(json.dumps({'t': 'info', 'session': 's1', 'block': 'b1',
                                         'state': 'working', 'status_msg': 'Compiling', 'progress': 25,
                                         'program': pane, 'pwd': '/work/src',
                                         'ports': list(range(8000, 8100))}))
        expect(self.loc('#crumb-session')).to_have_text(session)
        # The crumb title is the workspace host; the pane name lives in the tab row.
        expect(self.loc('#crumb-pane')).to_have_text('rweb')
        expect(self.loc('#crumb-details .terminal-context')).to_have_attribute('title', f'rweb / {session}')
        # The subtitle line carries the session name only; the status/ports meta row is hidden.
        expect(self.loc('#crumb-details .terminal-context')).to_have_text(session)
        expect(self.loc('#crumb-meta')).to_be_hidden()
        expect(self.loc('#crumb-sub .sdot')).to_have_count(0)
        # Status belongs to the pane region (the tab chips), never beside the title.
        self.sockets[0].send(json.dumps({'t': 'attention', 'items': [], 'pending': True}))
        expect(self.loc('#crumb-status')).to_be_hidden()
        self.sockets[0].send(json.dumps({'t': 'attention', 'items': [], 'statuses': []}))
        expect(self.loc('#crumb-status')).to_be_hidden()
        expect(self.loc('#tabs [aria-current=true]')).to_have_accessible_name(pane)
        expect(self.loc('#ports')).to_be_hidden()
        expect(self.loc('#more')).to_have_text('Tools')
        expect(self.loc('#tab-menu')).to_have_text('Manage pane')
        for selector in ['#crumb-main', '#crumb-details .terminal-context', '#more', '#tab-menu', '#tabs [aria-current=true]']:
            box = self.loc(selector).bounding_box()
            self.assertGreaterEqual(box['x'], 0, selector)
            self.assertGreater(box['width'], 30, selector)
            self.assertLessEqual(box['x'] + box['width'], width + 1, selector)
        console = self.loc('#console').bounding_box()
        stage = self.loc('#stage').bounding_box()
        self.assertGreaterEqual(stage['x'], console['x'])
        self.assertLessEqual(stage['x'] + stage['width'], console['x'] + console['width'])
        self.assertLess(console['x'] + console['width'], width)
        self.assertLess(console['y'] + console['height'], 800)
        strip = self.loc('#tabs').bounding_box()
        active = self.loc('#tabs [aria-current=true]').bounding_box()
        self.assertGreaterEqual(active['x'], strip['x'] - 1)
        self.assertLessEqual(active['x'] + active['width'], strip['x'] + strip['width'] + 1)

    def test_compact_desktop(self):
        self.check_header('desktop', 520)

    def test_docked_tablet(self):
        self.check_header('tablet', 740)

    def test_wide_terminal_header_keeps_status_out_of_the_title(self):
        self.start('desktop', 1280, 800)
        self.loc('#tree').get_by_role('button', name='Watcher', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('rweb')
        status = self.loc('#crumb-pane + #crumb-status')
        expect(status).to_be_hidden()  # the tab chips carry status now
        expect(self.loc('#dot')).to_be_hidden()
        self.loc('#tabs').get_by_role('button', name='Build', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('rweb')
        expect(status).to_be_hidden()
        self.sockets[0].send(json.dumps({'t': 'rex', 'up': False}))
        expect(self.loc('#dot')).to_be_visible()
        expect(self.loc('#banner')).to_contain_text('Rex is not reachable')


if __name__ == '__main__':
    unittest.main()
