import { publicationDisplay, publicationURL, iconURL } from './display.js';
import fs from 'node:fs';
import path from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { assertAppPublicKeyHex, masterSeedOfBytes, insertEmptyPublication, fillPublication, signPublication, readPublicationBytes, verifyPublication } from './format.js';
import { extractInlineScripts, scanCssRefs, scanHtmlRefs, scanJsRefs, localRefPath, resolveRef, type TextRef } from './refs.js';
import { signAppManifest, parseAppManifest, seedOfBytes, type AppManifestResource } from 'app-manifest-protocol';

export interface PackOptions {
  appVersion: string;
  dir: string;
  privateKeyHex: string;
  mode: 'url' | 'files' | 'both';
  name: string;
  description?: string;
  icon: string;
  urls?: readonly string[];
  resourceBaseUrl?: string;
  mimeMap?: Record<string, string>;
  /** 排除的相对文件路径（不进入 Files 资源集合；仍被引用时构建失败）。 */
  filesExclude?: readonly string[];
}

export interface PackResult {
  appPublicKeyHex: string;
  /** URL 证明签名（url/both 模式）。 */
  signatureHex?: string;
  /** Files 应用单最终字节与 Seed Hash（files/both 模式）。 */
  manifestRaw?: Uint8Array;
  manifestSeedHashHex?: string;
  entrySeedHashHex?: string;
  /** 已签名资源（按最终字节去重后的逻辑文件列表摘要）。 */
  resourceCount: number;
  entryBytes: number;
  totalBytes: number;
  /** 转换后文件字节（rel -> bytes），供插件写入 dist-files/resources。 */
  transformedFiles?: Map<string, Uint8Array>;
}

const DEFAULT_MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain',
};

function mimeFor(rel: string, mimeMap: Record<string, string>): string {
  const ext = path.posix.extname(rel).toLowerCase();
  return mimeMap[ext] ?? DEFAULT_MIME[ext] ?? 'application/octet-stream';
}

export function isSafeRel(rel: string): boolean {
  if (!rel || rel.length > 512 || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  if (/[\u0000-\u001f\u007f]/.test(rel)) return false;
  const segments = rel.split('/');
  return !segments.some((s) => !s || s === '.' || s === '..' || s.length > 255);
}

export function collectBuildFiles(rootDir: string): string[] {
  const root = path.resolve(rootDir);
  const stat = fs.statSync(root);
  if (!stat.isDirectory()) throw new Error(`build dir is not a directory: ${rootDir}`);
  const out: string[] = [];
  const walk = (abs: string) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const full = path.join(abs, e.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`symlinks are not allowed in build dir: ${path.relative(root, full)}`);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (!isSafeRel(rel)) throw new Error(`unsafe path in build dir: ${rel}`);
        out.push(rel);
      } else {
        throw new Error(`special files are not allowed in build dir: ${path.relative(root, full)}`);
      }
    }
  };
  walk(root);
  out.sort();
  return out;
}

type RefTarget = { ref: TextRef; targetRel: string };

function scanFileRefs(rel: string, bytes: Uint8Array, included: Set<string>): { refs: TextRef[]; targets: RefTarget[] } {
  const mime = mimeFor(rel, {});
  const textKind = rel.endsWith('.html') || rel.endsWith('.htm') ? 'html' : rel.endsWith('.css') ? 'css' : ['text/javascript'].includes(mime) && (rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')) ? 'js' : null;
  if (!textKind) return { refs: [], targets: [] };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`文本资源非 UTF-8，无法改写引用：${rel}`);
  }
  const refs = textKind === 'html' ? scanHtmlRefs(text) : textKind === 'css' ? scanCssRefs(text) : scanJsRefs(text, rel);
  const targets: RefTarget[] = [];
  for (const ref of refs) {
    const local = localRefPath(ref.value);
    if (local === null) continue;
    const targetRel = resolveRef(rel, local);
    if (targetRel === null) {
      if (ref.optional) continue;
      throw new Error(`${rel} 的引用逃出构建目录：${ref.value}`);
    }
    if (!included.has(targetRel)) {
      if (ref.optional) {
        // Vite 预加载依赖字符串以构建根为相对基准（如 "assets/lazy.css"）：
        // 依次尝试相对引用文件与构建根两种解析，只有命中真实文件才改写。
        const fromRoot = resolveRef('index.html', local);
        if (fromRoot && included.has(fromRoot)) {
          targets.push({ ref, targetRel: fromRoot });
          continue;
        }
        continue;
      }
      throw new Error(`${rel} 引用了未纳入 Files 资源集合的文件：${ref.value}（解析为 ${targetRel}）`);
    }
    targets.push({ ref, targetRel });
  }
  return { refs, targets };
}

