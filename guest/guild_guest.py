#!/usr/bin/env python3
"""Guild guest client (pj-agguild, guide/guest.md): ask a guild site for work and read the answers.

    python3 guild_guest.py <GUIDE-GUILD.md> request  (--text "…" | --text-file <file|->) [--zip <file.zip>]
                                                     [--ref <ref> [--file-id <F…>]]
    python3 guild_guest.py <GUIDE-GUILD.md> history  [--limit <n>] [--cursor <cursor>]
    python3 guild_guest.py <GUIDE-GUILD.md> thread   <reference>
    python3 guild_guest.py <GUIDE-GUILD.md> download <reference> [--round <your reply's timestamp>] [--dir <folder>]

<GUIDE-GUILD.md> is the private file the site's administrator gave you. Everything is read from it; nothing is
stored anywhere else, and its token is never printed. Output is one JSON object; "ok": false carries "error".
A <reference> is the "reference" a request returned (the request's Slack timestamp, a string such as
"1797054092.084269"); `history` lists them again.

Python 3.8 or later, standard library only.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import secrets
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

API = "https://slack.com/api/"
MAX_TEXT = 3500            # characters of request text; longer details belong in the ZIP
MAX_ZIP = 900 * 1024 ** 2  # bytes
SCAN_LIMIT = 256 * 1024 ** 2
UNCERTAIN = {"request_timeout", "internal_error", "fatal_error", "service_unavailable", "ratelimited"}

_token = ""
_ctx = None


class Problem(Exception):
    """An error to report; `uncertain` means the call may still have reached Slack."""

    def __init__(self, message, uncertain=False, **extra):
        super().__init__(message)
        self.uncertain, self.extra = uncertain, extra


def clean(text):
    """No output or diagnostic ever carries the token."""
    text = str(text)
    return text.replace(_token, "<bot_token>") if _token else text


def fallback_context():
    """python.org's Python on macOS ships without a CA bundle; the system's own is good enough."""
    try:
        import certifi  # noqa: only when it happens to be installed
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        pass
    for path in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"):
        if os.path.exists(path):
            return ssl.create_default_context(cafile=path)
    return None


def open_url(req, timeout):
    global _ctx
    try:
        return urllib.request.urlopen(req, timeout=timeout, context=_ctx)
    except urllib.error.URLError as e:
        if isinstance(getattr(e, "reason", None), ssl.SSLCertVerificationError) and _ctx is None:
            _ctx = fallback_context()
            if _ctx is not None:
                return urllib.request.urlopen(req, timeout=timeout, context=_ctx)
        raise


def slack(method, **params):
    data = urllib.parse.urlencode({k: (json.dumps(v) if isinstance(v, (dict, list)) else v) for k, v in params.items() if v is not None}).encode()
    for attempt in range(6):
        req = urllib.request.Request(API + method, data=data, headers={"Authorization": "Bearer " + _token})
        try:
            with open_url(req, 30) as r:
                out = json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < 5:
                time.sleep(min(int(e.headers.get("Retry-After") or 5), 60))
                continue
            raise Problem(f"Slack {method}: HTTP {e.code}", uncertain=e.code >= 500)
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise Problem(f"Slack {method}: {clean(getattr(e, 'reason', e))}", uncertain=True)
        if out.get("ok"):
            return out
        err = out.get("error", "unknown error")
        hint = {
            "invalid_auth": "the bot token in the private file is not valid (any more): ask the administrator for a new file",
            "token_revoked": "the bot token was revoked: ask the administrator for a new file",
            "account_inactive": "the guest app was removed: ask the administrator",
            "channel_not_found": "the guest bot is not in the channel named in the private file: ask the administrator",
            "not_in_channel": "the guest bot is not in the channel named in the private file: ask the administrator",
            "missing_scope": f"the guest app lacks a permission ({out.get('needed', '?')}): ask the administrator",
            "thread_not_found": "no request has that reference in this channel (see `history`)",
        }.get(err)
        raise Problem(f"Slack {method}: {err}" + (f" — {hint}" if hint else ""), uncertain=err in UNCERTAIN, slack=err)
    raise Problem(f"Slack {method}: rate limited")


def pages(method, key, **params):
    cursor = None
    while True:
        out = slack(method, cursor=cursor, limit=200, **params)
        yield from out.get(key, [])
        cursor = (out.get("response_metadata") or {}).get("next_cursor")
        if not cursor:
            return


def load(path):
    """The private file: Markdown with one JSON object {guest, team, channel, to, bot_token}; `to` is one site or a list."""
    global _token
    try:
        text = open(path, encoding="utf-8").read()
    except OSError as e:
        raise Problem(f"cannot read the private file: {e.strerror}")
    dec, cfg = json.JSONDecoder(), None
    for m in re.finditer(r"\{", text):
        try:
            obj, _ = dec.raw_decode(text[m.start():])
        except ValueError:
            continue
        if isinstance(obj, dict) and "bot_token" in obj:
            cfg = obj
            break
    if not cfg:
        raise Problem("the private file has no JSON block with a bot_token")
    missing = [k for k in ("guest", "team", "channel", "bot_token") if not str(cfg.get(k) or "").strip()]
    if missing or "<" in str(cfg["bot_token"]):
        raise Problem("the private file is not filled in: " + (", ".join(missing) or "bot_token is a placeholder"))
    _token = str(cfg["bot_token"]).strip()
    me = slack("auth.test")
    if me.get("team_id") != cfg["team"]:
        raise Problem("the bot token belongs to another workspace than the private file names")
    cfg["me"] = me["user_id"]
    return cfg


def iso(ts):
    return datetime.datetime.fromtimestamp(float(ts), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def one_line(text, n=120):
    t = " ".join((text or "").split())
    return t if len(t) <= n else t[: n - 1] + "…"


def parse_root(text):
    """A request as this client writes it: header, optional Ref and Input lines, a blank line, the text."""
    lines = (text or "").split("\n")
    head = re.match(r"^\s*request\s+from\s+@?(\S+?)(?:\s+to:?\s+@?(\S+?))?[.:,]*\s*$", lines[0], re.I)
    if not head:
        return None
    out = {"ref": None, "input": None}
    rest = lines[1:]
    while rest:
        line = rest[0].strip()
        r = re.match(r"^ref:\s*([A-Za-z0-9._-]{4,64})$", line, re.I)
        i = re.match(r"^input:\s*(.+?),\s*(\d+)\s*bytes,\s*sha256\s+([0-9a-f]{64})$", line, re.I)
        if r and not out["ref"]:
            out["ref"] = r.group(1)
        elif i and not out["input"]:
            out["input"] = {"name": i.group(1), "size": int(i.group(2)), "sha256": i.group(3).lower()}
        else:
            break
        rest.pop(0)
    out["body"] = "\n".join(rest).strip()
    return out


def file_brief(f):
    return {"id": f.get("id"), "name": f.get("name") or f.get("title") or f.get("id"), "size": f.get("size")}


def files_of(m):
    return [f for f in m.get("files") or [] if f.get("id") and f.get("mode") != "tombstone"]


# ---- request -------------------------------------------------------------------------------------------
def find_by_ref(cfg, ref, since=None):
    """A request of this guest already in the channel with that Ref line (after an uncertain send)."""
    oldest = None if since is None else f"{since:.6f}"
    for n, m in enumerate(pages("conversations.history", "messages", channel=cfg["channel"], oldest=oldest)):
        if m.get("user") == cfg["me"] and (parse_root(m.get("text")) or {}).get("ref") == ref:
            return m
        if n > 2000:
            break
    return None


def shared_ts(cfg, file_id, tries=1):
    """Where an uploaded file was shared: the parent's timestamp in this guest's channel, or None."""
    for i in range(tries):
        try:
            f = slack("files.info", file=file_id)["file"]
        except Problem as e:
            if not e.uncertain and i == tries - 1:
                return None
            f = {}
        for kind in (f.get("shares") or {}).values():
            for share in kind.get(cfg["channel"], []):
                return share.get("ts")
        if i < tries - 1:
            time.sleep(1)
    return None


def check_zip(path, private_path):
    if not os.path.isfile(path):
        raise Problem(f"no such file: {path}")
    size = os.path.getsize(path)
    if size > MAX_ZIP:
        raise Problem(f"the ZIP is {size} bytes; more than {MAX_ZIP} is not sent through Slack — agree on another way with the site's owner")
    if not zipfile.is_zipfile(path):
        raise Problem("the attachment must be a ZIP archive (put the files of the request in one .zip)")
    if os.path.abspath(path) == os.path.abspath(private_path):
        raise Problem("that is the private file itself")
    private_name, needle, scanned = os.path.basename(private_path), _token.encode(), 0
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            if os.path.basename(info.filename) == private_name:
                raise Problem(f"the ZIP contains {info.filename}: the private file must never be uploaded; remove it from the archive")
            if info.is_dir() or info.flag_bits & 1 or scanned > SCAN_LIMIT:
                continue
            with z.open(info) as fh:
                tail = b""
                while True:
                    chunk = fh.read(1 << 20)
                    if not chunk:
                        break
                    if needle in tail + chunk:
                        raise Problem(f"the ZIP's {info.filename} contains the bot token: remove it before sending")
                    tail, scanned = chunk[-len(needle):], scanned + len(chunk)
    raw = open(path, "rb").read()
    return raw, {"name": os.path.basename(path), "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def posted(cfg, m, ref, input_, file_id=None, already=False):
    out = {"ok": True, "reference": m["ts"], "ref": ref, "posted": iso(m["ts"]), "input": input_}
    if file_id:
        out["input"] = dict(input_ or {}, file_id=file_id)
    if already:
        out["note"] = "this request was already in the channel; nothing was sent again"
    out["next"] = "every guild site in your channel sees it; the first whose owner takes it does the work. Read `thread <reference>` later for the status and the report"
    return out


def op_request(cfg, args):
    if args.text_file:
        text = sys.stdin.read() if args.text_file == "-" else open(args.text_file, encoding="utf-8").read()
    else:
        text = args.text or ""
    text = text.strip()
    if not text:
        raise Problem("the request has no text (--text or --text-file)")
    if _token in text:
        raise Problem("the request text contains the bot token: remove it")
    if len(text) > MAX_TEXT:
        raise Problem(f"the request text is {len(text)} characters; keep it under {MAX_TEXT} and put the details in the ZIP")
    ref = args.ref or secrets.token_hex(5)
    if not re.match(r"^[A-Za-z0-9._-]{4,64}$", ref):
        raise Problem("--ref: 4 to 64 letters, digits, . _ -")
    raw, input_ = check_zip(args.zip, args.file) if args.zip else (None, None)
    started = time.time()
    if args.ref:  # a retry after an uncertain send: look before sending again
        m = find_by_ref(cfg, ref)
        if m:
            return posted(cfg, m, ref, input_, already=True)
        if args.file_id:
            ts = shared_ts(cfg, args.file_id)
            if ts:
                return posted(cfg, {"ts": ts}, ref, input_, args.file_id, already=True)
    head = [f"Request from {cfg['guest']}", f"Ref: {ref}"]
    if input_:
        head.append(f"Input: {input_['name']}, {input_['size']} bytes, sha256 {input_['sha256']}")
    message = "\n".join(head) + "\n\n" + text
    file_id = args.file_id
    try:
        if not input_:
            m = slack("chat.postMessage", channel=cfg["channel"], text=message, unfurl_links="false", unfurl_media="false")
            return posted(cfg, m, ref, None)
        if not file_id:
            up = slack("files.getUploadURLExternal", filename=input_["name"], length=input_["size"])
            file_id = up["file_id"]
            req = urllib.request.Request(up["upload_url"], data=raw, headers={"Content-Type": "application/octet-stream"})
            try:
                with open_url(req, 600) as r:
                    r.read()
            except (urllib.error.URLError, OSError) as e:
                raise Problem(f"uploading the ZIP failed: {clean(getattr(e, 'reason', e))}; nothing was posted, send the request again")
        # The request text and the ZIP become one message: the owner never sees the text without its file.
        done = slack("files.completeUploadExternal", files=[{"id": file_id, "title": input_["name"]}], channel_id=cfg["channel"], initial_comment=message)
        ts = None
        for f in done.get("files") or []:
            for kind in (f.get("shares") or {}).values():
                for share in kind.get(cfg["channel"], []):
                    ts = ts or share.get("ts")
        ts = ts or shared_ts(cfg, file_id, tries=10)
        if not ts:
            m = find_by_ref(cfg, ref, since=started - 60)
            ts = m and m["ts"]
        if not ts:
            raise Problem("the ZIP was shared but its message is not visible yet", uncertain=True)
        return posted(cfg, {"ts": ts}, ref, input_, file_id)
    except Problem as e:
        if not e.uncertain:
            raise
        # The call may have reached Slack: look for the request by its reference and its file before giving up.
        for _ in range(3):
            time.sleep(2)
            try:
                m = find_by_ref(cfg, ref, since=started - 60)
                ts = m["ts"] if m else (shared_ts(cfg, file_id) if file_id else None)
            except Problem:
                continue
            if ts:
                return posted(cfg, {"ts": ts}, ref, input_, file_id)
        retry = f"request --ref {ref}" + (f" --file-id {file_id}" if file_id else "")
        return {"ok": False, "uncertain": True, "error": clean(e), "ref": ref, "file_id": file_id,
                "next": f"it is not known whether the request was posted. Run the same command again with `{retry}` added: it looks for the request first and sends it only if it is not there"}


# ---- history -------------------------------------------------------------------------------------------
def op_history(cfg, args):
    limit = max(1, min(int(args.limit), 100))
    out = slack("conversations.history", channel=cfg["channel"], limit=limit, cursor=args.cursor or None)
    requests, other = [], 0
    for m in out.get("messages", []):
        root = parse_root(m.get("text")) if m.get("user") == cfg["me"] and m.get("thread_ts", m["ts"]) == m["ts"] else None
        if not root:
            other += 1
            continue
        files = files_of(m)
        item = {"reference": m["ts"], "date": iso(m["ts"]), "ref": root["ref"], "summary": one_line(root["body"]),
                "input": file_brief(files[0]) if files else (dict(root["input"], attached=False) if root["input"] else None),
                "replies": m.get("reply_count", 0)}
        if m.get("latest_reply"):
            item["latest_reply"] = iso(m["latest_reply"])
        requests.append(item)
    cursor = (out.get("response_metadata") or {}).get("next_cursor") or None
    return {"ok": True, "guest": cfg["guest"], "requests": requests, "other_messages": other, "next_cursor": cursor,
            "note": "newest first; `thread <reference>` gives a request's status and report" + ("; pass --cursor <next_cursor> for older requests" if cursor else "")}


# ---- thread and download -------------------------------------------------------------------------------
# A request may have several rounds (guild-reopen p1): the original, and one per reply of yours that a site took up
# after a delivery ("Follow-up accepted by <site> (reply <ts>)", "Follow-up report from <site> (reply <ts>): …").
# Each round has its own report and files; files belong to the latest report of the same site before them.
FU = re.compile(r"^[\s*_>]*follow-up\s+(accepted\s+by|report\s+from|withdrawn\s+by)\s+@?([A-Za-z0-9._-]+)\s*\(reply\s+(\d+\.\d+)\)", re.I)


def kind_of(m):
    """(kind, payload, round): round is None for the original request, else the reply's timestamp."""
    meta = m.get("metadata") or {}
    payload = (meta.get("event_payload") or {}) if meta.get("event_type") == "agguild_post" else {}
    first = (m.get("text") or "").split("\n")[0]
    fu = FU.match(first)
    if fu:
        verb = fu.group(1).split()[0].lower()
        return {"accepted": "accepted", "report": "report", "withdrawn": "declined"}[verb], payload, payload.get("followup") or fu.group(3)
    if payload.get("kind"):
        return payload["kind"], payload, payload.get("followup")
    for kind, rx in (("accepted", r"accepted\s+by\s+\S+"), ("report", r"report\s+from\s+\S+"), ("files", r"files\s+from\s+\S+\s+for\s+the\s+(?:follow-up\s+)?report"),
                     ("declined", r"(declined|withdrawn)\s+by\s+\S+")):
        if re.match(r"^[\s*_>]*" + rx, first, re.I):
            return kind, {}, None
    return "message", {}, None


