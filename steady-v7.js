/* steady-v7.js — 小手机 稳态插件
 *
 * 解决的问题：长对话 / 工具结果 / 历史图片让请求体越滚越大，
 * 到第二轮工具调用（Tool Stream）时浏览器发不出去，报
 * "Tool Stream Network Error connecting to AI Provider: Failed to fetch"。
 *
 * 做法：只在请求体超过阈值时才动手，平时完全透传。
 *   1. 单个工具结果超过字数上限就截断
 *   2. 旧消息里的图片（base64 / 图片块）替换成占位，保留最近几条不动
 *   3. 仍然超限 → 从最老的「轮」开始整轮丢弃（user + 其后的 assistant/tool 一起丢，不会破坏配对）
 *   4. 失败自动重试，第二轮收紧阈值，第三轮去掉工具定义只保聊天
 *
 * 不改任何界面、不加浮层，出错只在 console 里留一行。
 */
(function () {
  'use strict';

  if (window.__steadyV7) return;
  window.__steadyV7 = true;

  var AI_RE = /chat\/completions|v1\/chat|generateContent|streamGenerateContent|\/responses|\/completions|\/messages/i;

  var TIERS = [
    { limit: 110 * 1024, toolChars: 2500, keepTurns: 6 },
    { limit: 80 * 1024, toolChars: 1200, keepTurns: 4 },
    { limit: 58 * 1024, toolChars: 800, keepTurns: 2 }
  ];

  function sizeOf(obj) {
    try { return new Blob([JSON.stringify(obj)]).size; } catch (e) { return 0; }
  }

  function stripImages(msg, placeholder) {
    var changed = false;
    if (Array.isArray(msg.content)) {
      var out = [];
      for (var i = 0; i < msg.content.length; i++) {
        var part = msg.content[i];
        if (part && (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image')) {
          changed = true;
          out.push({ type: 'text', text: placeholder });
        } else {
          out.push(part);
        }
      }
      if (changed) msg.content = out;
      return changed;
    }
    if (typeof msg.content === 'string' && /data:image\/[a-z0-9+.-]+;base64/i.test(msg.content)) {
      msg.content = msg.content.replace(/data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+\/=]+/gi, placeholder);
      return true;
    }
    return false;
  }

  function shrinkMessages(body, tier) {
    var changed = false;
    var msgs = body.messages;

    /* 1) 工具结果截断 */
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      if ((m.role === 'tool' || m.role === 'function') &&
          typeof m.content === 'string' && m.content.length > tier.toolChars) {
        m.content = m.content.slice(0, tier.toolChars) + '\n［工具结果过长，已截断］';
        changed = true;
      }
      if (m.role === 'assistant' && Array.isArray(m.content) && m.content.length > 40000) {
        // 极端情况：assistant 自己也背了巨量文本
        var joined = m.content.map(function (p) { return p && p.text ? p.text : ''; }).join('');
        if (joined.length > 40000) {
          m.content = joined.slice(0, 40000) + '［已截断］';
          changed = true;
        }
      }
    }

    /* 2) 旧图片降级，保留最近 4 条 */
    var keepTail = 4;
    for (var j = 0; j < msgs.length - keepTail; j++) {
      if (stripImages(msgs[j], '［早前图片已省略］')) changed = true;
    }

    /* 3) 仍然超限 → 整轮丢弃 */
    if (sizeOf(body) > tier.limit) {
      var sys = [];
      var rest = [];
      for (var k = 0; k < msgs.length; k++) {
        (msgs[k].role === 'system' ? sys : rest).push(msgs[k]);
      }

      var guard = 0;
      while (guard++ < 80) {
        var cur = sys.concat(rest);
        if (sizeOf({ messages: cur, tools: body.tools }) <= tier.limit) break;

        var usersLeft = 0;
        for (var u = 0; u < rest.length; u++) if (rest[u].role === 'user') usersLeft++;
        if (usersLeft <= tier.keepTurns) break;

        var firstUser = -1;
        for (var a = 0; a < rest.length; a++) { if (rest[a].role === 'user') { firstUser = a; break; } }
        if (firstUser < 0) break;

        var nextUser = -1;
        for (var b = firstUser + 1; b < rest.length; b++) {
          if (rest[b].role === 'user') { nextUser = b; break; }
        }
        if (nextUser < 0) break;

        rest = rest.slice(nextUser);
        changed = true;
      }

      var note = {
        role: 'system',
        content: '［上下文压缩］为控制请求体积，较早的对话内容已省略，你只能看到最近部分。' +
                 '若对方提到更早的事，请直接说明你看不到那段细节，请对方复述或新建对话，不要编造。'
      };
      body.messages = sys.concat([note], rest);
    }

    return changed;
  }

  var origFetch = window.fetch;
  if (!origFetch) return;

  function withTimeout(url, opts) {
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    var merged = Object.assign({}, opts);
    if (ctrl) {
      merged.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 55000);
    }
    return origFetch.call(window, url, merged).then(function (r) {
      if (timer) clearTimeout(timer);
      return r;
    }, function (e) {
      if (timer) clearTimeout(timer);
      throw e;
    });
  }

  window.fetch = async function (input, init) {
    var url = '';
    if (typeof input === 'string') url = input;
    else if (input && input.url) url = input.url;

    var opts = init || {};
    var raw = typeof opts.body === 'string' ? opts.body : null;

    if (!AI_RE.test(url) || !raw || raw.charAt(0) !== '{') {
      return origFetch.call(window, input, init);
    }

    var parsed;
    try { parsed = JSON.parse(raw); } catch (e) {
      return origFetch.call(window, input, init);
    }
    if (!parsed || !Array.isArray(parsed.messages)) {
      return origFetch.call(window, input, init);
    }

    var original = sizeOf(parsed);
    if (original < 60000 && !hasBigToolResult(parsed) && !hasOldImages(parsed)) {
      // 小请求，原样放行，不引入任何额外开销
      return origFetch.call(window, input, init);
    }

    var lastError = null;
    var lastResponse = null;

    for (var attempt = 0; attempt < 3; attempt++) {
      var tier = TIERS[Math.min(attempt, TIERS.length - 1)];
      var body = JSON.parse(JSON.stringify(parsed));

      shrinkMessages(body, tier);

      if (attempt === 2 && (body.tools || body.tool_choice)) {
        delete body.tools;
        delete body.tool_choice;
        body.messages = body.messages.filter(function (m) {
          return m.role !== 'tool' && m.role !== 'function';
        });
        body.messages.forEach(function (m) {
          if (m.role === 'assistant') delete m.tool_calls;
        });
      }

      var payload = JSON.stringify(body);
      var sent = new Blob([payload]).size;

      try {
        if (window.__steadyDebug || attempt > 0) {
          console.log('[steady] attempt ' + (attempt + 1) + ' 原 ' + Math.round(original / 1024) +
            'KB → 实发 ' + Math.round(sent / 1024) + 'KB');
        }
        var res = await withTimeout(url, Object.assign({}, opts, { body: payload }));
        if (res && res.ok) return res;
        lastResponse = res;
        lastError = new Error('HTTP ' + (res ? res.status : 'unknown'));
        // 4xx 多半是体积或工具 schema 问题，继续收紧再试一次；5xx 也重试
      } catch (e) {
        lastError = e;
      }

      if (attempt < 2) {
        await new Promise(function (r) { setTimeout(r, 700 + attempt * 500); });
      }
    }

    if (lastResponse) return lastResponse;
    throw lastError || new TypeError('Failed to fetch');
  };

  function hasBigToolResult(parsed) {
    for (var i = 0; i < parsed.messages.length; i++) {
      var m = parsed.messages[i];
      if ((m.role === 'tool' || m.role === 'function') &&
          typeof m.content === 'string' && m.content.length > 3000) return true;
    }
    return false;
  }

  function hasOldImages(parsed) {
    var n = parsed.messages.length;
    for (var i = 0; i < n - 4; i++) {
      var m = parsed.messages[i];
      if (Array.isArray(m.content)) {
        for (var j = 0; j < m.content.length; j++) {
          var t = m.content[j] && m.content[j].type;
          if (t === 'image_url' || t === 'image' || t === 'input_image') return true;
        }
      } else if (typeof m.content === 'string' && /data:image\/[a-z0-9+.-]+;base64/i.test(m.content)) {
        return true;
      }
    }
    return false;
  }

  console.log('[steady] v7 已启用：请求体积超限自动压缩，失败自动重试与降级');
})();
