import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { loadKeyFile } from './keys.js';
import { publicationDisplay, publicationURL } from './display.js';
import { collectBuildFiles, packDirectory } from './pack.js';
import { readPublicationBytes, verifyPublication, validateAppVersion } from './format.js';

export type KeymasterPublisherMode = 'url' | 'files' | 'both';

export interface KeymasterPublisherOptions {
  /** url：仅 URL 来源证明；files：仅 Files 应用单；both：两产物独立签名（同公钥与版本）。 */
  mode: KeymasterPublisherMode;
  appVersion: string;
  name: string;
  description?: string;
  icon: string;
  resourceBaseUrl?: string;
  /** 本地 App 私钥文件路径（相对路径按进程工作目录解析）；缺失或非法直接失败，不自动生成。 */
  keyFile: string;
  /** url/both 必填：完整入口 URL 列表，首项是默认入口。 */
  urls?: readonly string[];
  /**
   * 机器可读摘要输出路径（必须在应用文件树之外）；缺省 false 表示仅控制台输出。
   */
  manifestFile?: string | false;
  /**
   * Files 资源排除列表（相对构建目录的 POSIX 路径）。默认纳入全部构建产物（含 public 产物）；
   * 被排除文件若仍被静态引用，构建失败。
   */
  filesExclude?: readonly string[];
  /**
   * Files 交付目录；缺省为输出目录同级 `<outDir>-files`（如 dist-files）。
   * 必须在输出目录之外。
   */
  filesOutDir?: string;
}

