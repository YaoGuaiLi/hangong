// 汉宫控制台 v2 —— 零依赖、零网络、零存储。
//
// 桥接 API（magpie 宿主注入的 _magpie/bridge.js）：
//   await magpie.ready             { dark, lang, tokens }
//   await magpie.options.get()     本插件当前配置
//   await magpie.options.set(o)    写回并持久化，返回写后的值
//   await magpie.read(name)        沙箱里读宿主数据（需要 package.json 里
//                                  magpie.page.permissions 声明；当前已声明
//                                  providers:list）。agent / 模型 / 路由组没有
//                                  对应的 read，它们来自构建时提取的
//                                  page/magpie-data.js（scripts/extract-magpie-data.mjs）。
//
// 页面在 sandbox="allow-scripts" 的 iframe 里：没有 fs、没有 localStorage、
// 没有网络。所以自定义载荷只能写进 options.custom（最终落在 plugins.json）。
//
// SCHEMA 是唯一的字段声明。渲染控件、读表单、写表单、脏检测四处都遍历它，
// 加一个选项只需要往 SCHEMA 里加一行。

"use strict"

// hasOwn 提前到数据合并之前用（id 可能叫 constructor / toString，不能用真值判断）
const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)

const VERSION = "2.1.1"
const PAYLOADS = window.HG_PAYLOADS || []
const LIMITS = window.HG_LIMITS || { customMaxCount: 20, customMaxChars: 200 * 1024 }

// ── 数据来源（三层，逐级回退）────────────────────────────────
//   1. 运行时 magpie.read("providers:list") —— 只有供应商列表有这个通道
//   2. page/magpie-data.js —— 构建时从本机 magpie 状态文件提取的快照
//      （agents-state.json / providers.json；桥接不提供这些 read）
//   3. page/agents.js + 内置供应商名单 —— 两者都没有时的兜底
const MD = window.HG_MAGPIE_DATA || {}

// agent 名单：静态名单与提取快照按 id 合并（提取的名称覆盖同名静态项）
const AGENTS = mergeAgents(window.HG_AGENTS || [], Array.isArray(MD.AGENTS) ? MD.AGENTS : [])

// 供应商名单：运行时 read 成功后会被替换（见 refreshProviders）
let knownProviders = mergeProviders(
  [
    "anthropic", "openai", "deepseek", "google", "gemini", "openrouter",
    "moonshot", "kimi", "zhipu", "qwen", "dashscope", "groq", "mistral",
    "xai", "ollama", "azure", "bedrock", "vertex",
  ],
  Array.isArray(MD.PROVIDERS) ? MD.PROVIDERS : [],
)

// 每供应商的模型 id 表 + 路由组表（只用于输入建议 datalist）
const PROVIDER_MODELS = MD.PROVIDER_MODELS && typeof MD.PROVIDER_MODELS === "object" ? MD.PROVIDER_MODELS : {}
const ROUTING_GROUPS = Array.isArray(MD.ROUTING_GROUPS) ? MD.ROUTING_GROUPS : []

