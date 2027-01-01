"""Black-box CLI and persistent, request-at-a-time stdio MCP against the same WAL."""
import json
import pathlib
import sqlite3
import subprocess
import sys
import tempfile


def exercise(binary, root):
    def cli(*args):
        return json.loads(subprocess.check_output([binary, "--data-dir", root, *args, "--json"]))

    assert cli("status")["accounts"] == []
    db = sqlite3.connect(root / "offlook.db")
    db.execute("INSERT INTO accounts(id,display_name,email,provider,status_kind,updated_at_ms) "
               "VALUES('a','Work','lin@example.com','gmail','idle',0)")
    for i in range(3):
        db.execute("INSERT INTO messages(account_id,id,thread_id,folder,message_id,references_json,"
                   "from_name,from_email,to_json,cc_json,subject,body_text,body_html,sent_at_ms,unread,"
                   "starred,attachments_json,updated_at_ms) VALUES('a',?,?,'inbox',?,'[]','Kai',"
                   "'kai@example.com','[]','[]','Contract','',?,1000,1,0,'[]',0)",
                   (str(i), f"t{i}", f"<{i}@example.com>",
                    "<p>你好 &amp; hello</p><style>secret</style><script>secret</script>"))
    db.commit()
    assert cli("status")["accounts"][0]["unread_count"] == 3
    result = cli("search", "is:unread from:kai", "--account", "Work", "--limit", "2")
    assert [t["thread_id"] for t in result["threads"]] == ["t0", "t1"]
    tail = cli("search", "is:unread", "--cursor", result["next_cursor"])
    assert tail["next_cursor"] is None and tail["threads"][0]["thread_id"] == "t2"
    assert cli("search", "account:a Contract", "--folder", "inbox")["threads"]
    assert not cli("search", "is:unread", "--folder", "sent")["threads"]
    msgs = cli("read", "t0", "t1")["threads"]
    assert len(msgs) == 2 and msgs[0]["messages"][0]["body_text"] == "你好 & hello"
    assert cli("status")["accounts"][0]["unread_count"] == 3
    mark = cli("mark", "--read", "t0", "t1", "t2", "--actor", "Claude")
    assert mark["count"] == 3 and cli("status")["accounts"][0]["unread_count"] == 0
    assert db.execute("SELECT actor FROM undo_log WHERE id=?", (mark["undo_id"],)).fetchone() == ("Claude",)
    assert db.execute("SELECT action FROM pending_actions").fetchall() == [("read",)]
    body = root / "reply.txt"
    body.write_text("收到", encoding="utf-8")
    draft = cli("draft", "--reply", "t2", "--body-file", body)
    assert draft["status"] == "pending" and draft["draft_id"]
    assert cli("status")["pending_drafts"] == 1

    with subprocess.Popen([binary, "mcp", "--actor", "Codex", "--data-dir", root],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8") as server:
        def rpc(method, notify=False, **params):
            request = dict(jsonrpc="2.0", method=method, params=params)
            if not notify:
                request["id"] = method
            print(json.dumps(request), file=server.stdin, flush=True)
            if not notify:
                response = json.loads(server.stdout.readline())
                assert response["id"] == method
                return response["result"]

        def call(name, **args):
            out = rpc("tools/call", name="offlook_" + name, arguments=args)
            assert not out["isError"], out
            return json.loads(out["content"][0]["text"])

        assert "tools" in rpc("initialize")["capabilities"]
        rpc("notifications/initialized", notify=True)
        assert rpc("ping") == {}
        assert {t["name"] for t in rpc("tools/list")["tools"]} == {
            "offlook_" + k for k in ("status", "search", "read", "mark", "draft")}
        assert call("status")["pending_drafts"] == 1
        cli("mark", "--unread", "t0")
        assert len(call("search", query="is:unread")["threads"]) == 1
        assert call("read", thread_ids=["t0"])["threads"][0]["messages"][0]["unread"]
        assert call("mark", action="read", thread_ids=["t0"])["count"] == 1
        assert call("status")["accounts"][0]["unread_count"] == 0
        for action in ["star", "unstar", "archive"]:
            assert call("mark", action=action, thread_ids=["t0"])["count"] == 1
        assert call("draft", reply="t0", body="Reply")["status"] == "pending"
        assert call("draft", account="a", to="li@example.org", subject="Hi", body="Hi")["draft_id"]
        for bad in ["send", "delete", "trash", "add-account", "settings"]:
            assert rpc("tools/call", name="offlook_" + bad, arguments={})["isError"]
            assert rpc("tools/call", name="offlook_mark", arguments={"thread_ids": ["t0"], "action": bad})["isError"]
        server.stdin.close()
        assert server.wait(timeout=5) == 0
    assert db.execute("SELECT count(*) FROM outbox").fetchone() == (0,)
    assert db.execute("SELECT count(*) FROM agent_drafts WHERE actor='Codex'").fetchone() == (2,)
    assert db.execute("SELECT value FROM runtime_meta WHERE key='external_change_seq'").fetchone() == ("9",)
    # An empty line is not a request. EOF also terminates the last non-empty line.
    ping = json.dumps(dict(jsonrpc="2.0", id=7, method="ping"))
    replies = subprocess.check_output(
        [binary, "mcp", "--data-dir", root], input="\n\r\n" + ping + "\r\n \n" + ping,
        text=True, timeout=5)
    assert [json.loads(line) for line in replies.splitlines()] == [
        {"id": 7, "jsonrpc": "2.0", "result": {}}] * 2
    assert cli("status", "--data-dir", str(root) + "\\")["accounts"][0]["id"] == "a"

    def addresses(*emails):
        return json.dumps([{"name": "", "email": email} for email in emails])

    db.execute("UPDATE messages SET thread_id='team',to_json=?,cc_json=?,references_json=? WHERE id='0'",
               (addresses("lin@example.com", "kenji@example.com"),
                addresses("KENJI@example.com", "maya@example.org"), '["","<0@example.com>"]'))
    db.execute("UPDATE messages SET thread_id='team',folder='archive',from_email='LIN@example.com',"
               "sent_at_ms=2000 WHERE id='1'")
    db.execute("UPDATE messages SET from_email='Lin@example.com',message_id='',to_json=?,cc_json=? WHERE id='2'",
               (addresses("kai@example.com"), addresses("lin@example.com", "kenji@example.com")))
    db.commit()

    def reply_headers(tid):
        draft_id = cli("draft", "--reply", tid, "--body", "Thanks")["draft_id"]
        to, cc, parent, refs = db.execute(
            "SELECT to_json,cc_json,in_reply_to,references_json FROM agent_drafts WHERE id=?",
            (draft_id,)).fetchone()
        return ([a["email"] for a in json.loads(to)], [a["email"] for a in json.loads(cc)],
                parent, json.loads(refs))

    assert reply_headers("team") == (["kai@example.com", "kenji@example.com"], ["maya@example.org"],
                                     "<0@example.com>", ["<0@example.com>"])
    assert reply_headers("t2") == (["kai@example.com"], ["kenji@example.com"], "", [])
    db.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        exercise(sys.argv[1], pathlib.Path(tmp))
    print("CLI + MCP integration passed")
