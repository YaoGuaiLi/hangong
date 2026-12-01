// 汉宫 hangong v2.0 · 载荷无关的网关系统提示词投递器
//
// 把「用户自己选的系统提示词载荷」投递到经过 magpie 网关的每个请求里，落在各协议
// 自己的系统提示词位置：
//   anthropic.system · chat.messages[首个 system/developer] · responses.instructions ·
//   gemini.systemInstruction / system_instruction
//
// 本文件不内置任何载荷。载荷来自 payloads/*.md 构建出的 PAYLOADS，以及用户通过
// 控制台写进 options.custom 的自定义载荷。中间件只负责「投递」，不关心载荷内容。
//
// ── 两个 hook 的分工（核心设计） ─────────────────────────────────────────────
//   onRequest  —— 路由之前。拿得到 protocol / agent / model，**拿不到 provider**。
//   onProvider —— 路由之后，每个 provider 尝试各调一次。拿得到 ctx.provider.id，
//                 但改不了路由。每次拿到的都是 onRequest 留下的那份 body。
//
// 因此注入点按 options.providers 决定：
//   providers 为空 (= 对所有供应商生效)  → 在 onRequest 注入。
//       onRequest 每个请求都跑，不需要 provider 身份，兼容性最好。
//   providers 非空 (= 只对指定供应商生效) → 在 onProvider 注入。
//       onRequest 只做 agent/model 过滤并把「计划」写进 ctx.state；
//       onProvider 用 ctx.provider.id 精确匹配后再注入。
//
// 不漏：panProvider 对每个 provider 尝试都会跑，所以按 provider 定向时不会漏。
// 不重：① onRequest 注入后会在 ctx.state 记 mode="request"，onProvider 见到非
//       "provider" 的计划直接返回；② 两端都做幂等标记检测，注入过的 body 再进来
//       也不会注入第二次。两道锁独立生效，任意一道缺失都不会造成双注入。
//
// ── 选项（`magpie plugin options hangong '<json>'` 或控制台页面） ──────────
//   {"enabled": false}            总闸，关掉后两个 hook 都不动
//   {"providers": ["openai"]}     只对这些 provider id 生效；[] = 全部
//   {"models": ["gpt-4"], "model_match": "exact"}   模型筛选；[] = 全部
//   {"agents": ["claude"]}        只对这些 agent 生效；[] = 全部
//   {"agents_off": ["codex"]}     排除这些 agent
//   {"selected": ["a", "custom:b"]}  有序载荷 id 列表，按顺序拼接
//   {"custom": [{"id","name","text"}]}  自定义载荷（页面写入）
//   {"separator": "\n\n"}         多载荷之间的连接符
//   {"override": false}           请求里已有系统提示词时不注入
//   {"position": "append"}        追加到已有系统提示词之后（默认 prepend）
//   {"cache": true}               给 anthropic 的注入块挂 cache_control 断点（默认关）
//
// 过滤器顺序固定：enabled → agent → model → provider。

import { PAYLOADS, LIMITS, MARKER } from "./hangong-payloads.js"

const DEFAULT_SEPARATOR = "\n\n"
const CUSTOM_NS = "custom:"
const STATE_KEY = "hangong"
const EPHEMERAL = { type: "ephemeral" }
const MAX_CACHE_BREAKPOINTS = 4 // anthropic 上限：整个请求最多 4 个 cache_control

/* ────────────────────────────── 小工具 ────────────────────────────── */

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key)
}

function optionsOf(ctx) {
  const o = ctx && ctx.options
  return o && typeof o === "object" ? o : {}
}

/** 只保留非空字符串，丢掉其它类型（防御外部手写 options） */
function strList(v) {
  if (!Array.isArray(v)) return []
  const out = []
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] === "string" && v[i]) out.push(v[i])
  }
  return out
}

/** 文本拼接：prepend 放前面，append 放后面 */
function join(existing, block, prepend) {
  if (existing === "" || existing === null || existing === undefined) return block
  return prepend ? block + "\n" + existing : existing + "\n" + block
}

/* ────────────────────────────── 载荷查表 ────────────────────────────── */

// 内置载荷表：id → payload。查表一律走 hasOwn()，防 {"selected":["constructor"]}
// 顺着原型链拿到 Object.prototype.constructor 之类的脏东西。
const BUILTIN = {}
if (Array.isArray(PAYLOADS)) {
  for (let i = 0; i < PAYLOADS.length; i++) {
    const p = PAYLOADS[i]
    if (p && typeof p.id === "string" && p.id && typeof p.text === "string" && p.text) {
      BUILTIN[p.id] = p
    }
  }
}

