// 汉宫控制台 v2 —— 零依赖、零网络、零存储。
//
// 桥接 API（magpie 宿主注入的 _magpie/bridge.js）：
//   await magpie.ready             { dark, lang, tokens }
//   await magpie.options.get()     本插件当前配置
//   await magpie.options.set(o)    写回并持久化，返回写后的值
//
// 页面在 sandbox="allow-scripts" 的 iframe 里：没有 fs、没有 localStorage、
// 没有网络。所以自定义载荷只能写进 options.custom（最终落在 plugins.json）。
//
// SCHEMA 是唯一的字段声明。渲染控件、读表单、写表单、脏检测四处都遍历它，
// 加一个选项只需要往 SCHEMA 里加一行。

"use strict"

const VERSION = "2.1.0"
const PAYLOADS = window.HG_PAYLOADS || []
const LIMITS = window.HG_LIMITS || { customMaxCount: 20, customMaxChars: 200 * 1024 }
const AGENTS = window.HG_AGENTS || []

// 已知供应商 id（自由填写也行：写进 options.providers 的任何 id 都会被保留）
const PROVIDER_IDS = [
  "anthropic", "openai", "deepseek", "google", "gemini", "openrouter",
  "moonshot", "kimi", "zhipu", "qwen", "dashscope", "groq", "mistral",
  "xai", "ollama", "azure", "bedrock", "vertex",
]

/* ─────────────────────────── SCHEMA ─────────────────────────── */

// type 取值见下方 NORM / BUILD：bool / text / list / enum / providers / payloads / custom
const SCHEMA = [
  {
    key: "enabled", type: "bool", def: true,
    label: "总开关",
    hint: "关掉后中间件两个 hook 都不动，请求原样放行。",
  },
  {
    key: "providers", type: "providers", def: [],
    label: "供应商定向",
    hint: "已知供应商点卡片多选；不在清单里的 id 用下面的输入框自由填写（也渲染成卡片）。留空 = 全部供应商（在 onRequest 注入，兼容性最好）；选中若干 = 只对它们生效（在 onProvider 用 provider.id 精确匹配后注入）。",
  },
  {
    key: "selected", type: "payloads", def: [],
    label: "载荷",
    hint: "多选，按下面显示的顺序拼接；一次请求只注入一次（整块）。",
  },
  {
    key: "separator", type: "escaped", def: "\n\n",
    label: "载荷连接符",
    hint: "多个载荷之间的连接文本，默认 \\n\\n（一个空行）。换行写成 \\n。",
  },
  {
    key: "models", type: "list", def: [],
    label: "模型筛选",
    hint: "留空 = 全部模型。逗号分隔，按下面的匹配方式判定。",
    placeholder: "gpt-4, claude-sonnet",
  },
  {
    key: "model_match", type: "enum", def: "prefix",
    label: "模型匹配方式",
    hint: "prefix 前缀匹配；exact 完全相等。",
    options: [["prefix", "前缀"], ["exact", "精确"]],
  },
  {
    key: "agents", type: "list", def: [],
    label: "只对这些 agent 生效",
    hint: "已知 agent 点卡片多选；不在清单里的用下面的输入框自由填写。留空 = 全部 agent。白名单优先于下面的排除表。",
    placeholder: "claude, codex",
    agentList: true,
  },
  {
    key: "agents_off", type: "list", def: [],
    label: "排除这些 agent",
    hint: "列出的 agent 不注入，其余照常。已知 agent 点卡片多选，不在清单里的用下面的输入框自由填写。",
    placeholder: "codex",
    agentList: true,
  },
  {
    key: "override", type: "bool", def: true,
    label: "覆盖已有系统提示词",
    hint: "开：请求里已有系统提示词也照样注入（按其位置拼接）。关：已有系统提示词的请求直接跳过。",
  },
  {
    key: "position", type: "enum", def: "prepend",
    label: "插入位置",
    hint: "prepend 放在已有系统提示词前面（默认，前缀稳定利于缓存）；append 放后面。",
    options: [["prepend", "最前面"], ["append", "最后面"]],
  },
  {
    key: "cache", type: "bool", def: false,
    label: "anthropic 缓存断点",
    hint: "默认关：不挂断点，system 保持字符串形态，兼容性最好。开：anthropic 协议下给注入块挂 cache_control（上限 4 个断点，已有 4 个就不再争加），system 会变成块数组——第三方 anthropic 兼容端点不一定都吃块数组。",
  },
  {
    key: "custom", type: "custom", def: [],
    label: "自定义载荷",
    hint: "粘贴文本 + 起个名字即可加入，选中时用 custom:<id>。存在 plugins.json 里，不写文件。",
  },
  {
    key: "targets", type: "targets", def: {},
    label: "按目标覆盖",
    hint: "对指定供应商或 agent 覆盖上面的全局设置。合并顺序：全局 ← agent ← 供应商目标（供应商最具体、最后生效）。可覆盖：载荷 / 插入位置 / 覆盖开关 / 缓存断点 / 连接符。注意：出现任何供应商目标后，全部注入都会改在 onProvider 阶段发生（即使「供应商定向」留空）。",
  },
]

/* ─────────────────────────── 小工具 ─────────────────────────── */

const $ = (id) => document.getElementById(id)
const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)

function asArray(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string")
  if (typeof v === "string" && v) return [v]
  return []
}

function splitCsv(s) {
  return String(s)
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
}

// <input type="text"> 存不了换行（浏览器会把 \n 吃掉），所以带换行的字段在
// 输入框里用转义形式显示：字面的 \n \r \t \\ 。这两个函数保证往返无损。
function escapeText(s) {
  let out = ""
  for (const ch of String(s)) {
    if (ch === "\\") out += "\\\\"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else out += ch
  }
  return out
}

