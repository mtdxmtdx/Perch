# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.66.1", "psutil==7.2.2"]
# ///
"""Run a production build against deterministic desktop IPC fixtures."""

import argparse
import json
import re
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import psutil
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SIZES = {
    "pet": (144, 156),
    "bubble": (320, 650),
    "chat": (460, 700),
    "status": (320, 120),
    "settings": (860, 680),
}


class LocalFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def benchmark(context, url, out, errors):
    pages = {}
    timing = {}
    for label, (width, height) in SIZES.items():
        page = context.new_page()
        page.set_default_timeout(4500)
        page.set_viewport_size(dict(width=width, height=height))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"{url}/#{label}")
        page.wait_for_load_state("networkidle")
        page.wait_for_selector(
            {"pet": "canvas", "status": ".tags", "settings": ".tab", "bubble": "textarea", "chat": ".msg"}[
                label
            ],
            timeout=5000,
        )
        timing[label] = page.evaluate("performance.getEntriesByName('first-contentful-paint')[0]?.startTime")
        page.screenshot(path=out / f"{label}.png", omit_background=True)
        pages[label] = page
    processes = [
        p
        for p in psutil.Process().children(recursive=True)
        if p.name().lower() in ("chrome.exe", "msedge.exe", "chrome", "chromium")
    ]
    for proc in processes:
        proc.cpu_percent()
    time.sleep(3)
    idle = [p for p in processes if p.is_running()]
    rss = round(sum(p.memory_info().rss for p in idle) / 1048576, 1)
    cpu = round(sum(p.cpu_percent() for p in idle), 1)
    pages["chat"].bring_to_front()
    scroll = pages["chat"].evaluate("""async () => {
      const list = document.querySelector('.chat-list');
      const start = performance.now();
      for (let i=0; i<60; i++) {
        list.scrollTop = list.scrollHeight * i / 59;
        await new Promise(resolve => {requestAnimationFrame(resolve); setTimeout(resolve, 80);});
      }
      return Math.round(performance.now()-start);
    }""")
    print(
        json.dumps(
            dict(first_paint_ms=timing, rss_mib=rss, cpu_one_core_percent=cpu, scroll_60_frames_ms=scroll)
        ),
        flush=True,
    )
    return pages


def widths(settings):
    for width, height in [(860, 680), (640, 480)]:
        settings.set_viewport_size(dict(width=width, height=height))
        yield settings.locator("main").evaluate("(el) => [el.clientWidth, el.scrollWidth]")


def baseline(pages):
    bubble, chat = pages["bubble"], pages["chat"]
    bubble.locator("textarea").fill("保留这一段")
    bubble.locator('[title^="添加图片"]').click()
    bubble.locator('[title^="展开成"]').click()
    expect(chat.locator("textarea")).to_have_value("")
    bubble.evaluate("fixture.fail = 'chat_send'")
    bubble.locator("textarea").press("Enter")
    expect(bubble.locator(".error")).to_be_visible()
    expect(bubble.locator(".chips")).to_have_count(0)
    chat.evaluate("fixture.dispatch('chat-event',{type:'start',persona:'a'})")
    chat.locator("textarea").fill("旧草稿")
    chat.locator("select").select_option("b")
    expect(chat.locator(".empty")).to_be_visible()
    chat.evaluate("fixture.dispatch('chat-event',{type:'error',persona:'a',error:'已停止'})")
    expect(chat.get_by_text("停止", exact=True)).to_be_visible()
    expect(chat.locator("textarea")).to_have_value("旧草稿")
    chat.evaluate("fixture.dispatch('tool-approval',fixture.approval)")
    expect(chat.locator(".diff")).to_have_css("user-select", "none")
    chat.get_by_text("拒绝", exact=True).click()
    print("Original main widths", list(widths(pages["settings"])))
    bubble.evaluate("fixture.write('settings',{...fixture.settings,providers:[]})")
    bubble.reload()
    expect(bubble.locator(".model-setup")).to_be_visible()
    print("Baseline reproduced")


