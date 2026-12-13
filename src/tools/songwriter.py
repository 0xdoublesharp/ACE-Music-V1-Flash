"""Local-only DS songwriting client. Use JSON on stdin or the mcp stdio subcommand."""
import base64
import http.client
import json
import sys
from urllib.parse import urlencode

TEXT = {"type": "string"}
TOOLS = {
    "models": ("List local writers and memory estimates.", {}, []),
    "voices": ("List offline Whisper models and runtime availability.", {}, []),
    "draft": ("Draft a song with one installed local writer. Use the model list first.", {
        "provider": {"enum": ["LM Studio", "Ollama"]}, "model": TEXT, "idea": TEXT,
        "load": {"type": "boolean"}, "variant": TEXT, "theme": TEXT,
        "mode": {"enum": ["song", "instrumental", "rewrite"]}, "section": TEXT,
        "rhyme": {"enum": ["auto", "aabb", "abab", "internal", "free"]},
        "keyscale": TEXT, "timesignature": TEXT, "bpm": {"type": "integer"},
        "duration": {"type": "number"}, "max_duration": {"type": "number"},
    }, ["provider", "model", "idea"]),
    "dictate": ("Transcribe up to 30 seconds of base64 mono 16 kHz s16le PCM locally.",
                {"model": TEXT, "pcm": TEXT}, ["model", "pcm"]),
}


def request(route, body=None):
    connection = http.client.HTTPConnection("127.0.0.1", 23765, timeout=360)
    try:
        content_type = "application/octet-stream" if isinstance(body, bytes) else "application/json"
        connection.request("GET" if body is None else "POST", "/api/songwriter/" + route,
                           body, {"Content-Type": content_type})
        response = connection.getresponse()
        result = json.loads(response.read(2_000_000))
        if response.status != 200:
            raise ValueError(result.get("error", f"HTTP {response.status}"))
        return result
    finally:
        connection.close()


def run(name, args):
    if name not in TOOLS or not isinstance(args, dict):
        raise ValueError("Expected models, voices, draft or dictate and a JSON object")
    _, fields, required = TOOLS[name]
    if args.keys() - fields.keys() or not all(k in args for k in required):
        raise ValueError("Unknown or missing arguments")
    if name == "draft":
        if args["provider"] not in ("LM Studio", "Ollama"):
            raise ValueError("Choose a local provider")
        return request("draft", json.dumps(args).encode())
    if name == "dictate":
        raw = base64.b64decode(args["pcm"], validate=True)
        if not 8000 <= len(raw) <= 960000 or len(raw) % 2:
            raise ValueError("Expected 0.25 to 30 seconds of 16 kHz mono s16le")
        return request("dictate?" + urlencode({"model": args["model"]}), raw)
    return request(name)


def rpc(message):
    if "id" not in message:
        return None
    response = {"jsonrpc": "2.0", "id": message["id"]}
    method, params = message.get("method"), message.get("params", {})
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                  "serverInfo": {"name": "ace-music-ds", "version": "1.0.0"}}
    elif method == "tools/list":
        result = {"tools": [
            {"name": name, "description": description, "inputSchema": {
                "type": "object", "properties": properties, "required": required, "additionalProperties": False,
            }} for name, (description, properties, required) in TOOLS.items()
        ]}
    elif method == "tools/call":
        try:
            text = json.dumps(run(params.get("name"), params.get("arguments", {})), ensure_ascii=False)
            failed = False
        except (OSError, ValueError, TypeError, http.client.HTTPException) as error:
            text, failed = str(error), True
        result = {"content": [{"type": "text", "text": text}], "isError": failed}
    elif method == "ping":
        result = {}
    else:
        return {**response, "error": {"code": -32601, "message": "Unknown method"}}
    return {**response, "result": result}


def main(command):
    if command == "mcp":
        for line in sys.stdin:
            try:
                reply = rpc(json.loads(line))
            except (ValueError, TypeError, AttributeError):
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}
            if reply is not None:
                print(json.dumps(reply), flush=True)
        return 0
    try:
        args = json.loads(sys.stdin.buffer.read(1_400_000)) if command in ("draft", "dictate") else {}
        print(json.dumps(run(command, args), ensure_ascii=False))
        return 0
    except (OSError, ValueError, TypeError, http.client.HTTPException) as error:
        print(json.dumps({"error": str(error)}))
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) == 2 else ""))