function unescapeText(s) {
  const src = String(s)
  let out = ""
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch !== "\\") {
      out += ch
      continue
    }
    const n = src[i + 1]
    if (n === "n") { out += "\n"; i++ }
    else if (n === "r") { out += "\r"; i++ }
    else if (n === "t") { out += "\t"; i++ }
    else if (n === "\\") { out += "\\"; i++ }
    else out += ch
  }
  return out
}

function uniq(a) {
  const out = []
  for (const x of a) if (out.indexOf(x) === -1) out.push(x)
  return out
}

function uniqSorted(a) {
  return uniq(a.map((x) => x.trim()).filter(Boolean)).sort()
}

function fmtChars(n) {
  if (!n) return "0 字"
  return n < 1000 ? n + " 字" : (n / 1000).toFixed(1) + "K 字"
}

// 把连接符翻译成人话：「2 个换行 + "---"」
function describeSeparator(s) {
  if (!s) return "当前：不加任何字符（两段直接相连）"
  const nl = (String(s).match(/\n/g) || []).length
  const rest = String(s).replace(/\n/g, "")
  const parts = []
  if (nl) parts.push(nl + " 个换行")
  if (rest) parts.push(JSON.stringify(rest))
  return "当前：" + parts.join(" + ")
}

function sameValue(a, b) {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false
    return true
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!hasOwn(b, k)) return false
      if (!sameValue(a[k], b[k])) return false
    }
    return true
  }
  return false
}

/* ─────────────────────────── 归一化（脏检测用） ─────────────────────────── */

// 先归一，再逐字段比较 —— 不直接 JSON.stringify 比字符串，避免键序 / 空白 /
// 数组顺序这些无关差异把「没改」误报成「改过」。
const NORM = {
  bool: (v) => v !== false,
  text: (v) => (typeof v === "string" ? v : ""),
  escaped: (v) => (typeof v === "string" ? v : ""),
  list: (v) => uniqSorted(asArray(v)),        // 顺序无关 → 排序后再比
  providers: (v) => uniqSorted(asArray(v)),   // 同上
  enum: (v, spec) => {
    const allowed = spec.options.map((o) => o[0])
    return allowed.indexOf(v) === -1 ? spec.def : v
  },
  payloads: (v) => uniq(asArray(v).map((x) => x.trim()).filter(Boolean)), // 顺序有意义 → 不排序
  custom: (v) => normalizeCustom(v),
  targets: (v) => normalizeTargetsOption(v),
}

/** 单个覆盖项归一：只留五个合法字段里类型正确的值（空覆盖项返回 {}） */
function normalizeOneOverride(val) {
  const ov = {}
  if (!val || typeof val !== "object" || Array.isArray(val)) return ov
  const sel = asArray(val.selected).map((x) => x.trim()).filter(Boolean)
  if (sel.length) ov.selected = uniq(sel)
  if (val.position === "prepend" || val.position === "append") ov.position = val.position
  if (typeof val.override === "boolean") ov.override = val.override
  if (typeof val.cache === "boolean") ov.cache = val.cache
  if (typeof val.separator === "string" && val.separator) ov.separator = val.separator
  return ov
}

/** targets 归一（与中间件 normalizeTargets 同一套规则）：键排序、只留合法字段 */
function normalizeTargetsOption(v) {
  const out = {}
  if (!v || typeof v !== "object" || Array.isArray(v)) return out
  const keys = Object.keys(v).sort()
  for (const key of keys) {
    const m = /^(provider|agent):(.+)$/.exec(key)
    if (!m) continue
    const id = m[2].trim().toLowerCase()
    if (!id) continue
    const ov = normalizeOneOverride(v[key])
    if (Object.keys(ov).length) out[m[1] + ":" + id] = ov
  }
  return out
}

function normalizeCustom(v) {
  if (!Array.isArray(v)) return []
  const out = []
  const seen = {}
  for (const c of v) {
    if (!c || typeof c !== "object") continue
    const id = typeof c.id === "string" ? c.id.trim() : ""
    const text = typeof c.text === "string" ? c.text : ""
    if (!id || !text) continue
    if (hasOwn(seen, id)) continue
    seen[id] = true
    out.push({ id: id, name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : id, text: text })
  }
  return out
}

/* ─────────────────────────── 草稿状态 ─────────────────────────── */

// 需要保持顺序 / 需要跨控件联动的几处，单独放草稿：
//   draft.selected —— 载荷注入顺序
//   draft.custom   —— 自定义载荷列表（同时决定载荷下拉里有哪些 custom: 选项）
//   draft.targets  —— 按目标覆盖列表（[{kind, id, ov}]，ov 只放勾选启用的字段）
const draft = { selected: [], custom: [], targets: [] }
const instances = {} // key → { read, write, refresh? }

/* ─────────────────────────── 卡片式多选（providers / agents 共用） ─────────────────────────── */

// 视图偏好只存内存（key → "cards" | "list"）：页面在 sandbox="allow-scripts" 的
// iframe 里没有 localStorage，刷新回到默认的卡片视图。
const tagViews = {}

/**
 * providers（供应商定向）与 agents / agents_off（agentList 字段）共用的卡片式多选：
 *   卡片视图（默认）：已知 id 渲染成可点卡片，多选，选中态高亮；自由填写的 id 也渲染成卡片
 *   列表视图：回到旧形态（providers = 多选 select，agents = 逗号输入 + datalist）
 *   自由填写入口：输入框 + 添加按钮，两种视图都在，加进来的 id 同样渲染成卡片
 * 选中态存在闭包的 selected 里（单一事实来源，两种视图切换不丢）。
 */