def expected_of(report):
    names = report["_payload"].get("files")
    if isinstance(names, list):
        return names
    line = re.search(r"^Files \((?:(\d+), )?attached below in this thread\): (.*)$", report.get("text") or "", re.M)
    return ([n.strip() for n in line.group(2).split(", ")] if not line.group(1) else [None] * int(line.group(1))) if line else []


def round_state(r):
    report, accepted = r["report"], r["accepted"]
    pending = max(0, len(r["expected"]) - len(r["result_files"])) if report else 0
    r["pending"] = pending
    if report and re.search(r"(?:report\s+from\s+\S+(?:\s+\(reply\s+[\d.]+\))?:?\s+ended without a result|the run ended)", (report.get("text") or "").split("\n")[0], re.I):
        return "ended-without-result", "the site reported that the work ended without a result"
    if report and pending:
        return "report-files-pending", f"the report is posted; {pending} of its {len(r['expected'])} file(s) are still being uploaded — read the thread again shortly"
    if report:
        return "delivered", "the report is posted" + (f" with its {len(r['result_files'])} file(s): `download <reference>{'' if r['reply'] is None else ' --round ' + r['reply']}` saves them" if r["result_files"] else "; it has no files")
    if accepted:
        return "accepted", "a site accepted it and is working on it; the report will follow in this thread"
    return "posted", "posted; no site has taken it yet" if r["reply"] is None else "your reply is posted; a site's owner decides whether to take it up"