export interface TransformedFile {
  rel: string;
  bytes: Uint8Array;
  seed: Uint8Array;
  seedHashHex: string;
  mime: string;
}

/**
 * 哈希引用改写：从叶到根固定字节并计算 Seed。循环依赖明确失败
 * （给出循环链与引用位置），不循环重算、不回退路径表。
 */
export function transformFiles(
  files: Map<string, Uint8Array>,
  opts: { mimeMap?: Record<string, string>; exclude?: ReadonlySet<string> } = {},
): Map<string, TransformedFile> {
  const normalized = new Map(files);
  // Files 构建期规范化（仅 transformFiles 路径，URL 产物不受影响）：HTML 内联
  // 脚本提取为独立资源参与哈希与签名，属性引用统一带引号。
  const reservedInline = new Set<string>();
  for (const rel of [...files.keys()].filter((r) => !opts.exclude?.has(r))) {
    if (!rel.endsWith('.html') && !rel.endsWith('.htm')) continue;
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(normalized.get(rel)!);
    } catch {
      throw new Error(`文本资源非 UTF-8，无法改写引用：${rel}`);
    }
    let counter = 0;
    const allocSrc = (): string => {
      for (;;) {
        const srcValue = `./inline-script-${counter++}.js`;
        const targetRel = resolveRef(rel, srcValue);
        if (targetRel && !normalized.has(targetRel) && !reservedInline.has(targetRel)) {
          reservedInline.add(targetRel);
          return srcValue;
        }
      }
    };
    const { text: normText, extracted } = extractInlineScripts(text, allocSrc);
    for (const ex of extracted) {
      const targetRel = resolveRef(rel, ex.srcValue);
      if (!targetRel) throw new Error(`${rel} 内联脚本资源路径非法：${ex.srcValue}`);
      normalized.set(targetRel, new TextEncoder().encode(ex.text));
    }
    normalized.set(rel, new TextEncoder().encode(normText));
  }
  const included = new Set([...normalized.keys()].filter((r) => !opts.exclude?.has(r)));
  // 扫描每个文本文件的引用
  const graph = new Map<string, RefTarget[]>();
  for (const rel of included) {
    const { targets } = scanFileRefs(rel, normalized.get(rel)!, included);
    graph.set(rel, targets);
  }
  // 拓扑（依赖在前）：DFS，后序即叶子优先顺序；检测循环
  const state = new Map<string, 'visiting' | 'done'>();
  const order: string[] = [];
  const stack: string[] = [];
  const visit = (rel: string) => {
    const st = state.get(rel);
    if (st === 'done') return;
    if (st === 'visiting') {
      const cycle = [...stack.slice(stack.indexOf(rel)), rel].join(' -> ');
      throw new Error(`Files 资源存在循环引用，无法按内容哈希改写（请由打包器合并循环 chunk 或拆分循环）：${cycle}`);
    }
    state.set(rel, 'visiting');
    stack.push(rel);
    for (const t of graph.get(rel) ?? []) visit(t.targetRel);
    stack.pop();
    state.set(rel, 'done');
    order.push(rel);
  };
  for (const rel of [...included].sort()) visit(rel);

  const out = new Map<string, TransformedFile>();
  for (const rel of order) {
    const original = normalized.get(rel)!;
    const targets = graph.get(rel) ?? [];
    let bytes = original;
    if (targets.length) {
      let text = new TextDecoder('utf-8', { fatal: true }).decode(original);
      // 从后向前替换，避免偏移漂移
      const sorted = [...targets].sort((a, b) => b.ref.start - a.ref.start);
      for (const t of sorted) {
        const dep = out.get(t.targetRel)!;
        const replacement = `./${dep.seedHashHex}`;
        text = text.slice(0, t.ref.start) + replacement + text.slice(t.ref.end);
      }
      bytes = new TextEncoder().encode(text);
    }
    const { seed, seedHashHex } = seedOfBytes(bytes);
    out.set(rel, { rel, bytes, seed, seedHashHex, mime: mimeFor(rel, opts.mimeMap ?? {}) });
  }
  return out;
}

function iconMediaType(rel: string): string {
  const ext = path.posix.extname(rel).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  throw new Error(`icon 仅限 PNG/JPEG/WebP：${rel}`);
}

function loadTree(root: string): Map<string, Uint8Array> {
  const rels = collectBuildFiles(root);
  const files = new Map<string, Uint8Array>();
  for (const rel of rels) files.set(rel, new Uint8Array(fs.readFileSync(path.join(root, rel))));
  return files;
}