function tagField(host, spec) {
  host.appendChild(labelNode(spec))

  let selected = []
  const isProviders = spec.type === "providers"

  // 「卡片 / 列表」视图切换
  const seg = document.createElement("div")
  seg.className = "seg vseg"
  for (const [value, label] of [["cards", "卡片"], ["list", "列表"]]) {
    const l = document.createElement("label")
    const r = document.createElement("input")
    r.type = "radio"
    r.name = "tagview_" + spec.key
    r.value = value
    r.checked = (tagViews[spec.key] || "cards") === value
    const s = document.createElement("span")
    s.textContent = label
    l.appendChild(r)
    l.appendChild(s)
    r.addEventListener("change", () => {
      tagViews[spec.key] = r.value
      render()
    })
    seg.appendChild(l)
  }
  host.appendChild(seg)

  const viewBox = document.createElement("div")
  host.appendChild(viewBox)

  // 自由填写入口：输入框 + 添加按钮
  const addRow = document.createElement("div")
  addRow.className = "vadd"
  const addInput = document.createElement("input")
  addInput.type = "text"
  addInput.placeholder = isProviders ? "自由填写供应商 id（如 together）" : "自由填写 agent id"
  const addBtn = document.createElement("button")
  addBtn.type = "button"
  addBtn.textContent = "添加"
  addRow.appendChild(addInput)
  addRow.appendChild(addBtn)
  host.appendChild(addRow)

  const note = document.createElement("div")
  note.className = "empty"
  host.appendChild(note)

  // 已知清单 + 选中集合里自由填写的 id（手写进 options 的值不静默丢掉）
  function items() {
    const out = []
    const seen = {}
    if (isProviders) {
      for (const id of PROVIDER_IDS) {
        out.push({ id: id, label: id })
        seen[id] = true
      }
    } else {
      for (const a of AGENTS) {
        out.push({ id: a.id, label: a.name && a.name !== a.id ? a.name + " · " + a.id : a.id })
        seen[a.id] = true
      }
    }
    for (const id of selected) {
      if (!hasOwn(seen, id)) out.push({ id: id, label: id + "（自定义）" })
    }
    return out
  }

  function summary() {
    const n = selected.length
    if (isProviders) {
      note.textContent =
        n === 0
          ? "未选择 → 全部供应商，走 onRequest 注入"
          : "已选 " + n + " 个 → 只对它们生效，走 onProvider 注入"
    } else if (spec.key === "agents_off") {
      note.textContent = n === 0 ? "未排除任何 agent" : "已排除 " + n + " 个 agent"
    } else {
      note.textContent = n === 0 ? "未选择 → 全部 agent" : "已选 " + n + " 个 → 只对这些 agent 生效"
    }
  }

  function toggle(id) {
    const i = selected.indexOf(id)
    if (i === -1) selected.push(id)
    else selected.splice(i, 1)
    render()
    onChange()
  }

  function add() {
    const id = addInput.value.trim()
    if (!id) return toast("先填一个 id", "warn")
    if (selected.indexOf(id) !== -1) return toast("「" + id + "」已经在列表里了", "warn")
    selected.push(id)
    addInput.value = ""
    render()
    onChange()
  }
  addBtn.addEventListener("click", add)
  addInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault()
      add()
    }
  })

  function renderCards() {
    viewBox.textContent = ""
    const wrap = document.createElement("div")
    wrap.className = "tcards"
    for (const it of items()) {
      const on = selected.indexOf(it.id) !== -1
      const b = document.createElement("button")
      b.type = "button"
      b.className = "tcard" + (on ? " on" : "")
      b.textContent = it.label
      b.setAttribute("aria-pressed", on ? "true" : "false")
      b.addEventListener("click", () => toggle(it.id))
      wrap.appendChild(b)
    }
    viewBox.appendChild(wrap)
  }

  function renderList() {
    viewBox.textContent = ""
    if (isProviders) {
      // 列表视图：旧的多选 select 形态
      const sel = document.createElement("select")
      sel.multiple = true
      sel.size = 8
      for (const it of items()) {
        const o = document.createElement("option")
        o.value = it.id
        o.textContent = it.label
        o.selected = selected.indexOf(it.id) !== -1
        sel.appendChild(o)
      }
      sel.addEventListener("change", () => {
        selected = Array.from(sel.selectedOptions).map((o) => o.value)
        summary()
        onChange()
      })
      viewBox.appendChild(sel)
    } else {
      // 列表视图：旧的逗号分隔输入形态（带已知 agent 建议）
      const input = document.createElement("input")
      input.type = "text"
      if (spec.placeholder) input.placeholder = spec.placeholder
      if (AGENTS.length) {
        const dl = document.createElement("datalist")
        dl.id = "dl_" + spec.key
        for (const a of AGENTS) {
          const o = document.createElement("option")
          o.value = a.id
          o.label = a.name || a.id
          dl.appendChild(o)
        }
        viewBox.appendChild(dl)
        input.setAttribute("list", dl.id)
      }
      input.value = selected.join(", ")
      input.addEventListener("input", () => {
        selected = splitCsv(input.value)
        summary()
        onChange()
      })
      viewBox.appendChild(input)
    }
  }

  function render() {
    if ((tagViews[spec.key] || "cards") === "list") renderList()
    else renderCards()
    summary()
  }

  render()
  return {
    read: () => selected.slice(),
    write: (v) => {
      selected = uniq(asArray(v).map((x) => x.trim()).filter(Boolean))
      render()
    },
  }
}

/* ─────────────────────────── 控件构建 ─────────────────────────── */

