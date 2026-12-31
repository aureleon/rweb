"""A brief connection drop keeps what the person was doing. Run with python3 -B tests/web/reconnect_test.py."""
import copy
import json
import time
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class ReconnectTest(fixture.WorkspaceFixture):
    def feed(self, i=-1, **message):
        self.sockets[i].send(json.dumps(message))

    def mode(self, i=-1):
        self.feed(i, t='mode', upload=True, download=True, observe=False, locked=False, rex_up=True)

    def go(self, view='desktop', width=1360, block='Build'):
        self.start(view, width, 900)
        self.mode(0)
        self.loc('#tree').get_by_role('button', name=block, exact=True).click()
        self.page.wait_for_function('rweb.state.opened')

    def drop(self):
        """Close the page's socket and wait for the terminal to be back on the next one."""
        count = len(self.sockets)
        self.sockets[-1].close()
        deadline = time.monotonic() + 6
        while len(self.sockets) == count and time.monotonic() < deadline:
            self.page.wait_for_timeout(20)
        self.assertEqual(len(self.sockets), count + 1)
        self.page.wait_for_function('rweb.state.opened')

    def sent_of(self, kind):
        self.page.wait_for_timeout(150)
        return [m for m in self.main_sent if m['t'] == kind]

    def tool(self, tab, selector):
        self.loc('#more').click()
        self.page.get_by_role('tab', name=tab).click()
        self.loc(selector).click()

    def test_paste_draft(self):
        self.go()
        self.page.evaluate("""() => { const no = async () => { throw new Error('denied'); };
            navigator.clipboard.read = no; navigator.clipboard.readText = no; }""")
        self.tool('Clipboard', '#pop-paste')
        self.loc('#pastetext').fill('echo draft')
        self.feed(t='rex', up=False)
        expect(self.loc('#paste-send')).to_be_disabled()
        self.feed(t='rex', up=True)
        expect(self.loc('#paste-send')).to_be_enabled()
        self.drop()
        expect(self.loc('#pastetext')).to_have_value('echo draft')
        self.loc('#paste-send').click()
        self.assertEqual([m['d'] for m in self.sent_of('paste')], ['echo draft'])

    def test_rename_draft(self):
        self.go()
        self.loc('#tab-menu').click()
        self.page.get_by_role('menuitem', name='Rename terminal…').click()
        self.loc('#dlg-input').fill('kept')
        self.drop()
        self.loc('#dlg-ok').click()
        self.assertEqual([m['label'] for m in self.sent_of('rename_block')], ['kept'])

    def pick_during(self, act):
        self.go()
        self.loc('#more').click()
        self.page.get_by_role('tab', name='Files').click()
        with self.page.expect_file_chooser() as chooser:
            self.loc('#pop-ul').click()
        act()
        chooser.value.set_files({'name': 'photo.png', 'mimeType': 'image/png', 'buffer': b'x'})

    def test_file_picked_across_a_reconnect(self):
        def back():
            self.drop()
            self.mode()
        self.pick_during(back)
        self.assertEqual([m['name'] for m in self.sent_of('ul')], ['photo.png'])

    def test_file_picked_while_away(self):
        self.pick_during(lambda: self.feed(t='rex', up=False))
        expect(self.loc('#notice')).to_contain_text('the upload starts when')
        self.assertEqual(self.sent_of('ul'), [])
        self.drop()
        self.assertEqual([m['name'] for m in self.sent_of('ul')], ['photo.png'])

    def test_file_picked_for_another_terminal_is_refused(self):
        self.pick_during(lambda: self.loc('#tree').get_by_role('button', name='Editor', exact=True).click())
        expect(self.loc('#notice')).to_contain_text('the terminal on screen changed')
        self.assertEqual(self.sent_of('ul'), [])

    def test_download_picker(self):
        self.go()
        self.tool('Files', '#pop-dl')
        self.feed(t='ls', path='/build', entries=[{'n': 'out.log', 'd': False}], status='ok')
        expect(self.loc('#xf-list')).to_contain_text('out.log')
        self.drop()
        self.assertEqual([m['path'] for m in self.sent_of('ls')], ['', '/build'])
        self.feed(t='ls', path='/build', entries=[{'n': 'out.log', 'd': False}], status='ok')
        self.loc('#xf-list').get_by_text('out.log').click()
        self.assertEqual([m['path'] for m in self.sent_of('dl')], ['/build/out.log'])
        # A drop while a folder is loading asks for it again.
        self.loc('#xf-up').click()
        self.drop()
        self.assertEqual([m['path'] for m in self.sent_of('ls')][-2:], ['/', '/'])

    def test_remote_host_comes_back(self):
        for view, width in (('desktop', 1360), ('phone', 390)):
            with self.subTest(view):
                self.start(view, width, 900)
                sessions = [dict(copy.deepcopy(fixture.SESSIONS[0]), id=h + ':s1', host=h) for h in ('studio', 'builder')]

                def tree(down):
                    self.feed(t='tree', hosts=[{'name': 'studio', 'down': False}, {'name': 'builder', 'down': down}],
                              sessions=sessions[:1] if down else sessions)
                    self.page.wait_for_timeout(200)

                tree(False)
                self.loc('#host-picker').click()
                self.loc('#pop').get_by_role('menuitemradio', name='builder').click()
                self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
                self.page.wait_for_function('rweb.state.opened')
                tree(True)
                expect(self.loc('#term')).to_contain_text('make check')
                expect(self.loc('#banner')).to_contain_text('builder is offline')
                tree(True)
                tree(False)
                self.page.wait_for_function('rweb.state.opened')
                expect(self.loc('#banner')).to_be_hidden()
                self.assertEqual([(m['session'], m['block']) for m in self.sent_of('open')], [('builder:s1', 'b2')] * 2)

    def answer_nothing(self):
        """From here on, new sockets are accepted by nobody: they stay connecting."""
        self.page.evaluate("""() => { window.hung = 0; const Real = WebSocket;
            window.WebSocket = class { constructor() { window.hung++; this.readyState = 0; }
                addEventListener() {} removeEventListener() {} send() {} close() { this.readyState = 3; } }; }""")

    def test_a_connection_that_hangs_is_tried_again(self):
        self.go('phone', 390)
        self.loc('#menu').tap()
        self.answer_nothing()
        self.sockets[-1].close()
        self.page.wait_for_function('window.hung === 1')
        expect(self.loc('#list-health')).to_be_visible()
        self.page.wait_for_function('window.hung >= 2', timeout=16000)

    def test_throttled_timers_are_not_a_dead_connection(self):
        # A hidden page's timers run about once a minute. `fast_forward` fires each at most once, the same way.
        original = self.browser.new_context
        def with_clock(**options):
            context = original(**options)
            context.clock.install()
            return context
        self.browser.new_context = with_clock
        self.addCleanup(lambda: setattr(self.browser, 'new_context', original))
        self.go()
        self.browser.new_context = original
        count = len(self.sockets)
        for _ in range(3):
            self.page.clock.fast_forward(60000)
            self.page.wait_for_timeout(100)
        self.assertEqual(len(self.sockets), count)
        self.assertTrue(self.page.evaluate('rweb.state.opened'))


if __name__ == '__main__':
    unittest.main()