def conversation(pages, out):
    bubble, chat = pages["bubble"], pages["chat"]
    text = "帮我看一下提醒规则"
    field = bubble.locator("textarea")
    field.fill(text)
    bubble.get_by_role("button", name="添加图片或文件").click()
    expect(chat.locator(".chips .chip")).to_have_count(1)
    bubble.bring_to_front()
    bubble.locator(".bubble-wrap").screenshot(path=out / "draft-bubble.png", omit_background=True)
    chat.bring_to_front()
    chat.locator(".tasks").click()
    chat.screenshot(path=out / "draft-chat.png")
    chat.locator(".tasks").click()
    field.evaluate("""el => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([1,2,3])], '图片.png', {type:'image/png'}));
      el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    }""")
    expect(chat.locator(".chip-img")).to_have_count(1)
    for i in range(3):
        for page, title, other, n in [(bubble, "展开成聊天窗口", chat, 1), (chat, "收回气泡", bubble, 2)]:
            page.get_by_role("button", name=title).click()
            page.wait_for_function("n => fixture.read('transfers',0) === n", arg=2 * i + n, timeout=4000)
            expect(other.locator("textarea")).to_have_value(text)
            expect(other.locator(".chips .chip")).to_have_count(2)
    bubble.evaluate("fixture.fail = 'chat_send'")
    bubble.bring_to_front()
    field.press("Enter")
    expect(bubble.locator(".error")).to_contain_text("提醒规则.md")
    expect(field).to_have_value(text)
    expect(bubble.locator(".chips .chip")).to_have_count(2)
    chat.evaluate("""() => {
      const active = {id:1,persona:'a',name:'栖栖',text:'生成中',tools:[],userId:10};
      fixture.write('live',{seq:2,active});
      fixture.dispatch('chat-event',{type:'begin',seq:1,requestId:1,persona:'a',name:'栖栖'});
      fixture.dispatch('chat-event',{type:'delta',seq:2,requestId:1,persona:'a',text:'生成中'});
    }""")
    expect(chat.locator(".streaming")).to_contain_text("生成中")
    chat.evaluate("fixture.dispatch('settings-changed')")
    expect(chat.locator(".streaming")).to_contain_text("生成中")
    chat.locator("select").select_option("b")
    expect(chat.locator(".empty")).to_be_visible()
    expect(chat.locator("textarea")).to_have_value("")
    expect(chat.get_by_text("停止", exact=True)).to_have_count(0)
    expect(chat.get_by_text("栖栖 仍在回复", exact=False)).to_be_visible()
    chat.locator("textarea").fill("青羽的草稿")
    chat.evaluate("""() => {
      fixture.write('live',{seq:3,active:null});
      fixture.dispatch('chat-event',{type:'finish',seq:3,persona:'a',requestId:1,error:'已停止'});
    }""")
    expect(chat.get_by_text("发送", exact=True)).to_be_enabled()
    chat.locator("select").select_option("a")
    expect(chat.locator("textarea")).to_have_value(text)
    expect(chat.locator(".chips .chip")).to_have_count(2)
    chat.evaluate("fixture.dispatch('tool-approval',fixture.approval)")
    expect(bubble.locator(".approval")).to_be_visible()
    expect(chat.locator(".diff")).to_have_css("user-select", "text")
    chat.get_by_text("拒绝", exact=True).click()
    expect(bubble.locator(".approval")).to_have_count(0)
    expect(chat.locator(".approval")).to_have_count(0)
    expect(chat.locator(".md").last).to_have_css("user-select", "text")
    chat.bring_to_front()
    chat.get_by_role("button", name="复制代码").click()
    assert "const label" in chat.evaluate("navigator.clipboard.readText()")
    chat.locator(".tasks").click()
    expect(chat.locator(".sessions-panel")).to_have_text(re.compile(".*Codex.*"))
    chat.set_viewport_size(dict(width=740, height=500))
    assert chat.locator(".sessions-panel").bounding_box()["x"] > 400
    chat.set_viewport_size(dict(width=360, height=420))
    assert chat.locator(".chat-list").evaluate("el => el.scrollWidth === el.clientWidth")
    for name in ["图片.png", "提醒规则.md"]:
        chat.get_by_role("button", name="移除 " + name).click()
    chat.locator("textarea").fill("@")
    expect(chat.locator(".commands")).to_be_visible()
    chat.locator("textarea").press("Enter")
    expect(chat.locator("textarea")).to_have_value("@帮助")
    chat.evaluate("fixture.dispatch('voice',{state:'recording'})")
    chat.evaluate("fixture.dispatch('voice',{state:'partial',text:'实时预览'})")
    expect(chat.locator(".voice-heard")).to_have_text("实时预览")
    chat.evaluate("fixture.dispatch('voice',{state:'result',sent:true,text:'识别结果'})")
    expect(chat.locator("textarea")).to_have_value("@帮助")
    field = chat.locator("textarea")
    field.fill("中文选词")
    field.evaluate("""el => {
      el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
      el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
    }""")
    assert chat.evaluate("!fixture.calls.includes('chat_send')")
    field.press("Shift+Enter")
    expect(field).to_have_value("中文选词\n")
    chat.evaluate(
        "fixture.dispatch('tauri://drag-drop',{paths:['C:/test/拖入.txt'],position:{x:1,y:1}},'chat')"
    )
    expect(chat.get_by_text("拖入.txt")).to_be_visible()
    chat.get_by_role("button", name="移除 拖入.txt").click()
    chat.wait_for_function("fixture.read('draft-a').items.length===0")
    chat.evaluate("""() => {
      const draft=fixture.read('draft-a');
      fixture.write('draft-a',{...draft,text:'另一处的新内容',version:draft.version+1});
    }""")
    field.fill("本窗口的内容")
    expect(chat.locator(".draft-conflict")).to_contain_text("本窗口的内容")
    expect(field).to_have_value("另一处的新内容")
    chat.get_by_text("用同步稿").click()
    chat.evaluate("fixture.fail='conversation_switch'")
    chat.get_by_role("button", name="收回气泡").click()
    expect(chat.locator(".composer .error")).to_be_visible(timeout=4200)
    expect(field).to_have_value("另一处的新内容")
    chat.evaluate("fixture.fail=''")
    chat.locator(".tasks").click()
    chat.locator(".chat-list").evaluate("""el => {
        el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-400}));
        el.scrollTop=300;
    }""")
    expect(chat.locator(".back-bottom")).to_be_visible()
    top = chat.locator(".chat-list").evaluate("el=>el.scrollTop")
    chat.evaluate("""() => {
        const message={...fixture.messages[1],id:55,display:'另一条回复'};
        for (let seq=4; seq<=5; seq++) fixture.dispatch('chat-event',{seq,type:'added',persona:'a',message});
    }""")
    expect(chat.locator("#message-55")).to_have_count(1)
    assert abs(chat.locator(".chat-list").evaluate("el=>el.scrollTop") - top) < 2
    chat.get_by_text("回到最新").click()
    expect(chat.locator(".back-bottom")).to_have_count(0)
    chat.evaluate("fixture.dispatch('voice',{state:'recording'})")
    chat.evaluate("fixture.dispatch('voice',{state:'partial',text:'放弃识别'})")
    chat.evaluate("fixture.dispatch('voice',{state:'idle'})")
    expect(field).to_have_value("另一处的新内容")
    status = pages["status"]
    status.evaluate("""() => {
        fixture.write('settings',{...fixture.settings,agents:{status_tag:false}});
        fixture.dispatch('settings-changed');
        fixture.dispatch('seeing-screen',true);
    }""")
    expect(status.locator(".tag.working")).to_have_count(0)
    expect(status.locator(".tag.seeing")).to_contain_text("正在看屏")
    print("Conversation passed")