const BUILD = {
  bool(host, spec) {
    const row = document.createElement("div")
    row.className = "row"
    const main = document.createElement("div")
    main.className = "fmain"
    main.appendChild(labelNode(spec))
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "switch"
    btn.setAttribute("role", "switch")
    btn.setAttribute("aria-checked", "true")
    btn.setAttribute("aria-label", spec.label)
    btn.addEventListener("click", () => {
      btn.setAttribute("aria-checked", btn.getAttribute("aria-checked") === "true" ? "false" : "true")
      onChange()
    })
    row.appendChild(main)
    row.appendChild(btn)
    host.appendChild(row)
    return {
      read: () => btn.getAttribute("aria-checked") === "true",
      write: (v) => btn.setAttribute("aria-checked", v !== false ? "true" : "false"),
    }
  },

  text(host, spec) {
    host.appendChild(labelNode(spec))
    const input = document.createElement("input")
    input.type = "text"
    input.value = spec.def
    if (spec.placeholder) input.placeholder = spec.placeholder
    input.addEventListener("input", onChange)
    host.appendChild(input)
    return {
      read: () => input.value,
      write: (v) => {
        input.value = typeof v === "string" ? v : spec.def
      },
    }
  },

  // 带换行 / 制表符的字符串：输入框里显示转义形式，读写时往返转换
  escaped(host, spec) {
    host.appendChild(labelNode(spec))
    const input = document.createElement("input")
    input.type = "text"
    input.addEventListener("input", () => {
      note.textContent = describeSeparator(unescapeText(input.value))
      onChange()
    })
    host.appendChild(input)
    const note = document.createElement("div")
    note.className = "empty"
    host.appendChild(note)
    return {
      read: () => unescapeText(input.value),
      write: (v) => {
        const s = typeof v === "string" ? v : spec.def
        input.value = escapeText(s)
        note.textContent = describeSeparator(s)
      },
    }
  },

  list(host, spec) {
    // agentList 字段（agents / agents_off）走卡片式多选，与 providers 同一套
    if (spec.agentList) return tagField(host, spec)
    host.appendChild(labelNode(spec))
    const input = document.createElement("input")
    input.type = "text"
    if (spec.placeholder) input.placeholder = spec.placeholder
    if (spec.agentList && AGENTS.length) {
      const dl = document.createElement("datalist")
      dl.id = "dl_" + spec.key
      for (const a of AGENTS) {
        const o = document.createElement("option")
        o.value = a.id
        o.label = a.name || a.id
        dl.appendChild(o)
      }
      host.appendChild(dl)
      input.setAttribute("list", dl.id)
    }
    input.addEventListener("input", onChange)
    host.appendChild(input)
    return {
      read: () => splitCsv(input.value),
      write: (v) => {
        input.value = asArray(v).join(", ")
      },
    }
  },

  enum(host, spec) {
    host.appendChild(labelNode(spec))
    const seg = document.createElement("div")
    seg.className = "seg"
    const name = "seg_" + spec.key
    for (const [value, label] of spec.options) {
      const l = document.createElement("label")
      const r = document.createElement("input")
      r.type = "radio"
      r.name = name
      r.value = value
      const s = document.createElement("span")
      s.textContent = label
      l.appendChild(r)
      l.appendChild(s)
      r.addEventListener("change", onChange)
      seg.appendChild(l)
    }
    host.appendChild(seg)
    return {
      read: () => {
        const on = seg.querySelector("input:checked")
        return on ? on.value : spec.def
      },
      write: (v) => {
        const target = spec.options.some((o) => o[0] === v) ? v : spec.def
        for (const r of seg.querySelectorAll("input")) r.checked = r.value === target
      },
    }
  },

  providers(host, spec) {
    // 卡片式多选：默认卡片视图（已知 id 可点、多选、选中态高亮），可切回列表视图
    return tagField(host, spec)
  },

  payloads(host, spec) {
    host.appendChild(labelNode(spec))
    const sel = document.createElement("select")
    sel.multiple = true
    sel.size = 7
    host.appendChild(sel)
    const chips = document.createElement("div")
    chips.className = "chips"
    host.appendChild(chips)
    const note = document.createElement("div")
    note.className = "empty"
    host.appendChild(note)

    function known() {
      const list = []
      for (const p of PAYLOADS) list.push({ id: p.id, label: p.name + " · " + fmtChars(p.chars), custom: false })
      for (const c of draft.custom) {
        list.push({ id: "custom:" + c.id, label: c.name + "（自定义）· " + fmtChars(c.text.length), custom: true })
      }
      return list
    }

    function fill() {
      const items = known()
      const ids = items.map((x) => x.id)
      // 草稿里存在但已经找不到定义的 id，也列出来让用户能看见并删掉
      for (const id of draft.selected) if (ids.indexOf(id) === -1) items.push({ id: id, label: id + "（未找到）", custom: false })
      sel.textContent = ""
      for (const it of items) {
        const o = document.createElement("option")
        o.value = it.id
        o.textContent = it.label
        sel.appendChild(o)
      }
      const set = {}
      for (const id of draft.selected) set[id] = true
      for (const o of sel.options) o.selected = !!set[o.value]
      renderChips()
    }

    function renderChips() {
      chips.textContent = ""
      if (!draft.selected.length) {
        note.textContent = "未选择载荷 → 不注入任何东西"
        return
      }
      note.textContent = "注入顺序（" + draft.selected.length + " 段，整体注入一次）"
      draft.selected.forEach((id, i) => {
        const chip = document.createElement("span")
        chip.className = "chip"
        const idx = document.createElement("span")
        idx.className = "idx"
        idx.textContent = String(i + 1)
        const name = document.createElement("span")
        name.textContent = labelOf(id)
        const up = document.createElement("button")
        up.type = "button"
        up.textContent = "↑"
        up.title = "上移"
        up.disabled = i === 0
        up.addEventListener("click", () => move(i, -1))
        const down = document.createElement("button")
        down.type = "button"
        down.textContent = "↓"
        down.title = "下移"
        down.disabled = i === draft.selected.length - 1
        down.addEventListener("click", () => move(i, 1))
        const del = document.createElement("button")
        del.type = "button"
        del.textContent = "×"
        del.title = "移除"
        del.addEventListener("click", () => {
          draft.selected.splice(i, 1)
          fill()
          onChange()
        })
        chip.appendChild(idx)
        chip.appendChild(name)
        chip.appendChild(up)
        chip.appendChild(down)
        chip.appendChild(del)
        chips.appendChild(chip)
      })
    }

    function labelOf(id) {
      for (const p of PAYLOADS) if (p.id === id) return p.name
      for (const c of draft.custom) if ("custom:" + c.id === id) return c.name
      return id
    }

    function move(i, delta) {
      const j = i + delta
      if (j < 0 || j >= draft.selected.length) return
      const t = draft.selected[i]
      draft.selected[i] = draft.selected[j]
      draft.selected[j] = t
      fill()
      onChange()
    }

    sel.addEventListener("change", () => {
      const chosen = Array.from(sel.selectedOptions).map((o) => o.value)
      // 保留原有顺序；新选的按选项顺序追加在后面
      const next = draft.selected.filter((id) => chosen.indexOf(id) !== -1)
      for (const id of chosen) if (next.indexOf(id) === -1) next.push(id)
      draft.selected = next
      renderChips()
      onChange()
    })

    fill()
    return {
      read: () => draft.selected.slice(),
      write: (v) => {
        draft.selected = uniq(asArray(v).map((x) => x.trim()).filter(Boolean))
        fill()
      },
      refresh: fill,
    }
  },

  custom(host, spec) {
    host.appendChild(labelNode(spec))

    const list = document.createElement("div")
    list.className = "clist"
    host.appendChild(list)

    const box = document.createElement("div")
    box.className = "addbox"
    host.appendChild(box)

    const nameRow = document.createElement("div")
    nameRow.className = "arow"
    const name = document.createElement("input")
    name.type = "text"
    name.placeholder = "名字（下拉里显示）"
    nameRow.appendChild(name)
    box.appendChild(nameRow)

    const area = document.createElement("textarea")
    area.placeholder = "把载荷正文粘贴到这里，然后点下面的「添加」。只存在 plugins.json 里，不写任何文件。"
    box.appendChild(area)

    const count = document.createElement("div")
    count.className = "count"
    box.appendChild(count)

    const actions = document.createElement("div")
    actions.className = "arow"
    actions.style.marginTop = "8px"
    const addBtn = document.createElement("button")
    addBtn.type = "button"
    addBtn.className = "primary"
    addBtn.textContent = "添加"
    const hint = document.createElement("span")
    hint.className = "empty"
    hint.style.margin = "0"
    actions.appendChild(addBtn)
    actions.appendChild(hint)
    box.appendChild(actions)

    function meter() {
      const n = area.value.length
      const over = n > LIMITS.customMaxChars
      count.textContent = n.toLocaleString() + " / " + LIMITS.customMaxChars.toLocaleString() + " 字符" + (over ? "（超限）" : "")
      count.style.color = over ? "var(--accent)" : ""
      addBtn.disabled = over || !area.value.trim()
    }
    area.addEventListener("input", meter)
    meter()

    function renderList() {
      list.textContent = ""
      if (!draft.custom.length) {
        const e = document.createElement("div")
        e.className = "empty"
        e.textContent = "还没有自定义载荷（上限 " + LIMITS.customMaxCount + " 条）。"
        list.appendChild(e)
        return
      }
      draft.custom.forEach((c, i) => {
        const row = document.createElement("div")
        row.className = "crow"
        const nm = document.createElement("div")
        nm.className = "cname"
        nm.textContent = c.name
        nm.title = c.name
        const meta = document.createElement("span")
        meta.className = "cmeta"
        meta.textContent = "custom:" + c.id + " · " + fmtChars(c.text.length)
        const del = document.createElement("button")
        del.type = "button"
        del.textContent = "删除"
        del.addEventListener("click", () => removeAt(i))
        row.appendChild(nm)
        row.appendChild(meta)
        row.appendChild(del)
        list.appendChild(row)
      })
    }

    function slug(text) {
      const base = String(text)
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32)
      return base || "item"
    }

    function uniqueId(text) {
      const base = slug(text)
      let id = base
      let n = 2
      const taken = {}
      for (const c of draft.custom) taken[c.id] = true
      // hasOwn：id 可能叫 constructor / toString，不能用真值判断
      while (hasOwn(taken, id)) id = base + "-" + n++
      return id
    }

    function removeAt(i) {
      const gone = draft.custom[i]
      draft.custom.splice(i, 1)
      draft.selected = draft.selected.filter((id) => id !== "custom:" + gone.id)
      renderList()
      if (instances.selected && instances.selected.refresh) instances.selected.refresh()
      onChange()
      persist("已删除「" + gone.name + "」")
    }

    addBtn.addEventListener("click", () => {
      const text = area.value
      if (!text.trim()) return toast("正文是空的", "warn")
      if (text.length > LIMITS.customMaxChars) {
        return toast("单条上限 " + LIMITS.customMaxChars.toLocaleString() + " 字符，当前 " + text.length.toLocaleString() + "，请拆分后再添加", "warn", 5000)
      }
      if (draft.custom.length >= LIMITS.customMaxCount) {
        return toast("最多 " + LIMITS.customMaxCount + " 条自定义载荷，先删掉一条再加", "warn", 5000)
      }
      const id = uniqueId(name.value.trim() || "custom")
      draft.custom.push({ id: id, name: name.value.trim() || id, text: text })
      area.value = ""
      name.value = ""
      meter()
      renderList()
      if (instances.selected && instances.selected.refresh) instances.selected.refresh()
      onChange()
      persist("已添加「" + id + "」，下一个请求即生效")
    })

    renderList()
    return {
      read: () => draft.custom.map((c) => ({ id: c.id, name: c.name, text: c.text })),
      write: (v) => {
        draft.custom = normalizeCustom(v)
        renderList()
        if (instances.selected && instances.selected.refresh) instances.selected.refresh()
      },
    }
  },

  /* 按目标覆盖（targets）：键 provider:<id> / agent:<id>，值覆盖五个字段。
     与中间件同一套规则：position 只有 prepend/append；空覆盖项的 target 无效。 */
  targets(host, spec) {
    host.appendChild(labelNode(spec))

    // ── 添加区：目标类型（供应商 / agent）+ 卡片选择 + 自由填写 ──
    let kind = "provider"
    const seg = document.createElement("div")
    seg.className = "seg vseg"
    for (const [value, label] of [["provider", "供应商"], ["agent", "agent"]]) {
      const l = document.createElement("label")
      const r = document.createElement("input")
      r.type = "radio"
      r.name = "target_kind"
      r.value = value
      r.checked = value === "provider"
      const s = document.createElement("span")
      s.textContent = label
      l.appendChild(r)
      l.appendChild(s)
      r.addEventListener("change", () => {
        kind = r.value
        renderPick()
      })
      seg.appendChild(l)
    }
    host.appendChild(seg)

    const pick = document.createElement("div")
    host.appendChild(pick)

    const addRow = document.createElement("div")
    addRow.className = "vadd"
    const addInput = document.createElement("input")
    addInput.type = "text"
    addInput.placeholder = "自由填写目标 id（如 together、opencode）"
    const addBtn = document.createElement("button")
    addBtn.type = "button"
    addBtn.textContent = "添加目标"
    addRow.appendChild(addInput)
    addRow.appendChild(addBtn)
    host.appendChild(addRow)

    const note = document.createElement("div")
    note.className = "empty"
    host.appendChild(note)

    function pickItems() {
      const out = []
      if (kind === "provider") {
        for (const id of PROVIDER_IDS) out.push(id)
      } else {
        for (const a of AGENTS) out.push(a.id)
      }
      return out
    }

    function renderPick() {
      pick.textContent = ""
      const wrap = document.createElement("div")
      wrap.className = "tcards"
      for (const id of pickItems()) {
        const b = document.createElement("button")
        b.type = "button"
        b.className = "tcard"
        b.textContent = id
        b.title = "添加 " + kind + ":" + id + " 目标"
        b.addEventListener("click", () => addTarget(id))
        wrap.appendChild(b)
      }
      pick.appendChild(wrap)
      note.textContent =
        kind === "provider"
          ? "点卡片添加供应商目标。注意：出现任何供应商目标后，全部注入都会改在 onProvider 阶段发生。"
          : "点卡片添加 agent 目标。agent 身份在 onRequest 就能判，不影响注入点。"
    }

    function addTarget(id) {
      id = String(id).trim().toLowerCase()
      if (!id) return toast("先填一个 id", "warn")
      const key = kind + ":" + id
      const existing = draft.targets.find((x) => x.kind + ":" + x.id === key)
      if (existing) {
        existing.open = true
        return toast("「" + key + "」已存在", "warn")
      }
      draft.targets.push({ kind: kind, id: id, ov: {}, open: true })
      renderList()
      onChange()
    }
    addBtn.addEventListener("click", () => addTarget(addInput.value))
    addInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault()
        addTarget(addInput.value)
      }
    })

    // ── 已有目标列表：每行一个 target，可展开编辑覆盖项、可删除 ──
    const list = document.createElement("div")
    list.className = "clist"
    host.appendChild(list)

    // 某个覆盖字段启用时，初始值取该字段在全局 SCHEMA 里的默认
    function defaultOf(field) {
      for (const s of SCHEMA) if (s.key === field) return s.def
      return undefined
    }

    const OV_SPEC = [
      { field: "selected", label: "载荷", kind: "payloads" },
      { field: "position", label: "插入位置", kind: "enum", options: [["prepend", "最前面"], ["append", "最后面"]] },
      { field: "override", label: "覆盖已有系统提示词", kind: "bool" },
      { field: "cache", label: "anthropic 缓存断点", kind: "bool" },
      { field: "separator", label: "连接符", kind: "escaped" },
    ]

    function summaryOf(ov) {
      const bits = []
      for (const s of OV_SPEC) {
        if (!hasOwn(ov, s.field)) continue
        const v = ov[s.field]
        if (s.field === "selected") bits.push("载荷 " + v.length + " 段")
        else if (s.field === "position") bits.push(v === "append" ? "位置=最后面" : "位置=最前面")
        else if (s.field === "override") bits.push(v ? "覆盖=开" : "覆盖=关")
        else if (s.field === "cache") bits.push(v ? "缓存=开" : "缓存=关")
        else if (s.field === "separator") bits.push("连接符=" + describeSeparator(v).replace("当前：", ""))
      }
      return bits.length ? bits.join(" · ") : "无覆盖项"
    }

    function renderList() {
      list.textContent = ""
      if (!draft.targets.length) {
        const e = document.createElement("div")
        e.className = "empty"
        e.textContent = "还没有目标。上面选类型、点卡片（或自由填写 id）添加。"
        list.appendChild(e)
        return
      }
      for (const t of draft.targets) {
        list.appendChild(targetRow(t))
      }
    }

    function targetRow(t) {
      const wrap = document.createElement("div")
      wrap.className = "trow"

      const row = document.createElement("div")
      row.className = "crow"
      const nm = document.createElement("div")
      nm.className = "cname"
      nm.textContent = t.kind + ":" + t.id
      nm.title = t.kind === "provider" ? "供应商目标" : "agent 目标"
      const meta = document.createElement("span")
      meta.className = "cmeta"
      meta.textContent = summaryOf(t.ov)
      const edit = document.createElement("button")
      edit.type = "button"
      edit.textContent = t.open ? "收起" : "编辑"
      edit.addEventListener("click", () => {
        t.open = !t.open
        renderList()
      })
      const del = document.createElement("button")
      del.type = "button"
      del.textContent = "删除"
      del.addEventListener("click", () => {
        draft.targets = draft.targets.filter((x) => x !== t)
        renderList()
        onChange()
      })
      row.appendChild(nm)
      row.appendChild(meta)
      row.appendChild(edit)
      row.appendChild(del)
      wrap.appendChild(row)

      if (t.open) wrap.appendChild(editor(t))
      return wrap
    }

    /** 覆盖项编辑器：五个字段，勾选 = 启用该字段的覆盖 */
    function editor(t) {
      const box = document.createElement("div")
      box.className = "addbox"

      for (const s of OV_SPEC) {
        const line = document.createElement("div")
        line.className = "ovline"

        const cb = document.createElement("input")
        cb.type = "checkbox"
        cb.checked = hasOwn(t.ov, s.field)
        cb.id = "ov_" + t.kind + "_" + t.id + "_" + s.field
        const lab = document.createElement("label")
        lab.className = "ovlabel"
        lab.htmlFor = cb.id
        lab.textContent = s.label
        line.appendChild(cb)
        line.appendChild(lab)

        let control
        if (s.kind === "payloads") {
          control = document.createElement("select")
          control.multiple = true
          control.size = 4
          const opts = []
          for (const p of PAYLOADS) opts.push(p.id)
          for (const c of draft.custom) opts.push("custom:" + c.id)
          for (const id of opts) {
            const o = document.createElement("option")
            o.value = id
            o.textContent = id
            control.appendChild(o)
          }
          control.addEventListener("change", () => {
            const chosen = Array.from(control.selectedOptions).map((o) => o.value)
            const cur = hasOwn(t.ov, s.field) ? t.ov[s.field] : []
            // 保留已勾选但不在下拉里的 id（未找到的定义也要能看见）
            const next = cur.filter((id) => chosen.indexOf(id) !== -1 || opts.indexOf(id) === -1)
            for (const id of chosen) if (next.indexOf(id) === -1) next.push(id)
            if (cb.checked) t.ov[s.field] = next
            sync()
          })
        } else if (s.kind === "enum") {
          control = document.createElement("div")
          control.className = "seg"
          const name = "ovpos_" + t.kind + "_" + t.id
          for (const [value, label] of s.options) {
            const l = document.createElement("label")
            const r = document.createElement("input")
            r.type = "radio"
            r.name = name
            r.value = value
            const sp = document.createElement("span")
            sp.textContent = label
            l.appendChild(r)
            l.appendChild(sp)
            r.addEventListener("change", () => {
              if (cb.checked) {
                t.ov[s.field] = value
                sync()
              }
            })
            control.appendChild(l)
          }
        } else if (s.kind === "bool") {
          control = document.createElement("button")
          control.type = "button"
          control.className = "switch"
          control.setAttribute("role", "switch")
          control.addEventListener("click", () => {
            control.setAttribute("aria-checked", control.getAttribute("aria-checked") === "true" ? "false" : "true")
            if (cb.checked) {
              t.ov[s.field] = control.getAttribute("aria-checked") === "true"
              sync()
            }
          })
        } else {
          // escaped：连接符，输入框里显示转义形式
          control = document.createElement("input")
          control.type = "text"
          control.addEventListener("input", () => {
            if (cb.checked) {
              t.ov[s.field] = unescapeText(control.value)
              sync()
            }
          })
        }
        control.className += " ovctl"
        line.appendChild(control)
        box.appendChild(line)

        function sync() {
          metaSync()
          onChange()
        }
        function metaSync() {
          const rowMeta = box.closest(".trow")?.querySelector(".cmeta")
          if (rowMeta) rowMeta.textContent = summaryOf(t.ov)
        }

        // 勾选切换：启用时把该字段写进 t.ov（初始值 = 全局默认），取消时移除
        cb.addEventListener("change", () => {
          if (cb.checked) {
            if (s.kind === "payloads") {
              t.ov[s.field] = hasOwn(t.ov, s.field) ? t.ov[s.field] : []
            } else if (s.kind === "enum") {
              t.ov[s.field] = hasOwn(t.ov, s.field) ? t.ov[s.field] : defaultOf("position")
            } else if (s.kind === "bool") {
              t.ov[s.field] = hasOwn(t.ov, s.field) ? t.ov[s.field] : defaultOf(s.field)
              control.setAttribute("aria-checked", t.ov[s.field] ? "true" : "false")
            } else {
              t.ov[s.field] = hasOwn(t.ov, s.field) ? t.ov[s.field] : "\n\n"
              control.value = escapeText(t.ov[s.field])
            }
          } else {
            delete t.ov[s.field]
          }
          metaSync()
          onChange()
        })

        // 初始渲染控件的当前值
        if (hasOwn(t.ov, s.field)) {
          const v = t.ov[s.field]
          if (s.kind === "payloads") {
            for (const o of control.options) {
              o.selected = v.indexOf(o.value) !== -1
            }
            // 不在下拉里的 id 补一个选项，保证往返可见
            for (const id of v) {
              if (!Array.from(control.options).some((o) => o.value === id)) {
                const o = document.createElement("option")
                o.value = id
                o.textContent = id + "（未找到）"
                o.selected = true
                control.appendChild(o)
              }
            }
          } else if (s.kind === "enum") {
            for (const r of control.querySelectorAll("input")) {
              r.checked = r.value === (v === "append" ? "append" : "prepend")
            }
          } else if (s.kind === "bool") {
            control.setAttribute("aria-checked", v ? "true" : "false")
          } else {
            control.value = escapeText(v)
          }
        }
      }

      return box
    }

    renderPick()
    renderList()
    return {
      read: () => {
        const out = {}
        for (const t of draft.targets) {
          const ov = normalizeOneOverride(t.ov)
          if (Object.keys(ov).length) out[t.kind + ":" + t.id] = ov
        }
        return out
      },
      write: (v) => {
        const norm = normalizeTargetsOption(v)
        draft.targets = []
        for (const key of Object.keys(norm).sort()) {
          const sep = key.indexOf(":")
          draft.targets.push({ kind: key.slice(0, sep), id: key.slice(sep + 1), ov: norm[key], open: false })
        }
        renderList()
      },
    }
  },
}