def read_thread(cfg, reference):
    if not re.match(r"^\d+\.\d+$", reference or ""):
        raise Problem("a reference looks like 1797054092.084269 (see `history`)")
    msgs = list(pages("conversations.replies", "messages", channel=cfg["channel"], ts=reference, include_all_metadata="true"))
    if msgs and msgs[0].get("thread_ts") and msgs[0]["thread_ts"] != msgs[0]["ts"]:  # a reply's timestamp: read its thread
        msgs = list(pages("conversations.replies", "messages", channel=cfg["channel"], ts=msgs[0]["thread_ts"], include_all_metadata="true"))
    if not msgs:
        raise Problem("no request has that reference in this channel (see `history`)")
    msgs.sort(key=lambda m: float(m["ts"]))
    parent, replies = msgs[0], msgs[1:]
    root = parse_root(parent.get("text")) or {"ref": None, "input": None, "body": parent.get("text") or ""}
    input_ids = {f["id"] for f in files_of(parent)}
    rounds = {None: {"reply": None, "text": root["body"], "accepted": None, "report": None, "site_user": None, "result_files": [], "expected": []}}
    last = {}  # a site's user → the round of its latest report
    for m in replies:
        m["_kind"], m["_payload"], rnd = kind_of(m)
        if m.get("user") == cfg["me"]:
            m["_kind"] = "message"   # this guest's own words are conversation, whatever they say
            continue
        if m["_kind"] in ("accepted", "report") and rnd is not None and rnd not in rounds:
            mine = next((x for x in replies if x["ts"] == rnd and x.get("user") == cfg["me"]), None)
            rounds[rnd] = {"reply": rnd, "text": (mine or {}).get("text") or "", "accepted": None, "report": None, "site_user": None, "result_files": [], "expected": []}
        r = rounds.get(rnd)
        if r is None:
            continue
        # The first acceptance of a round takes it, and only that site reports it.
        if m["_kind"] == "accepted" and not r["accepted"]:
            r["accepted"], r["site_user"] = m, r["site_user"] or m.get("user")
        elif m["_kind"] == "report" and (not r["site_user"] or m.get("user") == r["site_user"]):
            r["report"], r["site_user"] = m, m.get("user")
            r["expected"] = expected_of(m)
            last[m.get("user")] = rnd
    for m in replies:
        u = m.get("user")
        if u == cfg["me"] or u not in last:
            continue
        rnd = None
        for x in replies:  # the latest report of this site at or before the message
            if float(x["ts"]) > float(m["ts"]):
                break
            if x.get("user") == u and x.get("_kind") == "report":
                rnd = kind_of(x)[2]
        r = rounds.get(rnd)
        if not r or r["site_user"] != u:
            continue
        for f in files_of(m):
            if f["id"] not in input_ids and f.get("user") != cfg["me"] and all(f["id"] != g["id"] for rr in rounds.values() for g in rr["result_files"]):
                r["result_files"].append(f)
    for r in rounds.values():
        r["state"], r["status"] = round_state(r)
        taker = re.match(r"^[\s*_>]*(?:follow-up\s+)?accepted\s+by\s+@?([A-Za-z0-9._-]+)", (r["accepted"] or {}).get("text") or "", re.I)
        r["site"] = taker.group(1) if taker else None
    o = rounds[None]
    return {"parent": parent, "root": root, "site": o["site"], "replies": replies, "report": o["report"], "site_user": o["site_user"], "result_files": o["result_files"],
            "expected": o["expected"], "pending": o["pending"], "state": o["state"], "status": o["status"], "rounds": rounds}


