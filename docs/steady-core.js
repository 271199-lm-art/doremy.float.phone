// 稳态 · 启动包 v1（apiVersion 1）
//
// 一个插件解决"对话越长越发不出去"这件事：
// 在模型请求真正发出前，把过大的上下文就地压到目标体积以内。
//
// 为什么走 llm.request 而不是改 fetch：
// 这是宿主官方的管线点，改的是 messages 本体，不碰网络层、不和别的插件抢 fetch。
//
// 做三件事：
//   1) 超长工具结果截断（保留前 2500 字）
//   2) 旧消息里的图片（dataURL/图片块）换成占位文字，最近 4 条不动
//   3) 总量仍超限 → 从最老的一轮开始整轮丢弃，并在 system 里加一条压缩提示
//
// 不改界面、不加浮层，只在插件设置区显示一行最近状态。

const LIMIT_CHARS = 90000; // 目标体积（按 JSON 字符数近似）
const TOOL_TEXT_MAX = 2500;
const KEEP_IMAGE_TAIL = 4;
const MIN_KEEP_TURNS = 4;

const PLACEHOLDER_IMG = "［早前图片已省略］";
const NOTE =
  "［上下文压缩］为控制请求体积，较早的对话已省略，你只能看到最近部分。" +
  "若对方提到更早的事，请说明你看不到那段细节、请对方复述，不要编造。";

