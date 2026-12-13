"""The automation surface uses only the local songwriting routes."""
import base64
import unittest
from unittest.mock import patch

from tools import songwriter as tool


class LocalWriterToolTest(unittest.TestCase):
    @patch.object(tool, "request")
    def test_no_hosted_requests_or_arbitrary_paths(self, request):
        for payload in [{"provider": "Claude"}, {"provider": "Ollama", "api_key": "example"}]:
            with self.assertRaises(ValueError):
                tool.run("draft", payload)
        with self.assertRaises(ValueError):
            tool.run("dictate", {"model": "openai/whisper-small", "file": "private"})
        request.assert_not_called()

    @patch.object(tool, "request", return_value={"text": "night train"})
    def test_mcp_dictate_uses_local_bytes(self, request):
        raw = bytes(16000)
        args = {"model": "openai/whisper-base", "pcm": base64.b64encode(raw).decode()}
        response = tool.rpc({"id": 12, "method": "tools/call", "params": {
            "name": "dictate", "arguments": args,
        }})
        self.assertEqual(response["id"], 12)
        self.assertIn("night train", response["result"]["content"][0]["text"])
        request.assert_called_once_with("dictate?model=openai%2Fwhisper-base", raw)

    @patch.object(tool, "request", return_value={"LM Studio": []})
    def test_mcp_discovery_and_errors(self, request):
        self.assertIsNone(tool.rpc({"method": "notifications/initialized"}))
        tools = tool.rpc({"id": 1, "method": "tools/list"})["result"]["tools"]
        self.assertEqual({t["name"] for t in tools}, {"models", "voices", "draft", "dictate"})
        self.assertEqual(tool.run("models", {}), {"LM Studio": []})
        request.assert_called_once_with("models")
        result = tool.rpc({"id": 2, "method": "tools/call", "params": {"name": "unknown"}})
        self.assertTrue(result["result"]["isError"])
