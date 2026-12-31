"""Optional synthetic browser checks. Run with python3 -B tests/web/health_test.py."""
import json
import time
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class HealthTest(unittest.TestCase):
    setUpClass = classmethod(fixture.LayoutTest.setUpClass.__func__)
    start = fixture.LayoutTest.start
    tearDown = fixture.LayoutTest.tearDown

    def control(self, view='desktop'):
        self.start(view, 390 if view == 'phone' else 1440, 900)
        self.sockets = []
        self.frames = []
        self.pong = set()

        def socket(ws):
            i = len(self.sockets)
            self.sockets.append(ws)

            def receive(raw):
                msg = json.loads(raw)
                self.frames.append((i, msg))
                if msg['t'] == 'new_session':
                    self.emit(i, t='tree', sessions=fixture.SESSIONS)
                if msg['t'] == 'ping' and i in self.pong:
                    self.emit(i, t='pong')

            ws.on_message(receive)

        self.page.route_web_socket('**/*', socket)
        self.page.reload()
        expect(self.loc('#tree')).to_contain_text('Loading sessions')
        self.page.wait_for_function("document.querySelector('#dot').title === 'connection stalled'")

    def emit(self, i, **msg):
        deadline = time.monotonic() + 4
        while i >= len(self.sockets) and time.monotonic() < deadline:
            self.page.wait_for_timeout(20)
        self.assertLess(i, len(self.sockets), f'Missing socket {i}')
        self.sockets[i].send(json.dumps(msg))

    def mode(self, i):
        self.emit(i, t='mode', auth='token', rex_up=True, observe=False, locked=False,
                  download=False, upload=False, debug=False)

    def snapshot(self, i, block):
        self.emit(i, t='opened', session='s1', block=block, cols=56, rows=24, history_rows=0)
        self.sockets[i].send(fixture.OUTPUT[block])

    def test_first_session_uses_returned_target(self):
        self.control()
        expect(self.loc('#empty-message')).to_contain_text('Loading')
        self.mode(0)
        self.emit(0, t='tree', sessions=[])
        self.loc('#empty-create').click()
        self.loc('#dlg-ok').click()
        expect(self.loc('#find-terminal')).to_be_visible()
        self.assertFalse(any(m['t'] == 'open' for _, m in self.frames))
        self.emit(0, t='session_created', session='s2', block='b4')
        expect(self.loc('#crumb-term')).to_have_text('Unit tests')
        self.assertIn((0, {'t': 'open', 'session': 's2', 'block': 'b4'}), self.frames)

    def test_phone_disconnect_keeps_the_create_draft(self):
        self.control('phone')
        self.mode(0)
        self.emit(0, t='tree', sessions=fixture.SESSIONS)
        self.loc('#new-session').click()
        self.loc('#dlg-input').fill('Kept')
        self.sockets[0].close()
        expect(self.loc('#dlg-ok')).to_be_disabled()
        expect(self.loc('#dlg .dlg-wait')).to_contain_text('Not connected')
        self.loc('#dlg-input').press('Enter')
        self.assertFalse(any(m['t'] == 'new_session' for _, m in self.frames))
        # Token mode reconnects only when asked, and the dialog covers the page's own button.
        self.loc('#dlg').get_by_role('button', name='Reconnect').click()
        self.mode(1)
        expect(self.loc('#dlg-ok')).to_be_enabled()
        expect(self.loc('#dlg .dlg-wait')).to_be_hidden()
        self.loc('#dlg-ok').click()
        expect(self.loc('#dlg')).to_be_hidden()
        self.page.wait_for_timeout(100)
        self.assertIn((1, {'t': 'new_session', 'label': 'Kept'}), self.frames)

    def test_rex_down_gates_actions_on_open_socket(self):
        self.control()
        self.mode(0)
        self.emit(0, t='tree', sessions=fixture.SESSIONS)
        self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
        self.snapshot(0, 'b2')
        self.emit(0, t='rex', up=False)
        expect(self.loc('#new-session')).to_be_disabled()
        self.loc('#tab-menu').click()
        expect(self.page.get_by_role('menuitem', name='Rename terminal…')).to_be_disabled()
        self.loc('#list-search').fill('Build')
        expect(self.loc('#tree')).to_contain_text('Build')
        self.emit(0, t='rex', up=True)
        expect(self.loc('#new-session')).to_be_enabled()
        self.assertFalse(any(m['t'] in ('rename_block', 'new_session') for _, m in self.frames))

    def test_device_fallback_when_session_storage_is_blocked(self):
        self.start('desktop', 1440, 900)
        self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
        self.page.add_init_script("Object.defineProperty(window, 'sessionStorage', {get() {throw Error('denied')}})")
        self.page.reload()
        expect(self.loc('#crumb-term')).to_have_text('Build')

    def test_tab_keeps_its_own_terminal(self):
        self.start('desktop', 1440, 900)
        self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
        second = self.page.context.new_page()
        second.goto(fixture.ORIGIN)
        expect(second.locator('#crumb-term')).to_have_text('Build')
        second.locator('#tree').get_by_role('button', name='Editor', exact=True).click()
        self.page.reload()
        expect(self.loc('#crumb-term')).to_have_text('Build')
        second.reload()
        expect(second.locator('#crumb-term')).to_have_text('Editor')

    def test_secondary_stall_requires_snapshot_and_manual_retry(self):
        self.control()
        self.mode(0)
        self.emit(0, t='tree', sessions=fixture.SESSIONS)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        self.snapshot(0, 'b1')
        pane = self.loc('.pview[data-b="b3"]')
        expect(pane).to_be_visible()
        self.mode(1)
        self.snapshot(1, 'b3')
        expect(pane).to_contain_text('Watching')
        self.pong.add(0)
        expect(pane.locator('.pane-health')).to_contain_text('Paused · last received', timeout=15000)
        expect(pane).to_contain_text('Watching')
        expect(self.loc('#dot')).to_have_attribute('title', 'connected')
        self.page.wait_for_timeout(1000)
        self.assertEqual(len(self.sockets), 2)
        pane.get_by_role('button', name='Retry pane').click()
        self.mode(2)
        self.emit(2, t='opened', session='s1', block='b3', cols=56, rows=24, history_rows=0)
        expect(pane.locator('.pane-health')).to_be_visible()
        self.sockets[2].send(b'Fresh snapshot')
        expect(pane.locator('.pane-health')).to_be_hidden()
        expect(pane).to_contain_text('Fresh snapshot')


if __name__ == '__main__':
    unittest.main(verbosity=2)
