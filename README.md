# Codex Desktop 模型选择器修复工具

> 非官方 macOS 修复工具，用于处理 Codex Desktop 中“自定义 provider 的模型实际可用，但模型选择器不显示该模型或显示为‘自定义’”的问题。

## 解决什么问题

在部分 Codex Desktop 环境中，可能同时出现以下情况：

- `~/.codex/config.toml` 已配置自定义 provider 和目标模型；
- provider 的 `/v1/models` 能返回目标模型；
- 目标模型能够完成真实请求；
- Codex app-server 的 `model/list` 返回正确的 `model`、`displayName`，并且 `hidden=false`；
- 但 Desktop 模型选择器不显示该模型，或者只显示为“自定义”。

原因通常是 Desktop 缓存的 Statsig 动态配置仍启用了模型白名单过滤，而 `available_models` 没有包含目标模型。

## 脚本会修改什么

脚本只修改 macOS Chromium Local Storage LevelDB 中的 `statsig.cached.evaluations.*` 缓存：

- 将目标模型加入 `dynamic_configs["107580212"].value.available_models`；
- 将 `use_hidden_models` 设置为 `false`；
- 保持 `default_model` 原值不变；
- 默认将 `evaluations.time` 设置到未来 30 天，避免下次 Statsig 初始化立即覆盖修改。

脚本不会修改：

- `app.asar`；
- `models_cache.json`；
- provider 配置；
- API Key；
- 模型服务本身。

## 重要风险提示

- 这是非官方临时修复方案，不是 OpenAI 官方工具。
- 仅适用于 macOS Codex Desktop。
- 必须在 Codex 完全退出、LevelDB `LOCK` 没有被任何进程占用时执行。
- 修改前脚本会完整备份 LevelDB，并在写入后重新打开数据库验证。
- 默认冻结 Statsig 缓存 30 天；在此期间，同一缓存身份的其他 Statsig 动态配置也可能暂时无法更新。
- 30 天后、Codex 更新后、Local Storage 被重建或 Statsig 身份变化后，问题可能再次出现。
- 请先确认 provider 和 app-server 本身确实支持目标模型；如果模型在 `model/list(includeHidden=true)` 中不存在，运行本脚本也无法解决。

## 环境要求

- macOS；
- Codex Desktop；
- Node.js 18 或更高版本；
- `~/.codex/config.toml` 中存在顶层 `model`，或者执行时使用 `--model` 指定；
- 当前 Codex 安装中能够找到随附的 `classic-level`。

## 使用方法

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

该命令必须没有任何输出。如果仍然显示 Codex、ChatGPT 或其他进程，请不要执行修复。

### 5. 执行修复

```bash
node fix_codex_desktop_model_picker.mjs --yes --launch
```

脚本默认读取 `~/.codex/config.toml` 中的顶层 `model`，验证完成后会重新启动 Codex Desktop。

也可以明确指定模型：

```bash
node fix_codex_desktop_model_picker.mjs \
  --model gpt-5.6-sol \
  --freeze-days 30 \
  --yes \
  --launch
```

## 常用选项

```text
--model <id>             指定目标模型
--freeze-days <days>     设置缓存冻结天数，默认 30
--no-freeze              不更新时间戳，修改可能立即被 Statsig 覆盖
--launch                 验证成功后启动 Codex Desktop
--clear-evaluations      删除 Statsig evaluations 缓存
--db-path <path>         指定 LevelDB 路径，主要用于离线副本验证
--classic-level-path <p> 手动指定 classic-level 路径
--self-test              在临时 LevelDB 上执行无损自检
--help                   显示完整帮助
```

## 备份与回滚

每次真实写入前，脚本都会在原数据库旁创建完整备份，例如：

```text
leveldb.backup-20260710T060402Z
```

修复完成后，终端会打印两种回滚方式：

1. 完全退出 Codex 后恢复完整备份；
2. 删除所有 `statsig.cached.evaluations.*` 缓存，让 Desktop 重新拉取配置：

```bash
node fix_codex_desktop_model_picker.mjs --clear-evaluations --yes
```

删除缓存前同样会自动创建完整备份。

## 工作原理

Chromium Local Storage 的 LevelDB value 使用一个字节标记字符串编码：

- tag `0`：UTF-16LE；
- tag `1`：UTF-8。

脚本会：

1. 确认 Codex 已退出并检查 LevelDB `LOCK`；
2. 完整备份数据库目录；
3. 使用 Codex 当前版本随附的 `classic-level` 打开数据库；
4. 找到全部 `statsig.cached.evaluations.*` 记录；
5. 解码外层 JSON，再解析 `outer.data` 中的 Statsig evaluations；
6. 修改配置 `107580212` 中的模型过滤字段；
7. 使用 LevelDB batch 批量写入；
8. 关闭并重新打开数据库验证结果；
9. 可选地重新启动 Codex Desktop。

## 为什么模型实际可用但界面不显示

Codex Desktop 中存在两层模型信息：

1. provider 和 app-server 提供的实际模型能力；
2. Desktop 前端通过 Statsig 动态配置得到的显示白名单。

当第一层已经包含目标模型、但第二层白名单没有该模型时，就会出现“模型能够调用，但模型选择器不显示”的情况。本工具修改的是第二层的本地缓存。

## 限制

- 不支持 Windows 或 Linux；
- 不保证适用于未来所有 Codex Desktop 版本；
- 如果 Statsig 配置 ID、数据库路径或缓存结构发生变化，脚本需要同步更新；
- 如果 provider 本身无法调用模型，本工具无法解决；
- Codex 更新或 Statsig 重新同步后可能需要再次执行。

## 安全说明

- 脚本不包含 API Key、Token、密码、邮箱或用户名；
- 不发起网络请求；
- 不上传任何本地数据；
- 不修改 Codex 应用包和签名；
- 不在 Codex 运行期间写入数据库；
- 所有真实写入前都会创建完整备份。

## 许可证

[MIT License](./LICENSE)
