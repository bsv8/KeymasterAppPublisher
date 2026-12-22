# KeymasterAppPublisher

仅用于 `vite build` 的发布插件，不依赖 Connect SDK。Vite 为宿主依赖。

```ts
import { defineConfig } from 'vite';
import { keymasterPublisher } from 'keymaster-app-publisher';

export default defineConfig({
  base: './', // files/both 必需（或关闭 build.modulePreload）
  plugins: [keymasterPublisher({appVersion:"0.1.2",
    mode: 'both', // url | files | both
    keyFile: '/本机已有/app.key.json',
    name: '我的应用',
    description: '应用介绍',
    icon: 'icon.png', // 最终构建目录内的相对路径（构建产物中的文件）
    urls: ['https://example.com/app/index.php', 'https://vpn.example.com/app/'],
    resourceBaseUrl: 'https://example.com/app/'
  })]
});
```

url/both 必须提供非空的完整 URL 列表。首项是默认入口。files 无需 URL。
只读取已有私钥文件，不自动生成身份。文件格式为
`{version:1,kind:"keymaster-app-key",appPublicKeyHex,privateKeyHex}`，公钥必须匹配私钥。
私钥只存本机，不入 Git，不进入日志、浏览器模块或构建资源。

两种证明相互独立（同公钥、同发布版本）：

- **URL 证明**（url/both）：在最终网站入口的实际 `<head>` 中写入唯一
  `<meta name="keymaster-app" content="<base64url(规范JSON)>.<签名hex>">`；
  规范 JSON 只含 `version:1, appVersion, kind:'url', appPublicKeyHex, name,
  description, urls[]`，签名域 `keymaster.app-publication.v1`（既有规则不变）。
  只有 URL 产物写入该记录；源码含既有或旧发布 meta 时构建失败。
- **Files 应用单**（files/both）：按语法解析最终资源（HTML `src/href/srcset`、
  CSS `url/@import`、JS 静态/动态导入、`new Worker/new URL`），从叶到根把确定为
  构建依赖的引用改写为 `./<SeedHash>` 并逐层重算 Seed，签名生成确定性 CBOR
  应用单（见 AppManifestProtocol）。证明不写回入口 HTML；构建期可用文件名，
  运行时只交付哈希引用。循环依赖、逃出构建目录或未纳入集合的引用明确失败
  （给出资源与引用位置），不回退 HTTP、不携带路径表。

产物：

- URL 网站输出到配置的 `outDir`（默认 `dist/`），可被普通浏览器打开；
- Files 交付到同级 `<outDir>-files/`（可用 `filesOutDir` 覆盖，须在输出目录之外）：
  `app.cbor` 为签名应用单，`resources/<SeedHash>` 为逐个按内容落盘的转换后文件字节。

`filesExclude` 可按相对路径排除默认纳入的文件（默认含全部构建产物与 public 产物）；
被排除文件仍有静态引用时构建失败。Files 构建要求 Vite `base:'./'`，或关闭
`build.modulePreload`：Vite 预加载助手会按 base 给依赖字符串加前缀（默认基址
`/` 下是沙箱内无法保真的运行时拼接），插件在配置解析期明确拒绝并给出补救方法。

构建日志输出摘要（公钥、渠道签名、应用单与入口 Seed Hash、资源数与总字节）；
可用 `manifestFile` 指定应用树外的机器可读摘要路径，父目录须已存在。
插件不连接钱包、不抓取网站、不上传市场、不执行应用代码、不启动服务，
不提供 CLI 或密钥管理入口。重复构建必须从干净输出开始。

资料只从插件配置读取。名称必填、最多120 Unicode码点；介绍可选、最多2000码点；
icon 是最终构建目录内真实普通文件的相对路径，URL 图标按 resourceBaseUrl
（缺省首页所在目录）逐段编码，Files 图标以原始图片字节内嵌进应用单
（限 PNG/JPEG/WebP，最大 256 KiB）。入口 HTML 沿用 16 MiB 读取上限；
应用单无业务大小上限（仅受平台能力限制），资源记录最多 100000 条。

开发使用 `pnpm install`、`pnpm run typecheck`、`pnpm run build`。
协议正文见工程仓 `docs/AppManifestProtocol/README.md` 与
`docs/keymaster.cc/requirements/应用发布与公钥身份.md`。
