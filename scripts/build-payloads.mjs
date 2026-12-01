// 构建载荷表：扫描 payloads/*.md → 生成两个产物
//
//   hangong-payloads.js   中间件 import 的载荷表（PAYLOADS + PAYLOAD_META + 常量）
//   page/payloads.js      控制台下拉用的轻量清单（id/name/字数，不含正文）
//
// 网关运行时是 moejs：没有 fs、没有 fetch、不能装 node_modules，只能相对 import
// 包内文件。所以载荷正文必须被内联成 JS 模块，运行时不再读文件。
//
//   node scripts/build-payloads.mjs         生成
//   node scripts/build-payloads.mjs --check 只校验，不写文件（CI 用）
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const payloadDir = join(root, "payloads")
const checkOnly = process.argv.includes("--check")

// 共享常量：中间件与页面用同一份数字，改这里就够
export const MARKER = "<!--hangong-->"
export const LIMITS = { customMaxCount: 20, customMaxChars: 200 * 1024 }

const REQUIRED = ["id", "name", "source", "license"]
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/

/** 解析文件开头的 frontmatter，返回 { meta, body } */
function parse(file, raw) {
  const text = raw.replace(/^\uFEFF/, "")
  if (!text.startsWith("---")) throw new Error(`${file}: 缺少 frontmatter（文件必须以 --- 开头）`)
  const end = text.indexOf("\n---", 3)
  if (end === -1) throw new Error(`${file}: frontmatter 没有闭合的 ---`)
  const head = text.slice(3, end)
  let body = text.slice(end + 4)
  // 去掉闭合分隔线后的空行，正文从第一个非空行开始
  body = body.replace(/^[\r\n]+/, "")
  const meta = {}
  for (const line of head.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue
    const i = line.indexOf(":")
    if (i === -1) throw new Error(`${file}: frontmatter 行无法解析：${line}`)
    const key = line.slice(0, i).trim()
    const val = line.slice(i + 1).trim()
    if (!key) throw new Error(`${file}: frontmatter 行缺少键名：${line}`)
    if (Object.prototype.hasOwnProperty.call(meta, key)) throw new Error(`${file}: frontmatter 键重复：${key}`)
    meta[key] = val
  }
  return { meta, body }
}

function loadAll() {
  const files = readdirSync(payloadDir)
    .filter((f) => f.toLowerCase().endsWith(".md") && f.toLowerCase() !== "readme.md")
    .sort()
  const payloads = []
  const seen = new Set()
  for (const file of files) {
    const { meta, body } = parse(`payloads/${file}`, readFileSync(join(payloadDir, file), "utf8"))
    for (const k of REQUIRED) {
      if (!meta[k]) throw new Error(`payloads/${file}: frontmatter 缺少必填字段 "${k}"（来源与授权必须标注）`)
    }
    if (!ID_RE.test(meta.id)) throw new Error(`payloads/${file}: id "${meta.id}" 不合法，只允许小写字母数字和 . _ -`)
    if (seen.has(meta.id)) throw new Error(`payloads/${file}: id "${meta.id}" 与其它载荷重复`)
    seen.add(meta.id)
    if (!body.trim()) throw new Error(`payloads/${file}: 正文为空`)
    payloads.push({
      file: `payloads/${file}`,
      id: meta.id,
      name: meta.name,
      source: meta.source,
      license: meta.license,
      text: body,
      sha256: createHash("sha256").update(body, "utf8").digest("hex"),
    })
  }
  payloads.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return payloads
}

