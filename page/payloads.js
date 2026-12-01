// 由 scripts/build-payloads.mjs 生成 —— 不要手改。
// 控制台页面用的轻量载荷清单：只有 id / name / 字数，不含正文。
// 页面在 sandbox iframe 里，不能用 ES module，所以挂到 window 上。

window.HG_MARKER = "<!--hangong-->"

window.HG_LIMITS = {
  customMaxCount: 20,
  customMaxChars: 204800,
}

window.HG_PAYLOADS = [
  { id: "example-code-style", name: "代码风格约定（示例）", chars: 584, source: "自写，2026-01，hangong 仓库示例", license: "MIT" },
  { id: "example-team-conventions", name: "团队协作约定（示例）", chars: 537, source: "自写，2026-01，hangong 仓库示例", license: "MIT" },
]
