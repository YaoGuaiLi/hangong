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

const VERSION = "2.0.0"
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
    hint: "留空 = 全部供应商（在 onRequest 注入，兼容性最好）；选中若干 = 只对它们生效（在 onProvider 用 provider.id 精确匹配后注入）。",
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
    hint: "留空 = 全部 agent。白名单优先于下面的排除表。",
    placeholder: "claude, codex",
    agentList: true,
  },
  {
    key: "agents_off", type: "list", def: [],
    label: "排除这些 agent",
    hint: "列出的 agent 不注入，其余照常。",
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

// 需要保持顺序 / 需要跨控件联动的两处，单独放草稿：
//   draft.selected —— 载荷注入顺序
//   draft.custom   —— 自定义载荷列表（同时决定载荷下拉里有哪些 custom: 选项）
const draft = { selected: [], custom: [] }
const instances = {} // key → { read, write, refresh? }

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
    host.appendChild(labelNode(spec))
    const sel = document.createElement("select")
    sel.multiple = true
    sel.size = 8
    host.appendChild(sel)
    const note = document.createElement("div")
    note.className = "empty"
    host.appendChild(note)

    function fill(values) {
      // 保留不在已知清单里的 id（手写进 options 的），不要静默丢掉
      const ids = PROVIDER_IDS.slice()
      for (const v of values) if (ids.indexOf(v) === -1) ids.push(v)
      sel.textContent = ""
      for (const id of ids) {
        const o = document.createElement("option")
        o.value = id
        o.textContent = id
        sel.appendChild(o)
      }
    }
    function summary() {
      const n = sel.selectedOptions.length
      note.textContent = n === 0 ? "未选择 → 全部供应商，走 onRequest 注入" : "已选 " + n + " 个 → 只对它们生效，走 onProvider 注入"
    }
    fill([])
    sel.addEventListener("change", () => {
      summary()
      onChange()
    })
    summary()
    return {
      read: () => Array.from(sel.selectedOptions).map((o) => o.value),
      write: (v) => {
        const vals = asArray(v)
        fill(vals)
        const set = {}
        for (const x of vals) set[x] = true
        for (const o of sel.options) o.selected = !!set[o.value]
        summary()
      },
    }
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
