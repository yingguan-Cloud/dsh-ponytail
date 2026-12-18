# dsh-ponytail

DSH（DeepSeek Harness）的 **懒人资深开发者模式**插件：用最少的代码完整解决问题。

移植自 [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) 5.4.0（MIT）。

---

## 它做什么

当一轮对话看起来是在**写代码**时，插件在本次请求末尾追加一段简短规则：7 级 YAGNI 阶梯、永不裁剪的安全边界，以及当前档位的强度说明。普通问答、文档总结、资料研究不受影响。

规则通过**用户消息**注入，而不是系统提示词。切换档位只是往历史里追加一条消息，不会重写系统消息，因此 KV 缓存前缀不会被破坏。

同一档位的规则在一段会话里只注入一次，并且会检查历史里是否还看得见；如果压缩（compaction）把它抹掉了，下一个代码回合会补回。

### 什么算"一次请求"

代码门控只读取真正携带请求的消息：

| 来源 kind | 是否当作请求 | 说明 |
|---|---|---|
| `user` | 是 | 用户在输入框里发的消息 |
| `agent-message` | 是 | 父 Agent 交给子 Agent 的任务 |
| `agent-instructions` | 否 | AGENTS.md / 工作区规则 |
| `skill-catalog` | 否 | 技能目录，里面全是 code、review 之类的词 |
| `skill-invocation` | 否 | 技能正文 |
| `ponytail` | 否 | 插件自己注入的通知 |

这里用的是显式白名单，而不是"除了我都是用户"。否则技能目录会让每一轮都被误判成代码工作。

---

## 安装

要求：**DSH 0.3.0-rc.1 或更新版本**（桌面版）。

### 方式一：插件页安装（推荐）

1. 打开 DSH 桌面版，在左侧边栏打开 **「插件」** 页面
2. 点 **「安装」**
3. 粘贴仓库地址：

   ```
   https://github.com/yingguan-Cloud/dsh-ponytail
   ```

4. 安装完成后重启 DSH

### 方式二：手动安装

编辑 `~/.dsh/profiles/<你的 profile>/package.json`：

```json
{
  "dependencies": {
    "dsh-ponytail": "github:yingguan-Cloud/dsh-ponytail"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...其他 bundle...",
        "dsh-ponytail"
      ]
    }
  }
}
```

重启 DSH，首次启动会安装依赖并加载插件。

> 插件包自带 `cordis.patch.yml`，安装为 bundle 后会自动插入 `ponytail` 这一行，不需要手动改配置。

---

## 使用

### 侧边栏面板

重启后左侧边栏会出现 **Ponytail** 图标，点开即可看到三个设置：

| 控件 | 写入字段 | 作用 |
|---|---|---|
| 默认档位 | `defaultMode` | 新会话从哪个档位开始 |
| 仅代码轮 | `codeOnly` | 关闭后每个回合都注入规则 |
| 自动启用 | `autoActivate` | 关闭后新会话从 `off` 开始，需要 `/ponytail` 开启 |

改动写入 DSH profile 下的 `ponytail-config.json`，跨重启保留；只影响新会话。

### 命令

| 命令 | 作用 |
|---|---|
| `/ponytail` | 按默认档位开启，或报告当前档位 |
| `/ponytail lite\|full\|ultra` | 切换当前会话档位 |
| `/ponytail off` | 关闭。整条消息只写 `stop ponytail` / `normal mode` / `停止 ponytail` 也可以 |
| `/ponytail status` | 查看档位、来源（会话 / 默认）和范围 |
| `/ponytail default <档位>` | 修改新会话的默认档位，持久化 |
| `/ponytail-review` | 审查当前改动：bug、安全、负载、测试、性能、可删部分 |
| `/ponytail-audit` | 对整仓库做同样的审查 |
| `/ponytail-debt` | 收集 `shortcut:` 注释，生成技术债清单 |
| `/ponytail-gain` | 上游基准测试的节省数据 |
| `/ponytail-help` | 速查卡 |
| `/ponytail-task-to-pr` | 把一个任务做成经过审查的 GitHub PR（需要安装并登录 `gh` CLI） |

