import { parse as parseHtml, serialize as serializeHtml } from 'parse5';
import * as acorn from 'acorn';

/**
 * 语法级资源引用扫描（HTML 属性 / CSS url·@import / JS 模块·Worker·new URL）。
 * 只报告语法上确定为构建依赖的引用；span 为字符串内容在源文本中的
 * UTF-16 起止偏移（不含引号），改写时只替换 span。
 */
export interface TextRef {
  start: number;
  end: number;
  value: string;
  kind: 'html' | 'css' | 'js';
  /** 数组字面量中的候选资产字符串：仅当解析到构建文件时改写，不解析不失败。 */
  optional?: boolean;
}

const HTML_SRC_ATTRS: Record<string, string[]> = {
  script: ['src'],
  link: ['href'],
  img: ['src', 'srcset'],
  source: ['src', 'srcset'],
  video: ['src', 'poster'],
  audio: ['src'],
  track: ['src'],
  embed: ['src'],
  input: ['src'],
};

function htmlAttrValueSpan(source: string, startOffset: number, endOffset: number): { start: number; end: number; raw: string } | null {
  const seg = source.slice(startOffset, endOffset);
  const eq = seg.indexOf('=');
  if (eq < 0) return null;
  let i = eq + 1;
  while (i < seg.length && /\s/.test(seg[i]!)) i++;
  const q = seg[i];
  if (q === '"' || q === "'") {
    const close = seg.indexOf(q, i + 1);
    if (close < 0) return null;
    return { start: startOffset + i + 1, end: startOffset + close, raw: seg.slice(i + 1, close) };
  }
  let j = i;
  while (j < seg.length && !/\s/.test(seg[j]!)) j++;
  return { start: startOffset + i, end: startOffset + j, raw: seg.slice(i, j) };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(parseInt(d, 10)));
}

/** srcset 按候选切分；data: URI 含逗号需整体跳过（不产生引用）。 */
function srcsetCandidates(raw: string, baseStart: number, out: { start: number; end: number; raw: string }[]): void {
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === ',')) i++;
    if (i >= n) break;
    const urlStart = i;
    // URL 以空白或逗号结束；data: URI 内部逗号不终止（跟随非空白分隔符规则近似）
    let isData = raw.slice(i, i + 5).toLowerCase() === 'data:';
    while (i < n && raw[i] !== ' ' && raw[i] !== '\t' && raw[i] !== '\n') {
      if (raw[i] === ',' && !isData) break;
      i++;
    }
    let urlEnd = i;
    while (urlEnd > urlStart && raw[urlEnd - 1] === ',') urlEnd--;
    const url = raw.slice(urlStart, urlEnd);
    if (url && !isData) out.push({ start: baseStart + urlStart, end: baseStart + urlEnd, raw: url });
    // 跳过描述符到下一个逗号
    while (i < n && raw[i] !== ',') i++;
  }
}

