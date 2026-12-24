/**
 * 离线验证页浏览器入口：经 scripts/build-verify.mjs 以 esbuild 打包为单文件内嵌脚本。
 * HTML 证明定位与 Publisher 共用 format.ts 的 parse5 逻辑（inspectPublication），
 * 应用单解析与种子哈希共用 app-manifest-protocol SDK，不另行维护第二套实现。
 */
import { parseAppManifest, seedOfBytes, verifyResourceBytes, resourceSeedHashHex } from 'app-manifest-protocol';
import {
  inspectPublication, decodePublication, verifyPublication,
  restoreEmptyEntryBytes, emptyEntrySeedHashHex,
} from './format.js';

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const resultsEl = $('results');
const detailEl = $('detail');
const summaryEl = $('summary');
let results: Array<{ status: 'ok' | 'bad' | 'info'; label: string; detail: string }> = [];

function record(status: 'ok' | 'bad' | 'info', label: string, detail = ''): void {
  results.push({ status, label, detail });
  while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);
  for (const r of results) {
    const li = document.createElement('li');
    li.className = r.status === 'ok' ? 'ok' : r.status === 'bad' ? 'bad' : 'info';
    li.textContent = `${r.status === 'ok' ? '✓ ' : r.status === 'bad' ? '✗ ' : '• '}${r.label}${r.detail ? '：' + r.detail : ''}`;
    resultsEl.appendChild(li);
  }
}
function appendDetail(lines: string[]): void {
  const prev = detailEl.textContent;
  detailEl.textContent = (prev ? prev + '\n' : '') + lines.join('\n');
}
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function runVerification(files: Map<string, File>): Promise<void> {
  results = [];
  detailEl.textContent = '';
  summaryEl.textContent = '';
  const finish = () => {
    const failed = results.some((r) => r.status === 'bad');
    summaryEl.textContent = failed
      ? '验证失败：见下方明细'
      : '验证通过（本地签名与完整性；预期发布者身份与线上部署需另行核对）';
  };
  try {
    const manifestFile = files.get('app.kapp');
    if (!manifestFile) { record('bad', '交付目录', '未找到 app.kapp'); finish(); return; }
    const raw = new Uint8Array(await manifestFile.arrayBuffer());
    let manifest;
    try {
      manifest = parseAppManifest(raw);
    } catch (e) {
      record('bad', '应用单', e instanceof Error ? e.message : String(e));
      finish();
      return;
    }
    record('ok', '应用单签名与规范编码');
    const manifestPubHex = toHex(manifest.appPublicKey);
    const entryHex = toHex(manifest.entry);
    appendDetail([
      `名称 ${manifest.name}`,
      `公钥 ${manifestPubHex}`,
      `应用版本 ${manifest.appVersion}`,
      `应用单 Seed Hash ${seedOfBytes(raw).seedHashHex}`,
      `入口 Seed Hash ${entryHex}`,
      `资源数量 ${manifest.resources.length}`,
    ]);

    let entryBytes: Uint8Array | null = null;
    for (const resource of manifest.resources) {
      const hashHex = resourceSeedHashHex(resource.seed);
      const file = files.get(`resources/${hashHex}`);
      if (!file) { record('bad', `资源 ${hashHex}`, `文件缺失（${resource.mime}）`); continue; }
      if (file.size !== resource.size) { record('bad', `资源 ${hashHex}`, `长度不一致：声明 ${resource.size}，实际 ${file.size}`); continue; }
      const bytes = new Uint8Array(await file.arrayBuffer());
      try {
        verifyResourceBytes(resource, bytes);
        record('ok', `资源 ${hashHex}`, resource.mime);
      } catch (e) {
        record('bad', `资源 ${hashHex}`, e instanceof Error ? e.message : String(e));
        continue;
      }
      if (hashHex === entryHex) entryBytes = bytes;
    }
    if (!entryBytes) { record('bad', '入口资源', '未能读到入口文件'); finish(); return; }

    let location: ReturnType<typeof inspectPublication>;
    try {
      location = inspectPublication(entryBytes);
    } catch (e) {
      record('bad', '入口 URL 证明', e instanceof Error ? e.message : String(e));
      finish();
      return;
    }
    if (!location) {
      record('info', 'URL 证明', '未声明 URL');
      finish();
      return;
    }
    let proof;
    try {
      proof = decodePublication(location.content);
      verifyPublication(proof);
    } catch (e) {
      record('bad', 'URL 证明', e instanceof Error ? e.message : String(e));
      finish();
      return;
    }
    record('ok', 'URL 证明签名');
    const publication = proof.publication;
    appendDetail([
      `URL 证明公钥 ${publication.appPublicKeyHex}`,
      `URL 证明版本 ${publication.appVersion}`,
      '签署地址：',
      ...publication.urls.map((u) => u.address),
    ]);
    if (publication.appPublicKeyHex !== manifestPubHex || publication.appVersion !== manifest.appVersion) {
      record('bad', '双证明身份', `应用单公钥 ${manifestPubHex}、版本 ${manifest.appVersion}；URL 证明公钥 ${publication.appPublicKeyHex}、版本 ${publication.appVersion}`);
      finish();
      return;
    }
    record('ok', '双证明身份一致');
    const hA = emptyEntrySeedHashHex(restoreEmptyEntryBytes(entryBytes));
    if (hA !== publication.entrySeedHashHex) {
      record('bad', '入口 H_A', '还原空证明入口与签名字段不一致');
      finish();
      return;
    }
    record('ok', '入口 H_A', hA);
    if (seedOfBytes(entryBytes).seedHashHex !== entryHex) {
      record('bad', '入口 H_B', '入口哈希与应用单 entry 不一致');
      finish();
      return;
    }
    if (!results.some((r) => r.status === 'bad')) record('ok', '全部检查通过');
    finish();
  } catch (e) {
    record('bad', '验证', e instanceof Error ? e.message : String(e));
    finish();
  }
}

$('pick').addEventListener('click', () => $('dir').click());
$('dir').addEventListener('change', () => {
  const input = $('dir') as HTMLInputElement;
  const chosen = input.files;
  summaryEl.textContent = '';
  if (!chosen || chosen.length === 0) { summaryEl.textContent = '已取消选择'; return; }
  const map = new Map<string, File>();
  for (let i = 0; i < chosen.length; i++) {
    const file = chosen[i]!;
    const rel = file.webkitRelativePath || file.name;
    const slash = rel.indexOf('/');
    map.set(slash >= 0 ? rel.slice(slash + 1) : rel, file);
  }
  summaryEl.textContent = '正在验证所选目录……';
  void runVerification(map);
});
