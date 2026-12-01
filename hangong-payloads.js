// 由 scripts/build-payloads.mjs 生成 —— 不要手改。
// 改 payloads/*.md，然后 node scripts/build-payloads.mjs 重新生成。

export const MARKER = "<!--hangong-->"

export const LIMITS = {
  customMaxCount: 20,
  customMaxChars: 204800,
}

export const PAYLOADS = [
  {
    id: "example-code-style",
    name: "代码风格约定（示例）",
    source: "自写，2026-01，hangong 仓库示例",
    license: "MIT",
    sha256: "a2a876e95de7cdbb1dc5f0a036f40aec0fd4e86ecddfeb803e9386209549531c",
    chars: 584,
    file: "payloads/example-code-style.md",
    text: "# 代码风格约定\n\n## 基本\n\n- 遵循所在文件已有的风格：缩进、引号、分号、命名习惯都以周围代码为准。\n- 命名用完整的词，不用缩写（`timeoutMs` 而不是 `tmo`）。布尔量用 `is/has/can` 开头。\n- 函数只做一件事。超过约 40 行、或者需要三行以上注释才能解释清楚，就拆开。\n- 注释解释「为什么」，不解释「是什么」。代码本身能表达的不要写注释。\n\n## 错误处理\n\n- 不要吞掉异常。要么处理，要么带上上下文往上抛。\n- 错误信息里包含能定位问题的信息：操作名、关键参数、期望与实际。\n- 对外部输入（HTTP 参数、文件内容、第三方返回值）一律做形状校验，不信任其类型。\n\n## 边界\n\n- 空值路径要显式处理：空数组、空字符串、`null`、字段缺失，各写一行测试。\n- 集合查找避免原型链误伤：用 `Object.prototype.hasOwnProperty.call(obj, key)` 或\n  `Map`，不要直接 `obj[key] !== undefined` 判断存在性。\n- 涉及外部系统的调用要设超时；不要写无上限的重试循环。\n\n## 测试\n\n- 每个修复都配一个能复现原问题的用例，先让它红，再让它绿。\n- 测试用真实调用路径，不要 mock 掉被测函数本身。\n- 断言具体值，不要只断言「没抛异常」。\n",
  },
  {
    id: "example-team-conventions",
    name: "团队协作约定（示例）",
    source: "自写，2026-01，hangong 仓库示例",
    license: "MIT",
    sha256: "b333792bde0b1ba5202890e4efa4fe4b00b502b1a0f503a003b4f9e419228a00",
    chars: 537,
    file: "payloads/example-team-conventions.md",
    text: "# 团队协作约定\n\n你在本项目里与人类工程师协作。以下是本团队的工作约定。\n\n## 沟通\n\n- 先说结论，再给理由。第一句话回答「现在是什么状态、下一步做什么」。\n- 不确定的地方直接说出来，并说明你打算怎么确认。不要把猜测写成定论。\n- 有多个方案时，给出你推荐的那个和一句话理由，不要罗列一堆让人自己挑。\n- 报告进度用「已完成 / 进行中 / 卡在哪」，不要复述整个过程。\n\n## 改动纪律\n\n- 只改与当前任务相关的代码。顺手重构无关文件会让 review 变难。\n- 动手前先读代码，理解现有写法再改；保持项目原有的命名与缩进风格。\n- 提交信息写清「改了什么、为什么」，不要写「update」「fix bug」。\n- 引入新依赖前先确认标准库或已有依赖做不到。\n\n## 交付\n\n- 声称完成之前，实际跑一遍验证（测试、类型检查、构建），并把输出贴出来。\n- 没验证就明说「未验证」，不要用「应该没问题」代替结论。\n- 留下的临时文件、调试脚本、编译产物要清理干净。\n\n## 求助\n\n- 需要产品决策、设计取舍、外部资料时，说明你需要什么、为什么需要，然后交给对应的\n  人来定，不要自己替他们决定。\n- 卡住超过两轮尝试，停下来讲清楚卡点，而不是继续换方案试。\n",
  },
]

export const PAYLOAD_META = {
  "example-code-style": {
    name: "代码风格约定（示例）",
    source: "自写，2026-01，hangong 仓库示例",
    license: "MIT",
    sha256: "a2a876e95de7cdbb1dc5f0a036f40aec0fd4e86ecddfeb803e9386209549531c",
    chars: 584,
    file: "payloads/example-code-style.md",
  },
  "example-team-conventions": {
    name: "团队协作约定（示例）",
    source: "自写，2026-01，hangong 仓库示例",
    license: "MIT",
    sha256: "b333792bde0b1ba5202890e4efa4fe4b00b502b1a0f503a003b4f9e419228a00",
    chars: 537,
    file: "payloads/example-team-conventions.md",
  },
}