function labelNode(spec) {
  const wrap = document.createElement("div")
  const lab = document.createElement("div")
  lab.className = "flabel"
  lab.textContent = spec.label
  const key = document.createElement("span")
  key.className = "fkey"
  key.textContent = "  " + spec.key
  lab.appendChild(key)
  wrap.appendChild(lab)
  if (spec.hint) {
    const hint = document.createElement("div")
    hint.className = "fhint"
    hint.textContent = spec.hint
    wrap.appendChild(hint)
  }
  return wrap
}

/* ─────────────────────────── 表单 ⇄ options ─────────────────────────── */

// 读表单：遍历 SCHEMA
function readForm() {
  const out = {}
  for (const spec of SCHEMA) out[spec.key] = instances[spec.key].read()
  return out
}

// 写表单：遍历 SCHEMA
function writeForm(o) {
  for (const spec of SCHEMA) {
    const v = hasOwn(o, spec.key) ? o[spec.key] : spec.def
    instances[spec.key].write(v)
  }
}

// 归一：遍历 SCHEMA
function normalizeOptions(o) {
  const out = {}
  for (const spec of SCHEMA) {
    const raw = hasOwn(o, spec.key) ? o[spec.key] : spec.def
    out[spec.key] = NORM[spec.type](raw, spec)
  }
  return out
}