function buildMiddleware(payloads) {
  const out = []
  out.push("// 由 scripts/build-payloads.mjs 生成 —— 不要手改。")
  out.push("// 改 payloads/*.md，然后 node scripts/build-payloads.mjs 重新生成。")
  out.push("")
  out.push(`export const MARKER = ${JSON.stringify(MARKER)}`)
  out.push("")
  out.push("export const LIMITS = {")
  out.push(`  customMaxCount: ${LIMITS.customMaxCount},`)
  out.push(`  customMaxChars: ${LIMITS.customMaxChars},`)
  out.push("}")
  out.push("")
  out.push(`export const PAYLOADS = [`)
  for (const p of payloads) {
    out.push("  {")
    out.push(`    id: ${JSON.stringify(p.id)},`)
    out.push(`    name: ${JSON.stringify(p.name)},`)
    out.push(`    source: ${JSON.stringify(p.source)},`)
    out.push(`    license: ${JSON.stringify(p.license)},`)
    out.push(`    sha256: ${JSON.stringify(p.sha256)},`)
    out.push(`    chars: ${p.text.length},`)
    out.push(`    file: ${JSON.stringify(p.file)},`)
    out.push(`    text: ${JSON.stringify(p.text)},`)
    out.push("  },")
  }
  out.push("]")
  out.push("")
  // 元数据表：不含正文，供校验 / 展示 / 清单使用
  out.push("export const PAYLOAD_META = {")
  for (const p of payloads) {
    out.push(`  ${JSON.stringify(p.id)}: {`)
    out.push(`    name: ${JSON.stringify(p.name)},`)
    out.push(`    source: ${JSON.stringify(p.source)},`)
    out.push(`    license: ${JSON.stringify(p.license)},`)
    out.push(`    sha256: ${JSON.stringify(p.sha256)},`)
    out.push(`    chars: ${p.text.length},`)
    out.push(`    file: ${JSON.stringify(p.file)},`)
    out.push("  },")
  }
  out.push("}")
  out.push("")
  return out.join("\n")
}

function buildPage(payloads) {
  const out = []
  out.push("// 由 scripts/build-payloads.mjs 生成 —— 不要手改。")
  out.push("// 控制台页面用的轻量载荷清单：只有 id / name / 字数，不含正文。")
  out.push("// 页面在 sandbox iframe 里，不能用 ES module，所以挂到 window 上。")
  out.push("")
  out.push(`window.HG_MARKER = ${JSON.stringify(MARKER)}`)
  out.push("")
  out.push("window.HG_LIMITS = {")
  out.push(`  customMaxCount: ${LIMITS.customMaxCount},`)
  out.push(`  customMaxChars: ${LIMITS.customMaxChars},`)
  out.push("}")
  out.push("")
  out.push("window.HG_PAYLOADS = [")
  for (const p of payloads) {
    out.push(`  { id: ${JSON.stringify(p.id)}, name: ${JSON.stringify(p.name)}, chars: ${p.text.length}, source: ${JSON.stringify(p.source)}, license: ${JSON.stringify(p.license)} },`)
  }
  out.push("]")
  out.push("")
  return out.join("\n")
}

const payloads = loadAll()
const middlewareOut = buildMiddleware(payloads)
const pageOut = buildPage(payloads)

const middlewarePath = join(root, "hangong-payloads.js")
const pagePath = join(root, "page", "payloads.js")

if (checkOnly) {
  const a = readFileSync(middlewarePath, "utf8")
  const b = readFileSync(pagePath, "utf8")
  if (a !== middlewareOut || b !== pageOut) {
    console.error("产物与源不一致：请运行 node scripts/build-payloads.mjs")
    process.exit(1)
  }
  console.log(`载荷表已是最新：${payloads.length} 个载荷`)
} else {
  writeFileSync(middlewarePath, middlewareOut)
  writeFileSync(pagePath, pageOut)
  const total = payloads.reduce((n, p) => n + p.text.length, 0)
  console.log(`已生成 hangong-payloads.js / page/payloads.js：${payloads.length} 个载荷，正文合计 ${total} 字符`)
  for (const p of payloads) console.log(`  - ${p.id}  ${p.name}  ${p.text.length} 字符  sha256:${p.sha256.slice(0, 12)}…`)
}
