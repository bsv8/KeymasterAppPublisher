import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { loadKeyFile } from './keys.js';
import { publicationDisplay, publicationURL } from './display.js';
import { collectBuildFiles, packDirectory } from './pack.js';
import { generateDeployFiles } from './deploy.js';
import { VERIFY_HTML } from './verify.js';
import { parseAppManifest, seedOfBytes } from 'app-manifest-protocol';
import { validateAppVersion } from './format.js';

export interface KeymasterPublisherOptions {
  appVersion: string;
  name: string;
  description?: string;
  icon: string;
  /** 本地 App 私钥文件路径（相对路径按进程工作目录解析）；缺失或非法直接失败，不自动生成。 */
  keyFile: string;
  /**
   * 完整入口 URL 列表，首项是默认入口。
   * 省略：纯 Files 构建（无 URL 证明，入口无 keymaster-app 标签）；
   * 非空数组：同一哈希产物同时带 URL 证明与应用单。显式空数组非法。
   */
  urls?: readonly string[];
  /**
   * 机器可读摘要输出路径（必须在应用文件树之外）；缺省 false 表示仅控制台输出。
   */
  manifestFile?: string | false;
  /**
   * 资源排除列表（相对构建目录的 POSIX 路径）。默认纳入全部构建产物（含 public 产物）；
   * 被排除文件若仍被静态引用，构建失败。
   */
  filesExclude?: readonly string[];
}

export interface KeymasterPublishSummary {
  appVersion: string;
  appPublicKeyHex: string;
  origin?: string;
  /** URL 证明签名（配置 urls 时）。 */
  signatureHex?: string;
  /** 应用单 Seed Hash。 */
  manifestSeedHashHex: string;
  /** 最终入口哈希：有 URL 时为 H_B，纯 Files 为转换后入口哈希。 */
  entrySeedHashHex: string;
  /** 有 URL 时为 H_A（空证明入口哈希）；纯 Files 省略。 */
  emptyEntrySeedHashHex?: string;
  /** 唯一资源记录数。 */
  files: number;
  entryBytes: number;
  totalBytes: number;
}

function fail(message: string): never {
  throw new Error(`[keymaster-publisher] ${message}`);
}

function resolveKeyFile(keyFile: string): string {
  if (!keyFile || typeof keyFile !== 'string') fail('keyFile 必填：指向本地 App 私钥文件，不自动生成');
  return path.resolve(keyFile);
}

