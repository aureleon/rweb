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
        expect(self.loc('#crumb-pane')).to_have_text('builder')
        expect(self.remote.locator('[aria-current=true]')).to_have_text('Editor')
        expect(self.local.locator('[aria-current=true]')).to_have_count(0)
        expect(self.loc('.pview .rweb-wterm')).to_contain_text('All tests passed')
        self.page.mouse.move(0, 0)
        expect(self.loc('#notice')).to_be_hidden(timeout=7000)
        self.shot('desktop')
        expect(self.loc('#list-edit')).to_be_hidden()
        add = self.remote.get_by_role('button', name='New terminal in builder › Workbench', exact=True)
        expect(add).to_be_visible()
        add.click()
        self.remote.get_by_role('button', name='Build', exact=True).hover()
        actions = self.remote.get_by_role('group', name='Actions for builder › Workbench › Build', exact=True)
        expect(actions).to_have_css('opacity', '1')
        self.shot('desktop-row-actions')
        close = actions.get_by_role('button', name='Close pane…', exact=True)
        close.click()
        expect(self.loc('#dlg')).to_have_accessible_name('Close pane?')
        self.loc('#dlg-cancel').click()
        expect(self.loc('#dlg')).to_be_hidden()
        expect(close).to_be_focused()
        actions.get_by_role('button', name='Rename', exact=True).click()
        expect(self.loc('#dlg')).to_have_accessible_name('Rename pane')
        expect(self.loc('#dlg-input')).to_have_value('Build')
        self.loc('#dlg-input').fill('Scratch')
        self.loc('#dlg-ok').click()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertEqual([m for m in self.main_sent if m['t'] in ('new_terminal', 'rename_block', 'close_block')], [
            {'t': 'new_terminal', 'session': 'builder:s1'},
            {'t': 'rename_block', 'session': 'builder:s1', 'block': 'b2', 'label': 'Scratch'},
        ])
        expect(self.loc('#crumb-term')).to_have_text('Editor')
        self.choose('studio')
        # Switching hosts leaves the previous host's workspace behind: studio was never
        # opened on this device, so the empty state prompts instead of keeping builder's pane.
        expect(self.loc('#crumb-pane')).to_have_text('studio')
        expect(self.loc('#empty-message')).to_have_text('Choose a pane in the sidebar, or search for a terminal by name.')
        expect(self.loc('#pane')).to_be_hidden()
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
        self.page.get_by_role('tab', name='Files').click()
        expect(self.loc('#pop-ul')).to_be_hidden()
        self.loc('#pop-dl').click()
        expect(self.loc('#xferdlg')).to_be_visible()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertIn({'t': 'ls', 'path': '', 'session': 'builder:s1', 'block': 'b2'}, self.main_sent)

    def test_first_session_on_empty_browsed_host(self):
        self.hosts('desktop')
        self.choose('sandbox')
        expect(self.loc('#crumb-pane')).to_have_text('sandbox')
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
        # The terminal stays on screen for when the host is back; nothing can be typed until then.
        expect(self.loc('#banner')).to_contain_text('builder is offline')
        self.assertFalse(self.page.evaluate('rweb.state.opened'))
        self.loc('#dlg-ok').click()
        expect(self.loc('#new-session')).to_be_disabled()
        self.choose('studio')
        self.local.get_by_role('button', name='shell', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('studio')
        self.assertFalse(any(m['t'] == 'new_session' for m in self.main_sent))

    def check_invalid_close(self, offline):
        self.hosts('desktop')
        self.local.get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('studio')
        self.choose('builder')
        self.remote.get_by_role('button', name='Build', exact=True).hover()
        actions = self.remote.get_by_role('group', name='Actions for builder › Workbench › Build', exact=True)
        actions.get_by_role('button', name='Close pane…', exact=True).click()
        dlg = self.loc('#dlg')
        expect(dlg).to_have_accessible_name('Close pane?')
        submit = dlg.get_by_role('button', name='Close pane', exact=True)
        expect(submit).to_be_enabled()
        if offline:
            self.tree['hosts'][1]['down'] = True
        else:
            self.tree['sessions'].remove(next(s for s in self.tree['sessions'] if s['id'] == 'builder:s1'))
        self.feed(**self.tree)
        expect(self.remote).to_contain_text('Sessions unavailable' if offline else 'No sessions')
        # Implementations can dismiss the dialog, disable Close, or reject on submit.
        if submit.is_visible() and submit.is_enabled():
            submit.click()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertFalse(any(m['t'] == 'close_block' for m in self.sent))
        self.assertEqual([m for m in self.main_sent if m['t'] == 'open'],
                         [{'t': 'open', 'session': 'studio:s1', 'block': 'b1'}])

    def test_offline_during_close_pane(self):
        self.check_invalid_close(offline=True)

    def test_session_removed_during_close_pane(self):
        self.check_invalid_close(offline=False)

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
        self.loc('#menu').tap()
        self.loc('#list-tabs').tap()
        heading = self.loc('#sw-session')
        expect(heading.locator('span')).to_have_text('builder › Workbench')
        expect(heading.get_by_role('img', name='Remote host')).to_be_visible()
        cards = self.loc('#sw-grid').get_by_role('button')
        expect(cards).to_have_count(1)
        expect(cards.first).to_have_accessible_name('Editor · Build')
        self.shot('phone-tabs-remote-workspace')
        self.page.get_by_role('tab', name='studio › Workbench', exact=False).tap()
        expect(heading.locator('span')).to_have_text('studio › Workbench')
        expect(heading.get_by_role('img', name='Local Rex')).to_be_visible()
        self.shot('phone-tabs-local-workspace')
        self.loc('#sw-grid .swcard').first.tap()
        expect(self.loc('#ph-host')).to_have_text('studio')
        self.assertEqual([m['session'] for m in self.main_sent if m['t'] == 'open'], ['builder:s1', 'studio:s1'])


    def managed_hosts(self, view='desktop', *, rex_up=True, observe=False):
        self.start(view, 1440 if view == 'desktop' else 390, 900)
        self.feed(t='mode', manage_hosts=True, rex_up=rex_up, locked=False, observe=observe)
        hosts = [
            {'id': 'local-id', 'name': 'studio', 'down': not rex_up},
            {'id': 'startup-id', 'name': 'builder', 'down': not rex_up},
            {'id': 'saved-id', 'name': 'lab', 'down': not rex_up, 'managed': True},
        ]
        sessions = [] if not rex_up else [
            dict(fixture.editor_build_tree(True)[0], id='saved-id:s1', host='saved-id'),
        ]
        self.tree = dict(t='tree', hosts=hosts, sessions=sessions)
        self.feed(**self.tree)
        return self.loc('#hosts-dialog')

    def open_host_manager(self):
        self.loc('#list-settings').click()
        self.loc('#manage-hosts').click()
        expect(self.loc('#hosts-dialog')).to_be_visible()

    def test_manage_hosts_while_rex_is_offline(self):
        dialog = self.managed_hosts('phone', rex_up=False)
        self.open_host_manager()
        hosts = dialog.get_by_role('list', name='Rex hosts')
        local = hosts.get_by_role('listitem').first
        expect(local.locator('strong')).to_have_text('studio')
        expect(local.get_by_role('img', name='Local Rex')).to_be_visible()
        expect(local.get_by_role('img', name='Offline')).to_have_class('dot offline')
        expect(local.get_by_role('button')).to_have_count(0)
        expect(dialog.get_by_text('Host types', exact=True)).to_have_count(0)
        for name in ('builder', 'lab'):
            row = hosts.get_by_role('listitem').filter(has_text=name)
            expect(row.get_by_role('img', name='Remote host')).to_be_visible()
            expect(row.get_by_role('img', name='Offline')).to_have_attribute('title', 'Offline')
            expect(row.get_by_role('button', name=f'Remove {name}')).to_have_class('rail-action')
            edit = row.get_by_role('button', name=f'Edit {name}')
            expect(edit).to_be_enabled()
            self.assertGreaterEqual(edit.bounding_box()['width'], 44)
            self.assertGreaterEqual(edit.bounding_box()['height'], 44)
        name, endpoint = dialog.get_by_label('Name', exact=True), dialog.get_by_label('SSH endpoint', exact=True)
        name.fill('staging')
        endpoint.fill('ssh://example.com')
        add = dialog.get_by_role('button', name='Add host')
        add.click()
        expect(add).to_be_disabled()
        self.assertIn({'t': 'host_add', 'name': 'staging', 'endpoint': 'ssh://example.com'}, self.main_sent)
        self.feed(t='host_result', action='add', error='Host already exists.')
        expect(dialog.get_by_role('status')).to_have_text('Host already exists.')
        expect(name).to_have_value('staging')
        expect(add).to_be_enabled()
        add.click()
        self.feed(t='host_result', action='add', host='new-id')
        self.tree['hosts'].append({'id': 'new-id', 'name': 'staging', 'down': True, 'managed': True})
        self.feed(**self.tree)
        expect(dialog.get_by_role('status')).to_have_text('Host saved.')
        expect(name).to_have_value('')
        staging = dialog.get_by_role('listitem').filter(has_text='staging')
        expect(staging.get_by_role('img', name='Remote host')).to_be_visible()
        expect(staging.get_by_role('img', name='Offline')).to_be_visible()
        self.tree['hosts'][-1]['down'] = False
        self.feed(**self.tree)
        expect(staging.get_by_role('img', name='Connected')).to_have_class('dot good')
        expect(staging.get_by_role('img', name='Offline')).to_have_count(0)

    def test_edit_startup_host_name_preserves_endpoint_and_terminal(self):
        dialog = self.managed_hosts()
        self.tree['sessions'].append(
            dict(fixture.editor_build_tree(True)[0], id='startup-id:s1', host='startup-id')
        )
        self.feed(**self.tree)
        self.choose('builder')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#term')).to_contain_text('git status')
        self.open_host_manager()
        pencil = dialog.get_by_role('button', name='Edit builder')
        expect(pencil).to_have_class('rail-action')
        pencil.click()
        expect(dialog.get_by_role('status')).to_have_text('Loading host…')
        self.assertIn({'t': 'host_info', 'host': 'startup-id'}, self.main_sent)
        self.feed(t='host_result', action='info', host='startup-id',
                  name='builder', endpoint='/tmp/rex sock ')
        expect(dialog.get_by_role('heading', name='Edit host')).to_be_visible()
        name = dialog.get_by_label('Name', exact=True)
        expect(name).to_be_focused()
        expect(name).to_have_value('builder')
        expect(dialog.get_by_label('Endpoint', exact=True)).to_have_value('/tmp/rex sock ')
        name.fill('compiler')
        dialog.get_by_role('button', name='Save changes').click()
        expect(dialog.get_by_role('status')).to_have_text('Saving host…')
        self.assertIn({'t': 'host_edit', 'host': 'startup-id', 'name': 'compiler'}, self.main_sent)
        self.tree['hosts'][1]['name'] = 'compiler'
        self.feed(**self.tree)
        self.feed(t='host_result', action='edit', host='startup-id')
        expect(dialog.get_by_role('status')).to_have_text('Host updated.')
        expect(dialog.get_by_role('button', name='Edit compiler')).to_be_focused()
        expect(dialog.get_by_role('button', name='Add host')).to_be_enabled()
        expect(self.loc('#crumb-pane')).to_have_text('compiler')
        expect(self.loc('#term')).to_contain_text('git status')

    def test_edit_saved_host_phone_recovers_from_errors_and_replaces_endpoint(self):
        dialog = self.managed_hosts('phone', rex_up=False)
        self.open_host_manager()
        pencil = dialog.get_by_role('button', name='Edit lab')
        draft = dialog.get_by_label('Name', exact=True)
        draft.fill('my add draft')
        pencil.tap()
        self.page.wait_for_function("rweb.state.hostRequest?.action === 'info'")
        self.feed(t='error', **{'for': 'host_info', 'msg': 'Try again.'})
        expect(dialog.get_by_role('status')).to_have_text('Try again.')
        expect(pencil).to_be_focused()
        pencil.tap()
        self.page.wait_for_function("rweb.state.hostRequest?.action === 'info'")
        self.feed(t='host_result', action='info', host='saved-id',
                  name='lab', endpoint='ssh://old.example')
        expect(dialog.get_by_role('heading', name='Edit host')).to_be_focused()
        endpoint = dialog.get_by_label('Endpoint', exact=True)
        expect(endpoint).to_have_value('ssh://old.example')
        endpoint.fill('https://lab.example')
        save = dialog.get_by_role('button', name='Save changes')
        save.tap()
        expect(save).to_be_disabled()
        self.assertIn({'t': 'host_edit', 'host': 'saved-id', 'name': 'lab',
                       'endpoint': 'https://lab.example'}, self.main_sent)
        self.feed(t='host_result', action='edit', host='saved-id', error='Use an ssh:// endpoint.')
        expect(dialog.get_by_role('status')).to_have_text('Use an ssh:// endpoint.')
        expect(endpoint).to_have_value('https://lab.example')
        endpoint.fill('ssh://lab.example')
        save.tap()
        expect(save).to_be_disabled()
        self.assertIn({'t': 'host_edit', 'host': 'saved-id', 'name': 'lab',
                       'endpoint': 'ssh://lab.example'}, self.main_sent)
        self.tree['hosts'][2].update(id='replaced-id')
        self.feed(**self.tree)
        self.feed(t='host_result', action='edit', host='replaced-id')
        expect(dialog.get_by_role('status')).to_have_text('Host updated.')
        expect(pencil).to_be_focused()
        expect(draft).to_have_value('my add draft')
        expect(dialog.get_by_role('button', name='Add host')).to_be_enabled()

        pencil.tap()
        self.page.wait_for_function("rweb.state.hostRequest?.action === 'info'")
        self.feed(t='host_result', action='info', host='replaced-id',
                  name='lab', endpoint='ssh://lab.example')
        expect(endpoint).to_have_value('ssh://lab.example')
        edits = sum(message['t'] == 'host_edit' for message in self.main_sent)
        dialog.get_by_role('button', name='Cancel').tap()
        expect(pencil).to_be_focused()
        expect(draft).to_have_value('my add draft')
        self.assertEqual(sum(message['t'] == 'host_edit' for message in self.main_sent), edits)

    def test_host_picker_and_remove_use_routing_id(self):
        dialog = self.managed_hosts()
        self.choose('builder')
        self.loc('#new-session').click()
        expect(self.loc('#dlg')).to_have_accessible_name('New session on builder')
        self.loc('#dlg-input').fill('Workbench')
        self.loc('#dlg-ok').click()
        self.page.wait_for_function('rweb.state.firstCreate !== null')
        self.assertIn({'t': 'new_session', 'host': 'startup-id', 'label': 'Workbench'}, self.main_sent)
        self.tree['sessions'].append(dict(fixture.editor_build_tree(True)[0], id='startup-id:s1', host='startup-id'))
        self.feed(**self.tree)
        self.loc('#list-search').fill('builder Editor')
        expect(self.loc('#tree [data-host=startup-id]')).to_have_accessible_name('Host builder')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('builder')
        expect(self.loc('#term')).to_contain_text('git status')
        self.open_host_manager()
        remove = dialog.get_by_role('button', name='Remove builder')
        remove.click()
        expect(self.loc('#dlg')).to_have_accessible_name('Remove remote host?')
        self.loc('#dlg-cancel').click()
        expect(remove).to_be_focused()
        self.assertFalse(any(m['t'] == 'host_remove' for m in self.main_sent))
        remove.click()
        self.loc('#dlg-ok').click()
        expect(remove).to_be_disabled()
        self.assertIn({'t': 'host_remove', 'host': 'startup-id'}, self.main_sent)
        self.tree['hosts'].pop(1)
        self.tree['sessions'].pop()
        self.feed(**self.tree)
        self.feed(t='host_result', action='remove', host='startup-id')
        expect(dialog.get_by_role('status')).to_have_text('Host removed.')
        expect(remove).to_have_count(0)
        expect(dialog.get_by_role('button', name='Remove lab')).to_be_enabled()
        expect(self.loc('#pane')).to_be_hidden()
        dialog.get_by_role('button', name='Done').click()
        self.loc('#settings-done').click()
        expect(self.loc('#browse-host')).to_have_text('studio')

    def test_removed_host_closes_phone_view_before_tree_arrives(self):
        self.managed_hosts('phone')
        self.choose('lab')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#term')).to_contain_text('git status')
        self.feed(t='closed', session='saved-id:s1', block='b1', reason='host_removed')
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        expect(self.loc('#pane')).to_be_hidden()
        self.tree['hosts'].pop()
        self.tree['sessions'].pop()
        self.feed(**self.tree)
        expect(self.loc('#browse-host')).to_have_text('studio')

    def test_manage_hosts_respects_capability_and_view_only(self):
        self.start('desktop', 1440, 900)
        self.loc('#list-settings').click()
        expect(self.loc('#manage-hosts')).to_be_hidden()
        self.feed(t='mode', manage_hosts=True, rex_up=False, locked=False, observe=True)
        expect(self.loc('#pop-ro')).to_be_enabled()
        self.feed(t='tree', hosts=[
            {'name': 'studio', 'down': False},
            {'name': 'lab', 'id': 'saved-id', 'down': True, 'managed': True},
        ], sessions=[])
        self.loc('#manage-hosts').click()
        dialog = self.loc('#hosts-dialog')
        expect(dialog.get_by_text('View only is on.')).to_be_visible()
        expect(dialog.get_by_label('Name', exact=True)).to_be_disabled()
        expect(dialog.get_by_role('button', name='Add host')).to_be_disabled()
        expect(dialog.get_by_role('button', name='Remove lab')).to_be_disabled()
        expect(dialog.get_by_role('button', name='Edit lab')).to_be_disabled()
        self.assertFalse(any(m['t'].startswith('host_') for m in self.main_sent))

    def test_host_switch_restores_the_last_opened_term(self):
        self.hosts('desktop')
        self.choose('builder')
        self.remote.get_by_role('button', name='Build', exact=True).click()
        self.choose('studio')
        self.local.get_by_role('button', name='shell', exact=True).click()
        expect(self.loc('#crumb-pane')).to_have_text('studio')
        # Switching back reopens what this device last had open on builder, not studio.
        self.choose('builder')
        expect(self.loc('#crumb-pane')).to_have_text('builder')
        expect(self.remote.locator('[aria-current=true]')).to_have_text('Build')
        self.choose('studio')
        expect(self.loc('#crumb-pane')).to_have_text('studio')
        expect(self.local.locator('[aria-current=true]')).to_have_text('shell')
        # A host with nothing live falls to the empty state; switching back restores again.
        self.choose('sandbox')
        expect(self.loc('#empty-message')).to_have_text('No sessions on sandbox.')
        self.choose('builder')
        expect(self.remote.locator('[aria-current=true]')).to_have_text('Build')

if __name__ == '__main__':
    unittest.main()
