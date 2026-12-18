"""Host folders with repeated native session, window, and block IDs. No listeners."""
import json
import re
import unittest

from playwright.sync_api import expect
import layout_test as fixture


class HostsTest(fixture.WorkspaceFixture):
    def hosts(self, view):
        self.start(view, 1440 if view == 'desktop' else 390, 900)
        hosts = [{'name': name, 'down': name == 'spare'}
                 for name in ['studio', 'builder', 'sandbox', 'spare']]
        sessions = []
        for host in ['studio', 'builder']:
            s = fixture.editor_build_tree(True)[0]
            s.update(id=host + ':s1', host=host, label='Workbench')
            sessions.append(s)
        # This is a real local session named after a remote host, not a duplicate.
        sessions.append({'id': 'studio:s2', 'host': 'studio', 'label': 'builder',
                         'blocks': [{'id': 'b4', 'label': 'shell'}]})
        self.tree = dict(t='tree', hosts=hosts, sessions=sessions)
        self.feed(**self.tree)
        self.feed(t='attention', items=[{'session': 'builder:s1', 'block': 'b2', 'kind': 'blocked'}],
                  statuses=[{'session': 'builder:s1', 'block': 'b2', 'state': 'blocked'}])
        self.remote = self.page.get_by_role('group', name='Host builder', exact=True)
        self.local = self.page.get_by_role('group', name='Host studio', exact=True)

    def feed(self, **message):
        self.sockets[0].send(json.dumps(message))

    def choose(self, host):
        self.loc('#host-picker').click()
        self.page.get_by_role('menuitemradio', name=re.compile('^' + re.escape(host) + ' ')).click()
        expect(self.loc('#browse-host')).to_have_text(host)

    def test_host_scope(self):
        self.hosts('desktop')
        expect(self.local.get_by_role('button', name='shell', exact=True)).to_be_visible()
        expect(self.loc('#tree [data-host]')).to_have_count(1)
        self.choose('sandbox')
        expect(self.loc('[data-host=sandbox]')).to_contain_text('No sessions')
        expect(self.loc('#empty-message')).to_have_text('No sessions on sandbox.')
        expect(self.loc('#empty-create')).to_be_visible()
        self.choose('spare')
        expect(self.loc('[data-host=spare]')).to_contain_text('Sessions unavailable')
        expect(self.loc('#new-session')).to_be_disabled()
        self.choose('builder')
        self.remote.get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#crumb-host')).to_have_text('builder')
        expect(self.remote.locator('[aria-current=true]')).to_have_text('Editor')
        expect(self.local.locator('[aria-current=true]')).to_have_count(0)
        expect(self.loc('.pview .rweb-wterm')).to_contain_text('All tests passed')
        self.page.mouse.move(0, 0)
        expect(self.loc('#notice')).to_be_hidden(timeout=7000)
        self.shot('desktop')
        menu = self.remote.get_by_role('button', name='Terminal actions for Editor')
        menu.focus()
        menu.press('ArrowDown')
        rename = self.page.get_by_role('menuitem', name='Rename terminal…')
        expect(rename).to_be_focused()
        rename.press('Enter')
        self.loc('#dlg-input').fill('Scratch')
        self.loc('#dlg-ok').click()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertIn({'t': 'rename_block', 'session': 'builder:s1', 'block': 'b1', 'label': 'Scratch'}, self.sent)
        self.choose('studio')
        expect(self.loc('#crumb-host')).to_have_text('builder')  # Browsing does not retarget input.
        expect(self.loc('#host-picker')).to_be_focused()
        self.loc('#list-search').fill('builder Workbench Editor')
        expect(self.loc('#tree .block .label')).to_have_text(['Editor'])
        self.loc('#list-search').fill('')
        expect(self.remote).to_have_count(0)
        expect(self.local).to_be_visible()
        self.loc('#attention-toggle').click()
        self.loc('#list-search').fill('builder')
        self.loc('#attention-list').get_by_role('button', name='builder › Workbench › Build', exact=False).click()
        expect(self.loc('#crumb-term')).to_have_text('Build')
        self.assertEqual([(m['session'], m['block']) for m in self.main_sent if m['t'] == 'open'],
                         [('builder:s1', 'b1'), ('builder:s1', 'b2')])
        self.choose('sandbox')
        self.page.get_by_role('button', name='New session on sandbox').click()
        self.loc('#dlg-input').fill('Demo')
        self.loc('#dlg-ok').click()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertIn({'t': 'new_session', 'label': 'Demo', 'host': 'sandbox'}, self.main_sent)

    def test_remote_download_targets_selected_host(self):
        self.hosts('desktop')
        self.feed(t='mode', download=True, upload=True, observe=False, locked=False, rex_up=True)
        self.choose('builder')
        self.remote.get_by_role('button', name='Build', exact=True).click()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        self.loc('#more').click()
        expect(self.loc('#pop-ul')).to_have_count(0)
        self.loc('#pop-dl').click()
        expect(self.loc('#xferdlg')).to_be_visible()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertIn({'t': 'ls', 'path': '', 'session': 'builder:s1', 'block': 'b2'}, self.main_sent)

    def test_first_session_on_empty_browsed_host(self):
        self.hosts('desktop')
        self.choose('sandbox')
        expect(self.loc('#crumb-host')).to_have_text('sandbox')
        self.loc('#empty-create').click()
        self.loc('#dlg-ok').click()
        self.page.wait_for_function('rweb.state.firstCreate !== null')
        self.assertFalse(any(m['t'] == 'open' for m in self.main_sent))
        self.tree['sessions'].append({'id': 'sandbox:new', 'host': 'sandbox', 'label': 'Fresh',
                                      'blocks': [{'id': 'b2', 'label': 'Shell'}]})
        self.feed(**self.tree)
        self.feed(t='session_created', session='sandbox:new', block='b2')
        expect(self.loc('#crumb-session')).to_have_text('Fresh')
        self.assertIn({'t': 'open', 'session': 'sandbox:new', 'block': 'b2'}, self.main_sent)

    def test_offline_during_create(self):
        self.hosts('desktop')
        self.choose('builder')
        self.remote.get_by_role('button', name='Editor', exact=True).click()
        self.page.wait_for_function('rweb.state.opened')
        self.loc('#new-session').click()
        self.tree['hosts'][1]['down'] = True
        self.feed(**self.tree)
        expect(self.loc('#pane')).to_be_hidden()
        self.loc('#dlg-ok').click()
        expect(self.loc('#new-session')).to_be_disabled()
        self.choose('studio')
        self.local.get_by_role('button', name='shell', exact=True).click()
        expect(self.loc('#crumb-host')).to_have_text('studio')
        self.assertFalse(any(m['t'] == 'new_session' for m in self.main_sent))

    def test_phone_switcher(self):
        self.hosts('phone')
        self.loc('#host-picker').tap()
        menu = self.loc('#pop'); choices = menu.get_by_role('menuitemradio')
        expect(choices).to_have_count(4)
        self.assertGreaterEqual(choices.first.bounding_box()['height'], 44)
        self.assertAlmostEqual(menu.bounding_box()['x'], self.loc('#host-picker').bounding_box()['x'], delta=1)
        expect(choices.first).to_have_attribute('aria-checked', 'true')
        expect(self.loc('#notice')).to_be_hidden(timeout=7000)
        self.shot('phone-hosts')
        self.page.keyboard.press('Escape')
        self.choose('builder')
        self.remote.get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#ph-host')).to_have_text('builder')
        self.loc('#ph-title').tap()
        expect(self.loc('#sw-session')).to_have_text('builder › Workbench')
        self.page.get_by_role('tab', name='studio › Workbench', exact=False).tap()
        self.loc('#sw-grid .swcard').first.tap()
        expect(self.loc('#ph-host')).to_have_text('studio')
        self.assertEqual([m['session'] for m in self.main_sent if m['t'] == 'open'], ['builder:s1', 'studio:s1'])


if __name__ == '__main__':
    unittest.main()
