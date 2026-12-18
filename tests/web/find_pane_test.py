"""Optional Playwright checks: python3 -B tests/web/find_pane_test.py."""

import re
import unittest
from unittest.mock import patch

from playwright.sync_api import expect

import layout_test as fixture


class FindPaneTest(unittest.TestCase):
    setUpClass = classmethod(fixture.LayoutTest.setUpClass.__func__)
    start = fixture.LayoutTest.start
    tearDown = fixture.LayoutTest.tearDown

    def check_find(self, *, xterm, locked):
        # The oldest match is two pages back. The newest page includes a soft-wrapped match.
        data = (b'oldest error [.*]\r\n' + b'old\r\n' * 1030 + b'first [.*] second [.*]\r\n'
                + b'x' * 54 + b'[.*] wrapped\r\n' + b'new\r\n' * 35 + b'end of fixture')
        with patch.dict(fixture.OUTPUT, b2=data):
            self.start('desktop', 1360, 900, xterm=xterm, locked=locked)
            self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
            self.page.wait_for_function("rweb.screen().join('').includes('end of fixture')")
            if not locked:
                self.loc('#term textarea').focus()
                self.page.keyboard.press('Control+f')
                self.assertTrue(any(m['t'] == 'key' and m['key'].get('key') == 'key_f'
                                    for m in self.main_sent))
                expect(self.loc('#find-dialog')).to_be_hidden()
            self.loc('#more').click()
            self.loc('#pop-find').click()
            scope = self.loc('#find-scope')
            expect(scope).to_contain_text('Workbench / Build: snapshot of rows')
            first, last, total = map(int, re.search(r'rows (\d+)–(\d+) of (\d+)', scope.inner_text()).groups())
            self.assertEqual((last - first + 1, last), (500, total))
            query, status = self.loc('#find-query'), self.loc('#find-status')
            expect(query).to_be_focused()
            start = len(self.main_sent)
            query.press_sequentially('[.*]')
            expect(status).to_have_text('Match 1 of 3')
            query.press('Enter')
            expect(status).to_have_text('Match 2 of 3')
            self.loc('#find-next').click()
            expect(status).to_have_text('Match 3 of 3')
            expect(self.loc('#find-context')).to_contain_text('[.*] wrapped')
            expect(self.loc('#find-context mark')).to_have_text('[.*]')
            self.loc('#find-next').click()
            expect(status).to_have_text('Match 1 of 3')
            self.loc('#find-prev').click()
            expect(status).to_have_text('Match 3 of 3')
            query.fill('oldest error')
            expect(status).to_have_text('No matches')
            self.loc('#find-older').click()
            expect(scope).to_contain_text(f'rows {first - 500}–{first - 1} of {total}')
            expect(status).to_have_text('No matches')
            self.loc('#find-older').click()
            expect(scope).to_contain_text(f'rows 1–{first - 501} of {total}')
            expect(status).to_have_text('Match 1 of 1')
            expect(self.loc('#find-context mark')).to_have_text('oldest error')
            expect(self.loc('#find-older')).to_be_disabled()
            self.sockets[0].send(b'\rupdated fixture')  # Overwrite without changing the row count.
            expect(self.loc('#find-progress')).to_contain_text('snapshot is frozen')
            expect(self.loc('#find-context mark')).to_have_text('oldest error')
            self.loc('#find-restart').click()
            expect(scope).to_contain_text(f'rows {first}–{total} of {total}')
            expect(status).to_have_text('No matches')
            query.fill('updated fixture')
            expect(status).to_have_text('Match 1 of 1')
            self.sockets[0].send(b'\rsecond update')
            expect(self.loc('#find-progress')).to_contain_text('snapshot is frozen')
            expect(self.loc('#find-older')).to_be_disabled()
            expect(self.loc('#find-context mark')).to_have_text('updated fixture')
            self.assertFalse(any(m['t'] in ('key', 'paste', 'text', 'clip', 'input')
                                 for m in self.main_sent[start:]))
            self.assertEqual(self.page.evaluate('testClip'), {'reads': 0, 'writes': [], 'text': ''})
            query.press('Escape')
            expect(self.loc('#more')).to_be_focused()
            self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
            self.page.wait_for_function("rweb.screen().join('').includes('git status')")
            self.loc('#more').click()
            self.loc('#pop-find').click()
            expect(self.loc('#find-scope')).to_contain_text('Workbench / Editor:')
            query.fill('[.*]')
            expect(status).to_have_text('No matches')
            query.fill('git status')
            expect(status).to_have_text('Match 1 of 1')
            # Simulate a view change while the dialog is up. A user click would be inert.
            self.loc('#tree').get_by_role('button', name='Build', exact=True).evaluate('b => b.click()')
            expect(self.loc('#find-dialog')).to_be_hidden()

    def test_wterm(self):
        self.check_find(xterm=False, locked=False)

    def test_xterm_view_only(self):
        self.check_find(xterm=True, locked=True)


if __name__ == '__main__':
    unittest.main()
