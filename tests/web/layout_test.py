"""Run with python3 tests/web/layout_test.py (optional: Playwright >=1.48 and Chromium).
Set RWEB_SCREENSHOTS to keep the screenshots. Use RWEB_BROWSER=webkit to run WebKit.
RWEB_BROWSER_PATH overrides the executable for that engine. No bridge or listener needed.
"""

import json
import os
import re
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

WEB = Path(__file__).resolve().parents[2] / 'src/bridge/web'
ORIGIN = 'https://rweb.test'
SESSIONS = [
    {'id': 's1', 'label': 'Workbench', 'blocks': [
        {'id': 'b1', 'label': 'Editor', 'window': 'w1'},
        {'id': 'b3', 'label': 'Watcher', 'window': 'w1'},
        {'id': 'b2', 'label': 'Build', 'window': 'w2'},
    ], 'windows': [
        {'id': 'w1', 'label': 'Editor', 'focused': 'b1', 'active': True, 'panes': [
            {'b': 'b1', 'r': [0, 0, 0.5, 1]}, {'b': 'b3', 'r': [0.5, 0, 0.5, 1]}]},
        {'id': 'w2', 'label': 'Build', 'focused': 'b2', 'panes': [{'b': 'b2', 'r': [0, 0, 1, 1]}]},
    ]},
    {'id': 's2', 'label': 'Continuous integration', 'blocks': [
        {'id': 'b4', 'label': 'Unit tests', 'window': 'w3'},
    ]},
]
OUTPUT = {
    'b1': (b'$ git status --short\r\n M src/main.c\r\n M tests/panes.c\r\n'
           b'$ git diff --stat\r\n src/main.c    | 12 +++++++++---\r\n'
           b' tests/panes.c |  8 ++++++++\r\n 2 files changed, 17 insertions(+), 3 deletions(-)\r\n$ '),
    'b3': (b'$ make watch\r\nWatching source files...\r\n'
           b'  src/main.c changed\r\n  build complete\r\nWaiting for changes.\r\n'),
    'b2': (b'$ make check\r\n[1/3] Compile tests\r\n[2/3] Link test binary\r\n'
           b'[3/3] Run tests\r\n  ok  pane layout\r\n  ok  session restore\r\nAll tests passed.\r\n$ '),
    'b4': b'$ make test\r\nFAIL: missing fixture\r\n$ ',
}


MOVE_BUILD = {'t': 'move_pane', 'session': 's1', 'block': 'b2', 'anchor': 'b1', 'side': 'right'}


def editor_build_tree(merged):
    editor = {'b': 'b1', 'r': [0, 0, 0.5 if merged else 1, 1]}
    build = {'b': 'b2', 'r': [0.5, 0, 0.5, 1] if merged else [0, 0, 1, 1]}
    windows = [{'id': 'w1', 'active': True, 'focused': 'b1', 'panes': [editor]}]
    if merged:
        windows[0]['panes'].append(build)
        windows[0]['splits'] = [{'id': 'divider', 'v': False, 'r': [0, 0, 1, 1], 'ratio': 0.5}]
    else:
        windows.append({'id': 'w2', 'focused': 'b2', 'panes': [build]})
    return [{'id': 's1', 'label': 'Workbench', 'windows': windows, 'blocks': [
        {'id': 'b1', 'label': 'Editor', 'window': 'w1'},
        {'id': 'b2', 'label': 'Build', 'window': 'w1' if merged else 'w2'},
    ]}, SESSIONS[1]]


class WorkspaceFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        engine = getattr(pw, os.getenv('RWEB_BROWSER', 'chromium'))
        cls.browser = engine.launch(executable_path=os.getenv('RWEB_BROWSER_PATH'))
        cls.addClassCleanup(cls.browser.close)

    def start(self, view, width, height, *, locked=False, xterm=False, separate_tabs=False, platform=None):
        ctx = self.browser.new_context(viewport={'width': width, 'height': height},
                                       has_touch=view != 'desktop', is_mobile=view != 'desktop',
                                       color_scheme='dark', service_workers='block')
        self.addCleanup(ctx.close)
        if platform:
            ctx.add_init_script("Object.defineProperty(navigator, 'platform', {value: " + json.dumps(platform) + "});")
        ctx.add_init_script('''
            window.testClip = {writes: [], reads: 0, text: ''};
            Object.defineProperty(navigator, 'clipboard', {value: {
                readText: async () => { testClip.reads++; return testClip.text; },
                writeText: async text => { testClip.writes.push(text); },
            }});
            // Never let a legacy copy or paste reach the host clipboard.
            document.execCommand = cmd => {
                if (cmd.toLowerCase() !== 'copy') return false;
                const field = document.activeElement;
                testClip.writes.push(field?.value?.slice(field.selectionStart, field.selectionEnd)
                    || window.getSelection().toString());
                return true;
            };
        ''')
        self.errors = []
        self.sent = []
        self.main_sent = []
        self.sockets = []

        def asset(route):
            path = urlsplit(route.request.url).path.strip('/') or 'index.html'
            file = (WEB / path).resolve()
            if route.request.url.startswith(ORIGIN + '/') and file.is_relative_to(WEB) and file.is_file():
                route.fulfill(path=file)
            else:
                self.errors.append('Unexpected request: ' + route.request.url)
                route.abort()

        def socket(ws):
            if urlsplit(ws.url).netloc != 'rweb.test' or urlsplit(ws.url).path != '/ws':
                self.errors.append('Unexpected socket: ' + ws.url)
                ws.close()
                return

            self.sockets.append(ws)
            pane = False

            def receive(raw):
                nonlocal pane
                msg = json.loads(raw)
                self.sent.append(msg)
                if msg['t'] == 'pane':
                    pane = True
                if not pane:
                    self.main_sent.append(msg)
                if separate_tabs and not locked and msg == MOVE_BUILD:
                    ws.send(json.dumps({'t': 'tree', 'sessions': editor_build_tree(merged=True)}))
                if msg['t'] == 'ping':
                    ws.send(json.dumps({'t': 'pong'}))
                elif msg['t'] == 'peek':
                    tail = OUTPUT[msg['block']].decode().splitlines()[-8:]
                    ws.send(json.dumps(dict(msg, text='\n'.join(tail))))
                elif msg['t'] == 'open':
                    ws.send(json.dumps(dict(msg, t='opened', cols=56, rows=24, history_rows=0)))
                    ws.send(OUTPUT[msg['block']])

            ws.on_message(receive)
            ws.send(json.dumps({'t': 'mode', 'rex_up': True, 'observe': locked, 'locked': locked}))
            ws.send(json.dumps({'t': 'tree', 'sessions': editor_build_tree(False) if separate_tabs else SESSIONS}))
            fault = {'session': 's2', 'block': 'b4', 'kind': 'error'}
            ws.send(json.dumps(dict(fault, t='alert')))
            statuses = [{'session': 's2', 'block': 'b4', 'state': 'error'},
                        {'session': 's1', 'block': 'b2', 'state': 'passed', 'exit_code': 0},
                        {'session': 's1', 'block': 'b1' if separate_tabs else 'b3', 'state': 'working'}]
            ws.send(json.dumps({'t': 'attention', 'items': [fault], 'statuses': statuses}))

        ctx.route('**/*', asset)
        ctx.route_web_socket('**/*', socket)
        self.page = ctx.new_page()
        self.page.set_default_timeout(4000)
        self.page.on('pageerror', lambda err: self.errors.append(str(err)))
        self.page.goto(ORIGIN + ('/?term=xterm' if xterm else '/'))
        self.loc = self.page.locator
        expect(self.loc('html')).to_have_attribute('data-view', view)
        expect(self.loc('#tree')).to_contain_text('Continuous integration')
        expect(self.loc('#tree .sdot.error')).to_have_count(1)
        if not xterm:
            expect(self.loc('#term')).to_have_class(re.compile('rweb-wterm'))
        brand, search, tree = (self.loc('#' + id_).bounding_box()
                               for id_ in ('list-brand', 'list-search', 'tree'))
        # The identity row (brand or host picker, plus New session) tops the sidebar; the
        # search bar sits under it, above the tree.
        self.assertLessEqual(brand['y'] + brand['height'], search['y'], 'Brand above search')
        self.assertLessEqual(search['y'] + search['height'], tree['y'], 'Search above tree')
        expect(self.loc('#new-session')).to_have_accessible_name('New session')
        self.assertIn('New session', self.loc('#new-session').inner_text())

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def shot(self, name):
        if path := os.getenv('RWEB_SCREENSHOTS'):
            if name == 'phone-list':
                expect(self.loc('#notice')).to_be_hidden(timeout=7000)
            Path(path).mkdir(parents=True, exist_ok=True)
            self.page.screenshot(path=Path(path) / (name + '.png'), animations='disabled')