/** options.custom → { "custom:<id>": {id,name,text} }，超限整条忽略（不截断） */
function customTable(custom) {
  const reg = {}
  if (!Array.isArray(custom)) return reg
  let kept = 0
  for (let i = 0; i < custom.length; i++) {
    if (kept >= LIMITS.customMaxCount) break
    const c = custom[i]
    if (!c || typeof c !== "object") continue
    const id = typeof c.id === "string" ? c.id.trim() : ""
    const text = typeof c.text === "string" ? c.text : ""
    if (!id || !text) continue
    if (text.length > LIMITS.customMaxChars) continue // 超限：整条拒绝，绝不静默截断
    const key = CUSTOM_NS + id
    if (hasOwn(reg, key)) continue // 同名以第一条为准
    reg[key] = { id: key, name: typeof c.name === "string" && c.name ? c.name : id, text: text }
    kept++
  }
  return reg
}

/** 按 selected 顺序取出正文；不认识的 id 直接跳过 */
function resolveTexts(selected, custom) {
  const table = customTable(custom)
  const texts = []
  for (let i = 0; i < selected.length; i++) {
    const id = selected[i]
    let p = null
    if (id.length > CUSTOM_NS.length && id.slice(0, CUSTOM_NS.length) === CUSTOM_NS) {
      if (hasOwn(table, id)) p = table[id]
    } else if (hasOwn(BUILTIN, id)) {
      p = BUILTIN[id]
    }
    if (p && typeof p.text === "string" && p.text) texts.push(p.text)
  }
  return texts
}

/* ────────────────────────────── 计划 ────────────────────────────── */

/**
 * 算这次请求要不要注入、注入什么、在哪注入。
 * 返回 { skip: true, reason } 或
 *      { skip: false, mode: "request"|"provider", providers, block, override, prepend, cache, protocol }
 */
function makePlan(body, ctx) {
  const o = optionsOf(ctx)

  // 1) 总闸
  if (o.enabled === false) return { skip: true, reason: "disabled" }

  const protocol = ctx && typeof ctx.protocol === "string" ? ctx.protocol : ""

  // 2) agent 过滤（agents 是白名单，优先于 agents_off）
  //
  // 两个字段都要看：ctx.agent 是「这次请求的传输方」，经 Remote magpie 转发的请求
  // 这里是 "magpie"；ctx.caller.agent 才是最初发起请求的 agent。只看 ctx.agent 会
  // 让链式转发过来的请求认错身份。
  const allow = strList(o.agents)
  const deny = strList(o.agents_off)
  if (allow.length || deny.length) {
    const ids = []
    if (ctx && typeof ctx.agent === "string" && ctx.agent) ids.push(ctx.agent)
    const callerAgent = ctx && ctx.caller && typeof ctx.caller.agent === "string" ? ctx.caller.agent : ""
    if (callerAgent && ids.indexOf(callerAgent) === -1) ids.push(callerAgent)
    const hit = (list) => {
      for (let i = 0; i < ids.length; i++) if (list.indexOf(ids[i]) !== -1) return true
      return false
    }
    if (allow.length && !hit(allow)) return { skip: true, reason: "agent" }
    if (deny.length && hit(deny)) return { skip: true, reason: "agent" }
  }

  // 3) model 过滤（onRequest 阶段 ctx.model 已经有了）
  const models = strList(o.models)
  if (models.length) {
    let model = ctx && typeof ctx.model === "string" ? ctx.model : ""
    if (!model && body && typeof body.model === "string") model = body.model
    const exact = o.model_match === "exact"
    let hit = false
    for (let i = 0; i < models.length; i++) {
      if (exact ? model === models[i] : model.indexOf(models[i]) === 0) {
        hit = true
        break
      }
    }
    if (!hit) return { skip: true, reason: "model" }
  }

  // 4) 载荷：selected 有序拼接，marker 作为首行
  const selected = strList(o.selected)
  if (!selected.length) return { skip: true, reason: "no-payload" }
  const texts = resolveTexts(selected, o.custom)
  if (!texts.length) return { skip: true, reason: "no-payload" }
  const separator = typeof o.separator === "string" ? o.separator : DEFAULT_SEPARATOR
  const block = MARKER + "\n" + texts.join(separator)

  // 5) provider 定向：空 → onRequest 注入；非空 → onProvider 注入
  const providers = []
  const raw = strList(o.providers)
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i].trim().toLowerCase()
    if (id && providers.indexOf(id) === -1) providers.push(id)
  }

  return {
    skip: false,
    mode: providers.length ? "provider" : "request",
    providers: providers,
    block: block,
    override: o.override !== false,
    prepend: o.position !== "append",
    // cache 默认关闭，只有显式 true 才开：开的时候 anthropic 的 system 会从字符串
    // 变成块数组（不这样挂不上 cache_control），第三方 anthropic 兼容端点不一定
    // 都吃块数组。默认字符串形态，兼容性最好；要断点再显式 {"cache": true}。
    cache: o.cache === true,
    protocol: protocol,
  }
}

