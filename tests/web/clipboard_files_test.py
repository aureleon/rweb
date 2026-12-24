"""Synthetic clipboard and file transfer tests. Run with python3 -B tests/web/clipboard_files_test.py."""
import unittest

import layout_test as fixture
from playwright.sync_api import expect


class ClipboardFilesTest(unittest.TestCase):
    setUpClass = classmethod(fixture.LayoutTest.setUpClass.__func__)
    start = fixture.LayoutTest.start
    chord = fixture.LayoutTest.chord
    input_frames = fixture.LayoutTest.input_frames
    tearDown = fixture.LayoutTest.tearDown

    def setUp(self):
        self.start('desktop', 1360, 900)
        self.open_terminal('Build')

    def open_terminal(self, name):
        self.loc('#tree').get_by_role('button', name=name, exact=True).click()
        self.page.wait_for_function('rweb.state.opened')

    def feed(self, **msg):
        self.page.evaluate('m => rweb.state.ws.dispatchEvent(new MessageEvent("message", {data: JSON.stringify(m)}))', msg)

    def mode(self, observe=False):
        self.feed(t='mode', upload=True, download=True, observe=observe, locked=False, rex_up=True)

    def tool(self, selector):
        self.loc('#more').click()
        if selector == '#pop-dl':
            self.page.get_by_role('tab', name='Files').click()
        self.loc(selector).click()

    def test_pointer_selection(self):
        row = self.loc('#term .term-row').first
        expect(row).to_contain_text('make check')
        rect = row.evaluate('''row => {
            const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
            for (let n; n = w.nextNode();) {
                const i = n.textContent.indexOf('make'); if (i < 0) continue;
                const r = new Range(); r.setStart(n, i); r.setEnd(n, i + 4);
                return r.getBoundingClientRect().toJSON();
            }
        }''')
        x, y = rect['x'], rect['y'] + rect['height'] / 2
        self.page.mouse.move(x + 1, y)
        self.page.mouse.down()
        self.page.mouse.move(x + rect['width'] - 1, y, steps=12)
        self.page.mouse.up()
        expect(self.loc('body')).to_be_focused()
        for mods in ({'ctrlKey': True, 'shiftKey': True}, {'ctrlKey': True}, {'metaKey': True}):
            self.assertFalse(self.chord(self.loc('body'), 'c', **mods))
        self.assertEqual(self.page.evaluate('testClip.writes'), ['make'] * 3)
        self.assertEqual(self.input_frames(), [])
        self.loc('#crumb-term').evaluate('el => getSelection().extend(el, 0)')
        self.assertTrue(self.chord(self.loc('body'), 'c', ctrlKey=True, shiftKey=True))
        self.loc('#crumb-term').evaluate('el => getSelection().selectAllChildren(el)')
        self.assertTrue(self.chord(self.loc('body'), 'c', ctrlKey=True, shiftKey=True))
        self.assertEqual(self.page.evaluate('testClip.writes'), ['make'] * 3)

    def test_copy_range_and_legacy_fallback(self):
        self.tool('#pop-copy')
        self.feed(t='text', text='one\ntwo\nthree', truncated=False)
        box = self.loc('#copytext')
        expect(box).to_be_focused()
        box.press('End')
        box.press('Shift+ArrowUp')
        expect(self.loc('#copy-sel')).to_have_text('Copy 2 lines')
        self.page.evaluate("navigator.clipboard.writeText = async () => {throw Error('denied')}; void 0")
        self.loc('#copy-sel').click()
        self.assertEqual(self.page.evaluate('testClip.writes'), ['two\nthree'])
        # Simulate a browser that cannot focus the temporary textarea. Do not
        # invoke the legacy copy command on whatever else happens to be selected.
        self.page.evaluate('HTMLTextAreaElement.prototype.focus = () => {}; HTMLTextAreaElement.prototype.select = () => {}; void 0')
        self.loc('#copy-all').click()
        expect(self.loc('#notice')).to_contain_text('Could not copy')
        self.assertEqual(self.page.evaluate('testClip.writes'), ['two\nthree'])

    def pick(self, *names):
        self.loc('#more').click()
        self.page.get_by_role('tab', name='Files').click()
        with self.page.expect_file_chooser() as chooser:
            self.loc('#pop-ul').click()
        chooser.value.set_files([{'name': n, 'mimeType': 'text/plain', 'buffer': b'fixture'} for n in names])

    def names(self):
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        return [m['name'] for m in self.main_sent if m['t'] == 'ul']

    def test_paste_reads_plain_text_blob(self):
        self.page.evaluate('''navigator.clipboard.read = async () => [{types: ['text/plain'],
            getType: async () => new Blob(['fixture text'], {type: 'text/plain'})}]; void 0''')
        self.tool('#pop-paste')
        self.page.wait_for_function('rweb.state.lastKeyAt > 0')
        self.assertEqual([m['d'] for m in self.input_frames() if m['t'] == 'paste'], ['fixture text'])

    def test_image_waits_for_original_view(self):
        self.mode()
        self.page.evaluate('''navigator.clipboard.read = async () => [{types: ['image/png'],
            getType: () => new Promise(ok => window.finishImage = () => ok(new Blob(['fixture'], {type:'image/png'})))}]; void 0''')
        self.tool('#pop-paste')
        self.page.wait_for_function('typeof finishImage === "function"')
        self.open_terminal('Editor')
        self.page.evaluate('finishImage()')
        self.assertEqual(self.names(), [])
        self.tool('#pop-paste')
        self.page.evaluate('finishImage()')
        self.assertRegex(self.names()[0], r'^clipboard-.*\.png$')

    def test_pasted_image_ignores_the_browser_generic_name(self):
        # Chrome hands a pasted clipboard image the name `image.png`; the bridge's collision
        # avoidance would then stack `image (1).png` and friends. A paste gets the timestamp.
        self.mode()
        paste = lambda name: self.page.evaluate('''name => {
            const dt = new DataTransfer();
            dt.items.add(new File(['fixture'], name, {type: 'image/png'}));
            document.getElementById('term').dispatchEvent(
                new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true}));
        }''', name)
        paste('image.png')
        self.assertRegex(self.names()[0], r'^clipboard-\d{4}-\d{2}-\d{2}-\d{6}\.png$')

    def test_cancel_uploads_during_put(self):
        self.mode()
        self.page.evaluate('''window.XMLHttpRequest = class {
            upload = {}; open() {} send() {window.failPut = () => this.onerror()}
        }; void 0''')
        self.pick('first', 'queued')
        self.feed(t='xfer', kind='upload', token='0' * 32)
        self.mode(True)
        expect(self.loc('#notice')).to_contain_text('current upload can finish')
        self.mode(False)
        self.page.evaluate('failPut()')
        self.pick('fresh')
        self.assertEqual(self.names(), ['first', 'fresh'])

    def test_cancel_upload_retry(self):
        self.mode()
        self.pick('first', 'queued')
        self.feed(t='error', **{'for': 'ul', 'rate': True, 'msg': 'busy'})
        self.mode(True)
        self.mode(False)
        self.pick('fresh')
        self.assertEqual(self.names(), ['first', 'fresh'])

    def test_cancel_outstanding_token(self):
        self.mode()
        self.pick('old')
        self.mode(True)
        self.mode(False)
        self.pick('fresh')
        self.assertEqual(self.names(), ['old'])
        self.feed(t='xfer', kind='upload', token='0' * 32)
        self.assertEqual(self.names(), ['old', 'fresh'])

    def test_listing_reopen_and_navigation(self):
        self.mode()
        self.tool('#pop-dl')
        self.feed(t='ls', path='/build', entries=[{'n': 'old.log', 'd': False}], status='ok')
        expect(self.loc('.xf-row')).to_contain_text('old.log')
        self.loc('#xf-home').click()
        expect(self.loc('.xf-row')).to_have_count(0)
        expect(self.loc('#xf-path')).to_be_empty()
        self.loc('#xf-close').click()
        self.open_terminal('Editor')
        self.tool('#pop-dl')
        expect(self.loc('.xf-row')).to_have_count(0)
        self.feed(t='ls', path='/old-home', entries=[{'n': 'late.log', 'd': False}], status='ok')
        expect(self.loc('#xf-list')).to_have_attribute('aria-busy', 'true')
        expect(self.loc('.xf-row')).to_have_count(0)
        self.feed(t='ls', path='/editor', entries=[{'n': 'new.log', 'd': False}], status='ok')
        self.loc('.xf-row').click()
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        self.assertEqual([m for m in self.main_sent if m['t'] == 'dl'],
                         [{'t': 'dl', 'session': 's1', 'block': 'b1', 'path': '/editor/new.log'}])


if __name__ == '__main__':
    unittest.main()
