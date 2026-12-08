"""Evaluate a JS file in a Drive tab of the debug browser and print the result.

Usage:  python tools/cdp_eval.py snippet.js [tab-filter]
  tab-filter: substring of the tab URL or target id (default: "drive.software")

Needs: pip install websocket-client, and a browser started with --remote-debugging-port=9222.
Wrap the snippet in an IIFE and return a value (or JSON.stringify(...)); Promises are awaited.
"""
import json
import sys
import urllib.request

import websocket

src = open(sys.argv[1], encoding="utf-8").read()
want = sys.argv[2] if len(sys.argv) > 2 else "drive.software"
tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9222/json/list"))
tab = next((t for t in tabs if t["type"] == "page" and want in t["url"] + " " + t["id"]), None)
if not tab:
    sys.exit(f"No tab matching {want!r}. Open: " + ", ".join(t["url"] for t in tabs if t["type"] == "page"))

ws = websocket.create_connection(tab["webSocketDebuggerUrl"], suppress_origin=True)
ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                    "params": {"expression": src, "returnByValue": True, "awaitPromise": True}}))
while True:
    m = json.loads(ws.recv())
    if m.get("id") == 1:
        r = m["result"]
        if "exceptionDetails" in r:
            print("EXCEPTION:", json.dumps(r["exceptionDetails"], indent=1)[:3000])
            sys.exit(1)
        v = r["result"].get("value")
        print(v if isinstance(v, str) else json.dumps(v, indent=1))
        break