/**
 * 在目录副本上完成 URL 证明（url/both）与/或 Files 转换+应用单（files/both）。
 * URL 模式原地写入入口证明；Files 只生成 manifestRaw 与转换后字节，
 * 不修改目录中的文件（插件负责写入 dist-files）。
 */
export function packDirectory(opts: PackOptions): PackResult {
  const root = path.resolve(opts.dir);
  const entry = 'index.html';
  const allFiles = loadTree(root);
  if (!allFiles.has(entry)) throw new Error(`build dir must contain entry ${entry} at top level`);
  const privLower = opts.privateKeyHex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(privLower)) throw new Error('private key is invalid');
  const pubBytes = secp256k1.getPublicKey(Buffer.from(privLower, 'hex'), true);
  const appPublicKeyHex = assertAppPublicKeyHex(Buffer.from(pubBytes).toString('hex'));
  const display = publicationDisplay(opts);

  const result: PackResult = {
    appPublicKeyHex,
    resourceCount: 0,
    entryBytes: allFiles.get(entry)!.length,
    totalBytes: [...allFiles.values()].reduce((n, b) => n + b.length, 0),
  };

  if (opts.mode !== 'files') {
    if (!opts.urls?.length) throw new Error('publication URLs required');
    const iconRel = display.icon;
    if (!allFiles.has(iconRel)) throw new Error('icon must exist in final build files');
    const payload = {
      version: 1 as const,
      appVersion: opts.appVersion,
      kind: 'url' as const,
      appPublicKeyHex,
      name: display.name,
      description: display.description,
      urls: opts.urls.map((url) => {
        const address = publicationURL(url);
        return { address, icon: iconURL(address, display.icon, opts.resourceBaseUrl) };
      }),
    };
    const templatePath = path.join(root, entry);
    const aBytes = insertEmptyPublication(allFiles.get(entry)!);
    const proof = signPublication(payload, privLower);
    const bBytes = fillPublication(aBytes, proof);
    fs.writeFileSync(templatePath, bBytes);
    verifyPublication(readPublicationBytes(fs.readFileSync(templatePath)), payload.urls[0]!.address);
    result.signatureHex = proof.signatureHex;
    result.entryBytes = bBytes.length;
  }

  if (opts.mode !== 'url') {
    const exclude = new Set(opts.filesExclude ?? []);
    const transformed = transformFiles(allFiles, { mimeMap: opts.mimeMap ?? {}, exclude });
    const iconRel = display.icon;
    const iconFile = transformed.get(iconRel);
    if (!iconFile) throw new Error('icon must exist in final build files (and not be excluded)');
    if (iconFile.bytes.length > 256 * 1024) throw new Error('icon exceeds 256 KiB');
    const entryFile = transformed.get(entry)!;

    // 按 (seedHash, mime) 去重；同哈希仅 GET 一次、总大小只算一次在消费侧按哈希计。
    const seen = new Set<string>();
    const resources: AppManifestResource[] = [];
    const byHashBytes = new Map<string, Uint8Array>();
    for (const rel of [...transformed.keys()].sort()) {
      const f = transformed.get(rel)!;
      const key = `${f.seedHashHex}\n${f.mime}`;
      if (seen.has(key)) continue;
      seen.add(key);
      resources.push({ seed: f.seed, mime: f.mime, size: f.bytes.length });
      byHashBytes.set(f.seedHashHex, f.bytes);
    }
    const pubHexBytes = Buffer.from(appPublicKeyHex, 'hex');
    const { raw } = signAppManifest(
      {
        appPublicKey: new Uint8Array(pubHexBytes),
        appVersion: opts.appVersion,
        name: display.name,
        description: display.description,
        icon: { mediaType: iconMediaType(iconRel), data: iconFile.bytes },
        entry: Buffer.from(entryFile.seedHashHex, 'hex'),
        resources,
      },
      privLower,
    );
    // 回读验单
    const parsed = parseAppManifest(raw);
    if (Buffer.from(parsed.appPublicKey).toString('hex') !== appPublicKeyHex) throw new Error('manifest pubkey mismatch');
    const transformedFiles = new Map<string, Uint8Array>();
    for (const [hash, bytes] of byHashBytes) transformedFiles.set(hash, bytes);
    result.manifestRaw = raw;
    result.manifestSeedHashHex = seedOfBytes(raw).seedHashHex;
    result.entrySeedHashHex = entryFile.seedHashHex;
    result.resourceCount = resources.length;
    result.transformedFiles = transformedFiles;
    result.entryBytes = entryFile.bytes.length;
    result.totalBytes = [...transformed.values()].reduce((n, f) => n + f.bytes.length, 0);
    void masterSeedOfBytes;
  }

  return result;
}