export default {
  manifest: {
    id: "steady-core",
    name: "稳态 · 启动包",
    apiVersion: 1,
    version: "1.0.0",
    author: "豆包",
    description:
      "在请求发出前压缩过大的上下文：截断超长工具结果、旧图片换占位、必要时整轮丢弃较早对话。用于治对话变长后 Failed to fetch。不改任何界面。",
    permissions: ["chat.read", "ai"],
    settings: [
      { key: "on", label: "启用上下文压缩", type: "boolean", default: true },
      { key: "toolTrim", label: "截断超长工具结果", type: "boolean", default: true },
      { key: "stripImages", label: "旧消息图片换占位", type: "boolean", default: true },
      { key: "dropHistory", label: "超限时丢弃较早对话", type: "boolean", default: true },
      {
        key: "limit",
        label: "目标体积（KB）",
        type: "number",
        default: 90,
      },
    ],
  },
  setup(ctx) {
    const read = (key, fallback) => {
      try {
        const v = ctx.system.settings.get(key);
        return v === undefined || v === null ? fallback : v;
      } catch {
        return fallback;
      }
    };
    const log = (...args) => {
      try {
        ctx.system.log(...args);
      } catch {
        /* 忽略 */
      }
    };
    const kb = n => Math.round(n / 1024);

    let last = null; // { before, after, messages, toolsAgo }

    const sizeOfMessages = msgs => {
      try {
        return JSON.stringify(msgs).length;
      } catch {
        return 0;
      }
    };

    const stripImages = (content, placeholder) => {
      if (!Array.isArray(content)) return { content, changed: false };
      let changed = false;
      const out = [];
      for (const part of content) {
        const type = part && part.type;
        if (type === "image_url" || type === "image" || type === "input_image") {
          changed = true;
          out.push({ type: "text", text: placeholder });
        } else if (type === "text" && typeof part.text === "string") {
          if (
            part.text.length > 20000 &&
            /data:image\/[a-z0-9+.\-]+;base64/i.test(part.text)
          ) {
            out.push({
              type: "text",
              text: part.text.replace(
                /data:image\/[a-z0-9+.\-]+;base64,[A-Za-z0-9+/=]+/gi,
                placeholder,
              ),
            });
            changed = true;
          } else {
            out.push(part);
          }
        } else {
          out.push(part);
        }
      }
      return { content: out, changed };
    };

    const compact = msgs => {
      const before = sizeOfMessages(msgs);
      let changed = false;
      const limit = Math.max(30, Number(read("limit", 90)) || 90) * 1024;

      // 1) 工具结果截断
      if (read("toolTrim", true)) {
        for (const m of msgs) {
          if (
            (m.role === "tool" || m.role === "function") &&
            typeof m.content === "string" &&
            m.content.length > TOOL_TEXT_MAX
          ) {
            m.content = `${m.content.slice(0, TOOL_TEXT_MAX)}\n［工具结果过长，已截断］`;
            changed = true;
          }
          if (m.role === "assistant" && typeof m.content === "string" && m.content.length > 40000) {
            m.content = `${m.content.slice(0, 40000)}［已截断］`;
            changed = true;
          }
        }
      }

      // 2) 旧图片降级
      if (read("stripImages", true)) {
        const tailStart = Math.max(0, msgs.length - KEEP_IMAGE_TAIL);
        for (let i = 0; i < tailStart; i += 1) {
          const r = stripImages(msgs[i].content, PLACEHOLDER_IMG);
          if (r.changed) {
            msgs[i].content = r.content;
            changed = true;
          }
        }
      }

      // 3) 仍超限 → 整轮丢弃
      if (read("dropHistory", true) && sizeOfMessages(msgs) > limit) {
        const sys = [];
        let rest = [];
        for (const m of msgs) {
          if (m.role === "system") sys.push(m);
          else rest.push(m);
        }

        let guard = 0;
        while (guard < 100) {
          guard += 1;
          if (sizeOfMessages(sys.concat(rest)) <= limit) break;

          let usersLeft = 0;
          for (const m of rest) if (m.role === "user") usersLeft += 1;
          if (usersLeft <= MIN_KEEP_TURNS) break;

          let firstUser = -1;
          for (let i = 0; i < rest.length; i += 1) {
            if (rest[i].role === "user") {
              firstUser = i;
              break;
            }
          }
          if (firstUser < 0) break;

          let nextUser = -1;
          for (let i = firstUser + 1; i < rest.length; i += 1) {
            if (rest[i].role === "user") {
              nextUser = i;
              break;
            }
          }
          if (nextUser < 0) break;

          rest = rest.slice(nextUser);
          changed = true;
        }

        const merged = sys.concat([{ role: "system", content: NOTE }], rest);
        msgs.length = 0;
        for (const m of merged) msgs.push(m);
      }

      return { before, after: sizeOfMessages(msgs), changed };
    };

    // ── 主钩子 ─────────────────────────────────────────────
    ctx.hooks.transform("llm.request", payload => {
      if (!read("on", true)) return payload;
      const msgs = payload && payload.messages;
      if (!Array.isArray(msgs) || msgs.length === 0) return payload;

      // 小请求直接放行，零开销
      if (sizeOfMessages(msgs) <= 60000) return payload;

      try {
        const r = compact(msgs);
        last = { before: r.before, after: r.after, count: msgs.length, at: Date.now() };
        if (r.changed) {
          log(
            `上下文压缩：${kb(r.before)}KB → ${kb(r.after)}KB · ` +
              `${msgs.length} 条 · 用途 ${payload.purpose || "chat"}`,
          );
        }
        if (r.after > LIMIT_CHARS * 1.5) {
          log("仍然偏大：角色卡或工具定义本身可能过大，建议在工具箱里关掉不用的工具");
        }
      } catch (e) {
        log(`压缩出错，本次跳过：${e && e.message ? e.message : e}`);
      }

      return payload;
    });

    // ── 设置区状态行（不碰聊天界面）────────────────────────
    try {
      ctx.ui.slot("settings.section", el => {
        const render = () => {
          if (!last) {
            el.textContent = "最近一次压缩：暂无记录（对话变长后才会触发）";
          } else {
            const t = new Date(last.at);
            const hh = String(t.getHours()).padStart(2, "0");
            const mm = String(t.getMinutes()).padStart(2, "0");
            el.textContent =
              `最近一次：${kb(last.before)}KB → ${kb(last.after)}KB · ` +
              `${last.count} 条消息 · ${hh}:${mm}`;
          }
          el.style.cssText =
            "font-size:12px;opacity:.7;line-height:1.7;padding:10px 0 2px;";
        };
        render();
        const timer = ctx.system.timers.setInterval(render, 3000);
        return () => {
          try {
            ctx.system.timers.clearInterval(timer);
          } catch {
            /* 忽略 */
          }
        };
      });
    } catch {
      /* 没有设置区不影响主体功能 */
    }

    log("稳态启动包已启用：请求超过 60KB 时开始压缩，目标 90KB");
  },
};