export function scanHtmlRefs(text: string): TextRef[] {
  const refs: TextRef[] = [];
  const masked = text.startsWith('\uFEFF') ? ' ' + text.slice(1) : text;
  const doc = parseHtml(masked, { sourceCodeLocationInfo: true }) as unknown as AnyNode;
  const walk = (node: AnyNode) => {
    const wanted = node.tagName ? HTML_SRC_ATTRS[node.tagName.toLowerCase()] : undefined;
    if (wanted && node.sourceCodeLocation?.startTag) {
      const locAttrs = node.sourceCodeLocation.startTag.attrs ?? {};
      for (const attr of node.attrs ?? []) {
        if (!wanted.includes(attr.name)) continue;
        const loc = locAttrs[attr.name];
        if (!loc) continue;
        const span = htmlAttrValueSpan(text, loc.startOffset, loc.endOffset);
        if (!span) continue;
        if (attr.name === 'srcset') {
          const parts: { start: number; end: number; raw: string }[] = [];
          srcsetCandidates(span.raw, span.start, parts);
          for (const p of parts) refs.push({ start: p.start, end: p.end, value: decodeHtmlEntities(p.raw), kind: 'html' });
        } else {
          refs.push({ start: span.start, end: span.end, value: decodeHtmlEntities(span.raw), kind: 'html' });
        }
      }
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };
  walk(doc);
  refs.sort((a, b) => a.start - b.start);
  return refs;
}

interface AnyNode {
  tagName?: string;
  namespaceURI?: string;
  value?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: AnyNode[];
  content?: AnyNode;
  parentNode?: AnyNode;
  sourceCodeLocation?: {
    startOffset: number;
    endOffset: number;
    startTag?: { startOffset: number; endOffset: number; attrs?: Record<string, { startOffset: number; endOffset: number }> };
    endTag?: { startOffset: number; endOffset: number };
  };
}

export interface ExtractedInlineScript {
  /** 相对所在 HTML 文件的引用值（形如 ./inline-script-0.js）。 */
  srcValue: string;
  text: string;
}

const EXECUTABLE_SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript']);

/**
 * Files 构建期 HTML 规范化：用 parse5 解析并序列化（属性引用统一带引号），
 * 内联经典/模块脚本提取为独立资源并留在原位置（执行顺序与语义不变）。
 * 注释中的_markup 不是元素天然跳过；不进入 <template> 内容；非 JS 类型
 * （JSON/template/importmap 等数据脚本）与已有 src 的脚本不提取。
 */
export function extractInlineScripts(text: string, allocSrc: () => string): { text: string; extracted: ExtractedInlineScript[] } {
  const doc = parseHtml(text.replace(/^\uFEFF/, ''), { sourceCodeLocationInfo: true }) as unknown as AnyNode;
  const extracted: ExtractedInlineScript[] = [];
  const walk = (node: AnyNode): void => {
    const tag = node.tagName?.toLowerCase();
    if (tag === 'template') return; // 不进入 template 内容
    if (tag === 'script') {
      const isHtmlNs = !node.namespaceURI || node.namespaceURI === 'http://www.w3.org/1999/xhtml';
      const type = (node.attrs?.find((a) => a.name === 'type')?.value ?? '').trim().toLowerCase();
      const hasSrc = node.attrs?.some((a) => a.name === 'src');
      if (isHtmlNs && !hasSrc && EXECUTABLE_SCRIPT_TYPES.has(type)) {
        const body = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (body.trim() !== '') {
          const srcValue = allocSrc();
          extracted.push({ srcValue, text: body });
          // 经典内联脚本的 async/defer 原本不生效，转换为外部脚本后会改变
          // 执行调度（defer 变延迟、async 变乱序），提取时必须移除；模块脚本
          // 属性按模块规则保留。
          const keptAttrs = type === 'module' ? (node.attrs ?? []) : (node.attrs ?? []).filter((a) => a.name !== 'async' && a.name !== 'defer');
          node.attrs = [...keptAttrs, { name: 'src', value: srcValue }];
          node.childNodes = [];
        }
      }
      return;
    }
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(doc);
  return { text: serializeHtml(doc as never), extracted };
}

export function scanCssRefs(text: string): TextRef[] {
  const refs: TextRef[] = [];
  const n = text.length;
  let i = 0;
  const isIdent = (c: string) => /[a-zA-Z0-9_-]/.test(c);
  while (i < n) {
    const c = text[i]!;
    // 注释 / 字符串字面量内不匹配
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      // 仅 @import "..." 形式在字符串处收集；其余字符串整体跳过
      const before = text.slice(Math.max(0, i - 16), i);
      const isImport = /@import\s*$/i.test(before);
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === c) break;
        j++;
      }
      if (isImport && j <= n) {
        refs.push({ start: i + 1, end: j, value: cssUnescape(text.slice(i + 1, j)), kind: 'css' });
      }
      i = j + 1;
      continue;
    }
    if ((c === 'u' || c === 'U') && text.slice(i, i + 3).toLowerCase() === 'url' && (i === 0 || !isIdent(text[i - 1]!))) {
      let j = i + 3;
      while (j < n && /\s/.test(text[j]!)) j++;
      if (text[j] === '(') {
        j++;
        while (j < n && /\s/.test(text[j]!)) j++;
        const q = text[j];
        if (q === '"' || q === "'") {
          let k = j + 1;
          while (k < n) {
            if (text[k] === '\\') { k += 2; continue; }
            if (text[k] === q) break;
            k++;
          }
          refs.push({ start: j + 1, end: k, value: cssUnescape(text.slice(j + 1, k)), kind: 'css' });
          i = k + 1;
          continue;
        }
        let k = j;
        while (k < n && text[k] !== ')') k++;
        const raw = text.slice(j, k);
        const trimmed = raw.trim();
        const lead = raw.indexOf(trimmed);
        if (trimmed) refs.push({ start: j + lead, end: j + lead + trimmed.length, value: cssUnescape(trimmed), kind: 'css' });
        i = k + 1;
        continue;
      }
    }
    i++;
  }
  refs.sort((a, b) => a.start - b.start);
  return refs;
}