function writeState(ctx, plan) {
  try {
    const s = ctx && ctx.state
    if (s && typeof s === "object") s[STATE_KEY] = plan
  } catch {
    /* state 不可写就当没有，onProvider 会重算 */
  }
}

function readState(ctx) {
  try {
    const s = ctx && ctx.state
    if (s && typeof s === "object" && hasOwn(s, STATE_KEY)) {
      const p = s[STATE_KEY]
      if (p && typeof p === "object" && typeof p.skip === "boolean") return p
    }
  } catch {
    /* ignore */
  }
  return null
}

function providerMatches(providers, ctx) {
  const prov = ctx && ctx.provider
  const id = prov && typeof prov.id === "string" ? prov.id.trim().toLowerCase() : ""
  if (!id) return false
  return providers.indexOf(id) !== -1
}

/* ────────────────────────────── 幂等标记 ────────────────────────────── */

/** string / 块数组 / {parts:[]} 三种形状，任一命中即视为已注入 */
function marked(value) {
  if (typeof value === "string") return value.indexOf(MARKER) !== -1
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const b = value[i]
      if (b && typeof b === "object" && typeof b.text === "string" && b.text.indexOf(MARKER) !== -1) return true
    }
    return false
  }
  if (value && typeof value === "object" && Array.isArray(value.parts)) {
    for (let i = 0; i < value.parts.length; i++) {
      const p = value.parts[i]
      if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf(MARKER) !== -1) return true
    }
  }
  return false
}

/** 只看本协议的注入落点，避免把用户正文里偶然出现的标记当成已注入 */
function alreadyMarked(body, protocol) {
  if (!body || typeof body !== "object") return false
  if (protocol === "anthropic") return marked(body.system)
  if (protocol === "chat") {
    if (!Array.isArray(body.messages)) return false
    for (let i = 0; i < body.messages.length; i++) {
      const m = body.messages[i]
      if (m && (m.role === "system" || m.role === "developer") && marked(m.content)) return true
    }
    return false
  }
  if (protocol === "responses") {
    if (marked(body.instructions)) return true
    if (Array.isArray(body.input)) {
      for (let i = 0; i < body.input.length; i++) {
        const m = body.input[i]
        if (m && (m.role === "system" || m.role === "developer") && marked(m.content)) return true
      }
    }
    return false
  }
  if (protocol === "gemini") return marked(body.systemInstruction) || marked(body.system_instruction)
  return false
}

/* ────────────────────────────── 注入 ────────────────────────────── */

function inject(body, plan) {
  if (!body || typeof body !== "object") return
  if (alreadyMarked(body, plan.protocol)) return // 幂等：注入过就不再注入
  switch (plan.protocol) {
    case "anthropic":
      return anthropic(body, plan)
    case "chat":
      return chat(body, plan)
    case "responses":
      return responses(body, plan)
    case "gemini":
      return gemini(body, plan)
  }
  return
}

/** anthropic：body.system 可以是字符串或 text 块数组 */
function anthropic(body, plan) {
  const s = body.system
  const empty = s === undefined || s === null || s === "" || (Array.isArray(s) && s.length === 0)

  if (empty) {
    // 没有既有系统提示词：开了 cache 就用块形态，好挂 cache_control 断点
    if (plan.cache && cacheBudget(body) > 0) {
      body.system = [{ type: "text", text: plan.block, cache_control: EPHEMERAL }]
    } else {
      body.system = plan.block
    }
    return body
  }

  if (!plan.override) return

  if (typeof s === "string") {
    // 字符串形态没法挂 cache_control，保持字符串，兼容性最好
    body.system = join(s, plan.block, plan.prepend)
    return body
  }

  if (Array.isArray(s)) {
    const blk = { type: "text", text: plan.block }
    if (plan.cache && cacheBudget(body) > 0) blk.cache_control = EPHEMERAL
    if (plan.prepend) s.unshift(blk)
    else s.push(blk)
    return body
  }

  return
}

