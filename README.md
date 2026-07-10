# Codex Desktop 模型选择器诊断工具

> [!WARNING]
> **当前脚本不是持久修复方案。** 已确认 Codex Desktop 启动时会重新同步 Statsig，并在运行期间大约每 10 分钟刷新一次。修改 `evaluations.time` 或使用 `--freeze-days 30`，不能阻止服务端配置重新覆盖本地缓存。模型可能在脚本执行后短暂出现，但重启 Codex 后仍会再次消失。

> 非官方 macOS 实验性工具，用于诊断 Codex Desktop 中“自定义 provider 的模型实际可用，但模型选择器不显示该模型或显示为‘自定义’”的问题。

## 当前结论（2026-07-10）

经过实际验证，目前可以确认：

- 自定义 provider 的 `/v1/models` 能返回目标模型；
- 目标模型可以完成真实请求；
- Codex app-server 的 `model/list(includeHidden=true)` 能返回正确的 `model`、`displayName`，并且 `hidden=false`；
- Codex Desktop 前端直接读取 Statsig 动态配置 `107580212`，并使用其中的 `available_models`、`use_hidden_models` 和 `default_model` 过滤模型选择器；
- 当 `use_hidden_models=true` 且 `available_models` 不包含目标模型时，模型不会在选择器中正常显示；
- 本地 LevelDB 修改可以写入成功，但 Codex 重启后，活跃的 `statsig.cached.evaluations.*` 记录会被重新同步；
- 实测重启后 `fullUserHash` 会变化，缓存的 `receivedAt` 会刷新，来源可显示为 `NetworkNotModified`；
- 因此，`--freeze-days 30` 并不代表 30 天内稳定有效，`evaluations.time` 也不能阻止这次覆盖。

结论：**这是 Codex Desktop 前端的 Statsig 模型白名单过滤问题，不是 provider 无法调用模型，也不是只修改 `models_cache.json` 就能解决的问题。**

## 这个仓库现在适合做什么

当前脚本适合：

- 验证 Statsig 本地缓存结构；
- 验证 Chromium Local Storage 的编码和 LevelDB 写入流程；
- 研究模型为什么短暂出现、重启后又消失；
- 在完整备份和明确风险的前提下进行一次性实验。

当前脚本不适合：

- 作为普通用户可长期依赖的修复方案；
- 承诺跨 Codex 重启持续生效；
- 承诺 `freeze-days` 到期前模型不会消失；
- 在 Codex 运行期间反复写 LevelDB。

如果你的目标只是稳定使用最新模型，建议等待 OpenAI 修正服务端 Statsig 配置，或等待 Codex Desktop 调整自定义 provider 的前端过滤逻辑。

## 为什么模型实际可用，但界面不显示

Codex Desktop 中可以理解为存在两层模型信息：

1. provider 和 app-server 提供的实际模型能力；
2. Desktop 前端通过 Statsig 动态配置得到的显示白名单。

第一层决定“模型能不能调用”，第二层决定“模型是否出现在选择器中”。当第一层已经包含目标模型，但第二层白名单没有该模型时，就会出现模型实际可用、界面却不显示或只显示“自定义”的情况。

## 脚本会修改什么

脚本只修改 macOS Chromium Local Storage LevelDB 中的 `statsig.cached.evaluations.*` 缓存：

- 将目标模型加入 `dynamic_configs["107580212"].value.available_models`；
- 将 `use_hidden_models` 设置为 `false`；
- 保持 `default_model` 原值不变；
- 可选地修改 `evaluations.time`。

需要特别注意：修改 `evaluations.time` 可能暂时影响同一缓存身份的其他 Statsig 配置更新，但**不能阻止 Codex 启动或定时刷新时覆盖本地修改**。

脚本不会修改：

- `app.asar`；
- `models_cache.json`；
- provider 配置；
- API Key；
- 模型服务本身；
- 系统网络规则。

## 安全边界

