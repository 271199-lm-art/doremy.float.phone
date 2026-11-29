// 稳态 v7 · 请求体积治理（apiVersion 1）
//
// 只做一件事：让真正发出去的请求别超体积。
// 长对话 + 工具结果 + 历史截图会把 body 撑到几百 KB，第二轮工具调用时
// 浏览器直接发不出去，表现就是 "Tool Stream Network Error ... Failed to fetch"。
//
// 本插件在请求发出前就地压缩：
//   1) 单个工具结果超长 → 截断并留标记
//   2) 旧消息里的截图 / base64 图片 → 换成一行占位，最近 4 条不动
//   3) 还是超限 → 从最老的「轮」开始整轮丢弃（user 与其后的 assistant/tool 一起删，
//      不会破坏 tool_calls 与 tool 消息的配对）
//
// 不重试（重试交给「流畅模式」插件，避免两层层层重试把上游打爆），
// 不改任何界面，不加浮层。

const LIMIT_KB = 88; // 压缩目标：请求体不超过 88KB
const TOOL_TEXT_MAX = 2500; // 单条工具结果保留字符数
const KEEP_IMAGE_TAIL = 4; // 最近几条消息里的图片不动
const MIN_KEEP_TURNS = 4; // 至少保留最近几轮对话

const AI_URL = /chat\/completions|v1\/chat|generateContent|streamGenerateContent|\/responses|\/completions|\/messages/i;

export default {
  manifest: {
    id: "steady-body",
    name: "稳态 · 请求体积治理",
    apiVersion: 1,
    version: "7.0.0",
    author: "豆包",
    description:
      "在请求发出前压缩过大的上下文：截断超长工具结果、把旧消息里的截图换成占位、必要时整轮丢弃较早对话，避免工具调用阶段 Failed to fetch。不改任何界面。",
    permissions: ["ui"],
    settings: [
      { key: "on", label: "启用请求体积治理", type: "boolean", default: true },
      { key: "toolTrim", label: "截断超长工具结果（保留前 2500 字）", type: "boolean", default: true },
      { key: "stripImages", label: "把旧消息里的图片换成占位文字", type: "boolean", default: true },
      { key: "dropHistory", label: "超限时允许丢弃较早的对话轮次", type: "boolean", default: true },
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
        /* 日志不可用不影响主流程 */
      }
    };

    if (typeof window === "undefined" || !window.fetch) return;
    if (window.__steadyBodyPatched) {
      log("稳态插件已在运行，本次跳过重复安装");
      return;
    }
    window.__steadyBodyPatched = true;

    const originalFetch = window.fetch;
    const sizeOf = obj => {
      try {
        return new Blob([JSON.stringify(obj)]).size;
      } catch {
        return 0;
      }
    };
    const kb = n => Math.round(n / 1024);

    const stripImages = (msg, placeholder) => {
      let changed = false;
      if (Array.isArray(msg.content)) {
        const out = [];
        for (const part of msg.content) {
          const type = part && part.type;
          if (type === "image_url" || type === "image" || type === "input_image") {
            changed = true;
            out.push({ type: "text", text: placeholder });
          } else {
            out.push(part);
          }
        }
        if (changed) msg.content = out;
        return changed;
      }
      if (typeof msg.content === "string" && /data:image\/[a-z0-9+.-]+;base64/i.test(msg.content)) {
        msg.content = msg.content.replace(
          /data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]+/gi,
          placeholder,
        );
        return true;
      }
      return false;
    };

    const compact = body => {
      if (!body || !Array.isArray(body.messages)) return { changed: false, before: 0, after: 0 };
      const before = sizeOf(body);
      let changed = false;

      // 1) 工具结果截断
      if (read("toolTrim", true)) {
        for (const m of body.messages) {
          if (
            (m.role === "tool" || m.role === "function") &&
            typeof m.content === "string" &&
            m.content.length > TOOL_TEXT_MAX
          ) {
            m.content = `${m.content.slice(0, TOOL_TEXT_MAX)}\n［工具结果过长，已截断］`;
            changed = true;
          }
          // 极端情况：assistant 自己背着巨量文本
          if (m.role === "assistant" && Array.isArray(m.content)) {
            const joined = m.content.map(p => (p && p.text ? p.text : "")).join("");
            if (joined.length > 40000) {
              m.content = `${joined.slice(0, 40000)}［已截断］`;
              changed = true;
            }
          }
        }
      }

      // 2) 旧图片降级
      if (read("stripImages", true)) {
        const tailStart = Math.max(0, body.messages.length - KEEP_IMAGE_TAIL);
        for (let i = 0; i < tailStart; i += 1) {
          if (stripImages(body.messages[i], "［早前图片已省略］")) changed = true;
        }
      }

      // 3) 仍然超限 → 整轮丢弃
      const limit = LIMIT_KB * 1024;
      if (read("dropHistory", true) && sizeOf(body) > limit) {
        const sys = [];
        let rest = [];
        for (const m of body.messages) {
          if (m.role === "system") sys.push(m);
          else rest.push(m);
        }

        let guard = 0;
        while (guard < 80) {
          guard += 1;
          if (sizeOf({ messages: sys.concat(rest), tools: body.tools }) <= limit) break;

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

        const note = {
          role: "system",
          content:
            "［上下文压缩］为控制请求体积，较早的对话已省略，你只能看到最近部分。" +
            "若对方提到更早的事，请说明你看不到那段细节，请对方复述，不要编造。",
        };
        body.messages = sys.concat([note], rest);
      }

      return { changed, before, after: sizeOf(body) };
    };

    window.fetch = function steadyFetch(input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const opts = init || {};
      const raw = typeof opts.body === "string" ? opts.body : null;

      if (!read("on", true) || !AI_URL.test(url) || !raw || raw.charAt(0) !== "{") {
        return originalFetch.call(window, input, init);
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return originalFetch.call(window, input, init);
      }
      if (!parsed || !Array.isArray(parsed.messages)) {
        return originalFetch.call(window, input, init);
      }

      // 小请求原样放行，不引入任何开销
      if (sizeOf(parsed) <= 60000) return originalFetch.call(window, input, init);

      const result = compact(parsed);
      if (!result.changed) return originalFetch.call(window, input, init);

      log(
        `请求体积治理：${kb(result.before)}KB → ${kb(result.after)}KB · ` +
          `消息 ${parsed.messages.length} 条 · 工具 ${Array.isArray(parsed.tools) ? parsed.tools.length : 0} 个`,
      );

      if (result.after > LIMIT_KB * 1024) {
        log(
          `仍然超出目标（${kb(result.after)}KB），多半是角色卡或工具定义本身过大，` +
            `可考虑在工具箱里关掉不用的工具`,
        );
      }

      try {
        return originalFetch.call(window, input, Object.assign({}, opts, { body: JSON.stringify(parsed) }));
      } catch {
        return originalFetch.call(window, input, init);
      }
    };

    log("稳态插件已启用：请求体超过 60KB 时开始压缩，目标 88KB");
  },
};
