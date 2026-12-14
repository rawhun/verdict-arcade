import json
import unittest

from agentrouter import MAX_FIELD_CHARS, ProviderError, parse_fields, response_instructions


class ModelFieldTests(unittest.TestCase):
    def test_prompt_requests_the_current_stage_only(self):
        prompt = response_instructions("Give a rebuttal.", {"title": 135, "text": 900})
        self.assertIn('"text": "up to 900 characters"', prompt)
        self.assertIn('"title":', prompt)
        self.assertNotIn('"position":', prompt)
        self.assertIn("one string", prompt)

    def test_alternate_statements_are_plain_text(self):
        for data in (
            {"text": [{"type": "text", "text": " First. "}, {"type": "output_text", "text": "Second."}]},
            {"text": {"sentence1": "First.", "sentence2": "Second."}},
            {"text": {"sentences": ["First.", "Second."]}},
            {"sentence1": "First.", "sentence2": "Second."},
            {"rebuttal": "First. Second."},
            {"text": "First. Second.", "body": "Ignore extra fields."},
        ):
            with self.subTest(data=data):
                self.assertEqual(parse_fields(json.dumps(data), {"text": 20}), {"text": "First. Second."})

    def test_fields_match_the_stage(self):
        opening = {"position": "Try it", "title": "Pilot", "opening_statement": "Set a time limit."}
        self.assertEqual(parse_fields(json.dumps(opening), {"position": 120, "title": 135, "text": 900})["text"],
                         opening["opening_statement"])
        with self.assertRaises(ProviderError):
            parse_fields(json.dumps(opening), {"title": 135, "text": 900})
        ruling = {"ruling": ["Proceed.", "Review costs."], "next_step": "Set a budget."}
        self.assertEqual(parse_fields(json.dumps(ruling), {"text": 1000, "nextStep": 500}),
                         {"text": "Proceed. Review costs.", "nextStep": "Set a budget."})

    def test_missing_ambiguous_or_malformed_speech_is_never_invented(self):
        for data, message in (
            ({"reasoning": "private"}, "omitted"),
            ({"text": None}, "omitted"),
            ({"reply": "One.", "body": "Two."}, "multiple"),
            ({"text": [" ", ""]}, "empty"),
            ({"text": ["Valid.", 42]}, "unreadable"),
            ({"text": {"type": "thinking", "text": "private"}}, "unreadable"),
            ({"text": "Bad\x00text"}, "unreadable"),
            ({"text": "Bad\ud800text"}, "unreadable"),
        ):
            with self.subTest(data=data), self.assertRaisesRegex(ProviderError, message) as raised:
                parse_fields(json.dumps(data), {"text": 900})
            self.assertNotIn("private", str(raised.exception))

    def test_bound_applies_after_joining_and_trimming(self):
        limit = MAX_FIELD_CHARS["text"]
        value = "x" * limit
        self.assertEqual(parse_fields(json.dumps({"text": " " + value + " "}), {"text": limit})["text"], value)
        with self.assertRaisesRegex(ProviderError, "exceeded"):
            parse_fields(json.dumps({"text": [value, "more"]}), {"text": limit})

    def test_votes_remain_single_strings(self):
        for vote in (["defense"], ["defense", "opposition"], {"text": "defense"}, True):
            with self.subTest(vote=vote), self.assertRaises(ProviderError):
                parse_fields(json.dumps({"vote": vote}), {"vote": 20})
