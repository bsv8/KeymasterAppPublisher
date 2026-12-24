import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 与 Publisher 共用本包安装的 SDK。候选验收在隔离目录中安装候选依赖。
const sdkEntry = fileURLToPath(import.meta.resolve('app-manifest-protocol'));
const result = await build({
  entryPoints: [path.join(root, 'src/verify-page.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
  metafile: true,
  logLevel: 'warning',
});
const inputs = Object.keys(result.metafile.inputs).map((input) => path.resolve(input));
if (!inputs.includes(sdkEntry)) throw new Error('verify.html 未包含 Publisher 解析到的 SDK: ' + sdkEntry);
console.log('verify.html SDK:', sdkEntry);
let bundle = new TextDecoder().decode(result.outputFiles[0].contents);
// 内嵌进 HTML 的经典脚本中不得出现字面 </script（会提前结束脚本块）。
bundle = bundle.replaceAll('</script', '<\\/script').replaceAll('</SCRIPT', '<\\/SCRIPT');

const head = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Keymaster 应用离线验证器</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.5;color:#111}
button{font-size:1rem;padding:.4rem 1rem}
pre{white-space:pre-wrap;background:#f4f4f4;padding:1rem}
.ok{color:#137333}.bad{color:#b3261e}.info{color:#555}
</style>
</head>
<body>
<h1>Keymaster 应用离线验证器</h1>
<p>选择包含 app.kapp 与 resources/ 的交付目录，在本机核对签名、资源完整性与 URL 证明。页面不执行所选应用的任何内容。</p>
<input type="file" id="dir" webkitdirectory multiple hidden>
<button id="pick" type="button">选择应用目录</button>
<p id="summary" class="info"></p>
<ul id="results"></ul>
<pre id="detail"></pre>
<script>`;
const tail = `</script>
</body>
</html>
`;
const html = head + bundle + tail;
const out = path.join(root, 'src/generated/verify-html.ts');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `// 由 scripts/build-verify.mjs 从 src/verify-page.ts 打包生成；不要手工编辑。\nexport const VERIFY_HTML = ${JSON.stringify(html)};\n`);
console.log(`verify.html generated: ${html.length} chars -> ${path.relative(root, out)}`);
