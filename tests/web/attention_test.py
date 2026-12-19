"""Synthetic status and host identity checks. Run with python3 -B tests/web/attention_test.py."""
import json
import re
import unittest

from playwright.sync_api import expect
from layout_test import WorkspaceFixture


class AttentionTest(WorkspaceFixture):
    def frame(self, **data):
        self.sockets[0].send(json.dumps(data))

    def test_reconcile_without_notifications(self):
        self.start('desktop', 1360, 900)
        # Let transient notifications remain visible without counting as blocked work.
        self.frame(t='alert', session='s1', block='b3', kind='bell')
        expect(self.loc('#notice')).to_contain_text('bell', ignore_case=True)
        self.loc('#attention-toggle').click()
        self.frame(t='attention', pending=True, items=[])
        expect(self.loc('#attention-list')).to_contain_text('Waiting for pane status')
        self.frame(t='attention', truncated=True, items=[])
        expect(self.loc('#attention-list')).to_contain_text('part of this workspace')
        self.frame(t='attention', items=[{'session': 's1', 'block': 'b1', 'kind': 'blocked',
                                         'detail': 'permission', 'msg': 'Review build plan'}])
        expect(self.loc('#attention-count')).to_have_text('1')
        row = self.loc('#attention-list').get_by_role('button', name=re.compile('Editor'))
        expect(row).to_contain_text('Permission needed: Review build plan')
        expect(self.loc('#attention-list')).not_to_contain_text('Unit tests')
        expect(self.loc('#notice')).not_to_contain_text('Review build plan')
        row.click()
        expect(self.loc('#term')).to_contain_text('git status')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.loc('#term textarea').press('ArrowLeft')
        expect(self.loc('#attention-count')).to_have_text('1')
        self.frame(t='alert', session='s1', block='b1', kind='notify', title='Background notification')
        expect(row).to_contain_text('Review build plan')
        self.frame(t='alert', session='s1', block='b1', kind='clear')
        # A live removal concerns one status record. Another record may still be blocked.
        expect(row).to_contain_text('Review build plan')
        self.frame(t='attention', items=[])
        expect(self.loc('#attention-toggle')).to_be_hidden()
        expect(self.loc('#tree')).to_be_hidden()
        expect(self.loc('#attention-list')).to_contain_text('All caught up.')
        self.page.get_by_role('button', name='Show all sessions').click()
        expect(self.loc('#tree')).to_be_visible()
        expect(self.loc('#attention-toggle')).to_be_hidden()
        self.frame(t='alert', session='s1', block='b3', kind='bell')
        expect(self.loc('#attention-toggle')).to_be_hidden()
        self.frame(t='attention', items=[dict(session='s1', block='b1', kind='blocked')])
        expect(self.loc('#attention-toggle')).to_be_visible()
        expect(self.loc('#attention-count')).to_have_text('1')

    def test_attention_opens_the_named_pane(self):
        self.start('desktop', 1360, 900)
        self.loc('#tree').get_by_role('button', name='Editor', exact=True).click()
        self.frame(t='attention', items=[
            {'session': 's1', 'block': 'b3', 'kind': 'blocked', 'detail': 'question', 'msg': 'Continue watching files?'},
            {'session': 's2', 'block': 'b4', 'kind': 'error', 'msg': 'Missing fixture'},
        ])
        self.loc('#attention-toggle').click()
        expect(self.loc('#attention-count')).to_have_text('2')
        expect(self.loc('#attention-list button')).to_have_count(2)
        self.shot('attention')
        self.loc('#list-search').fill('question')
        self.loc('#attention-list').get_by_role('button', name=re.compile('Watcher')).click()
        expect(self.loc('#crumb-term')).to_have_text('Watcher')
        self.frame(t='info', session='s2', block='b4', state='idle')
        expect(self.loc('#attention-count')).to_have_text('2')
        self.frame(t='info', session='s1', block='b3', state=None)
        expect(self.loc('#attention-count')).to_have_text('2')
        self.assertFalse(any(m['t'] in ('in', 'key', 'paste') for m in self.main_sent))

    def test_phone_attention_ignores_folds(self):
        self.start('phone', 390, 844)
        self.loc('#tree [data-fold="s2"]').tap()
        expect(self.loc('#tree .session-status')).to_have_text('1 failed')
        self.loc('#attention-toggle').tap()
        self.loc('#attention-list').get_by_role('button', name=re.compile('Unit tests')).tap()
        expect(self.loc('#ph-tab')).to_have_text('Unit tests')
        expect(self.loc('#term textarea')).not_to_be_focused()
        self.assertEqual([m['block'] for m in self.main_sent if m['t'] == 'open'], ['b4'])

    def test_host_alias_and_folded_counts(self):
        self.start('desktop', 1360, 900)
        expect(self.loc('#crumb-pane')).to_have_text('rweb')
        self.loc('#list-settings').click()
        alias = self.loc('#setting-host'); alias.fill('Build host'); alias.press('Tab')
        self.loc('#settings-done').click()
        expect(self.page).to_have_title(re.compile('Build host$'))
        self.loc('#tree [data-fold="s2"]').click()
        expect(self.loc('#tree .session-status')).to_have_text('1 failed')
        self.page.reload(); expect(self.loc('#crumb-pane')).to_have_text('Build host')


if __name__ == '__main__':
    unittest.main(verbosity=2)
