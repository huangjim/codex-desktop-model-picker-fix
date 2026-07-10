#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const STATSIG_CONFIG_ID = '107580212';
const STATSIG_KEY_PREFIX = 'statsig.cached.evaluations.';
const DEFAULT_FREEZE_DAYS = 30;
const DEFAULT_DB_PATH = path.join(
  os.homedir(),
  'Library/Application Support/Codex/Default/Local Storage/leveldb',
);

function usage() {
  return `
一次性修复 Codex Desktop 自定义 provider 模型选择器。

使用方式（必须先完全退出 Codex）：
  node tool/fix_codex_desktop_model_picker.mjs --yes --launch

选项：
  --model <id>              目标模型；默认读取 ~/.codex/config.toml 的 model
  --freeze-days <days>      将 evaluations.time 冻结指定天数；默认 ${DEFAULT_FREEZE_DAYS}
  --no-freeze               不更新时间戳，Statsig 可能在下次启动立即覆盖修复
  --launch                  验证成功后重新启动 Codex Desktop
  --clear-evaluations       删除全部 statsig.cached.evaluations.*，用于回滚缓存
  --db-path <path>          指定 LevelDB 路径；主要用于离线副本验证
  --classic-level-path <p>  覆盖 Codex 内置 classic-level 的查找路径
  --yes                     确认执行写入；真实修复必须提供
  --self-test               在临时 LevelDB 上测试 UTF-16LE/UTF-8、修改和删除
  --help                    显示帮助

安全约束：
  - 不修改 app.asar 或 models_cache.json
  - LOCK 被占用或 Codex 仍运行时拒绝写入
  - 写入前完整备份 leveldb 目录
  - 写入后关闭并重新打开数据库验证
`;
}

function parseArgs(argv) {
  const options = {
    model: null,
    freezeDays: DEFAULT_FREEZE_DAYS,
    launch: false,
    clearEvaluations: false,
    dbPath: DEFAULT_DB_PATH,
    classicLevelPath: null,
    yes: false,
    selfTest: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} 缺少参数`);
      }
      index += 1;
      return value;
    };

    switch (arg) {
      case '--model':
        options.model = takeValue();
        break;
      case '--freeze-days': {
        const value = Number(takeValue());
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error('--freeze-days 必须是大于 0 的数字');
        }
        options.freezeDays = value;
        break;
      }
      case '--no-freeze':
        options.freezeDays = null;
        break;
      case '--launch':
        options.launch = true;
        break;
      case '--clear-evaluations':
        options.clearEvaluations = true;
        break;
      case '--db-path':
        options.dbPath = path.resolve(takeValue());
        break;
      case '--classic-level-path':
        options.classicLevelPath = path.resolve(takeValue());
        break;
      case '--yes':
        options.yes = true;
        break;
      case '--self-test':
        options.selfTest = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }

  return options;
}

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    throw result.error;
  }
  if (!allowFailure && result.status !== 0) {
    throw new Error(
      `${command} 执行失败 (${result.status})：${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result;
}

function findAppBundle() {
  const candidates = [
    process.env.CODEX_APP_BUNDLE,
    '/Applications/ChatGPT.app',
    '/Applications/Codex.app',
    path.join(os.homedir(), 'Applications/ChatGPT.app'),
    path.join(os.homedir(), 'Applications/Codex.app'),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'Contents/Info.plist'))) ?? null;
}

function readAppVersion(appBundle) {
  if (!appBundle) return null;
  const result = run(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(appBundle, 'Contents/Info.plist')],
    { allowFailure: true },
  );
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Codex Desktop 当前通过随 App 版本安装的 browser/chrome 插件运行时提供
 * classic-level。使用该副本可避免下载依赖或修改 app.asar。
 */
