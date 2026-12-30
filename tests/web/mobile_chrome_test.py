"""Phone terminal chrome and the workspace selector, using synthetic hosts and pane status."""
import copy
import json
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class MobileChromeTest(fixture.WorkspaceFixture):
    def feed(self, **message):
        self.sockets[0].send(json.dumps(message))

    def hosts(self, view):
        widths = {'phone': 390, 'tablet': 900, 'desktop': 1360}
        self.start(view, widths[view], 900)
        sessions = []
        for host in ('studio', 'builder'):
            session = copy.deepcopy(fixture.SESSIONS[0])
            session.update(id=host + ':s1', host=host)
            session['windows'][0]['label'] = 'Editor and Watcher tools'
            sessions.append(session)
        self.feed(t='tree', hosts=[
            {'name': 'studio', 'down': False},
            {'name': 'builder', 'down': False},
            {'name': 'spare', 'down': True},
        ], sessions=sessions)
        expect(self.loc('#browse-host')).to_have_text('studio')

    def test_phone_terminal_subtitle_and_status(self):
        self.hosts('phone')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        expect(self.loc('#ph-host')).to_have_text('studio')
        expect(self.loc('#ph-ses')).to_have_text('Workbench')
        expect(self.loc('#ph-title .terminal-context')).not_to_contain_text('Editor and Watcher tools')
        expect(self.loc('#dot')).to_be_hidden()
        phone_status = self.loc('#ph-tab + #ph-status')
        expect(phone_status).to_have_count(1)
        self.feed(t='attention', items=[], statuses=[
            {'session': 'studio:s1', 'block': 'b3', 'state': 'failed', 'exit_code': 1},
        ])
        expect(phone_status).to_be_hidden()
        self.feed(t='alert', session='studio:s1', block='b1', kind='bell')
        expect(self.loc('#notice')).to_be_visible()
        expect(phone_status).to_be_hidden()
        self.feed(t='attention', items=[], statuses=[
            {'session': 'studio:s1', 'block': 'b1', 'state': 'working'},
        ])
        expect(phone_status.locator('.sdot.working')).to_be_visible()
        expect(phone_status).to_have_accessible_name('Working')
        name, status = self.loc('#ph-tab').bounding_box(), phone_status.bounding_box()
        self.assertAlmostEqual(status['x'] - name['x'] - name['width'], 6, delta=1)
        self.assertAlmostEqual(status['y'] + status['height'] / 2, name['y'] + name['height'] / 2, delta=1)
        if self.page.locator('#notice').is_visible():
            expect(self.loc('#notice')).to_be_hidden(timeout=8000)
        self.shot('phone-pane-status-header')
        picker = self.loc('#pane-picker')
        picker.tap()
        expect(self.loc('#pop')).to_be_visible()
        self.feed(t='rex', up=False)
        expect(self.loc('#pop')).to_be_hidden()
        expect(picker).to_be_disabled()
        expect(phone_status).to_be_hidden()
        expect(self.loc('#banner')).to_contain_text('Rex is not reachable')

    def check_selector(self, view):
        self.hosts(view)
        if view != 'phone':
            expect(self.loc('#dot')).to_be_visible()
            expect(self.loc('#ph-status')).to_be_hidden()
        trigger = self.loc('#host-picker')
        expect(trigger.locator('svg')).to_have_attribute('aria-label', 'Local Rex')
        self.assertTrue(self.loc('#browse-host').evaluate('(label) => label.scrollWidth <= label.clientWidth'))
        if view != 'desktop':
            self.assertGreaterEqual(trigger.bounding_box()['height'], 44)
        trigger.click()
        menu = self.loc('#pop')
        choices = menu.get_by_role('menuitemradio')
        expect(choices).to_have_count(3)
        expect(menu.locator('.host-choice-name')).to_have_text(['studio', 'builder', 'spare'])
        expect(choices.nth(0).get_by_role('img', name='Local Rex')).to_be_visible()
        expect(choices.nth(1).get_by_role('img', name='Remote host')).to_be_visible()
        expect(choices.nth(2).get_by_role('img', name='Offline')).to_be_visible()
        expect(choices.nth(0)).to_have_attribute('aria-checked', 'true')
        self.assertLess(menu.bounding_box()['width'], 230)
        if view != 'desktop':
            self.assertGreaterEqual(choices.nth(0).bounding_box()['height'], 44)
        expect(self.loc('#notice')).to_be_hidden(timeout=8000)
        self.shot(f'{view}-workspace-picker')
        choices.nth(1).click()
        expect(menu).to_be_hidden()
        expect(trigger).to_have_accessible_name('Switch host: builder')
        expect(trigger.locator('svg')).to_have_attribute('aria-label', 'Remote host')
        expect(self.loc('#new-session')).to_have_accessible_name('New session on builder')
        trigger.click()
        expect(choices.nth(1)).to_have_attribute('aria-checked', 'true')

    def test_phone_workspace_selector(self):
        self.check_selector('phone')

    def test_tablet_workspace_selector(self):
        self.check_selector('tablet')

    def test_desktop_workspace_selector(self):
        self.check_selector('desktop')

    def test_blur_mid_drag_releases_the_joystick(self):
        # A window blur cancels key-bar pointers; the joystick keeps its own state and used to
        # keep repeating arrows into a window that no longer had focus.
        self.hosts('phone')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        joy = self.loc('#joy').bounding_box()
        cx, cy = joy['x'] + joy['width'] / 2, joy['y'] + joy['height'] / 2
        cdp = self.page.context.new_cdp_session(self.page)
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': cx, 'y': cy}]})
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [{'x': cx, 'y': cy - 20}]})
        self.page.wait_for_timeout(500)                     # repeats flowing
        def frames():
            self.page.evaluate('() => new Promise(requestAnimationFrame)')
            return [m['key']['action'] for m in self.main_sent if m['t'] == 'key']
        before = frames()
        self.page.evaluate("() => window.dispatchEvent(new Event('blur'))")
        self.page.wait_for_timeout(400)
        after = frames()
        self.assertEqual(after[len(before):], ['release'])
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})

    def test_viewport_height_waits_for_a_held_key_gesture(self):
        # The soft keyboard reflows the page as it opens or closes. Reflowing under a pressed
        # control moves it out from the finger: the key bar tap gets cancelled and the captured
        # joystick reads the moved centre as a drag into a wrong arrow. Hold --vh until the
        # gesture ends, then catch up.
        self.hosts('phone')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        self.page.set_viewport_size({'width': 390, 'height': 544})   # the soft keyboard is open
        self.page.wait_for_timeout(250)
        joy = self.loc('#joy').bounding_box()
        cx, cy = joy['x'] + joy['width'] / 2, joy['y'] + joy['height'] / 2
        cdp = self.page.context.new_cdp_session(self.page)
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': cx, 'y': cy}]})
        self.page.wait_for_timeout(120)
        held = self.page.evaluate("() => document.documentElement.style.getPropertyValue('--vh')")
        self.page.set_viewport_size({'width': 390, 'height': 844})   # keyboard closes mid-gesture
        self.page.wait_for_timeout(300)
        during = self.page.evaluate("() => document.documentElement.style.getPropertyValue('--vh')")
        self.assertEqual(during, held)
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        self.page.wait_for_timeout(250)
        after = self.page.evaluate("() => document.documentElement.style.getPropertyValue('--vh')")
        self.assertNotEqual(after, held)

    def test_lost_pointerup_does_not_leave_a_key_held(self):
        # A release that never reaches the page must not keep the key down and --vh frozen.
        self.hosts('phone')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        tab = self.loc('#keys button[data-tab]')
        cdp = self.page.context.new_cdp_session(self.page)
        vh = "() => document.documentElement.style.getPropertyValue('--vh')"
        self.page.evaluate("""() => { window.swallow = e => e.stopPropagation();
            window.addEventListener('pointerup', window.swallow, true);
            window.addEventListener('pointercancel', window.swallow, true); }""")
        for ends in (True, False):
            with self.subTest(touchend=ends):
                self.page.set_viewport_size({'width': 390, 'height': 544})
                self.page.wait_for_timeout(250)
                box = tab.bounding_box()
                point = {'x': box['x'] + box['width'] / 2, 'y': box['y'] + box['height'] / 2}
                if ends:        # the browser ends the touch but the pointerup is lost
                    cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [point]})
                else:           # nothing ends it: the next touch must clear it
                    tab.dispatch_event('pointerdown', {'pointerId': 999, 'pointerType': 'touch', 'bubbles': True})
                expect(self.loc('#keys .key-down')).to_have_count(1)
                self.page.set_viewport_size({'width': 390, 'height': 844})
                self.page.wait_for_timeout(250)
                self.assertEqual(self.page.evaluate(vh), '544px')
                if ends:
                    cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
                else:
                    self.loc('#ph-title').dispatch_event('pointerdown', {'pointerId': 1000, 'pointerType': 'touch', 'isPrimary': True, 'bubbles': True})
                self.page.wait_for_timeout(250)
                self.assertEqual(self.page.evaluate(vh), '844px')
                expect(self.loc('#keys .key-down')).to_have_count(0)

    def test_lost_release_does_not_leave_the_joystick_held(self):
        self.hosts('phone')
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')
        vh = "() => document.documentElement.style.getPropertyValue('--vh')"
        self.page.set_viewport_size({'width': 390, 'height': 544})
        self.page.wait_for_timeout(250)
        # A press with no release, as when the phone drops it; then the next touch elsewhere.
        self.loc('#joy').dispatch_event('pointerdown', {'pointerId': 999, 'pointerType': 'touch', 'bubbles': True})
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.wait_for_timeout(250)
        self.assertEqual(self.page.evaluate(vh), '544px')
        self.loc('#ph-title').dispatch_event('pointerdown', {'pointerId': 1000, 'pointerType': 'touch', 'isPrimary': True, 'bubbles': True})
        self.page.wait_for_timeout(250)
        self.assertEqual(self.page.evaluate(vh), '844px')
        expect(self.loc('#joy.active')).to_have_count(0)


if __name__ == '__main__':
    unittest.main()
