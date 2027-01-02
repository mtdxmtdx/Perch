# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.66.1", "psutil==7.2.2"]
# ///
"""Windows WebView2 integration test with an isolated app id, profile and synthetic model."""

import argparse
import json
import mmap
import os
import shutil
import socket
import sqlite3
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psutil
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[2]
base = root / ".repair-artifacts"
new = root / "src-tauri" / "target" / "debug" / "perch.exe"


class Service(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"model-two"}]}')

    def do_POST(self):
        try:
            self.respond()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # The cancellation test deliberately closes a stream.
            pass

    def respond(self):
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        if not payload.get("stream"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"choices":[{"message":{"content":"OK"}}]}')
            return
        if "failure" in str(payload["messages"][-1]):
            self.send_error(503, "fixture offline")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if "multi-write" in str(payload["messages"][-1]):
            calls = []
            for i in (0, 1):
                args = json.dumps({"path": f"test-{i}.txt", "content": f"approved-{i}"})
                calls.append(
                    {
                        "index": i,
                        "id": f"call-{i}",
                        "type": "function",
                        "function": {"name": "write_file", "arguments": args},
                    }
                )
            chunk = json.dumps({"choices": [{"delta": {"tool_calls": calls}}]})
            self.wfile.write(("data: " + chunk + "\n\ndata: [DONE]\n\n").encode())
            return
        if "write-preview" in str(payload["messages"][-1]):
            args = json.dumps({"path": "result.txt", "content": "x" * 21000 + "ok-end"})
            call = {
                "index": 0,
                "id": "t1",
                "type": "function",
                "function": {"name": "write_file", "arguments": args},
            }
            chunk = json.dumps({"choices": [{"delta": {"tool_calls": [call]}}]})
            self.wfile.write(("data: " + chunk + "\n\ndata: [DONE]\n\n").encode())
            return
        if payload["messages"][-1]["role"] == "tool":
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"tool finished"}}]}\n\ndata: [DONE]\n\n')
            return
        for text in ["测试开始", "分段回复", "本轮完成"]:
            chunk = json.dumps({"choices": [{"delta": {"content": text}}]})
            self.wfile.write(("data: " + chunk + "\n\n").encode())
            self.wfile.flush()
            time.sleep(1)
        self.wfile.write(b"data: [DONE]\n\n")


def setup(folder, port):
    folder.mkdir(exist_ok=True, parents=True)
    model = "perch-ui-test-" + uuid.uuid4().hex
    second = folder / "skins" / "second"
    shutil.copytree(root / "src-tauri/resources/skins/perch-bird", second)
    pet = json.loads((second / "pet.json").read_text(encoding="utf-8"))
    pet["displayName"] = "测试皮肤"
    (second / "pet.json").write_text(json.dumps(pet))
    cfg = dict(
        builtin_skin_migrated=True,
        model_onboarded=True,
        work_mode=True,
        skin="builtin:perch-bird",
        agents=dict(port=0, onboarded=True),
        voice=dict(enabled=False, hotkey="Alt+R"),
        tts=dict(enabled=False, provider="cloud", voice="test"),
        proactive=dict(enabled=False, quiet_start="22:03", quiet_end="08:01"),
        awareness=dict(vision_tool=False, vision_authorized=True, proactive_vision=False),
        providers=[
            dict(
                id=model,
                base_url=f"http://127.0.0.1:{port}/v1",
                name="离线服务",
                model="test",
                supports_vision=True,
            )
        ],
        roles=dict(chat=model),
        personas=[
            dict(id="a", name="栖栖", skin="builtin:perch-bird", voice=dict(voice="A")),
            dict(id="b", name="青羽", skin=str(second), voice=dict(voice="B")),
        ],
        active_persona="a",
    )
    (folder / "files").mkdir()
    cfg["tools"] = dict(enabled=True, allowed_dirs=[str(folder / "files")])
    (folder / "config.json").write_text(json.dumps(cfg))
    with sqlite3.connect(folder / "data.db") as conn:
        conn.execute(
            "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, persona TEXT NOT NULL, role TEXT NOT NULL, display TEXT NOT NULL, llm_text TEXT NOT NULL, attachments TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, summarized INTEGER NOT NULL DEFAULT 0)"
        )
        for i in range(60):
            display = "帮我看一下提醒规则。" if i % 2 == 0 else "可以。晚上十点会提醒你休息。"
            conn.execute(
                "INSERT INTO messages (persona, role, display, llm_text, created_at) VALUES ('a',?,?,?,?)",
                ("user" if i % 2 == 0 else "assistant", display, display, i + 1),
            )