// 脏检测：先归一再逐字段比较
function isDirty() {
  const now = normalizeOptions(readForm())
  const base = normalizeOptions(loaded)
  for (const spec of SCHEMA) {
    if (!sameValue(now[spec.key], base[spec.key])) return true
  }
  return false
}

/* ─────────────────────────── 状态栏 ─────────────────────────── */

let loaded = {}

function summarize() {
  const o = normalizeOptions(readForm())
  if (!o.enabled) return "总开关关闭 · 不注入"
  const bits = []
  bits.push(o.selected.length ? o.selected.length + " 段载荷" : "未选载荷")
  bits.push(o.providers.length ? "供应商 " + o.providers.join("/") : "全部供应商")
  bits.push(o.models.length ? "模型 " + (o.model_match === "exact" ? "=" : "前缀 ") + o.models.join("/") : "全部模型")
  if (o.agents.length) bits.push("agent " + o.agents.join("/"))
  if (o.agents_off.length) bits.push("排除 " + o.agents_off.join("/"))
  const targetKeys = Object.keys(o.targets || {})
  if (targetKeys.length) bits.push("目标覆盖 " + targetKeys.length + " 个")
  return bits.join(" · ")
}

// 命令行等效提示：把过长的文本字段折叠掉，避免整块载荷塞进页面
function commandPreview() {
  const o = normalizeOptions(readForm())
  const slim = {}
  for (const k of Object.keys(o)) {
    const v = o[k]
    if (typeof v === "string" && v.length > 60) slim[k] = "<" + v.length + " 字符>"
    else if (Array.isArray(v) && v.length && typeof v[0] === "object" && v[0] && v[0].text) {
      slim[k] = v.map((c) => ({ id: c.id, name: c.name, text: "<" + c.text.length + " 字符>" }))
    } else slim[k] = v
  }
  return "magpie plugin options hangong '" + JSON.stringify(slim) + "'"
}

