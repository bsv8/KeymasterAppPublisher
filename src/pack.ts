import { publicationDisplay, publicationURL, iconURL } from './display.js';
import fs from 'node:fs';
import path from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { assertAppPublicKeyHex, assertNoExistingPublication, masterSeedOfBytes, insertEmptyPublication, fillPublication, signPublication, restoreEmptyEntryBytes, verifyPublication } from './format.js';
import { extractInlineScripts, scanCssRefs, scanHtmlRefs, scanJsRefs, localRefPath, resolveRef, type TextRef } from './refs.js';
import { signAppManifest, parseAppManifest, seedOfBytes, type AppManifestResource } from 'app-manifest-protocol';

export interface PackOptions {
  appVersion: string;
  dir: string;
  privateKeyHex: string;
  name: string;
  description?: string;
  icon: string;
  /** 省略：纯 Files（无 URL 证明）；非空数组：统一产物带 URL 证明。显式空数组非法。 */
  urls?: readonly string[];
  mimeMap?: Record<string, string>;
  /** 排除的相对文件路径（不进入资源集合；仍被引用时构建失败）。 */
  filesExclude?: readonly string[];
}

export interface PackedResource {
  hash: string;
  mime: string;
  size: number;
  bytes: Uint8Array;
}

export interface PackResult {
  appPublicKeyHex: string;
  /** URL 证明签名（配置 URL 时）。 */
  signatureHex?: string;
  /** 应用单最终字节（恒生成）。 */
  manifestRaw: Uint8Array;
  manifestSeedHashHex: string;
  /** 最终入口哈希：有 URL 时为 H_B，纯 Files 为转换后入口哈希。 */
  entrySeedHashHex: string;
  /** 有 URL 时为 H_A（空证明入口哈希）；纯 Files 不设置。 */
  emptyEntrySeedHashHex?: string;
  // 部署配置不从签署地址推导路由：单挂载由部署者选定，故打包结果不收集入口路径或图标路由。
  resourceCount: number;
  entryBytes: number;
  totalBytes: number;
  /** 唯一最终资源（按 Seed Hash 去重），供写入 resources/ 与生成部署配置。 */
  resources: PackedResource[];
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
 * 单一数据流：先对最终输入做哈希引用转换；配置 URL 时在转换后入口上插入
 * 空证明记录求 H_A、签名、回填得到 B 并以 B 替换入口字节/种子/哈希；
 * 省略 urls 时不插证明、直接用转换后入口。最后按唯一 MIME 去重并签应用单。
 * 不写回输入目录（插件负责落盘整套交付文件）。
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
  // 分流前统一拒绝源码入口自带的证明/废弃标签：纯 Files 不得携带任何 keymaster-app 元数据。
  assertNoExistingPublication(allFiles.get(entry)!);

  if (opts.urls !== undefined && opts.urls.length === 0) {
    throw new Error('urls 显式空数组非法：省略 urls 表示纯 Files 构建，配置 URL 时必须为非空列表');
  }

  const result: PackResult = {
    appPublicKeyHex,
    resourceCount: 0,
    entryBytes: 0,
    totalBytes: 0,
    manifestRaw: new Uint8Array(0),
    manifestSeedHashHex: '',
    entrySeedHashHex: '',
    resources: [],
  };

  const exclude = new Set(opts.filesExclude ?? []);
  const transformed = transformFiles(allFiles, { mimeMap: opts.mimeMap ?? {}, exclude });
  const iconRel = display.icon;
  const iconFile = transformed.get(iconRel);
  if (!iconFile) throw new Error('icon must exist in final build files (and not be excluded)');
  if (iconFile.bytes.length > 256 * 1024) throw new Error('icon exceeds 256 KiB');
  let entryFile = transformed.get(entry)!;

  if (opts.urls !== undefined) {
    const aBytes = insertEmptyPublication(entryFile.bytes);
    const proofEntrySeedHashHex = masterSeedOfBytes(aBytes).seedhashhex;
    const payload = {
      version: 1 as const,
      appVersion: opts.appVersion,
      kind: 'url' as const,
      appPublicKeyHex,
      entrySeedHashHex: proofEntrySeedHashHex,
      name: display.name,
      description: display.description,
      urls: opts.urls.map((url) => {
        const address = publicationURL(url);
        return { address, icon: iconURL(address, iconFile.seedHashHex) };
      }),
    };
    const proof = signPublication(payload, privLower);
    const bBytes = fillPublication(aBytes, proof);
    const restored = restoreEmptyEntryBytes(bBytes);
    if (restored.length !== aBytes.length || !restored.every((v, i) => v === aBytes[i])) {
      throw new Error('entry proof fill/restore round-trip mismatch');
    }
    verifyPublication(proof, payload.urls[0]!.address);
    result.signatureHex = proof.signatureHex;
    result.emptyEntrySeedHashHex = proofEntrySeedHashHex;
    const recomputed = seedOfBytes(bBytes);
    entryFile = { ...entryFile, bytes: bBytes, seed: recomputed.seed, seedHashHex: recomputed.seedHashHex };
    transformed.set(entry, entryFile);
  }

  // 同一 Seed Hash 只能对应一个 MIME；同哈希同 MIME 合并，异 MIME 明确失败。
  const byHash = new Map<string, { mime: string; bytes: Uint8Array; seed: Uint8Array; rels: string[] }>();
  for (const rel of [...transformed.keys()].sort()) {
    const f = transformed.get(rel)!;
    const prev = byHash.get(f.seedHashHex);
    if (prev) {
      if (prev.mime !== f.mime) {
        throw new Error(`同一 Seed Hash 对应多个 MIME：${prev.rels[0]} (${prev.mime}) 与 ${rel} (${f.mime}) 均为 ${f.seedHashHex}，请修改内容或排除其一后重新构建`);
      }
      prev.rels.push(rel);
      continue;
    }
    byHash.set(f.seedHashHex, { mime: f.mime, bytes: f.bytes, seed: f.seed, rels: [rel] });
  }
  const resources: AppManifestResource[] = [...byHash.values()].map((r) => ({ seed: r.seed, mime: r.mime, size: r.bytes.length }));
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
  result.manifestRaw = raw;
  result.manifestSeedHashHex = seedOfBytes(raw).seedHashHex;
  result.entrySeedHashHex = entryFile.seedHashHex;
  result.resourceCount = resources.length;
  result.entryBytes = entryFile.bytes.length;
  result.totalBytes = [...byHash.values()].reduce((sum, r) => sum + r.bytes.length, 0);
  result.resources = [...byHash.entries()].map(([hash, r]) => ({ hash, mime: r.mime, size: r.bytes.length, bytes: r.bytes }));
  return result;
}