def invoke(page, cmd, **args):
    return page.evaluate("([cmd,args]) => window.__TAURI_INTERNALS__.invoke(cmd,args)", [cmd, args])


def launch(binary, folder, fn, *, measure=False):
    # Reject accidental launches of an installed or regular development build.
    with binary.open("rb") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
            if data.find(b"com.perch.frontendtest") < 0 or data.find(b"com.perch.app") >= 0:
                raise ValueError("Expected a dedicated Perch UI test build")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    profile = folder / uuid.uuid4().hex
    env = dict(
        os.environ,
        PERCH_DATA_DIR=str(folder),
        WEBVIEW2_USER_DATA_FOLDER=str(profile),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1",
        PERCH_UPDATE_NO_INSTALL="1",
    )
    with sync_playwright() as pw, (folder / "output.log").open("ab") as log:
        at = time.perf_counter()
        proc = subprocess.Popen(
            [str(binary)], env=env, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW
        )
        try:
            for _ in range(150):
                assert proc.poll() is None, proc.returncode
                with socket.socket() as sock:
                    sock.settimeout(0.1)
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        break
                time.sleep(0.08)
            browser = pw.chromium.connect_over_cdp("http://127.0.0.1:" + str(port), timeout=5000)
            pages = {}
            for _ in range(80):
                for ctx in browser.contexts:
                    for pg in ctx.pages:
                        if pg in pages.values():
                            continue
                        try:
                            label = pg.evaluate("window.__TAURI_INTERNALS__?.metadata.currentWindow.label")
                            if label:
                                pages[label] = pg
                        except Exception:
                            pass
                if len(pages) == 5:
                    break
                if pages:
                    next(iter(pages.values())).wait_for_timeout(90)
                else:
                    time.sleep(0.09)
            print("connected", binary.name, pages.keys(), browser.version)
            for key, selector in [
                ("pet", "canvas"),
                ("bubble", "textarea"),
                ("chat", ".msg"),
                ("settings", ".tab"),
            ]:
                page = pages[key]
                page.set_default_timeout(5000)
                page.wait_for_selector(selector, state="attached")
            print(
                "Ready ms", round((time.perf_counter() - at) * 1000), "DPR", page.evaluate("devicePixelRatio")
            )
            if measure:
                time.sleep(5)
            processes = [psutil.Process(proc.pid)] + psutil.Process(proc.pid).children(recursive=True)
            for p in processes:
                p.cpu_percent()
            time.sleep(12 if measure else 4)
            processes = [p for p in processes if p.is_running()]
            print(
                "Idle MiB",
                round(sum(p.memory_info().rss for p in processes) / 1048576, 1),
                "% one CPU",
                round(sum(p.cpu_percent() for p in processes), 1),
            )
            for label, cmd, args in [
                ("bubble", "bubble_open", dict(mode="input")),
                ("chat", "open_chat", {}),
                ("settings", "open_settings", {}),
            ]:
                start = time.perf_counter()
                invoke(pages["pet"], cmd, **args)
                pages[label].wait_for_function(
                    "window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible')", polling=20
                )
                print(label, "first show ms", round(1000 * (time.perf_counter() - start)))
                if label == "chat":
                    print(
                        "scroll 60 frames ms",
                        pages["chat"].evaluate("""async () => {
                      const list=document.querySelector('.chat-list'); const at=performance.now();
                      for(let i=0;i<60;i++){list.scrollTop=list.scrollHeight*i/59; await new Promise(requestAnimationFrame);}
                      return Math.round(performance.now()-at);
                    }"""),
                    )
            fn(pages, folder)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            time.sleep(1)


def baseline(pages, folder):
    assert invoke(pages["chat"], "settings_get")["activePersona"] == "a"
    print("baseline data OK")