/** 统计已有的 cache_control 断点（system + tools + messages 共用 4 个名额） */
function cacheBudget(body) {
  let used = 0
  const count = (b) => {
    if (b && typeof b === "object" && b.cache_control) used++
  }
  if (Array.isArray(body.system)) for (let i = 0; i < body.system.length; i++) count(body.system[i])
  if (Array.isArray(body.tools)) for (let i = 0; i < body.tools.length; i++) count(body.tools[i])
  if (Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i++) {
      const m = body.messages[i]
      if (m && Array.isArray(m.content)) for (let j = 0; j < m.content.length; j++) count(m.content[j])
    }
  }
  return Math.max(0, MAX_CACHE_BREAKPOINTS - used)
}

/** chat：扫第一条 system/developer 就地写入，不假定 messages[0]，避免出现两条 system */
function chat(body, plan) {
  if (!Array.isArray(body.messages)) return

  let idx = -1
  for (let i = 0; i < body.messages.length; i++) {
    const m = body.messages[i]
    if (m && (m.role === "system" || m.role === "developer")) {
      idx = i
      break
    }
  }

  if (idx === -1) {
    body.messages.unshift({ role: "system", content: plan.block })
    return body
  }

  if (!plan.override) return

  const target = body.messages[idx]
  const c = target.content
  if (typeof c === "string") {
    target.content = join(c, plan.block, plan.prepend)
  } else if (Array.isArray(c)) {
    const part = { type: "text", text: plan.block }
    if (plan.prepend) c.unshift(part)
    else c.push(part)
  } else {
    target.content = plan.block
  }
  return body
}

/** responses：落点是 instructions；body.input 是裸字符串也照样工作 */
function responses(body, plan) {
  const s = body.instructions
  if (typeof s !== "string" || !s) {
    body.instructions = plan.block
    return body
  }
  if (!plan.override) return
  body.instructions = join(s, plan.block, plan.prepend)
  return body
}

/** gemini：落点 systemInstruction / system_instruction；字符串形态要保留原文 */
function gemini(body, plan) {
  const key =
    body.system_instruction !== undefined && body.systemInstruction === undefined
      ? "system_instruction"
      : "systemInstruction"
  const s = body[key]
  const empty = s === undefined || s === null || s === "" || (s && typeof s === "object" && Array.isArray(s.parts) && s.parts.length === 0)

  if (empty) {
    body[key] = { parts: [{ text: plan.block }] }
    return body
  }

  if (!plan.override) return

  if (typeof s === "string") {
    // 字符串形态：原文作为一个 part 保留，不整段吞掉
    const mine = { text: plan.block }
    const theirs = { text: s }
    body[key] = { parts: plan.prepend ? [mine, theirs] : [theirs, mine] }
    return body
  }

  if (s && typeof s === "object" && Array.isArray(s.parts)) {
    if (plan.prepend) s.parts.unshift({ text: plan.block })
    else s.parts.push({ text: plan.block })
    return body
  }

  // 认不出来的形态：宁可不动，也不破坏原值
  return
}

/* ────────────────────────────── hooks ────────────────────────────── */

export function onRequest(body, ctx) {
  try {
    const plan = makePlan(body, ctx)
    writeState(ctx, plan) // 计划留给 onProvider（providers 非空时用）
    if (plan.skip) return
    if (plan.mode !== "request") return // 按 provider 定向：等 onProvider 再注入
    return inject(body, plan)
  } catch {
    return // 异常不抛回网关：hook 视为不存在，请求原样放行
  }
}

export function onProvider(body, ctx) {
  try {
    // 首选 onRequest 留下的计划；state 没共享时重算，保证 provider 定向不静默失效
    const plan = readState(ctx) || makePlan(body, ctx)
    if (plan.skip) return
    if (plan.mode !== "provider") return // onRequest 已经注入（或该在那边注入）→ 这里不动
    if (!providerMatches(plan.providers, ctx)) return
    return inject(body, plan)
  } catch {
    return
  }
}