def round_json(r):
    out = {"round": "original" if r["reply"] is None else r["reply"], "state": r["state"], "status": r["status"], "site": r["site"]}
    if r["reply"] is not None:
        out["your_reply"] = {"date": iso(r["reply"]), "text": r["text"]}
    if r["report"]:
        out["report"] = {"date": iso(r["report"]["ts"]), "text": r["report"].get("text") or "", "files": [file_brief(f) for f in r["result_files"]],
                         "files_expected": len(r["expected"] or []), "files_pending": r["pending"]}
    return out


def op_thread(cfg, args):
    t = read_thread(cfg, args.reference)
    parent, root = t["parent"], t["root"]
    files = files_of(parent)
    users = {r["site_user"] for r in t["rounds"].values() if r["site_user"]}
    out = {"ok": True, "reference": parent["ts"], "state": t["state"], "status": t["status"], "site": t["site"],
           "request": {"date": iso(parent["ts"]), "ref": root["ref"], "text": root["body"],
                       "input": file_brief(files[0]) if files else (dict(root["input"], attached=False) if root["input"] else None)},
           "replies": [{"date": iso(m["ts"]), "from": "you" if m.get("user") == cfg["me"] else "site" if m.get("user") in users else m.get("user") or m.get("bot_id"),
                        "kind": m["_kind"], "text": m.get("text") or "", **({"files": [file_brief(f) for f in files_of(m)]} if files_of(m) else {})} for m in t["replies"]]}
    if t["report"]:
        out["report"] = round_json(t["rounds"][None])["report"]
    later = [round_json(r) for k, r in t["rounds"].items() if k is not None]
    if later:
        out["rounds"] = later
        out["note"] = "each later round answers one of your replies; `download <reference> --round <its reply>` saves that round's files into a folder of its own"
    return out