以上每一项同时注册为 DSH **技能**和**命令**，会出现在输入框的斜杠面板里。

---

## 档位怎么选

| 档位 | 行为 | 适用场景 |
|---|---|---|
| `off` | 不注入任何规则 | 写文档、分析、问答、翻译等非编码任务 |
| `lite` | 只做明确要求的；会把更小的方案告诉你，但由你决定 | 线上代码、陌生仓库、需求边界清晰的小改动 |
| `full` | 完整执行 YAGNI 阶梯 + 安全边界（默认） | 日常开发：修 bug、加功能、重构、代码审查 |
| `ultra` | 在 full 基础上，动手前先质疑需求，提出可砍掉的部分 | 需求臃肿、想控范围、老项目清理、方案取舍 |

切换只影响当前会话；默认档位在侧边栏面板或 `/ponytail default` 里改。

---

## 工作原理

1. **规则走用户消息**：`agent/pre-step` 末尾追加，历史只增不改，缓存前缀保持稳定。
2. **按可见性注入**：扫描会话历史，确认上一次通知仍然可见；被压缩抹掉才补发。
3. **代码场景门控**：中英文动词、文件扩展名、路径、代码围栏等关键词判断是否为代码工作。
4. **配置分层**：`cordis.patch.yml` 提供出厂默认值；`ponytail-config.json` 保存用户在面板里的选择，后者优先。

### schema 是怎么加载的

DSH 核心包在 `resources/app.asar` 里，profile 的 `node_modules/@deepseek-ai` 是空的，所以裸 `import '@deepseek-ai/schemastery'` 在 profile 插件里通常失败。`schema.js` 会从 `process.resourcesPath`（退而求其次 `process.execPath`，再退到裸标识符）加载宿主自己的 schemastery 实例，并用它构造真实的 `Config` schema。

如果找不到，`Config` 为 `undefined`：插件仍能正常加载，配置直接读 patch 行里的普通值，只是没有 schema 校验。

---

## 目录结构

| 文件 | 用途 |
|---|---|
| `index.js` | Cordis 入口：技能、命令、pre-step 注入、面板接口 |
| `rules.js` | 档位表、YAGNI 阶梯、安全边界、关闭短语、代码门控 |
| `skills.js` | 七个技能的正文（迁自上游 SKILL.md） |
| `state.js` | 会话级档位状态与原子持久化 |
| `prefs.js` | 面板三选项的读写与校验 |
| `storage.js` | 共享原子 JSON 写入（偏好与会话状态） |
| `schema.js` | 加载宿主 schemastery，构造 `Config` |
| `client.js` | 浏览器端侧边栏面板（`window.__ModuleLoader__` 模块） |
| `cordis.patch.yml` | bundle 补丁：插入 `ponytail` 插件行 |
| `icon.svg` | 插件图标 |
| `tools/smoke.mjs` | 51 项纯 Node 测试 |
| `tools/probe-host.mjs` | 8 项真实 Electron 运行时测试（schema 与 Settings 字段） |

---

## 开发与测试

```bash
# 语法检查
npm run check

# 纯 Node 测试（51 项）
node tools/smoke.mjs
```

真实 Electron 宿主测试（Windows 示例）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "<DSH 安装目录>\DeepSeek Harness.exe" --expose-internals tools/probe-host.mjs
```

---

## 卸载

1. 在插件页卸载 `dsh-ponytail`，或从 profile 的 `dsh.profile.bundles` 移除并执行 `pnpm remove dsh-ponytail`
2. 删除 profile 下的 `ponytail-sessions.json` 和 `ponytail-config.json`
3. 重启 DSH

插件只在 DSH profile 目录内写两个状态文件，不写任何全局位置。

---

## 许可证

MIT。Ponytail 的规则、技能文本和档位设计来自 Dietrich Gebert 的上游项目；本移植保留 MIT 许可，只把宿主相关说明改写为 DSH 的形式。

英文文档见 [README.en.md](./README.en.md)。