function updateBar() {
  const dirty = isDirty()
  $("save").disabled = !dirty
  $("reset").disabled = !dirty
  $("stat").textContent = (dirty ? "● 未保存 · " : "") + summarize()
  $("cmd1").textContent = commandPreview()
}

function onChange() {
  updateBar()
}

/* ─────────────────────────── toast ─────────────────────────── */

function toast(text, kind, ms) {
  const t = $("toast")
  t.textContent = text
  t.className = "toast show " + (kind || "")
  clearTimeout(toast._h)
  toast._h = setTimeout(() => {
    t.className = "toast"
  }, ms || 2800)
}

/* ─────────────────────────── 持久化 ─────────────────────────── */

function bridgeReady() {
  return typeof window.magpie === "object" && window.magpie && typeof window.magpie.options === "object"
}

async function persist(okMessage) {
  const next = normalizeOptions(readForm())
  if (!bridgeReady()) {
    toast("独立预览：桥接不可用，改动没有写回（命令见下方）", "warn", 4200)
    return false
  }
  try {
    const got = await window.magpie.options.set(next)
    loaded = got && typeof got === "object" ? got : next
    writeForm(loaded)
    updateBar()
    toast(okMessage || "已保存，下一个请求即生效", "ok")
    return true
  } catch (e) {
    toast("写入失败：" + e + " —— 命令行等效写法见页面底部", "warn", 6000)
    return false
  }
}