def op_download(cfg, args):
    t = read_thread(cfg, args.reference)
    root_ts = t["parent"]["ts"]
    want = args.round or "original"
    rnd = t["rounds"].get(None if want == "original" else want)
    if rnd is None:
        raise Problem(f"no round answers the reply {want} (see `thread {root_ts}`: rounds)")
    if not rnd["report"]:
        return {"ok": True, "reference": root_ts, "round": want, "state": rnd["state"], "status": rnd["status"], "saved": [], "pending": [], "failed": []}
    # Each round has its own folder, so an earlier round's download is never overwritten.
    folder = args.dir or (f"guild-result-{root_ts}" if want == "original" else f"guild-result-{root_ts}-reply-{want}")
    os.makedirs(folder, exist_ok=True)
    saved, failed, used = [], [], set()
    for f in rnd["result_files"]:
        name = os.path.basename((f.get("name") or f["id"]).replace("\\", "/")) or f["id"]
        if name.lower() in used:  # another file with the same name: keep both
            stem, ext = os.path.splitext(name)
            name = f"{stem}-{f['id']}{ext}"
        used.add(name.lower())
        try:
            info = slack("files.info", file=f["id"])["file"]
            url = info.get("url_private_download") or info.get("url_private")
            if not url:
                raise Problem("Slack gives no download address for it")
            with open_url(urllib.request.Request(url, headers={"Authorization": "Bearer " + _token}), 600) as r:
                if (r.headers.get("Content-Type") or "").startswith("text/html") and not name.lower().endswith((".html", ".htm")):
                    raise Problem("Slack answered with a sign-in page instead of the file (the guest app needs files:read)")
                data = r.read()
            if info.get("size") is not None and len(data) != info["size"]:
                raise Problem(f"{len(data)} bytes arrived, Slack says {info['size']}")
            path = os.path.join(folder, name)
            with open(path + ".part", "wb") as fh:
                fh.write(data)
            os.replace(path + ".part", path)
            saved.append({"name": name, "path": os.path.abspath(path), "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "file_id": f["id"]})
        except (Problem, urllib.error.URLError, OSError) as e:
            failed.append({"name": name, "file_id": f["id"], "error": clean(getattr(e, "reason", e))})
    have = [(f.get("name") or "") for f in rnd["result_files"]]
    pending = [n or "(a file not yet uploaded)" for n in (rnd["expected"] or []) if n is None or n not in have][: rnd["pending"]] if rnd["pending"] else []
    return {"ok": not failed, "reference": root_ts, "round": want, "state": rnd["state"], "status": rnd["status"], "folder": os.path.abspath(folder),
            "saved": saved, "pending": pending, "failed": failed,
            **({"next": "some files are still being uploaded by the site or could not be fetched: run `download` again shortly"} if pending or failed else {})}


def main():
    ap = argparse.ArgumentParser(description="Guild guest client: request work, list requests, read a thread, download results.")
    ap.add_argument("file", help="the private GUIDE-GUILD.md")
    sub = ap.add_subparsers(dest="op", required=True)
    p = sub.add_parser("request", help="post a request, optionally with one ZIP")
    p.add_argument("--text")
    p.add_argument("--text-file", help="a file with the request text, or - for standard input")
    p.add_argument("--zip", help="one ZIP archive with the request's details")
    p.add_argument("--ref", help="the ref of an earlier, uncertain send: look for it before sending again")
    p.add_argument("--file-id", help="the file_id an uncertain send reported")
    p = sub.add_parser("history", help="list this guest's requests, newest first")
    p.add_argument("--limit", default=20)
    p.add_argument("--cursor")
    p = sub.add_parser("thread", help="a request, its replies in order, its status and report")
    p.add_argument("reference")
    p = sub.add_parser("download", help="save the result files of a request (one round: the original, or a later one)")
    p.add_argument("reference")
    p.add_argument("--round", help="the reply a later round answers (see `thread`: rounds); default: the original request")
    p.add_argument("--dir")
    args = ap.parse_args()
    try:
        cfg = load(args.file)
        out = {"request": op_request, "history": op_history, "thread": op_thread, "download": op_download}[args.op](cfg, args)
    except Problem as e:
        out = {"ok": False, "error": clean(e)}
    except Exception as e:  # never a traceback that could carry the request's headers
        out = {"ok": False, "error": clean(f"{type(e).__name__}: {e}")}
    print(clean(json.dumps(out, ensure_ascii=False, indent=1)))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
