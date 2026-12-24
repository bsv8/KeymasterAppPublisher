import type { PackedResource } from './pack.js';

/** 部署占位根目录：部署者按 README 将该字面量替换为交付目录绝对路径。 */
const DIST_ROOT = '/srv/app-dist';
/** 挂载占位符：部署时把该字面量（全文件一处替换）展开为单个挂载目录（默认 `/`，可选 `/a/` 等，须以斜杠开头和结尾）。 */
const MOUNT_TOKEN = '__APP_MOUNT__';

export interface DeployInput {
  name: string;
  appVersion: string;
  appPublicKeyHex: string;
  manifestSeedHashHex: string;
  entrySeedHashHex: string;
  /** 有 URL 时的 H_A；纯 Files 不设置。 */
  emptyEntrySeedHashHex?: string;
  resources: PackedResource[];
}

export interface DeployFile {
  path: string;
  content: string;
}

/** 部署配置中的 MIME 只接受 token/token，异常值回退为 octet-stream（应用单原文不变）。 */
function deployMime(mime: string): string {
  return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mime) ? mime : 'application/octet-stream';
}

function nginxConfig(input: DeployInput): string {
  const lines: string[] = [
    '# 由 keymaster-app-publisher 生成：仅负责路由，不验签（部署前请用 verify.html 核验交付目录）。',
    `# 将 ${DIST_ROOT} 替换为交付目录（app.kapp 所在目录）的绝对路径后，再把 ${MOUNT_TOKEN} 展开为挂载目录（默认 /，或 /a/ 等以斜杠开头和结尾的子目录），然后 include 到对应的 server 块。`,
    `# 本配置只服务 ${MOUNT_TOKEN} 这一个挂载目录，不为其他签署地址生成别名，挂载范围外的请求由站点其他配置处理。`,
  ];
  lines.push(`location = "${MOUNT_TOKEN}" {`);
  // 入口路径以 '/' 结尾时 alias 会按目录语义追加 index.html，必须用 try_files 精确送文件。
  lines.push(`    root ${DIST_ROOT};`);
  lines.push('    default_type text/html;');
  lines.push('    add_header Cache-Control "no-cache" always;');
  lines.push(`    try_files /resources/${input.entrySeedHashHex} =404;`);
  lines.push('}');
  for (const r of input.resources) {
    lines.push(`location = "${MOUNT_TOKEN}${r.hash}" {`);
    lines.push(`    alias ${DIST_ROOT}/resources/${r.hash};`);
    lines.push(`    default_type ${deployMime(r.mime)};`);
    lines.push('    add_header Cache-Control "public, max-age=31536000, immutable" always;');
    lines.push('}');
  }
  // 挂载范围内的兜底：未登记路径在精确匹配之外的部分直接 404，不回落站点其他配置；
  // 挂载之外的路径不在本配置处理范围（根挂载时即整个 server，请使用独立 server 块）。
  lines.push(`location ^~ "${MOUNT_TOKEN}" {`);
  lines.push('    return 404;');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function workerScript(input: DeployInput): string {
  const table: Record<string, string> = {};
  for (const r of input.resources) {
    table[r.hash] = deployMime(r.mime);
  }
  return [
    '// 由 keymaster-app-publisher 生成（Cloudflare Pages 高级模式 Worker）：仅负责路由，不验签。',
    '// MOUNT 是本部署实例唯一的公开挂载目录（解码后的路径，默认 "/"，子目录如 "/a/"，须以斜杠开头和结尾），部署时只改这一处。',
    'const MOUNT = "/";',
    `const ENTRY_HASH = ${JSON.stringify(input.entrySeedHashHex)};`,
    `const RESOURCES = ${JSON.stringify(table)};`,
    'export default {',
    '  async fetch(request, env) {',
    '    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });',
    '    const url = new URL(request.url);',
    '    let pathname = url.pathname;',
    '    try { pathname = decodeURIComponent(pathname); } catch { /* 保持原始形 */ }',
    '    if (!pathname.startsWith(MOUNT)) return new Response("Not Found", { status: 404 });',
    '    const rest = pathname.slice(MOUNT.length);',
    '    let hash = null;',
    '    let type = null;',
    '    let cache = null;',
    '    if (rest === "") {',
    '      hash = ENTRY_HASH; type = "text/html"; cache = "no-cache";',
    '    } else if (/^[0-9a-f]{64}$/.test(rest) && Object.prototype.hasOwnProperty.call(RESOURCES, rest)) {',
    '      hash = rest; type = RESOURCES[rest]; cache = "public, max-age=31536000, immutable";',
    '    }',
    '    if (!hash) return new Response("Not Found", { status: 404 });',
    '    const assetUrl = new URL("/resources/" + hash, url.origin);',
    '    const asset = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));',
    '    if (!asset.ok) return new Response("Not Found", { status: 404 });',
    '    const headers = new Headers(asset.headers);',
    '    headers.set("Content-Type", type);',
    '    headers.set("Cache-Control", cache);',
    '    return new Response(request.method === "HEAD" ? null : asset.body, { status: asset.status, headers });',
    '  }',
    '};',
    '',
  ].join('\n');
}

function readme(input: DeployInput): string {
  const lines: string[] = [
    `# ${input.name}（${input.appVersion}）`,
    '',
    '本目录是完整交付：`app.kapp`（已签名应用单）、`resources/<SeedHash>`（内容寻址资源）、`nginx.conf`、`_worker.js`、`verify.html`、`README.md`。后四份是部署辅助文件，不受应用单签名保护，应用单只描述 app.kapp 与 resources 的哈希集合。',
    '',
    '## 身份与哈希',
    '',
    `- App 公钥：${input.appPublicKeyHex}`,
    `- 应用单 Seed Hash：${input.manifestSeedHashHex}`,
    `- 入口 Seed Hash：${input.entrySeedHashHex}`,
  ];
  if (input.emptyEntrySeedHashHex) {
    lines.push(`- 空证明入口 Seed Hash（H_A）：${input.emptyEntrySeedHashHex}`);
  } else {
    lines.push('- 未声明 URL：本交付没有 URL 策略证明，静态托管只是文件供应，不产生 URL 应用身份。');
  }
  lines.push(
    `- 资源数量：${input.resources.length}`,
    '',
    '## 挂载规则',
    '',
    '每个部署实例只配置一个挂载目录，默认 `/`，也可改到 `/a/` 等子目录（须以斜杠开头和结尾）。请求挂载目录本身返回最终入口 HTML，目录内的 `./<SeedHash>` 相对引用由浏览器按该目录解析，资源按应用单 MIME 返回。签署地址只用于身份声明、来源核验与启动，不决定挂载；部署者核对实际挂载地址与准备使用的签署地址是否一致。改挂载不改写应用字节，也不会新增已签署地址。',
    '',
    '## 发布前核验',
    '',
    '从可信渠道取得 `verify.html`（不要只用本目录中可能被替换的副本），双击离线打开，选择本交付目录，确认应用单签名、每个资源与入口证明（有 URL 时）全部通过，并核对上方公钥与版本与预期一致。',
    '',
    '## 用 Nginx 发布',
    '',
    '1. 把 `' + DIST_ROOT + '` 替换为本目录的绝对路径（不要带末尾斜杠）。',
    `2. 把 \`${MOUNT_TOKEN}\` 展开为挂载目录（默认 \`/\`，或 \`/a/\` 等子目录；全文件一处替换即可，例如 sed）后，在对应 server 块中 \`include\` 本目录的 \`nginx.conf\`，随后再 \`nginx -t\` 检查语法。`,
    '3. 重载 Nginx 后逐项核对：挂载地址返回入口 HTML（text/html）、任一哈希资源地址（含入口哈希本身）返回对应类型、挂载范围内未知路径返回 404；挂载目录之外的路径由站点其他配置处理。根挂载 `/` 的兜底规则会接管该 server 内未精确匹配的全部路径，请为根挂载使用独立 server 块。',
    '',
    '注意：入口路径带查询与片段时，片段不会发给服务器，路由只按 pathname 匹配；挂载目录是 `/a/` 时不要用无尾斜杠的 `/a` 访问入口。',
    '',
    '## 用 Cloudflare Pages 发布',
    '',
    '把 `resources/` 目录与 `_worker.js` 一起放到 Pages 发布根目录（不要把 `app.kapp` 误当入口）。Worker 只暴露 `MOUNT` 一个挂载常量（默认 `/`，子目录只改这一处），未知或越界路径返回 404，不会回退到平台页。普通 Workers 的静态资源绑定需要另行配置，不能直接套用本说明。',
    '',
    '## 回退',
    '',
    '应用单与它引用的 `resources/` 必须同代使用。保留上一代完整目录，回退时把配置指向上一代目录并重载；不要只替换其中一两个哈希文件。',
    '',
    '关闭会改写已签 HTML 字节的托管功能（如 HTML 自动注入、脚本优化、会改变空白的压缩改写）；纯传输压缩不改变解码后字节时不受影响。',
    '',
  );
  return lines.join('\n');
}

/** 生成与签名资源集绑定的部署辅助文件（verify.html 由 verify.ts 提供）。 */
export function generateDeployFiles(input: DeployInput): DeployFile[] {
  return [
    { path: 'nginx.conf', content: nginxConfig(input) },
    { path: '_worker.js', content: workerScript(input) },
    { path: 'README.md', content: readme(input) },
  ];
}
