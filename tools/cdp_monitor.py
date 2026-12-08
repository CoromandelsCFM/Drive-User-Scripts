"""Watch the debug browser: page/hash navigations, clicks (with element path), and XHR/fetch calls.

Usage:  python tools/cdp_monitor.py
Writes to tools/captures/ (git-ignored - it contains real log data):
  monitor.log         one line per event
  bodies/NNN.txt      each API response body, prefixed with the method and URL

Needs: pip install websocket-client, and a browser started with --remote-debugging-port=9222.
"""
import itertools
import json
import os
import time
import urllib.request

import websocket

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "captures")
LOG = os.path.join(OUT, "monitor.log")
BODIES = os.path.join(OUT, "bodies")
os.makedirs(BODIES, exist_ok=True)

ver = json.load(urllib.request.urlopen("http://127.0.0.1:9222/json/version"))
ws = websocket.create_connection(ver["webSocketDebuggerUrl"], suppress_origin=True, timeout=None)
ids = itertools.count(1)
pending = {}    # command id -> request info, for getResponseBody replies
reqs = {}       # (session, requestId) -> request info
attached = set()


def log(msg):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(time.strftime("%H:%M:%S ") + msg + "\n")


def send(method, params=None, session=None, body_for=None):
    i = next(ids)
    m = {"id": i, "method": method, "params": params or {}}
    if session:
        m["sessionId"] = session
    if body_for:
        pending[i] = body_for
    ws.send(json.dumps(m))


CLICK_JS = r"""
(() => {
  if (window.__monInstalled) return; window.__monInstalled = true;
  const path = el => { const p = []; for (; el && el.nodeType === 1 && p.length < 6; el = el.parentElement) {
      let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id;
      if (el.classList.length) s += '.' + [...el.classList].slice(0, 3).join('.'); p.unshift(s); } return p.join(' > '); };
  document.addEventListener('click', e => {
    const el = e.target;
    window.__mon && window.__mon(JSON.stringify({ path: path(el),
      text: (el.innerText || el.value || '').trim().slice(0, 80), href: el.closest('a')?.getAttribute('href') || null }));
  }, true);
})();
"""


def setup_session(session):
    for method, params in [("Page.enable", {}), ("Network.enable", {}), ("Runtime.enable", {}),
                           ("Runtime.addBinding", {"name": "__mon"}),
                           ("Page.addScriptToEvaluateOnNewDocument", {"source": CLICK_JS}),
                           ("Runtime.evaluate", {"expression": CLICK_JS})]:
        send(method, params, session=session)


send("Target.setDiscoverTargets", {"discover": True})
for t in json.load(urllib.request.urlopen("http://127.0.0.1:9222/json/list")):
    if t["type"] == "page":
        send("Target.attachToTarget", {"targetId": t["id"], "flatten": True})
log("=== monitor started ===")

seq = itertools.count(1)
while True:
    msg = json.loads(ws.recv())
    if "id" in msg:
        info = pending.pop(msg["id"], None)
        if info and "result" in msg:
            body = msg["result"].get("body", "")
            fn = os.path.join(BODIES, f"{next(seq):03d}.txt")
            with open(fn, "w", encoding="utf-8") as f:
                f.write(f"{info['method']} {info['url']}\n\n{body}")
            log(f"    body -> {os.path.basename(fn)} ({len(body)} chars)")
        continue
    m, p, s = msg.get("method"), msg.get("params", {}), msg.get("sessionId")
    if m == "Target.targetCreated" and p["targetInfo"]["type"] == "page" and p["targetInfo"]["targetId"] not in attached:
        send("Target.attachToTarget", {"targetId": p["targetInfo"]["targetId"], "flatten": True})
    elif m == "Target.attachedToTarget":
        tid = p["targetInfo"]["targetId"]
        if p["targetInfo"]["type"] == "page" and tid not in attached:
            attached.add(tid)
            log(f"ATTACH tab: {p['targetInfo']['url']}")
            setup_session(p["sessionId"])
    elif m == "Page.frameNavigated" and not p["frame"].get("parentId"):
        log(f"NAV {p['frame']['url']}")
    elif m == "Page.navigatedWithinDocument":
        log(f"NAV(hash) {p['url']}")
    elif m == "Runtime.bindingCalled" and p.get("name") == "__mon":
        d = json.loads(p["payload"])
        log(f"CLICK {d['path']}  text={d['text']!r}" + (f" href={d['href']}" if d["href"] else ""))
    elif m == "Network.requestWillBeSent" and p.get("type") in ("XHR", "Fetch"):
        r = p["request"]
        reqs[(s, p["requestId"])] = {"method": r["method"], "url": r["url"]}
        pd = r.get("postData")
        log(f"API {r['method']} {r['url']}" + (f"  post={pd[:300]}" if pd else ""))
    elif m == "Network.responseReceived" and (s, p["requestId"]) in reqs:
        reqs[(s, p["requestId"])]["status"] = p["response"]["status"]
    elif m == "Network.loadingFinished" and (s, p["requestId"]) in reqs:
        info = reqs.pop((s, p["requestId"]))
        log(f"  <- {info.get('status')} {info['url']}")
        send("Network.getResponseBody", {"requestId": p["requestId"]}, session=s, body_for=info)