def upgrade(pages, folder):
    chat = pages["chat"]
    bubble = pages["bubble"]
    settings = pages["settings"]
    pet = pages["pet"]
    errors = []
    for page in pages.values():
        page.on("pageerror", lambda e: errors.append(str(e)))
    expect(settings.locator(".model-summary")).to_contain_text("全局主对话")
    settings.get_by_label("模型名", exact=True).fill("model-two")
    settings.get_by_text("测试连接", exact=True).click()
    expect(settings.locator(".card-actions .ok")).to_be_visible()
    settings.locator("footer button.primary").click()
    expect(settings.locator("footer .ok")).to_have_text("配置已保存")
    cfg = invoke(chat, "settings_get")
    assert (
        cfg["proactive"]["quiet_start"] == "22:03"
        and cfg["awareness"]["vision_authorized"]
        and cfg["voice"]["hotkey"] == "Alt+R"
    )
    assert cfg["providers"][0]["model"] == "model-two"
    screens = invoke(chat, "desktop_get")["screens"]
    print("save old config OK", screens)
    settings.locator("nav").get_by_text("常规与外观").click()
    work = settings.get_by_label("工作模式", exact=True)
    assert work.is_checked()
    work.click()
    expect(work).not_to_be_checked()
    assert not invoke(pet, "desktop_get")["workMode"]
    invoke(pet, "desktop_action", action="work_mode")
    expect(work).to_be_checked()
    if len(screens) > 1:
        for screen, name in [screens[1], screens[0]]:
            settings.get_by_role("button", name="移到" + name).click()
            pet.wait_for_function(
                """async id => (await window.__TAURI_INTERNALS__.invoke('plugin:window|current_monitor'))?.name===id""",
                arg=screen,
                timeout=6000,
            )
            print("Pet moved to", name, "DPR", pet.evaluate("devicePixelRatio"))
    settings.locator("nav").get_by_text("角色与陪伴").click()
    expect(settings.locator(".skin-preview canvas")).to_be_visible()
    settings.locator("aside").get_by_text("青羽").click()
    expect(settings.locator(".model-summary")).to_contain_text("B")
    expect(settings.locator(".skin-preview canvas")).to_be_visible()
    settings.get_by_label("动作预览", exact=False).select_option("wave")
    assert invoke(chat, "skin_info")["id"] == "builtin:perch-bird"
    slider = settings.get_by_label("好感度", exact=True)
    slider.focus()
    slider.press("ArrowRight")
    settings.get_by_text("保存关系", exact=True).click()
    settings.wait_for_function(
        """async()=> (await window.__TAURI_INTERNALS__.invoke('relation_get',{persona:'b'})).affection===51"""
    )
    assert invoke(chat, "relation_get", persona="a")["affection"] == 50
    invoke(chat, "memory_save", id=None, kind="core", content="共享测试")
    assert invoke(chat, "memory_list")[0]["content"] == "共享测试"
    print("isolated preview and relationship OK")
    invoke(pet, "bubble_open", mode="input")
    field = bubble.locator("textarea")
    field.fill("保留草稿")
    missing = folder / "提醒规则.md"
    field.evaluate("""el => {
        const transfer=new DataTransfer();
        const canvas=document.createElement('canvas');
        const bytes=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), c=>c.charCodeAt(0));
        transfer.items.add(new File([bytes], 'p.png',{type:'image/png'}));
        el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
    }""")
    expect(chat.locator(".chip-img")).to_have_count(1)
    invoke(pet, "pet_drop_files", paths=[str(missing)])
    expect(bubble.locator(".chip")).to_have_count(2)
    for i in range(3):
        for page, title, other in [(bubble, "展开成聊天窗口", chat), (chat, "收回气泡", bubble)]:
            page.get_by_role("button", name=title).click()
            other.wait_for_function(
                "window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible')", polling=30, timeout=4200
            )
            page.wait_for_function(
                "async () => !await window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible')",
                polling=30,
                timeout=4200,
            )
            expect(other.locator("textarea")).to_have_value("保留草稿")
            expect(other.locator(".chips .chip")).to_have_count(2)
    print("3 round trips OK")
    field.press("Enter")
    expect(bubble.locator(".error")).to_contain_text("提醒规则.md")
    expect(field).to_have_value("保留草稿")
    expect(bubble.locator(".chip")).to_have_count(2)
    assert not list((folder / "attachments").iterdir())
    missing.write_text("22:00", encoding="utf-8")
    field.press("Enter")
    expect(bubble.locator(".bubble-reply")).to_contain_text("测试开始")
    bubble.get_by_role("button", name="展开成聊天窗口").click()
    expect(chat.locator(".streaming")).to_contain_text("测试开始")
    chat.locator("select").select_option("b")
    expect(chat.locator(".empty")).to_be_visible()
    expect(chat.locator("textarea")).to_have_value("")
    chat.locator("textarea").fill("青羽草稿")
    expect(chat.get_by_text("仍在回复", exact=False)).to_be_visible()
    expect(chat.get_by_text("发送", exact=True)).to_be_enabled(timeout=9000)
    assert invoke(chat, "memory_list")[0]["content"] == "共享测试"
    chat.locator("select").select_option("a")
    expect(chat.locator(".msg").last).to_contain_text("本轮完成")
    expect(chat.locator("textarea")).to_have_value("")
    assert len([m for m in invoke(chat, "chat_history")["messages"] if m["display"] == "保留草稿"]) == 1
    print("preflight, streaming, persona isolation OK")
    assert len(list((folder / "attachments").iterdir())) == 1
    for decision in ["拒绝", "仅本次允许"]:
        chat.locator("textarea").fill("write-preview")
        chat.locator("textarea").press("Enter")
        chat.wait_for_function(
            "document.querySelector('.diff')?.textContent.includes('ok-end')", timeout=6000
        )
        approval = invoke(chat, "pending_approvals")[0]
        assert approval["truncated"] and approval["persona"] == "a"
        expect(bubble.locator(".approval")).to_have_count(1)
        if decision == "拒绝":
            chat.reload()
            chat.wait_for_function(
                "document.querySelector('.diff')?.textContent.includes('ok-end')", timeout=6000
            )
            assert invoke(chat, "pending_approvals")[0]["id"] == approval["id"]
        chat.get_by_text(decision, exact=True).click()
        invoke(chat, "tool_approve", id=approval["id"], decision="deny" if decision != "拒绝" else "allow")
        expect(bubble.locator(".approval")).to_have_count(0)
        expect(chat.locator(".approval")).to_have_count(0)
        expect(chat.get_by_text("停止", exact=True)).to_have_count(0)
        target = folder / "files" / "result.txt"
        if decision == "拒绝":
            assert not target.exists()
        else:
            assert target.read_text() == "x" * 21000 + "ok-end"
    print("Full diff / duplicate approval OK")
    chat.locator("textarea").fill("multi-write")
    chat.locator("textarea").press("Enter")
    chat.get_by_text("本轮允许", exact=True).click()
    expect(chat.get_by_text("停止", exact=True)).to_have_count(0)
    for i in (0, 1):
        assert (folder / "files" / f"test-{i}.txt").read_text() == f"approved-{i}"
    chat.locator("textarea").fill("write-preview")
    chat.locator("textarea").press("Enter")
    chat.get_by_text("拒绝", exact=True).click()
    expect(chat.get_by_text("停止", exact=True)).to_have_count(0)
    print("Turn approval scope OK")
    chat.locator("textarea").fill("cancel-check")
    chat.locator("textarea").press("Enter")
    expect(chat.locator(".streaming")).to_contain_text("测试开始")
    live = invoke(chat, "chat_history")["live"]["active"]
    invoke(chat, "chat_cancel", persona="a", requestId=live["id"] - 1)
    chat.reload()
    expect(chat.locator(".streaming")).to_contain_text("分段回复")
    chat.get_by_text("停止", exact=True).click()
    expect(chat.get_by_text("停止", exact=True)).to_have_count(0)
    print("reload and cancellation OK")
    chat.locator("textarea").fill("failure")
    chat.locator("textarea").press("Enter")
    expect(chat.locator(".recovery")).to_be_visible()
    chat.get_by_text("恢复到输入框", exact=True).click()
    expect(chat.locator("textarea")).to_have_value("failure")
    assert len([m for m in invoke(chat, "chat_history")["messages"] if m["display"] == "failure"]) == 1
    print("recover without replay OK")
    print("Errors", errors)
    assert not errors, errors