function findClassicLevel(explicitPath = null) {
  const appBundle = findAppBundle();
  const appVersion = readAppVersion(appBundle);
  const bundledRoot = path.join(os.homedir(), '.codex/plugins/cache/openai-bundled');
  const candidates = [explicitPath, process.env.CODEX_CLASSIC_LEVEL].filter(Boolean);

  for (const plugin of ['browser', 'chrome']) {
    if (appVersion) {
      candidates.push(path.join(bundledRoot, plugin, appVersion, 'scripts/node_modules/classic-level'));
    }
    const pluginRoot = path.join(bundledRoot, plugin);
    if (!fs.existsSync(pluginRoot)) continue;
    const versions = fs
      .readdirSync(pluginRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    for (const version of versions) {
      candidates.push(path.join(pluginRoot, version, 'scripts/node_modules/classic-level'));
    }
  }

  const found = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, 'package.json')) && fs.existsSync(path.join(candidate, 'index.js')),
  );
  if (!found) {
    throw new Error(
      '未找到 Codex App 随附的 classic-level。可通过 --classic-level-path 显式指定。',
    );
  }
  return { path: found, appBundle, appVersion };
}

function loadClassicLevel(modulePath) {
  const require = createRequire(import.meta.url);
  const loaded = require(modulePath);
  if (typeof loaded.ClassicLevel !== 'function') {
    throw new Error(`classic-level 导出异常：${modulePath}`);
  }
  return loaded.ClassicLevel;
}

function readConfiguredModel() {
  const configPath = path.join(os.homedir(), '.codex/config.toml');
  const contents = fs.readFileSync(configPath, 'utf8');
  // model 位于首个 TOML section 之前；避免误读 provider 子项中的同名字段。
  const topLevel = contents.split(/^\s*\[/m, 1)[0];
  const match = topLevel.match(/^\s*model\s*=\s*['"]([^'"]+)['"]\s*$/m);
  if (!match) {
    throw new Error(`未能从 ${configPath} 读取顶层 model，请使用 --model 指定`);
  }
  return match[1];
}

function assertSafeToModify(dbPath, { checkAppProcess = true } = {}) {
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isDirectory()) {
    throw new Error(`LevelDB 目录不存在：${dbPath}`);
  }

  const lockPath = path.join(dbPath, 'LOCK');
  if (!fs.existsSync(lockPath)) {
    throw new Error(`缺少 LevelDB LOCK 文件：${lockPath}`);
  }

  const lsof = run('/usr/sbin/lsof', [lockPath], { allowFailure: true });
  if (lsof.status === 0 && lsof.stdout.trim()) {
    throw new Error(`LevelDB LOCK 仍被占用，禁止写入：\n${lsof.stdout.trim()}`);
  }
  if (![0, 1].includes(lsof.status)) {
    throw new Error(`无法确认 LOCK 状态：${lsof.stderr.trim() || `lsof exit ${lsof.status}`}`);
  }

  if (checkAppProcess) {
    const pattern = '/Applications/(ChatGPT|Codex)\\.app/Contents/MacOS/(ChatGPT|Codex)';
    const pgrep = run('/usr/bin/pgrep', ['-fl', pattern], { allowFailure: true });
    if (pgrep.status === 0 && pgrep.stdout.trim()) {
      throw new Error(`Codex Desktop 仍在运行，禁止写入：\n${pgrep.stdout.trim()}`);
    }
    if (![0, 1].includes(pgrep.status)) {
      throw new Error(`无法确认 Codex 进程状态：${pgrep.stderr.trim() || `pgrep exit ${pgrep.status}`}`);
    }
  }
}

function timestampForPath(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function listFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        files.push({ relative: path.relative(root, absolute), size: fs.statSync(absolute).size });
      }
    }
  };
  visit(root);
  return files.sort((left, right) => left.relative.localeCompare(right.relative));
}

function backupDatabase(dbPath) {
  const backupPath = `${dbPath}.backup-${timestampForPath()}`;
  if (fs.existsSync(backupPath)) {
    throw new Error(`备份目录已存在：${backupPath}`);
  }

  run('/usr/bin/ditto', [dbPath, backupPath]);
  const sourceFiles = listFiles(dbPath);
  const backupFiles = listFiles(backupPath);
  assert.deepEqual(backupFiles, sourceFiles, '备份文件清单或文件大小与原目录不一致');
  return { backupPath, fileCount: backupFiles.length };
}