/* ─────────────────────────── 启动 ─────────────────────────── */

function mountFields() {
  const host = $("fields")
  host.textContent = ""
  for (const spec of SCHEMA) {
    const field = document.createElement("div")
    field.className = "field"
    const body = document.createElement("div")
    body.className = "fbody"
    const build = BUILD[spec.type]
    if (!build) continue
    const inst = build(body, spec)
    field.appendChild(body)
    host.appendChild(field)
    instances[spec.key] = inst
  }
}

async function main() {
  $("ver").textContent = "v" + VERSION
  mountFields()

  // 先用默认值渲染，桥接失败也有一份可用界面
  writeForm({})
  updateBar()

  $("save").addEventListener("click", () => persist())
  $("reset").addEventListener("click", () => {
    writeForm(loaded)
    updateBar()
    toast("已还原为当前生效配置")
  })
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault()
      if (!$("save").disabled) persist()
    }
  })

  if (!bridgeReady()) {
    $("bridgeText").textContent = "独立预览 · 桥接不可用"
    return
  }

  try {
    const meta = await window.magpie.ready
    if (meta && meta.dark !== undefined) {
      document.documentElement.dataset.theme = meta.dark ? "dark" : "light"
    }
  } catch {
    /* 主题拿不到不影响功能 */
  }

  try {
    loaded = (await window.magpie.options.get()) || {}
    writeForm(loaded)
    updateBar()
    $("bridge").classList.add("on")
    $("bridgeText").textContent = "桥接已连接"
  } catch (e) {
    $("bridgeText").textContent = "配置读取失败"
    toast("options.get 失败：" + e, "warn", 5000)
  }
}

main()