function mergeAgents(staticList, extracted) {
  const out = []
  const byId = {}
  for (const a of staticList) {
    if (!a || typeof a.id !== "string" || !a.id) continue
    if (hasOwn(byId, a.id)) continue
    byId[a.id] = { id: a.id, name: a.name || a.id }
  }
  for (const a of extracted) {
    if (!a || typeof a.id !== "string" || !a.id) continue
    if (hasOwn(byId, a.id)) byId[a.id].name = a.name || byId[a.id].name
    else byId[a.id] = { id: a.id, name: a.name || a.id }
  }
  for (const id of Object.keys(byId)) out.push(byId[id])
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

function mergeProviders(staticIds, extracted) {
  const out = []
  const byId = {}
  for (const id of staticIds) byId[id] = { id: id, name: id }
  for (const p of extracted) {
    if (!p || typeof p.id !== "string" || !p.id) continue
    if (hasOwn(byId, p.id)) byId[p.id].name = p.name || byId[p.id].name
    else byId[p.id] = { id: p.id, name: p.name || p.id }
  }
  for (const id of Object.keys(byId)) out.push(byId[id])
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

// models 字段的输入建议：PROVIDER_MODELS 汇总去重 + 路由组 + 本次会话输入过的值
// （沙箱没有存储，"历史" 只在内存里，刷新即失）
let modelHistory = []
function modelSuggestions() {
  const out = []
  const seen = {}
  for (const key of Object.keys(PROVIDER_MODELS)) {
    for (const m of PROVIDER_MODELS[key]) {
      if (typeof m !== "string" || !m || hasOwn(seen, m)) continue
      seen[m] = true
      out.push(m)
    }
  }
  for (const g of ROUTING_GROUPS) {
    if (!g || typeof g.id !== "string") continue
    const v = "group/" + g.id
    if (hasOwn(seen, v)) continue
    seen[v] = true
    out.push(v)
  }
  for (const m of modelHistory) {
    if (!m || hasOwn(seen, m)) continue
    seen[m] = true
    out.push(m)
  }
  return out.slice(0, 500)
}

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
    hint: "已知供应商勾选多选；不在清单里的 id 用下面的输入框自由填写（同样渲染成行）。留空 = 全部供应商（在 onRequest 注入，兼容性最好）；选中若干 = 只对它们生效（在 onProvider 用 provider.id 精确匹配后注入）。",
  },
  {
    key: "selected", type: "payloads", def: [],
    label: "载荷",
    hint: "勾选即加入；勾选顺序 = 拼接顺序（行内序号徽标），可用 ↑ ↓ 调整。一次请求只注入一次（整块）。",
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
    modelList: true,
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
    hint: "已知 agent 勾选多选；不在清单里的用下面的输入框自由填写。留空 = 全部 agent。白名单优先于下面的排除表。",
    placeholder: "claude, codex",
    agentList: true,
  },
  {
    key: "agents_off", type: "list", def: [],
    label: "排除这些 agent",
    hint: "列出的 agent 不注入，其余照常。已知 agent 勾选多选，不在清单里的用下面的输入框自由填写。",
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

/* ─────────────────────────── 行式多选（providers / agents 共用） ─────────────────────────── */

/**
 * providers（供应商定向）与 agents / agents_off（agentList 字段）共用的行式多选：
 *   已知 id 渲染成行（左名称 + 副信息，右勾选框），勾选即选中，再点取消；
 *   自由填写的 id 同样渲染成行，标「自定义」。
 *   供应商清单运行时会先尝试 magpie.read("providers:list")，成功后 refresh() 重建。
 * 选中集合存在闭包的 selected 里（单一事实来源）。
 */
function tagField(host, spec) {
  host.appendChild(labelNode(spec))

  let selected = []
  const isProviders = spec.type === "providers"

  const box = document.createElement("div")
  box.className = "plist"
  host.appendChild(box)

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
      for (const p of knownProviders) {
        out.push({ id: p.id, label: p.name || p.id, meta: p.name && p.name !== p.id ? p.id : "" })
        seen[p.id] = true
      }
    } else {
      for (const a of AGENTS) {
        out.push({ id: a.id, label: a.name && a.name !== a.id ? a.name : a.id, meta: a.name && a.name !== a.id ? a.id : "" })
        seen[a.id] = true
      }
    }
    for (const id of selected) {
      if (!hasOwn(seen, id)) out.push({ id: id, label: id, meta: "自定义" })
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

  function render() {
    box.textContent = ""
    for (const it of items()) {
      const on = selected.indexOf(it.id) !== -1
      const row = document.createElement("div")
      row.className = "prow" + (on ? " on" : "")
      row.setAttribute("role", "checkbox")
      row.setAttribute("aria-checked", on ? "true" : "false")

      const main = document.createElement("div")
      main.className = "pmain"
      const name = document.createElement("div")
      name.className = "pname"
      name.textContent = it.label
      main.appendChild(name)
      if (it.meta) {
        const meta = document.createElement("div")
        meta.className = "pmeta"
        meta.textContent = it.meta
        main.appendChild(meta)
      }
      row.appendChild(main)

      const chk = document.createElement("input")
      chk.type = "checkbox"
      chk.checked = on
      chk.setAttribute("aria-label", it.label)
      chk.addEventListener("click", (e) => e.stopPropagation())
      chk.addEventListener("change", () => toggle(it.id))
      row.appendChild(chk)

      row.addEventListener("click", () => toggle(it.id))
      box.appendChild(row)
    }
    summary()
  }

  render()
  return {
    read: () => selected.slice(),
    write: (v) => {
      selected = uniq(asArray(v).map((x) => x.trim()).filter(Boolean))
      render()
    },
    refresh: render,
  }
}

/* ─────────────────────────── 载荷行式清单（有序勾选） ─────────────────────────── */

/**
 * 载荷选择的核心控件（主表单的 selected 字段与 targets 覆盖编辑器共用）。
 *
 * 旧实现是 <select multiple>：多选必须按住 Ctrl/Cmd 逐个点，普通连点会把
 * 之前的选择清掉 —— 用户实测「选不了多份载荷」就是这个交互（见 v2.1.1 修复）。
 * 现在改为行式勾选清单：
 *   - 每份载荷一行：名称 + 分类 + 大小，右侧勾选框，勾选即加入
 *   - 勾选顺序 = 注入顺序（写入 selected 的顺序，行内序号徽标可见）
 *   - ↑ ↓ 按钮调整顺序，取消勾选即移除
 *   - 自定义载荷（draft.custom）同样成行，id 为 custom:<id>
 *   - 草稿里存在但找不到定义的 id 也列出（标「未找到」，可看见、可移除）
 *
 * getArr() 必须返回**活数组**（draft.selected 或 t.ov.selected 本体），
 * 勾选 / 上移 / 下移都在这个数组上就地修改。
 */
function payloadRows(host, getArr, opts) {
  opts = opts || {}
  const box = document.createElement("div")
  box.className = "plist"
  host.appendChild(box)

  function entries() {
    const list = []
    for (const p of PAYLOADS) {
      const slash = p.id.indexOf("/")
      const cat = slash === -1 ? "根" : p.id.slice(0, slash)
      list.push({ id: p.id, name: p.name, cat: cat, chars: p.chars, missing: false })
    }
    for (const c of draft.custom) {
      list.push({ id: "custom:" + c.id, name: c.name, cat: "自定义", chars: c.text.length, missing: false })
    }
    const arr = getArr()
    for (const id of arr) {
      if (!list.some((x) => x.id === id)) list.push({ id: id, name: id, cat: "?", chars: 0, missing: true })
    }
    return list
  }

  function labelOf(id) {
    for (const p of PAYLOADS) if (p.id === id) return p.name
    for (const c of draft.custom) if ("custom:" + c.id === id) return c.name
    return id
  }

  function toggle(id) {
    const arr = getArr()
    const i = arr.indexOf(id)
    if (i === -1) arr.push(id) // 勾选顺序 → 拼接顺序
    else arr.splice(i, 1)
    render()
    onChange()
  }

  function move(i, delta) {
    const arr = getArr()
    const j = i + delta
    if (j < 0 || j >= arr.length) return
    const t = arr[i]
    arr[i] = arr[j]
    arr[j] = t
    render()
    onChange()
  }

  function render() {
    box.textContent = ""
    const arr = getArr()
    for (const e of entries()) {
      const idx = arr.indexOf(e.id)
      const on = idx !== -1
      const row = document.createElement("div")
      row.className = "prow" + (on ? " on" : "")
      row.setAttribute("role", "checkbox")
      row.setAttribute("aria-checked", on ? "true" : "false")

      const main = document.createElement("div")
      main.className = "pmain"
      const name = document.createElement("div")
      name.className = "pname"
      name.textContent = e.missing ? e.id + "（未找到）" : e.name
      name.title = e.id
      main.appendChild(name)
      const meta = document.createElement("div")
      meta.className = "pmeta"
      meta.textContent = e.missing ? "id 已不在清单里" : e.cat + " · " + fmtChars(e.chars) + (e.id.indexOf("custom:") === 0 ? " · custom:" + e.id.slice(7) : "")
      main.appendChild(meta)
      row.appendChild(main)

      // 上移 / 下移（仅选中行可用；序号徽标显示当前注入顺序）
      const up = document.createElement("button")
      up.type = "button"
      up.textContent = "↑"
      up.title = "上移"
      up.disabled = !on || idx === 0
      up.addEventListener("click", (ev) => {
        ev.stopPropagation()
        move(idx, -1)
      })
      row.appendChild(up)
      const down = document.createElement("button")
      down.type = "button"
      down.textContent = "↓"
      down.title = "下移"
      down.disabled = !on || idx === arr.length - 1
      down.addEventListener("click", (ev) => {
        ev.stopPropagation()
        move(idx, 1)
      })
      row.appendChild(down)

      if (on) {
        const badge = document.createElement("span")
        badge.className = "badge"
        badge.textContent = String(idx + 1)
        badge.title = "注入顺序第 " + (idx + 1) + " 段"
        row.appendChild(badge)
      }

      const chk = document.createElement("input")
      chk.type = "checkbox"
      chk.checked = on
      chk.setAttribute("aria-label", labelOf(e.id))
      chk.addEventListener("click", (ev) => ev.stopPropagation())
      chk.addEventListener("change", () => toggle(e.id))
      row.appendChild(chk)

      row.addEventListener("click", () => toggle(e.id))
      box.appendChild(row)
    }
    if (opts.note) {
      const n = arr.length
      opts.note.textContent = n
        ? "已选 " + n + " 段 · 勾选顺序即注入顺序（整块注入一次），序号见行内徽标，可用 ↑ ↓ 调整"
        : "未勾选载荷 → 不注入任何东西"
    }
  }

  render()
  return { refresh: render }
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
    // agentList 字段（agents / agents_off）走行式多选，与 providers 同一套
    if (spec.agentList) return tagField(host, spec)
    host.appendChild(labelNode(spec))
    const input = document.createElement("input")
    input.type = "text"
    if (spec.placeholder) input.placeholder = spec.placeholder
    // models 字段：输入建议（datalist）= PROVIDER_MODELS 汇总 + 路由组 + 本次会话输入过的值
    if (spec.modelList) {
      const dl = document.createElement("datalist")
      dl.id = "dl_" + spec.key
      for (const m of modelSuggestions()) {
        const o = document.createElement("option")
        o.value = m
        dl.appendChild(o)
      }
      host.appendChild(dl)
      input.setAttribute("list", dl.id)
      input.addEventListener("input", () => {
        for (const v of splitCsv(input.value)) {
          if (modelHistory.indexOf(v) === -1) modelHistory.push(v)
        }
      })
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
    // 行式卡片的右侧控件用下拉（bridge 注入的基础样式就是 magpie 的样子）
    const sel = document.createElement("select")
    sel.className = "ovctl"
    for (const [value, label] of spec.options) {
      const o = document.createElement("option")
      o.value = value
      o.textContent = label
      sel.appendChild(o)
    }
    sel.addEventListener("change", onChange)
    host.appendChild(sel)
    return {
      read: () => (spec.options.some((o) => o[0] === sel.value) ? sel.value : spec.def),
      write: (v) => {
        sel.value = spec.options.some((o) => o[0] === v) ? v : spec.def
      },
    }
  },

  providers(host, spec) {
    // 行式多选：已知 id 可勾选，自由填写的 id 同样成行；运行时 read 后 refresh 重建
    return tagField(host, spec)
  },

  payloads(host, spec) {
    host.appendChild(labelNode(spec))
    const note = document.createElement("div")
    note.className = "empty"
    host.appendChild(note)
    const rows = payloadRows(host, () => draft.selected, { note: note })
    return {
      read: () => draft.selected.slice(),
      write: (v) => {
        draft.selected = uniq(asArray(v).map((x) => x.trim()).filter(Boolean))
        rows.refresh()
      },
      refresh: rows.refresh,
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
    const seg = document.createElement("select")
    seg.className = "ovctl"
    seg.style.marginBottom = "8px"
    for (const [value, label] of [["provider", "供应商目标"], ["agent", "agent 目标"]]) {
      const o = document.createElement("option")
      o.value = value
      o.textContent = label
      seg.appendChild(o)
    }
    seg.addEventListener("change", () => {
      kind = seg.value
      renderPick()
    })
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
        for (const p of knownProviders) out.push(p.id)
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
          // 覆盖项的载荷选择走 payloadRows：勾选即加入（勾选顺序 = 覆盖的拼接顺序）
          // 勾选框（cb）启用后，payloadRows 内部读写的是 t.ov[s.field] 这个数组
          cb.addEventListener("change", () => {
            if (cb.checked && !hasOwn(t.ov, s.field)) t.ov[s.field] = []
          })
          control = document.createElement("div")
          payloadRows(control, () => {
            if (!hasOwn(t.ov, s.field)) t.ov[s.field] = []
            return t.ov[s.field]
          })
        } else if (s.kind === "enum") {
          control = document.createElement("select")
          for (const [value, label] of s.options) {
            const o = document.createElement("option")
            o.value = value
            o.textContent = label
            control.appendChild(o)
          }
          control.addEventListener("change", () => {
            if (cb.checked) {
              t.ov[s.field] = control.value
              sync()
            }
          })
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
              control.value = t.ov[s.field]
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
          if (s.kind === "enum") control.value = v === "append" ? "append" : "prepend"
          else if (s.kind === "bool") control.setAttribute("aria-checked", v ? "true" : "false")
          else if (s.kind !== "payloads") control.value = escapeText(v)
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
    // 主题切换（深浅色）跟随宿主窗口；样式全走 --magpie-* 变量，这里只翻 data-theme
    if (typeof window.magpie.onTheme === "function") {
      window.magpie.onTheme((t) => {
        if (t && t.dark !== undefined) {
          document.documentElement.dataset.theme = t.dark ? "dark" : "light"
        }
      })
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

  // 供应商列表运行时直取：read 成功 → 覆盖静态表并重建 providers 相关控件；
  // 失败 / 旧版没有该能力 → 静态表兜底（console 提示，UI 不报错）
  refreshProviders()
}

/** magpie.read("providers:list") → [{id, name}]；成功后替换静态供应商表 */
async function refreshProviders() {
  if (typeof window.magpie !== "object" || typeof window.magpie.read !== "function") {
    console.info("[hangong] 此版本桥接没有 magpie.read，供应商列表用构建时静态表")
    return
  }
  let list
  try {
    list = await window.magpie.read("providers:list")
  } catch (e) {
    console.info("[hangong] providers:list 读取失败，回退静态表：", String(e))
    return
  }
  if (!Array.isArray(list) || !list.length) {
    console.info("[hangong] providers:list 返回空，保留静态表")
    return
  }
  // read 结果是运行时真值：直接覆盖静态表（选中集合存在闭包里，不受影响）
  const merged = {}
  for (const p of list) {
    if (!p || typeof p.id !== "string" || !p.id) continue
    merged[p.id] = { id: p.id, name: typeof p.name === "string" && p.name ? p.name : p.id }
  }
  for (const p of knownProviders) {
    if (!hasOwn(merged, p.id)) merged[p.id] = { id: p.id, name: p.name }
  }
  knownProviders = Object.keys(merged)
    .map((id) => merged[id])
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (instances.providers && instances.providers.refresh) instances.providers.refresh()
}

main()