/** Chromium Local Storage 字符串：tag 0 为 UTF-16LE，tag 1 为 UTF-8。 */
export function decodeChromiumString(buffer) {
  const value = Buffer.from(buffer);
  if (value.length === 0) throw new Error('Chromium 字符串为空，缺少编码 tag');
  const tag = value[0];
  if (tag === 0) {
    if ((value.length - 1) % 2 !== 0) throw new Error('UTF-16LE Chromium 字符串字节数无效');
    return { tag, text: value.subarray(1).toString('utf16le') };
  }
  if (tag === 1) return { tag, text: value.subarray(1).toString('utf8') };
  throw new Error(`不支持的 Chromium Local Storage 字符串 tag：${tag}`);
}

export function encodeChromiumString(text, tag) {
  if (tag === 0) return Buffer.concat([Buffer.from([0]), Buffer.from(text, 'utf16le')]);
  if (tag === 1) return Buffer.concat([Buffer.from([1]), Buffer.from(text, 'utf8')]);
  throw new Error(`不支持的 Chromium Local Storage 字符串 tag：${tag}`);
}

export function decodeChromiumStorageKey(buffer) {
  const key = Buffer.from(buffer);
  const separator = key.indexOf(0);
  if (separator < 0 || separator === key.length - 1) return null;
  const origin = key.subarray(0, separator).toString('utf8');
  const decoded = decodeChromiumString(key.subarray(separator + 1));
  return { origin, tag: decoded.tag, logicalKey: decoded.text };
}

function decodeEvaluation(buffer) {
  const decoded = decodeChromiumString(buffer);
  const outer = JSON.parse(decoded.text);
  const dataWasString = typeof outer.data === 'string';
  const evaluations = dataWasString ? JSON.parse(outer.data) : outer.data;
  if (!evaluations || typeof evaluations !== 'object' || Array.isArray(evaluations)) {
    throw new Error('outer.data 不是有效的 Statsig evaluations 对象');
  }
  return { tag: decoded.tag, outer, evaluations, dataWasString };
}

function encodeEvaluation({ tag, outer, evaluations, dataWasString }) {
  outer.data = dataWasString ? JSON.stringify(evaluations) : evaluations;
  return encodeChromiumString(JSON.stringify(outer), tag);
}

function statsigConfigValue(evaluations) {
  return evaluations.dynamic_configs?.[STATSIG_CONFIG_ID]?.value ?? null;
}

async function collectStatsigRecords(db) {
  const records = [];
  for await (const [rawKey, rawValue] of db.iterator({
    keyEncoding: 'buffer',
    valueEncoding: 'buffer',
    fillCache: false,
  })) {
    const key = Buffer.from(rawKey);
    const decodedKey = decodeChromiumStorageKey(key);
    if (!decodedKey?.logicalKey.startsWith(STATSIG_KEY_PREFIX)) continue;
    records.push({
      key,
      keyHex: key.toString('hex'),
      logicalKey: decodedKey.logicalKey,
      rawValue: Buffer.from(rawValue),
      decoded: decodeEvaluation(rawValue),
    });
  }
  return records;
}

