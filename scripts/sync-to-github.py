#!/usr/bin/env python3
"""
同步本地 TidyAI 改动到 GitHub（走 GitHub REST API，绕开被代理拦截的 git over HTTPS）。

用法：
    python3 scripts/sync-to-github.py "本次修改说明"

原理：对比本地 git 跟踪的文件与远端 main 分支文件树，只上传有变化的文件，
在远端新建一个提交（作者固定为账号本人），保持提交历史与本地一致。
"""
import base64
import hashlib
import json
import subprocess
import sys
import urllib.request
import urllib.error
from datetime import datetime, timedelta, timezone

REPO_DIR = "/Users/meredithzhang/WorkBuddy/2026-12-09-17-33-11/TidyAI"
OWNER, REPO, BRANCH = "xiaozhouzhang23-crypto", "TidyAI", "main"
API = "https://api.github.com"
AUTHOR = {"name": "Xenia", "email": "xiaozhouzhang23@gmail.com"}


def api(method, path, payload=None):
    token = subprocess.check_output(
        ["security", "find-internet-password", "-s", "github.com", "-w"], text=True
    ).strip()
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(API + path, data=data, method=method, headers={
        "Authorization": "token " + token,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "tidyai-sync",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        print("API ERROR", method, path, e.code, e.read().decode()[:400])
        raise


def git(*args):
    return subprocess.check_output(["git", "-C", REPO_DIR, *args], text=True).strip()


def blob_sha(content: bytes) -> str:
    header = "blob %d\0" % len(content)
    return hashlib.sha1(header.encode() + content).hexdigest()


def main():
    message = " ".join(sys.argv[1:]) or "chore: 同步本地改动"

    # 远端当前 HEAD 与文件树（sha -> 路径映射）
    ref = api("GET", f"/repos/{OWNER}/{REPO}/git/ref/heads/{BRANCH}")
    head_sha = ref["object"]["sha"]
    head = api("GET", f"/repos/{OWNER}/{REPO}/git/commits/{head_sha}")
    base_tree = head["tree"]["sha"]
    remote_tree = api("GET", f"/repos/{OWNER}/{REPO}/git/trees/{base_tree}?recursive=1")
    remote = {t["path"]: t["sha"] for t in remote_tree["tree"] if t["type"] == "blob"}

    # 本地 git 跟踪的文件，算 git blob sha，与远端对比
    # core.quotePath=false：避免中文文件名被转义成 "xxx\344\275\277" 导致 open 失败
    files = [f for f in git("-c", "core.quotePath=false", "ls-files").split("\n") if f]
    changed = []
    for path in files:
        with open(f"{REPO_DIR}/{path}", "rb") as fh:
            content = fh.read()
        sha = blob_sha(content)
        if remote.get(path) != sha:
            changed.append((path, content))

    # 远端有、本地已删除的文件
    local_set = set(files)
    deleted = [p for p in remote if p not in local_set and p != ".gitkeep"]

    if not changed and not deleted:
        print("没有需要同步的改动，远端已是最新。")
        return

    print(f"待同步：{len(changed)} 个新增/修改，{len(deleted)} 个删除")
    entries = []
    for path, content in changed:
        blob = api("POST", f"/repos/{OWNER}/{REPO}/git/blobs", {
            "content": base64.b64encode(content).decode(), "encoding": "base64"})
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
        print("  + ", path)
    for path in deleted:
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
        print("  - ", path)

    tree = api("POST", f"/repos/{OWNER}/{REPO}/git/trees", {"tree": entries, "base_tree": base_tree})
    now = datetime.now(timezone(timedelta(hours=8))).isoformat()
    person = {**AUTHOR, "date": now}
    commit = api("POST", f"/repos/{OWNER}/{REPO}/git/commits", {
        "message": message, "tree": tree["sha"], "parents": [head_sha],
        "author": person, "committer": person,
    })
    api("PATCH", f"/repos/{OWNER}/{REPO}/git/refs/heads/{BRANCH}", {"sha": commit["sha"]})
    print(f"同步完成：{commit['sha'][:8]}  {message}")
    print(f"仓库：https://github.com/{OWNER}/{REPO}")


if __name__ == "__main__":
    main()
