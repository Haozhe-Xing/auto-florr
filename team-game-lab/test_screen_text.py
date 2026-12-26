import unittest

import qwen_planner as q


class ScreenTextTests(unittest.TestCase):
    def test_game_rules_frames_and_schema_preserved(self):
        frame = dict(role='user', content=[dict(type='image_url')])
        for prefix in ([], [dict(role='system', content='仅统筹本局')]):
            body = dict(messages=prefix+[frame], response_format={'type':'json_schema'})
            for _ in range(2):
                result = q.with_screen_text(body)
                system, user = result['messages']
                self.assertEqual(system['role'], 'system')
                self.assertIn('逐字转录', system['content'])
                self.assertEqual(system['content'].count(q.SCREEN_TEXT_PROMPT), 1)
                if prefix:
                    self.assertTrue(system['content'].startswith('仅统筹本局'))
                self.assertIs(user, frame)
                self.assertEqual(result['response_format'], body['response_format'])
                self.assertEqual(body['messages'], prefix+[frame])