function cssUnescape(raw: string): string {
  return raw.replace(/\\(.)/g, '$1');
}

type AcornNode = acorn.Node & Record<string, unknown>;

function literalSpan(node: AcornNode, source: string): { start: number; end: number; value: string } | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    // raw 含引号
    return { start: node.start + 1, end: node.end - 1, value: node.value };
  }
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis as AcornNode[] | undefined;
    const expressions = node.expressions as unknown[] | undefined;
    if (quasis && quasis.length === 1 && (!expressions || expressions.length === 0)) {
      const q = quasis[0]!;
      const cooked = (q.value as { cooked?: string } | undefined)?.cooked;
      if (typeof cooked === 'string') {
        // TemplateElement start 指向反引号后
        return { start: q.start, end: q.end, value: cooked };
      }
      void source;
    }
  }
  return null;
}

function isImportMetaUrl(node: unknown): boolean {
  const n = node as AcornNode | undefined;
  return !!n && n.type === 'MemberExpression' &&
    (n.object as AcornNode)?.type === 'MetaProperty' &&
    (n.property as { name?: string })?.name === 'url';
}

export function scanJsRefs(text: string, rel: string): TextRef[] {
  let ast: AcornNode;
  try {
    ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }) as unknown as AcornNode;
  } catch {
    try {
      ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }) as unknown as AcornNode;
    } catch (e) {
      throw new Error(`无法解析 JS 引用（${rel}）：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const refs: TextRef[] = [];
  const seenSpans = new Set<string>();
  const push = (node: unknown, optional = false) => {
    const span = literalSpan(node as AcornNode, text);
    if (!span) return;
    const key = `${span.start}:${span.end}`;
    if (seenSpans.has(key)) return;
    seenSpans.add(key);
    refs.push({ start: span.start, end: span.end, value: span.value, kind: 'js', ...(optional ? { optional: true } : {}) });
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as AcornNode;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    switch (n.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (n.source) push(n.source);
        break;
      case 'ImportExpression':
        if (n.source) push(n.source);
        break;
      case 'ArrayExpression': {
        // Vite __vitePreload 的依赖数组是静态字符串数组（如 ["assets/lazy.css"]）；
        // 内容能解析到构建文件时改写，否则保留（业务字符串不误改）。
        for (const el of (n.elements ?? []) as AcornNode[]) {
          if (el && el.type === 'Literal' && typeof el.value === 'string') push(el, true);
        }
        break;
      }
      case 'CallExpression':
        // 普通调用不产生构建引用；子节点中的 new URL / new Worker 由各自 case 处理。
        break;
      case 'NewExpression': {
        const callee = n.callee as AcornNode | undefined;
        const args = (n.arguments ?? []) as AcornNode[];
        const calleeName = (callee as { name?: string })?.name;
        if (callee?.type === 'Identifier' && calleeName === 'URL') {
          // new URL("./asset", import.meta.url)
          if (args[0] && args[1] && isImportMetaUrl(args[1])) push(args[0]);
          else if (args[0] && args.length === 1) push(args[0]);
        } else if (callee?.type === 'Identifier' && (calleeName === 'Worker' || calleeName === 'SharedWorker')) {
          if (args[0]) push(args[0]);
        }
        break;
      }
    }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const child = n[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object' && typeof (child as AcornNode).type === 'string') visit(child);
    }
  };
  visit(ast);
  refs.sort((a, b) => a.start - b.start);
  return refs;
}

/** 判定引用是否为本地构建文件引用（非外链/锚点/数据/协议相对）。返回可解析路径部分或 null（保留原样）。 */
export function localRefPath(value: string): string | null {
  const v = value.trim();
  if (!v || v.startsWith('#')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) return null; // http: data: blob: 等
  if (v.startsWith('//')) return null;
  let pathPart = v;
  const q = pathPart.search(/[?#]/);
  if (q >= 0) pathPart = pathPart.slice(0, q);
  if (!pathPart) return null;
  try { pathPart = decodeURIComponent(pathPart); } catch { /* 保持原文 */ }
  return pathPart;
}

/** 把引用解析为相对构建根的 POSIX 路径；解析到根外返回 null（调用方报错）。 */
export function resolveRef(fromRel: string, refPath: string): string | null {
  let candidate: string;
  if (refPath.startsWith('/')) {
    candidate = refPath.slice(1);
  } else {
    const dir = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
    candidate = dir ? `${dir}/${refPath}` : refPath;
  }
  const out: string[] = [];
  for (const seg of candidate.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}