def contrast(page):
    palette = page.evaluate("""() => {
        const styles=getComputedStyle(document.documentElement);
        const names=['text','muted','accent','danger','ok','accent-text','panel','bg','accent-soft'];
        return Object.fromEntries(names.map(name=>[name,styles.getPropertyValue('--'+name).trim()]));
    }""")

    def luminance(key):
        value = palette[key].lstrip("#")
        if len(value) == 3:
            value = "".join(c * 2 for c in value)
        channels = [n / 255 for n in bytes.fromhex(value)]
        linear = [n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4 for n in channels]
        return sum(n * w for n, w in zip(linear, (0.2126, 0.7152, 0.0722)))

    pairs = [(fg, bg) for fg in ("text", "muted", "accent", "danger", "ok") for bg in ("panel", "bg")]
    pairs.extend([("accent-text", "accent"), ("accent", "accent-soft")])
    ratios = []
    for fg, bg in pairs:
        dark, light = sorted([luminance(fg), luminance(bg)])
        ratio = (light + 0.05) / (dark + 0.05)
        assert ratio >= 4.5, (fg, bg, ratio)
        ratios.append(ratio)
    print("Minimum text contrast", page.locator("html").get_attribute("data-theme"), round(min(ratios), 2))


def settings_check(page):
    page.bring_to_front()
    contrast(page)
    print("Main widths", list(widths(page)))
    for width, height in [(640, 480), (860, 680)]:
        page.set_viewport_size(dict(width=width, height=height))
        page.evaluate("fixture.write('settings',{...fixture.settings,providers:[],roles:{}})")
        page.reload()
        page.get_by_label("添加模型").select_option("0")
        page.get_by_label("模型名", exact=True).fill("local-test")
        page.get_by_label("API Key").fill("test-value")
        page.get_by_text("推理与模型能力").click()
        page.get_by_text("模型用途 ·", exact=False).click()
        page.get_by_text("测试连接", exact=True).click()
        expect(page.get_by_text("连接成功", exact=True)).to_be_visible()
        assert page.locator("main").evaluate("el => el.clientWidth === el.scrollWidth")
        page.evaluate("fixture.fail='provider_set_key'")
        page.locator("footer button.primary").click()
        expect(page.get_by_text("重试密钥")).to_be_visible()
        page.evaluate("fixture.fail=''")
        page.get_by_text("重试密钥").click()
        expect(page.get_by_text("密钥已保存")).to_be_visible()
        assert page.evaluate("fixture.calls.filter(x => x === 'settings_save').length") == 1
        page.reload()
        expect(page.get_by_label("模型名", exact=True)).to_have_value("local-test")
    page.get_by_label("模型名", exact=True).fill("draft")
    page.evaluate("""() => {
        const cfg = fixture.read('settings');
        cfg.activePersona='b';
        cfg.providers[0].model='outside';
        fixture.write('settings',cfg);
        fixture.dispatch('settings-changed');
    }""")
    expect(page.locator(".conflict")).to_contain_text("outside")
    expect(page.locator("footer button.primary")).to_be_disabled()
    page.get_by_text("保留编辑值", exact=False).click()
    page.get_by_text("常规与外观", exact=True).first.click()
    page.get_by_label("窗口外观").select_option("dark")
    page.locator("footer button.primary").click()
    expect(page.locator("html")).to_have_attribute("data-theme", "dark")
    contrast(page)
    assert page.evaluate("fixture.read('settings').activePersona") == "b"
    assert page.evaluate("fixture.read('settings').providers[0].model") == "draft"
    page.set_viewport_size(dict(width=640, height=480))
    for tab in ["常规与外观", "角色与陪伴", "对话与模型", "语音与感知", "工具与集成"]:
        page.locator("nav").get_by_text(tab).click()
        for section in page.locator(".group-head button").all():
            section.click()
            assert page.locator("main").evaluate("el => el.clientWidth===el.scrollWidth"), (
                section.inner_text()
            )
    page.locator("nav").get_by_text("角色与陪伴").click()
    page.locator(".personas aside button").first.click()
    expect(page.locator(".skin-preview")).to_have_count(1)
    expect(page.locator(".skin-preview")).to_contain_text("未找到皮肤")
    expect(page.get_by_label("好感度")).to_have_count(1)
    page.evaluate("fixture.write('settings',{...fixture.settings,providers:[],roles:{}})")
    print("Settings passed")


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--dist", type=Path, default=ROOT / "dist")
    parser.add_argument("--out", type=Path, default=ROOT / ".repair-artifacts" / "ui-check")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    errors = []
    with (
        ThreadingHTTPServer(("127.0.0.1", 0), partial(LocalFiles, directory=str(args.dist))) as server,
        sync_playwright() as playwright,
    ):
        Thread(target=server.serve_forever, daemon=True).start()
        browser = playwright.chromium.launch(channel="msedge", headless=True)
        try:
            print("Edge", browser.version)
            context = browser.new_context(locale="zh-CN", permissions=["clipboard-read", "clipboard-write"])
            context.add_init_script(path=Path(__file__).with_name("fixture.js"))
            pages = benchmark(context, f"http://127.0.0.1:{server.server_port}", args.out, errors)
            if args.baseline:
                baseline(pages)
            else:
                conversation(pages, args.out)
                settings_check(pages["settings"])
                bubble = pages["bubble"]
                bubble.reload()
                expect(bubble.locator(".model-setup")).to_be_visible()
                bubble.evaluate("fixture.fail='model_setup_save'")
                bubble.get_by_placeholder("粘贴 API Key").fill("fixture")
                bubble.get_by_text("连接", exact=True).click()
                expect(bubble.locator(".model-setup .error")).to_be_visible()
                bubble.get_by_text("以后再说").click()
                expect(bubble.locator(".model-setup")).to_have_count(0)
                print("First run passed")
            assert not errors, errors
        finally:
            if errors:
                print(errors)
            browser.close()
            server.shutdown()


if __name__ == "__main__":
    run()