def rollback(pages, folder):
    cfg = invoke(pages["chat"], "settings_get")
    assert cfg["providers"][0]["model"] == "model-two" and cfg["proactive"]["quiet_start"] == "22:03"
    assert cfg["voice"]["hotkey"] == "Alt+R" and cfg["awareness"]["vision_authorized"]
    assert any(
        m["display"] == "测试开始分段回复本轮完成" for m in invoke(pages["chat"], "chat_history")["messages"]
    )
    print("rollback OK")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--old", type=Path, help="optional baseline executable with the same test id")
    parser.add_argument(
        "--benchmark", action="store_true", help="measure startup without sending test messages"
    )
    parser.add_argument("--repeat", type=int, default=1)
    args = parser.parse_args()
    config = json.dumps(dict(identifier="com.perch.frontendtest", productName="Perch UI Test"))
    subprocess.run(
        ["cargo", "build", "--features", "tauri/custom-protocol"],
        cwd=root / "src-tauri",
        env=dict(os.environ, TAURI_CONFIG=config),
        check=True,
    )
    with ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for _ in range(args.repeat):
            folder = base / ("ui-native-" + uuid.uuid4().hex[:8])
            print(folder)
            setup(folder, server.server_port)
            if args.benchmark:
                if args.old:
                    launch(args.old, folder, baseline, measure=True)
                launch(new, folder, baseline, measure=True)
            else:
                launch(new, folder, upgrade)
                if args.old:
                    launch(args.old, folder, rollback)
        server.shutdown()


if __name__ == "__main__":
    main()