export interface KeymasterPublishSummary {
  mode: KeymasterPublisherMode;
  appVersion: string;
  appPublicKeyHex: string;
  origin?: string;
  /** URL 证明签名（url/both）。 */
  signatureHex?: string;
  /** Files 应用单 Seed Hash（files/both）。 */
  manifestSeedHashHex?: string;
  entrySeedHashHex?: string;
  /** Files 资源记录数（files/both）；URL 模式为构建文件数（不含入口）。 */
  files: number;
  entryBytes: number;
  totalBytes: number;
  filesOutDir?: string;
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
  validateAppVersion(options.appVersion);
  const mode = options.mode;
  if (mode !== 'url' && mode !== 'files' && mode !== 'both') fail('mode 必须为 url|files|both');
  const keyFile = resolveKeyFile(options.keyFile);
  const entry = 'index.html';
  let configuredOrigin: string | undefined;
  if (mode === 'url' || mode === 'both') {
    if (!options.urls?.length) fail('url/both 模式必须提供完整 URL 列表');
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
  if (options.filesOutDir !== undefined && (typeof options.filesOutDir !== 'string' || !options.filesOutDir)) fail('filesOutDir must be a nonempty path');

  let outputDirectory: string | undefined;
  const plugin: Plugin = {
    name: 'keymaster-publisher',
    enforce: 'post',
    apply: 'build',
    configResolved(config) {
      if (config.build.watch || config.build.write === false) fail('publication requires a completed build with write enabled and watch disabled');
      if (mode !== 'url' && config.build.modulePreload !== false && config.base !== './') {
        // Vite modulepreload 助手会按 base 给依赖字符串加前缀（默认 "/"），
        // 这是沙箱内无法保真的运行时拼接路径。要求显式相对基址或关闭预加载，
        // 不静默生成在沙箱中不可运行的应用单。
        fail(`Files 构建要求 Vite base 为 './' 或关闭 build.modulePreload（当前 base=${JSON.stringify(config.base)}）；modulepreload 助手的前缀拼接无法在沙箱内按内容哈希保真`);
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
        const backup = path.join(workRoot, 'backup');
        try {
          fs.cpSync(outAbs, candidate, { recursive: true });
          const entryRel = entry.split('/').join(path.sep);
          if (!fs.existsSync(path.join(candidate, entryRel))) fail(`入口文件缺失：${entry}`);

          // URL 证明只写入候选副本的入口；Files 转换以原始输出树为准，二者独立。
          const packed = packDirectory({
            dir: candidate,
            appVersion: options.appVersion,
            privateKeyHex: key.privateKeyHex,
            mode,
            name: options.name,
            description: options.description,
            icon: options.icon,
            urls: options.urls,
            resourceBaseUrl: options.resourceBaseUrl,
            filesExclude,
          });

          let summary: KeymasterPublishSummary = {
            mode,
            appVersion: options.appVersion,
            appPublicKeyHex: packed.appPublicKeyHex,
            origin: configuredOrigin,
            signatureHex: packed.signatureHex,
            manifestSeedHashHex: packed.manifestSeedHashHex,
            entrySeedHashHex: packed.entrySeedHashHex,
            files: packed.resourceCount,
            entryBytes: packed.entryBytes,
            totalBytes: packed.totalBytes,
          };

          if (mode !== 'files') {
            verifyPublication(readPublicationBytes(fs.readFileSync(path.join(candidate, entryRel))), options.urls?.[0]);
          } else {
            // files 模式不修改网站输出：候选副本仅用于转换验证，不回写。
            summary.files = packed.resourceCount;
          }
          if (mode === 'url') {
            const finalFiles = collectBuildFiles(candidate);
            summary.files = finalFiles.length - 1;
            summary.totalBytes = finalFiles.reduce((sum, file) => sum + fs.statSync(path.join(candidate, file)).size, 0);
          }

          // 私钥泄漏扫描：URL 候选树 + Files 交付文件（应用单与按哈希落盘资源）。
          const leakScan = (bytes: Buffer, where: string) => {
            if (bytes.includes(key.privateKeyHex) || bytes.includes(Buffer.from(key.privateKeyHex, 'hex'))) {
              fail(`private key material found in build output: ${where}`);
            }
          };
          for (const file of collectBuildFiles(candidate)) {
            leakScan(fs.readFileSync(path.join(candidate, file)), file);
          }
          if (packed.transformedFiles) {
            for (const [hash, bytes] of packed.transformedFiles) leakScan(Buffer.from(bytes), `files resource ${hash}`);
          }
          if (packed.manifestRaw) leakScan(Buffer.from(packed.manifestRaw), 'app.cbor');

          // Files 交付目录：<outDir>-files（可由 filesOutDir 覆盖，必须在输出目录之外）。
          let filesOutAbs: string | undefined;
          if (mode !== 'url') {
            filesOutAbs = options.filesOutDir ? path.resolve(options.filesOutDir) : `${outAbs}-files`;
            const realOut = fs.realpathSync(outAbs);
            const filesParent = fs.existsSync(path.dirname(filesOutAbs)) ? fs.realpathSync(path.dirname(filesOutAbs)) : path.resolve(path.dirname(filesOutAbs));
            const realFilesTarget = path.join(filesParent, path.basename(filesOutAbs));
            if (realFilesTarget === realOut || realFilesTarget.startsWith(realOut + path.sep)) fail('filesOutDir 必须在输出目录之外');
            const resourcesDir = path.join(filesOutAbs, 'resources');
            fs.rmSync(filesOutAbs, { recursive: true, force: true });
            fs.mkdirSync(resourcesDir, { recursive: true });
            fs.writeFileSync(path.join(filesOutAbs, 'app.cbor'), Buffer.from(packed.manifestRaw!));
            for (const [hash, bytes] of packed.transformedFiles!) {
              fs.writeFileSync(path.join(resourcesDir, hash), Buffer.from(bytes));
            }
            summary.filesOutDir = filesOutAbs;
          }

          if (typeof manifestFile === 'string' && manifestFile) {
            const target = path.resolve(manifestFile);
            const parent = fs.realpathSync(path.dirname(target));
            const realTarget = path.join(parent, path.basename(target));
            const realOut = fs.realpathSync(outAbs);
            if (realTarget === realOut || realTarget.startsWith(realOut + path.sep)) fail('manifestFile 必须在应用文件树之外');
            if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('manifestFile cannot be a symlink');
            fs.writeFileSync(target, `${JSON.stringify(summary, null, 2)}\n`);
          }

          if (mode !== 'files') {
            // 原子替换：候选目录整体搬入输出目录（仅 URL 模式改网站产物）。
            fs.rmSync(backup, { recursive: true, force: true });
            fs.renameSync(outAbs, backup);
            try {
              fs.renameSync(candidate, outAbs);
            } catch (err) {
              fs.renameSync(backup, outAbs);
              throw err;
            }
            fs.rmSync(backup, { recursive: true, force: true });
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