class LayoutTest(WorkspaceFixture):
    def test_desktop(self):
        self.start('desktop', 1360, 900)
        expect(self.loc('#empty')).to_be_visible()
        expect(self.loc('#empty-title')).to_have_text('Open a terminal')
        expect(self.loc('#notice')).to_be_hidden(timeout=7000)
        self.shot('workspace')
        expect(self.loc('#pane')).to_be_hidden()
        self.loc('#new-session').click()
        expect(self.loc('#dlg')).to_have_accessible_name('New session')
        self.loc('#dlg-input').fill('Scratch')
        self.loc('#dlg-ok').click()
        expect(self.loc('#dlg')).to_be_hidden()
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#pane')).to_be_visible()
        expect(self.loc('#empty')).to_be_hidden()
        self.assertIn({'t': 'new_session', 'label': 'Scratch'}, self.sent)
        self.loc('#tabs').get_by_role('button', name='Build').click()
        expect(self.loc('#crumb-term')).to_have_text('Build')
        expect(self.loc('#crumb-session')).to_have_text('Workbench')
        self.loc('#more').click()
        self.shot('menu')
        expect(self.page.get_by_role('button', name='Tools', exact=True)).to_have_attribute('aria-expanded', 'true')
        self.loc('#pop-settings').click()
        expect(self.loc('#settings-dialog')).to_have_accessible_name('Settings')
        dialog = self.loc('#settings-dialog')
        for label in ('Theme', 'View', 'Layout'):
            expect(dialog.get_by_role('combobox', name=re.compile(label, re.I))).to_be_visible()
        self.shot('settings')
        self.loc('#pop-theme').select_option('merino-light')
        expect(dialog).to_be_visible()
        expect(self.loc('html')).to_have_attribute('data-scheme', 'light')
        self.loc('#settings-done').click()
        expect(dialog).to_be_hidden()
        self.shot('desktop-light')
        self.loc('#more').click()
        self.page.get_by_role('tab', name='Terminal').click()
        self.page.get_by_role('button', name=re.compile('Reset terminal')).click()
        expect(self.loc('#dlg')).to_have_accessible_name('Reset the terminal?')
        self.loc('#dlg-cancel').click()
        expect(self.loc('#dlg')).to_be_hidden()
        self.assertFalse(any(m.get('action') == 'reset' for m in self.sent))

    def test_sign_in_on_small_screen(self):
        self.start('phone', 390, 844)
        self.page.set_viewport_size({'width': 320, 'height': 568})
        self.page.emulate_media(color_scheme='light')
        self.page.goto(ORIGIN + '/login.html')
        field = self.page.get_by_label('Access token')
        expect(field).to_have_attribute('type', 'password')
        for control in (field, self.page.get_by_role('button', name='Open', exact=True)):
            box = control.bounding_box()
            self.assertGreaterEqual(box['height'], 44)
            self.assertGreaterEqual(box['x'], 0)
            self.assertLessEqual(box['x'] + box['width'], 320)
        self.shot('sign-in')

    def test_phone(self):
        window_id = 'window:01234567-89ab-cdef-0123-456789abcdef'
        sessions = deepcopy(SESSIONS)
        sessions[0]['windows'][1].update(id=window_id, label='Window 89abcdef')
        sessions[0]['blocks'][2]['window'] = window_id
        self.enterContext(patch.dict(globals(), SESSIONS=sessions))
        self.start('phone', 390, 844)
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.loc('#list-settings').click()
        expect(self.loc('#settings-dialog')).to_be_visible()
        for control in self.loc('#settings-done, #pop-theme, #settings-body .sizer button').all():
            self.assertGreaterEqual(control.bounding_box()['height'], 44)
        self.loc('#settings-done').click()
        expect(self.loc('#list-settings')).to_be_focused()
        self.loc('#list-search').fill('Editor')
        expect(self.loc('#tree')).not_to_contain_text('Build')
        self.loc('#tree').get_by_role('button', name=re.compile('Editor')).click()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')
        expect(self.loc('#pane')).to_be_visible()
        expect(self.loc('#term')).to_contain_text('git status')
        picker = self.loc('#pane-picker')
        expect(picker).to_have_accessible_name('Panes, 2 open')
        expect(picker.locator('#pane-count')).to_have_text('2')
        self.assertGreaterEqual(picker.bounding_box()['height'], 44)
        self.assertGreaterEqual(picker.bounding_box()['width'], 44)
        tools = self.page.get_by_role('button', name='Tools', exact=True)
        expect(tools.locator('svg')).to_be_visible()
        expect(tools.locator('.caret')).to_be_visible()
        self.assertGreaterEqual(tools.bounding_box()['height'], 44)
        face = tools.evaluate("button => getComputedStyle(button, '::before').height")
        self.assertEqual(face, '30px')
        self.shot('phone')
        picker.press('ArrowDown')
        menu = self.loc('#pop')
        expect(picker).to_have_attribute('aria-expanded', 'true')
        expect(menu.get_by_role('menuitemradio', name='Editor', exact=True)).to_have_attribute('aria-checked', 'true')
        expect(menu.get_by_role('menuitemradio', name='Watcher', exact=True)).to_have_attribute('aria-checked', 'false')
        self.page.keyboard.press('Escape')
        expect(picker).to_be_focused()
        expect(picker).to_have_attribute('aria-expanded', 'false')
        tools.tap(position={'x': 10, 'y': 2})  # Above the outline, inside the touch target.
        expect(tools).to_have_attribute('aria-expanded', 'true')
        self.page.keyboard.press('Escape')
        expect(tools).to_have_attribute('aria-expanded', 'false')
        self.loc('#menu').click()
        tabs = self.page.get_by_role('button', name='Tabs', exact=True)
        expect(tabs).to_be_visible()
        self.assertGreaterEqual(tabs.bounding_box()['width'], 44)
        self.assertGreaterEqual(tabs.bounding_box()['height'], 44)
        tabs.tap()
        cards = self.loc('#sw-grid').get_by_role('button')
        expect(cards).to_have_count(2)
        expect(cards.first).to_have_accessible_name('Editor · Watcher')
        expect(cards.first).to_have_accessible_description('2 panes')
        expect(cards.first.locator('.sw-caption > .split-tag:first-child')).to_be_visible()
        expect(cards.first.locator('.sw-caption .pname')).to_have_css('white-space', 'nowrap')
        expect(cards.last).to_have_attribute('data-switch-target', window_id)
        expect(cards.last).to_have_accessible_name('Build')
        expect(cards.last.locator('.split-tag')).to_have_count(0)
        expect(cards.first.locator('.ptxt')).to_contain_text('git diff --stat')
        expect(cards.last.locator('.ptxt')).to_contain_text('All tests passed')
        self.shot('phone-switcher')
        cards.last.click()
        expect(self.loc('#ph-tab')).to_have_text('Build')
        expect(picker).to_have_accessible_name('Panes, 1 open')
        expect(picker.locator('#pane-count')).to_have_text('1')
        self.loc('#menu').click()
        expect(self.loc('html')).to_have_attribute('data-screen', 'list')
        self.page.go_forward()
        expect(self.loc('html')).to_have_attribute('data-screen', 'term')

    def test_phone_tools_tabs_keep_shared_actions_visible(self):
        self.start('phone', 320, 568)
        self.loc('#tree').get_by_role('button', name='Build', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        tools = self.loc('#more')
        panel = self.loc('#pop')
        tools.tap()
        expect(panel).to_be_visible()
        expect(panel.get_by_role('tab', name='Clipboard')).to_have_attribute('aria-selected', 'true')
        expect(self.loc('#pop-copy')).to_be_visible()
        opener, popup = tools.bounding_box(), panel.bounding_box()
        self.assertAlmostEqual(popup['y'] - (opener['y'] + opener['height']), 6, delta=1)
        self.assertGreaterEqual(popup['x'], 0)
        self.assertLessEqual(popup['x'] + popup['width'], 320)
        for name in ('Files', 'Terminal', 'Clipboard'):
            tab = panel.get_by_role('tab', name=name)
            tab.tap()
            expect(tab).to_have_attribute('aria-selected', 'true')
            expect(panel.get_by_role('tabpanel')).to_have_accessible_name(name)
            expect(self.loc('#pop-find')).to_be_in_viewport()
            expect(self.loc('#pop-settings')).to_be_in_viewport()
            self.assertGreaterEqual(tab.bounding_box()['height'], 44)

        panel.get_by_role('tab', name='Terminal').tap()
        self.assertLessEqual(panel.bounding_box()['height'], 420)
        actions = panel.get_by_role('tabpanel', name='Terminal')
        expect(actions.get_by_role('button', name='New tab')).to_be_visible()
        for label in ('Rename pane…', 'Rename session…', 'Close session…'):
            expect(actions.get_by_role('button', name=label)).to_have_count(0)
        expect(self.loc('#pop-find')).to_be_in_viewport()
        expect(self.loc('#pop-settings')).to_be_in_viewport()
        self.loc('#term').tap(position={'x': 20, 'y': 70})
        expect(panel).to_be_hidden()

        picker = self.loc('#pane-picker')
        picker.tap()
        expect(panel).to_have_role('menu')
        expect(panel.get_by_role('menuitemradio', name='Build')).to_be_visible()
        panel.get_by_role('menuitem', name='Manage pane…').tap()
        expect(panel.get_by_role('menuitem', name='Rename pane…')).to_be_visible()
        panel.get_by_role('menuitem', name='Move pane…').tap()
        expect(panel.get_by_role('menuitem', name='Swap with Editor')).to_be_visible()
        panel.get_by_role('menuitem', name='Back to pane actions').tap()
        panel.get_by_role('menuitem', name='Back to panes').tap()
        expect(panel.get_by_role('menuitem', name='Split right')).to_be_visible()
        self.page.keyboard.press('Escape')
        expect(picker).to_be_focused()
        expect(tools).to_have_attribute('aria-haspopup', 'dialog')

    def test_phone_combines_keys_from_the_os_keyboard(self):
        self.start('phone', 320, 568)
        self.loc('#tree').get_by_role('button', name='Build', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('All tests passed')
        trigger = self.page.get_by_role('button', name='Key combinations', exact=True, include_hidden=True)
        field, main = self.loc('#term textarea'), self.loc('#keys-main')
        esc = main.get_by_role('button', name='Esc', exact=True)
        enter = main.get_by_role('button', name='Enter', exact=True)
        tab = main.get_by_role('button', name='Tab', exact=True)
        shift = main.get_by_role('button', name='Shift', exact=True)
        control = main.get_by_role('button', name='Control', exact=True)
        option = main.get_by_role('button', name='Option (Alt)', exact=True)
        joy = self.loc('#joy')
        keyboard = self.loc('#kbd-key')
        hide = self.page.get_by_role('button', name='Hide extra keys', exact=True)
        tray, combos = self.loc('#keys-more'), self.loc('#key-combos')
        expect(trigger.locator('svg')).to_be_visible()
        expect(trigger).to_have_attribute('aria-controls', 'keys-main')

        def check_buttons(buttons):
            for button in buttons:
                self.assertTrue(button.evaluate('''key => {
                    const r = key.getBoundingClientRect();
                    return r.left >= 0 && r.right <= innerWidth && key.scrollWidth <= key.clientWidth
                        && key.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                }'''), button)

        def assert_pair(key, mods='', text='', codepoint=0):
            self.page.evaluate('() => new Promise(requestAnimationFrame)')
            self.assertEqual(self.input_frames(), [
                {'t': 'key', 'key': {'key': key, 'mods': mods, 'text': text, 'consumed_mods': '',
                                    'unshifted_codepoint': codepoint, 'composing': False, 'action': action}}
                for action in ('press', 'release')
            ])
            self.main_sent.clear()

        for width in (320, 375, 376, 390, 444):
            self.page.set_viewport_size({'width': width, 'height': 568})
            buttons = [esc, tab, enter, control, option, joy, trigger, keyboard]
            expect(main.get_by_role('button')).to_have_count(len(buttons))
            check_buttons(buttons)
            x = [button.bounding_box()['x'] for button in buttons]
            self.assertEqual(x, sorted(x))
        self.page.set_viewport_size({'width': 320, 'height': 568})
        self.main_sent.clear()
        expect(shift).to_have_count(0)
        for button in (tab, enter):
            icon = button.locator('svg')
            expect(icon).to_be_visible()
            expect(icon).to_have_attribute('aria-hidden', 'true')
            expect(button.locator('span')).to_be_hidden()
            bounds, glyph = button.bounding_box(), icon.bounding_box()
            for position, dimension in (('x', 'width'), ('y', 'height')):
                self.assertAlmostEqual(bounds[position] + bounds[dimension] / 2,
                                       glyph[position] + glyph[dimension] / 2, delta=0.5)
        expect(field).not_to_be_focused()
        tab.dispatch_event('pointerdown', {'pointerId': 1, 'pointerType': 'touch'})
        expect(tab).to_have_class('key-down')
        held_fill = tab.evaluate('key => getComputedStyle(key).backgroundColor')
        tab.dispatch_event('pointercancel', {'pointerId': 1})
        expect(tab).not_to_have_class('key-down')
        expect(tab).not_to_have_css('background-color', held_fill)
        tab.tap()
        assert_pair('tab')
        expect(field).not_to_be_focused()
        field.focus()
        expect(enter).to_have_css('color', tab.evaluate('key => getComputedStyle(key).color'))
        enter.tap()
        assert_pair('enter')
        for button in (control, option):
            button.tap()
            expect(button).to_have_attribute('aria-pressed', 'true')
        expect(control).to_have_css('background-color', held_fill)
        expect(field).to_be_focused()
        self.page.keyboard.insert_text('j')
        assert_pair('key_j', 'ctrl+alt', 'j', 106)
        expect(main.locator('[aria-pressed=true]')).to_have_count(0)

        trigger.tap()
        expect(trigger).to_have_attribute('aria-expanded', 'true')
        expect(field).to_be_focused()
        expect(hide).to_be_visible()
        expect(tray).to_be_hidden()
        expect(combos).to_be_hidden()
        expect(trigger).to_be_hidden()
        for label in ('Paste', 'More keys', 'Ctrl+C', 'Enter', 'PgUp', 'PgDn'):
            expect(main.get_by_role('button', name=label, exact=True)).to_have_count(0)

        home = main.get_by_role('button', name='Home', exact=True)
        end = main.get_by_role('button', name='End', exact=True)
        meta = main.get_by_role('button', name='Meta (Command)', exact=True)
        upper = main.get_by_role('button', name='Up', exact=True)
        left = main.get_by_role('button', name='Left', exact=True)
        down = main.get_by_role('button', name='Down', exact=True)
        right = main.get_by_role('button', name='Right', exact=True)
        for button, row_number, column in (
            (esc, '1', '1'), (tab, '1', '2'), (shift, '1', '3'), (home, '1', '4'),
            (control, '2', '1'), (option, '2', '2'), (meta, '2', '3'), (end, '2', '4'),
            (upper, '1', '2'), (hide, '1', '4'),
            (left, '2', '1'), (down, '2', '2'), (right, '2', '3'), (keyboard, '2', '4'),
        ):
            expect(button).to_have_css('grid-row-start', row_number)
            expect(button).to_have_css('grid-column-start', column)
        expect(tab.locator('svg')).to_be_visible()
        for button, glyph in ((shift, '⇧'), (control, '⌃'), (option, '⌥'), (meta, '⌘')):
            expect(button).to_have_css('font-size', '0px')
            self.assertIn(glyph, button.evaluate("key => getComputedStyle(key, '::after').content"))

        for width in (320, 390, 444):
            self.page.set_viewport_size({'width': width, 'height': 568})
            expect(main.get_by_role('button')).to_have_count(14)
            check_buttons(main.get_by_role('button').all())
            dismiss, kbd, arrow = hide.bounding_box(), keyboard.bounding_box(), right.bounding_box()
            self.assertEqual(dismiss['x'], kbd['x'])
            self.assertGreaterEqual(kbd['x'], arrow['x'] + arrow['width'])

        keyboard.tap()
        expect(field).not_to_be_focused()
        expect(hide).to_be_visible()
        keyboard.tap()
        expect(field).to_be_focused()

        for button, key in ((esc, 'escape'), (tab, 'tab'), (home, 'home'), (end, 'end')):
            button.tap()
            assert_pair(key)
        shift.tap()
        upper.tap()
        assert_pair('arrow_up', 'shift')
        expect(field).to_be_focused()

        for button in (control, option):
            button.tap()
            expect(button).to_have_attribute('aria-pressed', 'true')
            expect(button).to_have_css('background-color', held_fill)
        self.page.keyboard.insert_text('j')
        assert_pair('key_j', 'ctrl+alt', 'j', 106)
        expect(main.locator('[aria-pressed=true]')).to_have_count(0)
        meta.tap()
        self.page.keyboard.insert_text('j')
        assert_pair('key_j', 'super', '', 106)

        control.tap()
        hide.tap()
        expect(field).to_be_focused()
        expect(hide).to_have_count(0)
        expect(trigger).to_have_attribute('aria-expanded', 'false')
        self.assertLess(joy.bounding_box()['x'], trigger.bounding_box()['x'])
        self.assertLess(trigger.bounding_box()['x'], keyboard.bounding_box()['x'])
        expect(main.locator('[data-latch=ctrl]')).to_have_attribute('aria-pressed', 'false')

        keyboard.tap()
        expect(field).not_to_be_focused()
        trigger.tap()
        expect(hide).to_be_visible()
        expect(field).not_to_be_focused()
        hide.tap()
        expect(trigger).to_be_visible()
        expect(field).not_to_be_focused()
        keyboard.tap()
        expect(field).to_be_focused()

        trigger.press('Enter')
        expect(hide).to_be_focused()
        hide.press('Enter')
        expect(trigger).to_be_focused()
        expect(trigger).to_have_attribute('aria-expanded', 'false')

        trigger.tap()
        control.tap()
        self.sockets[0].send(json.dumps({'t': 'mode', 'rex_up': True, 'observe': True}))
        expect(hide).to_have_count(0)
        expect(trigger).to_be_disabled()
        self.assertEqual(self.input_frames(), [])

    def test_phone_picker_splits_and_opens_third_pane(self):
        self.enterContext(patch.dict(OUTPUT, b5=b'New shell ready\r\n'))
        self.start('phone', 390, 844)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        picker, menu = self.loc('#pane-picker'), self.loc('#pop')
        picker.tap()
        menu.get_by_role('menuitem', name='Split right', exact=True).tap()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        splits = [m for m in self.main_sent if m['t'] == 'split']
        self.assertEqual(splits, [{'t': 'split', 'session': 's1', 'block': 'b1', 'below': False}])

        sessions = deepcopy(SESSIONS)
        workbench = sessions[0]
        workbench['blocks'].append({'id': 'b5', 'label': 'Shell', 'window': 'w1'})
        window = workbench['windows'][0]
        window['focused'] = 'b5'
        window['panes'] = [
            {'b': 'b1', 'r': [0, 0, 0.25, 1]},
            {'b': 'b5', 'r': [0.25, 0, 0.25, 1]},
            {'b': 'b3', 'r': [0.5, 0, 0.5, 1]},
        ]
        self.sockets[0].send(json.dumps({'t': 'tree', 'sessions': sessions}))
        expect(self.loc('#term')).to_contain_text('New shell ready')
        expect(self.loc('#ph-tab')).to_have_text('Shell')
        expect(picker).to_have_accessible_name('Panes, 3 open')
        expect(picker.locator('#pane-count')).to_have_text('3')
        self.assertEqual([m['block'] for m in self.main_sent if m['t'] == 'open'], ['b1', 'b5'])

        picker.tap()
        expect(menu.get_by_role('menuitemradio')).to_have_count(3)
        expect(menu.get_by_role('menuitemradio', name='Shell', exact=True)).to_have_attribute('aria-checked', 'true')
        if os.getenv('RWEB_SCREENSHOTS'):
            expect(self.loc('#notice')).to_be_hidden(timeout=8000)
            self.shot('phone-pane-picker-three')
        menu.get_by_role('menuitemradio', name='Watcher', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('Watching source files')
        expect(self.loc('#ph-tab')).to_have_text('Watcher')
        picker.tap()
        expect(menu.get_by_role('menuitemradio', name='Watcher', exact=True)).to_have_attribute('aria-checked', 'true')
        menu.get_by_role('menuitemradio', name='Shell', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('New shell ready')
        expect(self.loc('#ph-tab')).to_have_text('Shell')
        picker.tap()
        menu.get_by_role('menuitem', name='Split below', exact=True).tap()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertEqual([m for m in self.main_sent if m['t'] == 'split'], splits + [
            {'t': 'split', 'session': 's1', 'block': 'b5', 'below': True},
        ])

    def test_phone_picker_view_only(self):
        self.start('phone', 390, 844, locked=True)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        picker, menu = self.loc('#pane-picker'), self.loc('#pop')
        picker.tap()
        expect(menu.get_by_role('menuitem', name='Split right', exact=True)).to_be_disabled()
        expect(menu.get_by_role('menuitem', name='Split below', exact=True)).to_be_disabled()
        expect(menu.get_by_role('menuitem', name='Manage pane…')).to_be_disabled()
        menu.get_by_role('menuitemradio', name='Watcher', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('Watching source files')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.assertFalse(any(m['t'] in ('focus_block', 'split') for m in self.main_sent))

    def test_tablet(self):
        self.start('tablet', 820, 1180)
        expect(self.loc('#list-tabs')).to_be_hidden()
        self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
        expect(self.loc('#pane')).to_be_visible()
        expect(self.loc('#menu')).to_have_attribute('aria-expanded', 'true')
        self.shot('tablet')
        self.loc('#menu').click()
        expect(self.loc('#menu')).to_have_attribute('aria-expanded', 'false')
        self.loc('#menu').click()
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#crumb-term')).to_have_text('Editor')

    def test_locked_split(self):
        self.start('desktop', 1440, 900, locked=True)
        expect(self.loc('#new-session')).to_be_disabled()
        expect(self.loc('#list-eye')).to_be_disabled()
        expect(self.loc('#banner')).to_contain_text('locked by the server')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#term')).to_contain_text('git status')
        expect(self.loc('.pview')).to_contain_text('Watching source files')
        expect(self.loc('#stage .phdr')).to_have_count(2)
        self.assertIn({'t': 'pane'}, self.sent)
        self.drag_build(preview=False)
        self.assertFalse(any(m['t'] in ('move_pane', 'move_tab') for m in self.sent))
        self.loc('.pcover').click()
        expect(self.loc('#term')).to_contain_text('Watching source files')
        expect(self.loc('.pview')).to_contain_text('git status')
        expect(self.loc('#crumb-term')).to_have_text('Watcher')
        ta = self.loc('#term textarea')
        ta.focus()
        self.page.keyboard.type('x')
        for letter in ('w', 'u', 'c'):
            self.chord(ta, letter, ctrlKey=True)
        self.page.evaluate("testClip.text = 'locked paste'")
        self.chord(ta, 'v', ctrlKey=True, shiftKey=True)
        self.native_paste(ta, 'locked event')
        self.assertEqual(self.input_frames(), [])
        self.loc('#more').click()
        expect(self.loc('#pop-paste')).to_be_disabled()
        self.page.get_by_role('tab', name='Terminal').click()
        expect(self.page.get_by_role('button', name='Key combinations', exact=True)).to_be_disabled()
        self.loc('#pop-settings').click()
        expect(self.loc('#pop-ro')).to_be_disabled()
        self.assertFalse({'key', 'text', 'paste', 'focus_block', 'observe'} & {m['t'] for m in self.sent})

    def drag_build(self, *, preview, cancel=False):
        tab = self.loc('#tabs').get_by_role('button', name='Build', exact=True).bounding_box()
        target = self.loc('#term').bounding_box()
        mouse = self.page.mouse
        mouse.move(tab['x'] + tab['width'] / 2, tab['y'] + tab['height'] / 2)
        mouse.down()
        try:
            y = target['y'] + target['height'] / 2
            mouse.move(target['x'] + target['width'] - 6, y, steps=12)
            zone = self.loc('#stage .tab-dropzone')
            if preview:
                expect(zone.locator('.drop-caption')).to_have_text('Split right')
                if not cancel:
                    self.shot('split-preview')
            else:
                expect(zone).to_be_hidden()
            if cancel:
                mouse.move(target['x'] + target['width'] / 2, y, steps=6)
                expect(zone).to_be_hidden()
        finally:
            mouse.up()
        expect(zone).to_be_hidden()

    def test_drag_tab_to_split(self):
        self.start('desktop', 1440, 900, separate_tabs=True)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        expect(self.loc('#term')).to_contain_text('git status')
        expect(self.loc('.pview')).to_have_count(0)
        expect(self.loc('#tabs .split-tabs')).to_have_count(0)
        self.drag_build(preview=True, cancel=True)
        self.assertNotIn('move_pane', [m['t'] for m in self.sent])
        self.drag_build(preview=True)
        expect(self.loc('#term.rweb-wterm')).to_contain_text('git status')
        expect(self.loc('.pview[data-b="b2"] .rweb-wterm')).to_contain_text('All tests passed')
        expect(self.loc('#crumb-term')).to_have_text('Editor')
        group = self.page.get_by_role('group', name='Split view, 2 panes')
        expect(group.locator('.split-tag')).to_be_visible()
        expect(group.locator('.split-tag')).to_have_text('')
        expect(group.get_by_role('button', name='Editor')).to_have_attribute('aria-current', 'true')
        expect(group.get_by_role('button', name='Build')).to_be_visible()
        expect(self.page.get_by_role('separator', name='')).to_have_attribute('aria-orientation', 'vertical')
        header = self.loc('.phdr.focused')
        header.hover()
        bar, button = header.bounding_box(), header.locator('.pbig').bounding_box()
        self.assertGreaterEqual(button['y'], bar['y'])
        self.assertLessEqual(button['y'] + button['height'], bar['y'] + bar['height'])
        self.page.mouse.move(0, 0)
        self.assertEqual([m for m in self.sent if m['t'] == 'move_pane'], [MOVE_BUILD])
        self.assertFalse(any(m['t'] in ('new_session', 'move_tab', 'new_terminal', 'split') for m in self.sent))
        # The read-only pane socket must open Build, but the user's terminal stays on Editor.
        self.assertEqual([m['block'] for m in self.main_sent if m['t'] == 'open'], ['b1'])
        group.get_by_role('button', name='Build').click()
        expect(group.get_by_role('button', name='Build')).to_have_attribute('aria-current', 'true')
        self.page.get_by_role('button', name='Manage pane', exact=True).click()
        expect(self.page.get_by_role('menuitem', name='Split right')).to_be_visible()

    def chord(self, target, letter, **mods):
        # Test delivery to the renderer, not the OS/browser's reserved-shortcut policy.
        # Untrusted events also cannot invoke the host's default copy or paste action.
        for event in ('keydown', 'keyup'):
            result = target.evaluate('''(el, init) => el.dispatchEvent(new KeyboardEvent(init.type, {
                bubbles: true, cancelable: true, ...init,
            }))''', {'type': event, 'key': letter, 'code': 'Key' + letter.upper(),
                     'keyCode': ord(letter.upper()), **mods})
            if event == 'keydown':
                allow_default = result
        return allow_default

    def native_paste(self, target, text):
        target.evaluate('''(el, text) => {
            const data = new DataTransfer(); data.setData('text/plain', text);
            const event = new Event('paste', {bubbles: true, cancelable: true});
            Object.defineProperty(event, 'clipboardData', {value: data}); el.dispatchEvent(event);
        }''', text)

    def input_frames(self):
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        return [m for m in self.main_sent if m['t'] in ('key', 'in', 'paste')]

    def assert_ctrl_pair(self, letter, text):
        frames = self.input_frames()
        self.assertEqual([m['t'] for m in frames], ['key', 'key'], frames)
        self.assertEqual([(m['key']['key'], m['key']['mods'], m['key']['action'], m['key']['text'])
                          for m in frames], [('key_' + letter, 'ctrl', action, text) for action in ('press', 'release')])
        self.assertEqual([m['key']['unshifted_codepoint'] for m in frames], [ord(letter)] * 2)
        self.main_sent.clear()

    def select_make(self, xterm):
        if xterm:
            # xterm owns its selection, independent of window.getSelection(). Double-click
            # the word at columns 3-6 of the first row ("$ make check").
            screen = self.loc('#term .xterm-screen').bounding_box()
            self.page.mouse.dblclick(screen['x'] + 3.5 * screen['width'] / 56,
                                     screen['y'] + 0.5 * screen['height'] / 24)
        else:
            # Use a range in wterm's rendered text, not in the hidden input box.
            self.loc('#term .term-row').first.evaluate('''row => {
                const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
                for (let node; (node = walker.nextNode());) {
                    const i = node.textContent.indexOf('make');
                    if (i < 0) continue;
                    const range = document.createRange();
                    range.setStart(node, i); range.setEnd(node, i + 4);
                    getSelection().removeAllRanges(); getSelection().addRange(range); return;
                }
                throw Error('make not found in rendered row: ' + row.textContent);
            }''')

    def keyboard_cases(self, *, xterm):
        self.start('desktop', 1360, 900, xterm=xterm, platform='Linux x86_64' if xterm else 'MacIntel')
        self.loc('#tree').get_by_role('button', name='Build', exact=True).click()
        expect(self.loc('#pane')).to_be_visible()
        ta = self.loc('#term textarea')
        ta.focus()
        expect(ta).to_be_focused()
        for letter in ('w', 'u', 'c', 'i'):
            with self.subTest(ctrl=letter):
                self.chord(ta, letter, ctrlKey=True)
                self.assert_ctrl_pair(letter, letter)
        self.loc('#more').click()
        self.page.get_by_role('tab', name='Terminal').click()
        self.page.get_by_role('button', name='Key combinations', exact=True).click()
        ctrl = self.loc('#key-combos [data-latch=ctrl]')
        for letter in ('w', 'u'):
            ctrl.press('Enter')
            expect(ctrl).to_have_attribute('aria-pressed', 'true')
            ta.focus()
            self.chord(ta, letter)
            self.assert_ctrl_pair(letter, letter)
            expect(ctrl).to_have_attribute('aria-pressed', 'false')

        ta.focus()
        for mods in ({'metaKey': True}, {'ctrlKey': True}, {'ctrlKey': True, 'shiftKey': True}):
            with self.subTest(copy=mods):
                self.page.evaluate('testClip.writes = []')
                self.select_make(xterm)
                self.chord(ta, 'c', **mods)
                self.assertEqual(self.page.evaluate('testClip.writes'), ['make'])
                self.assertEqual(self.input_frames(), [])

        self.page.evaluate('s => { testClip.text = s }', 'sample\x1b\x04\x9btext')
        self.chord(ta, 'v', ctrlKey=True, shiftKey=True)
        self.assertEqual(self.input_frames(), [{'t': 'paste', 'd': 'sampletext', 'session': 's1', 'block': 'b2'}])
        self.assertEqual(self.page.evaluate('testClip.reads'), 1)
        self.main_sent.clear()

        # Native Cmd+V (Ctrl+V off Mac) does not ask clipboard permission. An untrusted
        # key has no browser default action, so supply the paste event separately.
        mods = {'ctrlKey': True} if xterm else {'metaKey': True}
        self.assertTrue(self.chord(ta, 'v', **mods), 'native paste default was prevented')
        self.assertEqual(self.input_frames(), [])
        self.assertEqual(self.page.evaluate('testClip.reads'), 1)
        self.native_paste(ta, 'native\x1b\x04\x9bpaste')
        self.assertEqual(self.input_frames(), [{'t': 'paste', 'd': 'nativepaste', 'session': 's1', 'block': 'b2'}])
        self.main_sent.clear()

        for field in ('#list-search', '#dlg-input'):
            if field == '#dlg-input':
                self.loc('#new-session').click()
            field = self.loc(field)
            field.focus()
            for letter in ('w', 'u', 'c', 'v'):
                self.chord(field, letter, ctrlKey=True)
            self.chord(field, 'v', ctrlKey=True, shiftKey=True)
            self.native_paste(field, 'field only')
            self.assertEqual(self.input_frames(), [])
            self.assertEqual(self.page.evaluate('testClip.reads'), 1)
        self.loc('#dlg-cancel').click()

    def test_wterm_keyboard_clipboard(self):
        self.keyboard_cases(xterm=False)

    def test_xterm_keyboard_clipboard(self):
        self.keyboard_cases(xterm=True)

    def test_desktop_search(self):
        self.start('desktop', 1360, 900, xterm=True)
        tree, search = self.loc('#tree'), self.loc('#list-search')
        search.fill('Build')
        expect(tree).to_contain_text('Build')
        expect(tree).not_to_contain_text('Editor')
        search.fill('no such terminal')
        expect(tree.get_by_role('button')).to_have_count(0)
        search.fill('')
        expect(tree.get_by_role('button', name='Editor', exact=True)).to_be_visible()


if __name__ == '__main__':
    unittest.main(verbosity=2)
