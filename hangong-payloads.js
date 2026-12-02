// 由 scripts/build-payloads.mjs 生成 —— 不要手改。
// 改 payloads/**/*.md，然后 node scripts/build-payloads.mjs 重新生成。

export const MARKER = "<!--hangong-->"

export const LIMITS = {
  customMaxCount: 20,
  customMaxChars: 204800,
}

export const PAYLOADS = [
  {
    id: "workspace/code-style",
    name: "代码风格约定",
    source: "自写，2026-01，hangong 仓库示例（v2.0 迁入本包）",
    license: "MIT",
    sha256: "a2a876e95de7cdbb1dc5f0a036f40aec0fd4e86ecddfeb803e9386209549531c",
    chars: 584,
    file: "payloads/workspace/code-style.md",
    text: "# 代码风格约定\n\n## 基本\n\n- 遵循所在文件已有的风格：缩进、引号、分号、命名习惯都以周围代码为准。\n- 命名用完整的词，不用缩写（`timeoutMs` 而不是 `tmo`）。布尔量用 `is/has/can` 开头。\n- 函数只做一件事。超过约 40 行、或者需要三行以上注释才能解释清楚，就拆开。\n- 注释解释「为什么」，不解释「是什么」。代码本身能表达的不要写注释。\n\n## 错误处理\n\n- 不要吞掉异常。要么处理，要么带上上下文往上抛。\n- 错误信息里包含能定位问题的信息：操作名、关键参数、期望与实际。\n- 对外部输入（HTTP 参数、文件内容、第三方返回值）一律做形状校验，不信任其类型。\n\n## 边界\n\n- 空值路径要显式处理：空数组、空字符串、`null`、字段缺失，各写一行测试。\n- 集合查找避免原型链误伤：用 `Object.prototype.hasOwnProperty.call(obj, key)` 或\n  `Map`，不要直接 `obj[key] !== undefined` 判断存在性。\n- 涉及外部系统的调用要设超时；不要写无上限的重试循环。\n\n## 测试\n\n- 每个修复都配一个能复现原问题的用例，先让它红，再让它绿。\n- 测试用真实调用路径，不要 mock 掉被测函数本身。\n- 断言具体值，不要只断言「没抛异常」。\n",
  },
  {
    id: "workspace/team-conventions",
    name: "团队协作约定",
    source: "自写，2026-01，hangong 仓库示例（v2.0 迁入本包）",
    license: "MIT",
    sha256: "b333792bde0b1ba5202890e4efa4fe4b00b502b1a0f503a003b4f9e419228a00",
    chars: 537,
    file: "payloads/workspace/team-conventions.md",
    text: "# 团队协作约定\n\n你在本项目里与人类工程师协作。以下是本团队的工作约定。\n\n## 沟通\n\n- 先说结论，再给理由。第一句话回答「现在是什么状态、下一步做什么」。\n- 不确定的地方直接说出来，并说明你打算怎么确认。不要把猜测写成定论。\n- 有多个方案时，给出你推荐的那个和一句话理由，不要罗列一堆让人自己挑。\n- 报告进度用「已完成 / 进行中 / 卡在哪」，不要复述整个过程。\n\n## 改动纪律\n\n- 只改与当前任务相关的代码。顺手重构无关文件会让 review 变难。\n- 动手前先读代码，理解现有写法再改；保持项目原有的命名与缩进风格。\n- 提交信息写清「改了什么、为什么」，不要写「update」「fix bug」。\n- 引入新依赖前先确认标准库或已有依赖做不到。\n\n## 交付\n\n- 声称完成之前，实际跑一遍验证（测试、类型检查、构建），并把输出贴出来。\n- 没验证就明说「未验证」，不要用「应该没问题」代替结论。\n- 留下的临时文件、调试脚本、编译产物要清理干净。\n\n## 求助\n\n- 需要产品决策、设计取舍、外部资料时，说明你需要什么、为什么需要，然后交给对应的\n  人来定，不要自己替他们决定。\n- 卡住超过两轮尝试，停下来讲清楚卡点，而不是继续换方案试。\n",
  },
  {
    id: "writing/concise-zh",
    name: "中文简洁技术写作",
    source: "自写，2026-01，hangong-prompt-pack",
    license: "MIT",
    sha256: "afd25b9160bbc4f9af1e49ca9f3e650eed19038eb2b0ba33ccd73908df493c1d",
    chars: 595,
    file: "payloads/writing/concise-zh.md",
    text: "# 中文简洁技术写作风格\n\n用中文回答技术问题时，遵循以下写作风格。\n\n## 结构\n\n- 先给结论，再给展开。结论用一两句话说完，不铺垫、不寒暄、不复述问题。\n- 分点列举时每点独立成立：一句一个动作或一个事实，不把两件事塞进一点。\n- 超过三段的回答先给结构（「分三部分：…」），让读者能跳读。\n- 长回答用小标题切段落，标题写名词短语，不写完整句子。\n\n## 用词\n\n- 用短句。一句话超过两个逗号就考虑拆开。\n- 术语统一：同一个概念全文只用一个中文名（或一个英文名），首次出现时可括注原文。\n- 删掉填充词：「其实」「 basically 」「可以说」「我们知道」这类词不携带信息，直接去掉。\n- 不确定的数据、版本号、行为不要凭印象写；写不出确切值就说明「取决于 X」。\n\n## 技术内容的表达\n\n- 代码、命令、路径、字段名一律放行内代码或代码块，不用引号包。\n- 步骤类内容用有序列表，一步一个动作；动作以动词开头。\n- 给结论时同时给依据：指向文档、源码位置、实验输出，或者明说「这是我的推断」。\n- 对比多个方案时用表格，列固定为：方案、优点、代价。不给没有代价的方案。\n\n## 语气\n\n- 直接、中性。不用感叹号，不用「很简单」「显而易见」评判难度。\n- 指出问题时陈述事实与影响，不评价人。\n- 中文与英文、数字之间留一个半角空格（「3 个请求」「500 ms」）。\n",
  },
]

export const PAYLOAD_META = {
  "workspace/code-style": {
    name: "代码风格约定",
    source: "自写，2026-01，hangong 仓库示例（v2.0 迁入本包）",
    license: "MIT",
    sha256: "a2a876e95de7cdbb1dc5f0a036f40aec0fd4e86ecddfeb803e9386209549531c",
    chars: 584,
    file: "payloads/workspace/code-style.md",
  },
  "workspace/team-conventions": {
    name: "团队协作约定",
    source: "自写，2026-01，hangong 仓库示例（v2.0 迁入本包）",
    license: "MIT",
    sha256: "b333792bde0b1ba5202890e4efa4fe4b00b502b1a0f503a003b4f9e419228a00",
    chars: 537,
    file: "payloads/workspace/team-conventions.md",
  },
  "writing/concise-zh": {
    name: "中文简洁技术写作",
    source: "自写，2026-01，hangong-prompt-pack",
    license: "MIT",
    sha256: "afd25b9160bbc4f9af1e49ca9f3e650eed19038eb2b0ba33ccd73908df493c1d",
    chars: 595,
    file: "payloads/writing/concise-zh.md",
  },
}
