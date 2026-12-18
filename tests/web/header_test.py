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
                                         'program': pane, 'pwd': '/work/src',
                                         'ports': list(range(8000, 8100))}))
        expect(self.loc('#crumb-session')).to_have_text(session)
        expect(self.loc('#bar')).not_to_contain_text(pane)
        expect(self.loc('#tabs [aria-current=true]')).to_have_accessible_name(pane)
        ports = self.loc('#ports')
        expect(ports).to_contain_text(':8099')
        self.assertTrue(ports.evaluate('p => p.clientWidth > 0 && p.scrollWidth > p.clientWidth'))
        ports.focus()
        ports.press('ArrowRight')
        self.page.wait_for_function("document.getElementById('ports').scrollLeft > 0")
        expect(self.loc('#more')).to_have_text('Terminal tools')
        expect(self.loc('#tab-menu')).to_have_text('Manage pane')
        for selector in ['#crumb-session', '#more', '#tab-menu', '#tabs [aria-current=true]']:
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
        self.assertLessEqual(ports.bounding_box()['y'] + ports.bounding_box()['height'],
                             self.loc('#tabrow').bounding_box()['y'])

    def test_compact_desktop(self):
        self.check_header('desktop', 520)

    def test_docked_tablet(self):
        self.check_header('tablet', 740)


if __name__ == '__main__':
    unittest.main()