- 仅适用于 macOS Codex Desktop；
- 必须先使用 `Command + Q` 完全退出 Codex；
- 必须确认 LevelDB 的 `LOCK` 没有被任何进程占用；
- 修改前必须完整备份 LevelDB 目录；
- 使用 Codex App 随附的 `classic-level` 读写数据库；
- 写入后关闭并重新打开数据库验证；
- 不修改 `app.asar`，避免影响签名和自动更新；
- 不使用 `launchctl submit` 执行一次性修复；
- 不在 Codex 运行期间写 LevelDB。

## 环境要求

- macOS；
- Codex Desktop；
- Node.js 18 或更高版本；
- `~/.codex/config.toml` 中存在顶层 `model`，或者执行时使用 `--model` 指定；
- 当前 Codex 安装中能够找到随附的 `classic-level`。

## 实验性使用方法

### 1. 下载脚本

下载 [`fix_codex_desktop_model_picker.mjs`](./fix_codex_desktop_model_picker.mjs)。

### 2. 运行无损自检

```bash
node fix_codex_desktop_model_picker.mjs --self-test
```

正常情况下应看到：

```text
SELF-TEST PASS
```

自检只会使用临时 LevelDB，不会修改 Codex 的真实数据库。

### 3. 完全退出 Codex Desktop

使用 macOS 的 `Command + Q` 完全退出 Codex。

### 4. 确认 LevelDB 没有被占用

```bash
lsof "$HOME/Library/Application Support/Codex/Default/Local Storage/leveldb/LOCK"
```

该命令必须没有任何输出。如果仍然显示 Codex、ChatGPT 或其他进程，请不要执行。

### 5. 执行一次性实验

为避免误以为未来时间戳可以提供持久修复，建议实验时明确使用 `--no-freeze`：

```bash
node fix_codex_desktop_model_picker.mjs \
  --model gpt-5.6-sol \
  --no-freeze \
  --yes
```

执行成功只代表本地缓存已正确写入并通过重新打开数据库验证，**不代表 Codex 启动后仍会保留该配置**。

脚本目前仍保留 `--freeze-days` 选项，用于研究缓存时间字段；不要把它理解为有效期或持久修复保证。

## 备份与回滚

每次真实写入前，脚本都会在原数据库旁创建完整备份，例如：

```text
leveldb.backup-20260710T060402Z
```

回滚前必须完全退出 Codex，并确认 `LOCK` 未被占用。可选择：

1. 删除当前 LevelDB 目录后，将备份目录恢复为原来的 `leveldb`；
2. 删除 Statsig evaluations 缓存，让 Desktop 重新拉取服务端配置：

```bash
node fix_codex_desktop_model_picker.mjs --clear-evaluations --yes
```

删除缓存前脚本同样会创建完整备份。

## 工作原理

Chromium Local Storage 的 LevelDB value 使用一个字节标记字符串编码：

- tag `0`：UTF-16LE；
- tag `1`：UTF-8。

脚本会：

1. 确认 Codex 已退出并检查 LevelDB `LOCK`；
2. 完整备份数据库目录；
3. 使用 Codex 当前版本随附的 `classic-level` 打开数据库；
4. 找到全部 `statsig.cached.evaluations.*` 记录；
5. 解码外层 JSON，再解析 `outer.data`；
6. 修改动态配置 `107580212` 的模型过滤字段；
7. 使用 LevelDB batch 批量写入；
8. 关闭并重新打开数据库验证结果。

## 为什么没有提供网络阻断方案

阻断 `https://ab.chatgpt.com/v1` 可能让本地缓存保持更久，但这是侵入性方案，会同时影响其他 Statsig 配置、实验和功能开关，也可能在未来版本中失效。本仓库目前不提供、不推荐普通用户使用这种方案。

## 长期解决方向

更可靠的解决方式需要满足至少一个条件：

- OpenAI 下发的 Statsig 配置把目标模型加入 `available_models`；
- Codex Desktop 不再用该白名单过滤自定义 provider 的模型；
- Codex Desktop 为自定义 provider 提供独立、明确的模型展示配置。

## 安全说明

- 脚本不包含 API Key、Token、密码、邮箱或用户名；
- 不发起网络请求；
- 不上传任何本地数据；
- 不修改 Codex 应用包和签名；
- 不在 Codex 运行期间写入数据库；
- 所有真实写入前都会创建完整备份。

## 许可证

[MIT License](./LICENSE)