export function keymasterPublisher(options: KeymasterPublisherOptions): Plugin {
  if (!options || typeof options !== 'object') fail('options 必填');
  if ('mode' in options) fail('mode 已移除：构建只输出一套哈希产物；是否带 URL 证明由 urls 是否省略决定');
  if ('filesOutDir' in options) fail('filesOutDir 已移除：应用单与 resources 直接写入输出目录');
  if ('resourceBaseUrl' in options) fail('resourceBaseUrl 已移除：图标与全部资源同目录部署，HTTP 挂载由部署配置的单一目录决定');
  validateAppVersion(options.appVersion);
  const keyFile = resolveKeyFile(options.keyFile);
  const entry = 'index.html';
  let configuredOrigin: string | undefined;
  if (options.urls !== undefined) {
    if (!Array.isArray(options.urls) || options.urls.length === 0) {
      fail('urls 显式空数组非法：省略 urls 构建纯 Files，配置 URL 时必须为非空完整 URL 列表');
    }
    for (const url of options.urls) publicationURL(url);
    configuredOrigin = new URL(publicationURL(options.urls[0]!)).origin;
  }
  publicationDisplay(options);
  const manifestFile = options.manifestFile ?? false;
  if (manifestFile !== false && (typeof manifestFile !== 'string' || !manifestFile)) fail('manifestFile must be a nonempty external path or false');
  const filesExclude = options.filesExclude ?? [];
  for (const rel of filesExclude) {
    if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some((s) => !s || s === '.' || s === '..')) {
      fail(`filesExclude 路径非法：${String(rel)}`);
    }
  }

  let outputDirectory: string | undefined;
  const plugin: Plugin = {
    name: 'keymaster-publisher',
    enforce: 'post',
    apply: 'build',
    configResolved(config) {
      if (config.build.watch || config.build.write === false) fail('publication requires a completed build with write enabled and watch disabled');
      if (config.build.modulePreload !== false && config.base !== './') {
        // Vite modulepreload 助手会按 base 给依赖字符串加前缀（默认 "/"），
        // 这是沙箱内无法保真的运行时拼接路径。要求显式相对基址或关闭预加载，
        // 不静默生成不可运行的哈希产物。
        fail(`统一哈希构建要求 Vite base 为 './' 或关闭 build.modulePreload（当前 base=${JSON.stringify(config.base)}）；modulepreload 助手的前缀拼接无法在沙箱内按内容哈希保真`);
      }
      const plugins = config.plugins as Plugin[];
      const index = plugins.indexOf(plugin);
      if (index >= 0) plugins.push(...plugins.splice(index, 1));
    },
    writeBundle(outputOptions) {
      if (outputDirectory && outputDirectory !== outputOptions.dir) fail('multiple output directories are unsupported');
      outputDirectory = outputOptions.dir;
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        const outDir = outputDirectory;
        if (!outDir) return;
        const outAbs = path.resolve(outDir as string);
        if (!fs.existsSync(outAbs) || !fs.lstatSync(outAbs).isDirectory()) fail(`输出目录不存在：${outAbs}`);

        const key = loadKeyFile(keyFile);
        const workRoot = fs.mkdtempSync(path.join(path.dirname(outAbs), '.keymaster-publisher-'));
        const candidate = path.join(workRoot, 'candidate');
        const output = path.join(workRoot, 'output');
        const backup = path.join(workRoot, 'backup');
        try {
          fs.cpSync(outAbs, candidate, { recursive: true });
          const entryRel = entry.split('/').join(path.sep);
          if (!fs.existsSync(path.join(candidate, entryRel))) fail(`入口文件缺失：${entry}`);

          const packed = packDirectory({
            dir: candidate,
            appVersion: options.appVersion,
            privateKeyHex: key.privateKeyHex,
            name: options.name,
            description: options.description,
            icon: options.icon,
            urls: options.urls,
            filesExclude,
          });

          const summary: KeymasterPublishSummary = {
            appVersion: options.appVersion,
            appPublicKeyHex: packed.appPublicKeyHex,
            origin: configuredOrigin,
            signatureHex: packed.signatureHex,
            manifestSeedHashHex: packed.manifestSeedHashHex,
            entrySeedHashHex: packed.entrySeedHashHex,
            emptyEntrySeedHashHex: packed.emptyEntrySeedHashHex,
            files: packed.resourceCount,
            entryBytes: packed.entryBytes,
            totalBytes: packed.totalBytes,
          };

          // 生成整套候选交付树（app.kapp + resources + 四份部署辅助文件）。
          const resourcesDir = path.join(output, 'resources');
          fs.mkdirSync(resourcesDir, { recursive: true });
          fs.writeFileSync(path.join(output, 'app.kapp'), Buffer.from(packed.manifestRaw));
          for (const r of packed.resources) {
            fs.writeFileSync(path.join(resourcesDir, r.hash), Buffer.from(r.bytes));
          }
          const deployFiles = generateDeployFiles({
            name: options.name,
            appVersion: options.appVersion,
            appPublicKeyHex: packed.appPublicKeyHex,
            manifestSeedHashHex: packed.manifestSeedHashHex,
            entrySeedHashHex: packed.entrySeedHashHex,
            emptyEntrySeedHashHex: packed.emptyEntrySeedHashHex,
            resources: packed.resources,
          });
          for (const f of deployFiles) fs.writeFileSync(path.join(output, f.path), f.content);
          fs.writeFileSync(path.join(output, 'verify.html'), VERIFY_HTML);

          // 从实际写出的 app.kapp 回读验单并核对哈希。
          const writtenRaw = new Uint8Array(fs.readFileSync(path.join(output, 'app.kapp')));
          const parsed = parseAppManifest(writtenRaw);
          if (seedOfBytes(writtenRaw).seedHashHex !== packed.manifestSeedHashHex) fail('written app.kapp seed hash mismatch');
          if (Buffer.from(parsed.entry).toString('hex') !== packed.entrySeedHashHex) fail('written app.kapp entry mismatch');

          // 私钥泄漏扫描：最终资源、应用单与部署辅助文件；候选输入树一并扫描。
          const leakScan = (bytes: Buffer, where: string) => {
            if (bytes.includes(key.privateKeyHex) || bytes.includes(Buffer.from(key.privateKeyHex, 'hex'))) {
              fail(`private key material found in build output: ${where}`);
            }
          };
          for (const file of collectBuildFiles(candidate)) {
            leakScan(fs.readFileSync(path.join(candidate, file)), `input ${file}`);
          }
          for (const r of packed.resources) leakScan(Buffer.from(r.bytes), `resource ${r.hash}`);
          leakScan(Buffer.from(packed.manifestRaw), 'app.kapp');
          for (const f of deployFiles) leakScan(Buffer.from(f.content), f.path);
          leakScan(Buffer.from(VERIFY_HTML), 'verify.html');

          let manifestTarget: string | undefined;
          if (typeof manifestFile === 'string' && manifestFile) {
            const target = path.resolve(manifestFile);
            const parent = fs.realpathSync(path.dirname(target));
            const realTarget = path.join(parent, path.basename(target));
            const realOut = fs.realpathSync(outAbs);
            if (realTarget === realOut || realTarget.startsWith(realOut + path.sep)) fail('manifestFile 必须在应用文件树之外');
            if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('manifestFile cannot be a symlink');
            manifestTarget = target;
          }

          // 整代切换：候选完整校验后才替换输出目录，失败不半更新。
          fs.rmSync(backup, { recursive: true, force: true });
          fs.renameSync(outAbs, backup);
          try {
            fs.renameSync(output, outAbs);
          } catch (err) {
            fs.renameSync(backup, outAbs);
            throw err;
          }
          fs.rmSync(backup, { recursive: true, force: true });

          if (manifestTarget) {
            fs.writeFileSync(manifestTarget, `${JSON.stringify(summary, null, 2)}\n`);
          }

          console.log(
            `[keymaster-publisher] ${JSON.stringify({ ...summary, signatureHex: summary.signatureHex ? `${summary.signatureHex.slice(0, 16)}…` : undefined })}`,
          );
        } finally {
          if (!fs.existsSync(backup)) fs.rmSync(workRoot, { recursive: true, force: true });
        }
      },
    },
  };
  return plugin;
}
