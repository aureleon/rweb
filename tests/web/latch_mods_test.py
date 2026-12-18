"""A modifier latched (or held) on the key bar applies to the next key from any keyboard.

A phone's soft keyboard reports a real key code on current browsers (Safari, Chrome), so the key
event path -- not the input event's `applyLatched` -- is where the latch has to land. Older webkits
report keyCode 229 / no code, which takes the input-event path; both must send the latched chord.

Run with: /root/repos/rweb-fork/.venv/bin/python tests/web/latch_mods_test.py
"""
import unittest

from playwright.sync_api import expect

import layout_test as fixture


class LatchModsTest(fixture.WorkspaceFixture):
    def open_term(self, xterm=False):
        self.start('phone', 390, 900, xterm=xterm)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).tap()
        expect(self.loc('#term')).to_contain_text('git status')

    def tap_latches(self):
        self.loc('#keys [data-latch="ctrl"]').tap()
        self.loc('#keys [data-latch="alt"]').tap()
        for m in ('ctrl', 'alt'):
            expect(self.loc(f'#keys [data-latch="{m}"]')).to_have_attribute('aria-pressed', 'true')

    def frames(self):
        self.page.evaluate('() => new Promise(requestAnimationFrame)')
        return [m for m in self.main_sent if m['t'] in ('key', 'in', 'paste')]

    def soft_keyboard_j(self):
        """The iOS-style soft keyboard: keydown with no code and keyCode 229, then an input event."""
        ta = self.loc('#term textarea')
        ta.focus()
        ta.evaluate('''el => el.dispatchEvent(new KeyboardEvent('keydown', {
            bubbles: true, cancelable: true, key: 'j', code: '', keyCode: 229,
        }))''')
        ta.evaluate('''el => { el.value = 'j'; el.dispatchEvent(new InputEvent('input', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: 'j',
        })); }''')

    def test_latched_ctrl_alt_j_real_key_codes_wterm(self):
        """The phone case: current Safari/Chrome report a real code, so the key event carries the latch."""
        self.open_term()
        self.tap_latches()
        self.loc('#term textarea').focus()
        self.page.keyboard.type('j')
        frames = self.frames()
        self.assertEqual([m['t'] for m in frames], ['key', 'key'], frames)
        for m in frames:
            self.assertEqual(m['key']['key'], 'key_j', m)
            self.assertEqual(m['key']['mods'], 'ctrl+alt', m)
        self.assertEqual(frames[1]['key']['action'], 'release', frames)
        # The latch is spent: the next plain key is plain again.
        for m in ('ctrl', 'alt'):
            expect(self.loc(f'#keys [data-latch="{m}"]')).to_have_attribute('aria-pressed', 'false')

    def test_latched_ctrl_alt_j_real_key_codes_xterm(self):
        self.open_term(xterm=True)
        self.tap_latches()
        self.loc('#term textarea').focus()
        self.page.keyboard.type('j')
        frames = self.frames()
        self.assertTrue(frames and frames[0]['t'] == 'key', frames)
        self.assertEqual(frames[0]['key']['mods'], 'ctrl+alt', frames)

    def test_latched_ctrl_alt_j_soft_key_codes(self):
        """The legacy webkit case: keyCode 229 plus an input event still carries the latch."""
        self.open_term()
        self.tap_latches()
        self.soft_keyboard_j()
        frames = self.frames()
        self.assertEqual([m['t'] for m in frames], ['key', 'key'], frames)
        self.assertEqual(frames[0]['key']['mods'], 'ctrl+alt', frames)
        self.assertEqual(frames[1]['key']['action'], 'release', frames)

    def test_unlatched_j_is_unchanged(self):
        self.open_term()
        self.loc('#term textarea').focus()
        self.page.keyboard.type('j')
        frames = self.frames()
        self.assertEqual([m['t'] for m in frames], ['key', 'key'], frames)
        self.assertEqual(frames[0]['key']['mods'], '', frames)
        self.assertEqual(frames[0]['key']['text'], 'j', frames)

    def test_latch_survives_focusing_the_terminal(self):
        """Tapping the terminal to raise the keyboard must not drop the latch."""
        self.open_term()
        self.tap_latches()
        self.loc('#term').tap()
        for m in ('ctrl', 'alt'):
            expect(self.loc(f'#keys [data-latch="{m}"]')).to_have_attribute('aria-pressed', 'true')
        self.soft_keyboard_j()
        frames = self.frames()
        self.assertEqual([m['t'] for m in frames], ['key', 'key'], frames)
        self.assertEqual(frames[0]['key']['mods'], 'ctrl+alt', frames)


if __name__ == '__main__':
    unittest.main(verbosity=2)
