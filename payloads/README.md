# 载荷格式（payloads/）

本目录存放**可被中间件投递的系统提示词载荷**。每个载荷是一个 Markdown 文件，正文就是
最终要注入到请求里的那段文本，文件头用 frontmatter 标注元数据。

本仓库**只提供两个中立示例**（团队协作约定、代码风格）。这里不是载荷仓库，见
根目录 README 的「载荷来源声明」一节。

## 文件格式

```markdown
---
id: my-payload
name: 我的载荷
source: https://example.com/original-author 或 "自写，2026-01"
license: MIT
---

这里是正文。从分隔线之后的第一行开始，到文件末尾，逐字作为注入内容。
正文是纯文本 / Markdown，不做任何模板替换。
```

### frontmatter 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 载荷标识，唯一。小写字母、数字、`-`、`_`，建议用 kebab-case。这是 `options.selected` 里写的值。 |
| `name` | 是 | 下拉列表里显示的名字，可含中文和空格。 |
| `source` | 是 | 来源。URL、作者名或「自写」+ 日期。**不允许留空**，构建会直接失败。 |
| `license` | 是 | 许可证标识（`MIT`、`CC-BY-4.0`、`Apache-2.0`、`public-domain`、`self-authored` 等）。**不允许留空**。 |

字段值不要加引号以外的修饰；`key: value` 单行即可。正文里可以随意使用 `---`，
只有文件**开头**的第一个 frontmatter 块会被解析。

### 来源标注要求

1. `source` 与 `license` 是必填项，构建脚本会校验，缺任何一个都构建失败。
2. 转载他人文本必须能说清出处与授权；拿不到授权的文本不要放进本目录。
3. 如果你改写了别人的载荷，在 `source` 里写清「基于 X（链接）改写」，`license` 沿用
   原许可或注明新许可。
4. **不要**把来源不明的文本、付费内容、或你不确定授权状态的文本放进来。

## 构建

```bash
node scripts/build-payloads.mjs
```

扫描 `payloads/*.md`，生成两个产物：

| 产物 | 用途 |
|---|---|
| `hangong-payloads.js` | 中间件 import 的载荷表（`PAYLOADS` + `PAYLOAD_META`，含 sha256） |
| `page/payloads.js` | 控制台下拉用的轻量清单（只有 id / name / 字数和上限常量，不含正文） |

两个产物都是**提交进仓库**的：网关运行时（moejs）没有 fs、没有 fetch，只能相对 import
包内文件。改完 md 记得重新构建并一起提交。

## 自定义载荷（无需写文件）

控制台页面在 `sandbox="allow-scripts"` 的 iframe 里，不能读写文件。所以页面里新增的
载荷走 `options.custom`：

```json
"custom": [{ "id": "mine", "name": "我的约定", "text": "……" }]
```

它们在 `options.selected` 里用 `custom:` 前缀选中，写作 `custom:mine`，与内置载荷的
id 命名空间隔离。上限见 `hangong-payloads.js` 的 `LIMITS`（单条 200K 字符、总数 20 条），
超限整条拒绝并提示，不静默截断。