async function openDatabase(ClassicLevel, dbPath) {
  const db = new ClassicLevel(dbPath, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await db.open({ createIfMissing: false });
  return db;
}

export async function patchDatabase({ ClassicLevel, dbPath, targetModel, freezeUntil = null }) {
  let db = await openDatabase(ClassicLevel, dbPath);
  const beforeDefaults = new Map();
  let records;
  try {
    records = await collectStatsigRecords(db);
    if (records.length === 0) throw new Error(`未找到 ${STATSIG_KEY_PREFIX}* 记录`);

    const operations = [];
    for (const record of records) {
      const value = statsigConfigValue(record.decoded.evaluations);
      if (!value) continue;
      if (!Array.isArray(value.available_models)) {
        throw new Error(`${record.logicalKey} 的 available_models 不是数组`);
      }

      beforeDefaults.set(record.keyHex, JSON.stringify(value.default_model));
      if (!value.available_models.includes(targetModel)) value.available_models.push(targetModel);
      value.use_hidden_models = false;
      if (freezeUntil !== null) record.decoded.evaluations.time = freezeUntil;

      operations.push({
        type: 'put',
        key: record.key,
        value: encodeEvaluation(record.decoded),
      });
    }

    if (operations.length === 0) {
      throw new Error(`找到了 Statsig 缓存，但 dynamic_configs[${STATSIG_CONFIG_ID}] 不存在`);
    }
    await db.batch(operations);
  } finally {
    await db.close();
  }

  // 关闭并重新打开 LevelDB，验证真实落盘内容而非内存对象。
  db = await openDatabase(ClassicLevel, dbPath);
  try {
    const verified = await collectStatsigRecords(db);
    let verifiedCount = 0;
    for (const record of verified) {
      const value = statsigConfigValue(record.decoded.evaluations);
      if (!value) continue;
      assert.equal(value.use_hidden_models, false, `${record.logicalKey}: use_hidden_models 未更新`);
      assert.ok(
        value.available_models.includes(targetModel),
        `${record.logicalKey}: available_models 缺少 ${targetModel}`,
      );
      assert.equal(
        JSON.stringify(value.default_model),
        beforeDefaults.get(record.keyHex),
        `${record.logicalKey}: default_model 被意外修改`,
      );
      if (freezeUntil !== null) {
        assert.equal(record.decoded.evaluations.time, freezeUntil, `${record.logicalKey}: time 未冻结`);
      }
      verifiedCount += 1;
    }
    assert.equal(verifiedCount, beforeDefaults.size, '重新打开数据库后的记录数量不一致');
    return { found: verified.length, modified: verifiedCount };
  } finally {
    await db.close();
  }
}

export async function clearEvaluationCache({ ClassicLevel, dbPath }) {
  let db = await openDatabase(ClassicLevel, dbPath);
  let deleted;
  try {
    const records = await collectStatsigRecords(db);
    deleted = records.length;
    if (deleted > 0) {
      await db.batch(records.map((record) => ({ type: 'del', key: record.key })));
    }
  } finally {
    await db.close();
  }

  db = await openDatabase(ClassicLevel, dbPath);
  try {
    const remaining = await collectStatsigRecords(db);
    assert.equal(remaining.length, 0, '重新打开数据库后仍存在 Statsig evaluations 缓存');
    return { deleted };
  } finally {
    await db.close();
  }
}

function makeStorageKey(id, tag = 1) {
  return Buffer.concat([
    Buffer.from('_app://-\0', 'utf8'),
    encodeChromiumString(`${STATSIG_KEY_PREFIX}${id}`, tag),
  ]);
}

function makeEvaluationValue({ tag, useHidden, models, defaultModel, time }) {
  const evaluations = {
    dynamic_configs: {
      [STATSIG_CONFIG_ID]: {
        value: {
          available_models: [...models],
          use_hidden_models: useHidden,
          default_model: defaultModel,
        },
      },
    },
    time,
  };
  return encodeChromiumString(JSON.stringify({ data: JSON.stringify(evaluations) }), tag);
}

async function selfTest(classicLevelPath) {
  const ClassicLevel = loadClassicLevel(classicLevelPath);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-model-picker-self-test-'));
  const dbPath = path.join(root, 'leveldb');
  const targetModel = 'gpt-test-custom';
  const freezeUntil = 1893456000000;
  const db = new ClassicLevel(dbPath, { keyEncoding: 'buffer', valueEncoding: 'buffer' });

  try {
    await db.open();
    await db.batch([
      {
        type: 'put',
        key: makeStorageKey('utf16-record', 1),
        value: makeEvaluationValue({
          tag: 0,
          useHidden: true,
          models: ['gpt-existing'],
          defaultModel: 'gpt-existing',
          time: 1,
        }),
      },
      {
        type: 'put',
        key: makeStorageKey('utf8-record', 0),
        value: makeEvaluationValue({
          tag: 1,
          useHidden: false,
          models: ['gpt-existing'],
          defaultModel: 'gpt-existing',
          time: 2,
        }),
      },
      {
        type: 'put',
        key: Buffer.from('_app://-\0\u0001unrelated.key', 'utf8'),
        value: encodeChromiumString('unchanged', 1),
      },
    ]);
    await db.close();

    const patched = await patchDatabase({ ClassicLevel, dbPath, targetModel, freezeUntil });
    assert.deepEqual(patched, { found: 2, modified: 2 });
    const cleared = await clearEvaluationCache({ ClassicLevel, dbPath });
    assert.deepEqual(cleared, { deleted: 2 });
    console.log(`SELF-TEST PASS: tag 0/1、批量修改、default_model 保持、重开验证、缓存删除均通过`);
  } finally {
    try {
      if (db.status === 'open' || db.status === 'opening') await db.close();
    } catch {
      // 测试清理不覆盖原始异常。
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function printRollback({ scriptPath, backupPath, dbPath }) {
  const failedPath = `${dbPath}.before-restore-${timestampForPath()}`;
  console.log(`\n回滚方法 A：恢复完整备份（先退出 Codex，并再次确认 LOCK 无占用）`);
  console.log(`/usr/bin/mv ${JSON.stringify(dbPath)} ${JSON.stringify(failedPath)}`);
  console.log(`/usr/bin/ditto ${JSON.stringify(backupPath)} ${JSON.stringify(dbPath)}`);
  console.log(`\n回滚方法 B：删除 Statsig evaluations 缓存，让 Desktop 重新拉取`);
  console.log(`node ${JSON.stringify(scriptPath)} --clear-evaluations --yes`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const bundled = findClassicLevel(options.classicLevelPath);
  if (options.selfTest) {
    await selfTest(bundled.path);
    return;
  }
  if (!options.yes) {
    console.error('拒绝写入：请先阅读 --help，并在确认 Codex 已完全退出后添加 --yes。');
    process.exitCode = 2;
    return;
  }

  const dbPath = path.resolve(options.dbPath);
  const isDefaultDatabase = dbPath === path.resolve(DEFAULT_DB_PATH);
  assertSafeToModify(dbPath, { checkAppProcess: isDefaultDatabase });

  const backup = backupDatabase(dbPath);
  console.log(`完整备份：${backup.backupPath}（${backup.fileCount} 个文件）`);
  console.log(`classic-level：${bundled.path}`);
  if (bundled.appVersion) console.log(`Codex App 版本：${bundled.appVersion}`);

  const ClassicLevel = loadClassicLevel(bundled.path);
  let result;
  if (options.clearEvaluations) {
    result = await clearEvaluationCache({ ClassicLevel, dbPath });
    console.log(`已删除并验证 ${result.deleted} 条 ${STATSIG_KEY_PREFIX}* 记录。`);
  } else {
    const targetModel = options.model ?? readConfiguredModel();
    const freezeUntil =
      options.freezeDays === null ? null : Date.now() + options.freezeDays * 24 * 60 * 60 * 1000;
    result = await patchDatabase({ ClassicLevel, dbPath, targetModel, freezeUntil });
    console.log(
      `已重新打开数据库验证：找到 ${result.found} 条缓存，成功修改 ${result.modified} 条配置。`,
    );
    console.log(`目标模型：${targetModel}`);
    console.log('use_hidden_models：false');
    console.log('default_model：保持原值');
    if (freezeUntil !== null) {
      console.warn(
        `警告：evaluations.time 已冻结到 ${new Date(freezeUntil).toISOString()}。` +
          '在此之前，这些缓存身份的其他 Statsig 动态配置更新也可能暂时被冻结。',
      );
    } else {
      console.warn('警告：未冻结 evaluations.time，修复可能在下一次 Statsig 初始化时被立即覆盖。');
    }
  }

  printRollback({
    scriptPath: path.resolve(process.argv[1]),
    backupPath: backup.backupPath,
    dbPath,
  });

  if (options.launch) {
    if (!bundled.appBundle) throw new Error('验证成功，但未找到 Codex App，无法自动启动');
    run('/usr/bin/open', [bundled.appBundle]);
    console.log(`\n已启动：${bundled.appBundle}`);
  } else {
    console.log('\n数据库验证完成。现在可以手动启动 Codex Desktop。');
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    console.error(`修复失败：${error.stack || error.message || error}`);
    process.exitCode = 1;
  });
}

