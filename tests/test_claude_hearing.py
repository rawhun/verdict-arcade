import json
import unittest
from unittest.mock import Mock, patch

from agentrouter import Endpoint, ROLES, live_hearing
from engine import case_record


class ClaudeHearingTests(unittest.TestCase):
    @patch("agentrouter.request_api")
    def test_defense_sentences_and_long_rebuttal_survive_full_hearing(self, request):
        model = "claude-sonnet-5-5"
        assignments = dict.fromkeys(ROLES, "other-model")
        assignments["defense"] = model
        connection = Mock()
        connection.live_panel.return_value = (
            Endpoint("https://models.example/v1"), "", assignments,
            {model: "messages", "other-model": "messages"}, {"name": "Fixture"},
        )
        opening = ["Start with a pilot.", "Track the setup time."]
        rebuttal = "Measure the cost. " * 50 + "Then decide."
        expected = [" ".join(opening), rebuttal]

        def respond(gateway, path, key, payload, timeout, anthropic):
            self.assertEqual(path, "/v1/messages")
            self.assertTrue(anthropic)
            case = json.loads(payload["messages"][0]["content"])
            defense = payload["model"] == model
            if "arguments" not in case:
                reply = {"position": "Start" if defense else "Wait", "title": "Timing",
                         "text": opening if defense else "Wait for estimates."}
            elif len(case["arguments"]) == 2:
                reply = {"title": "Costs", "text": rebuttal if defense else "Set a budget first."}
            else:
                self.assertEqual([a["text"] for a in case["arguments"] if a["side"] == "defense"], expected)
                if "ballots" in case:
                    reply = {"title": "Pilot approved", "text": "Limit the trial.", "nextStep": "Assign a lead."}
                else:
                    reply = {"vote": "defense", "reason": "The pilot bounds the cost."}
            return {"content": [{"type": "text", "text": json.dumps(reply)}]}

        request.side_effect = respond
        events = []
        record = case_record({"prompt": "Should we run a pilot?"})
        hearing = live_hearing(record, connection, events.append)
        self.assertEqual(request.call_count, 8)
        self.assertEqual(len(hearing["jurors"]), 3)
        self.assertEqual(hearing["verdict"]["winner"], "defense")
        streamed = [e["argument"] for e in events if e["type"] == "argument"]
        for arguments in (streamed, hearing["arguments"]):
            self.assertEqual(len(arguments), 4)
            self.assertEqual([a["text"] for a in arguments if a["side"] == "defense"], expected)
