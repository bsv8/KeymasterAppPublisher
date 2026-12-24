# KeymasterAppPublisher

仅用于 `vite build` 的发布插件，不依赖 Connect SDK。Vite 为宿主依赖。

```ts
import { defineConfig } from 'vite';
import { keymasterPublisher } from 'keymaster-app-publisher';

export default defineConfig({
  base: './', // 统一哈希构建必需（或关闭 build.modulePreload）
  plugins: [keymasterPublisher({appVersion:"0.1.2",
    keyFile: '/本机已有/app.key.json',
    name: '我的应用',
    description: '应用介绍',
    icon: 'icon.png', // 最终构建目录内的相对路径（构建产物中的文件）
    urls: ['https://example.com/app/index.php', 'https://vpn.example.com/app/']
  })]
});
```

`urls` 省略时构建纯 Files 应用单（不写 URL 证明，入口无 keymaster-app 标签）；
显式空数组非法。配置 `urls` 时必须为非空的完整 URL 列表，首项是默认入口。
同一构建只交付一套哈希产物，市场提交方式不决定构建目录。
只读取已有私钥文件，不自动生成身份。文件格式为
`{version:1,kind:"keymaster-app-key",appPublicKeyHex,privateKeyHex}`，公钥必须匹配私钥。
私钥只存本机，不入 Git，不进入日志、浏览器模块或构建资源。

两种证明相互独立（同公钥、同发布版本）：

- **URL 证明**（仅配置 `urls` 时）：先完成哈希引用转换，在入口实际 `<head>` 插入空值
  `<meta name="keymaster-app" content="">` 得到 A，对 A 求 Seed Hash（H_A），
  将 `entrySeedHashHex`（H_A）写入规范 JSON 一起签名，再只回填该记录得到 B；
  应用单 `entry` 指向 B，HTTP 与 Files 使用同一份入口字节。规范 JSON 严格包含
  `version:1, appVersion, kind:'url', appPublicKeyHex, entrySeedHashHex, name,
  description, urls[]`，签名域 `keymaster.app-publication.v1`。源码含既有或旧发布
  meta 时构建失败。省略 `urls` 时不插标签、不计算 H_A，`entry` 直接指向转换后入口。
- **应用单**：按语法解析最终资源（HTML `src/href/srcset`、
  CSS `url/@import`、JS 静态/动态导入、`new Worker/new URL`），从叶到根把确定为
  构建依赖的引用改写为 `./<SeedHash>` 并逐层重算 Seed，签名生成确定性 CBOR
  应用单（见 AppManifestProtocol）。同一 Seed Hash 只能对应一个 MIME；同哈希异
  MIME 明确失败。构建期可用文件名，运行时只交付哈希引用。循环依赖、逃出构建
  目录或未纳入集合的引用明确失败（给出资源与引用位置），不回退 HTTP、不携带路径表。

产物（配置的 `outDir`，默认 `dist/`，整代切换）：

- `app.kapp` 为签名应用单，`resources/<SeedHash>` 为逐个按内容落盘的最终文件字节；
- `nginx.conf`、`_worker.js`、`README.md` 为生成的部署辅助文件，`verify.html` 为
  可独立分发的离线验证页（双击打开、选择目录验签）；四份辅助文件不进入签名资源集。
- 每个部署实例只配置一个挂载目录（默认 `/`，可选 `/a/` 等子目录）：签署 `urls`
  只声明身份与来源，不决定路由；部署者改配置中唯一的挂载值即可，无需重新签名。

`filesExclude` 可按相对路径排除默认纳入的文件（默认含全部构建产物与 public 产物）；
被排除文件仍有静态引用时构建失败。统一构建要求 Vite `base:'./'`，或关闭
`build.modulePreload`：Vite 预加载助手会按 base 给依赖字符串加前缀（默认基址
`/` 下是沙箱内无法保真的运行时拼接），插件在配置解析期明确拒绝并给出补救方法。

构建日志输出摘要（公钥、渠道签名、应用单与入口 Seed Hash、资源数与总字节）；
可用 `manifestFile` 指定应用树外的机器可读摘要路径，父目录须已存在。
插件不连接钱包、不抓取网站、不上传市场、不执行应用代码、不启动服务，
不提供 CLI 或密钥管理入口。重复构建必须从干净输出开始。

资料只从插件配置读取。名称必填、最多120 Unicode码点；介绍可选、最多2000码点；
icon 是最终构建目录内真实普通文件的相对路径，每个签署地址的图标地址按浏览器相对
URL 规则解析 `./<图标最终 Seed Hash>` 得到（与全部资源同目录），应用单图标以原始图片字节内嵌
（限 PNG/JPEG/WebP，最大 256 KiB）。入口 HTML 沿用 16 MiB 读取上限；
应用单无业务大小上限（仅受平台能力限制），资源记录最多 100000 条。

开发使用 `pnpm install`、`pnpm run typecheck`、`pnpm run build`。
构建时从本包已安装的 `app-manifest-protocol` 打包离线验证器，检查实际打包输入并打印 SDK 路径。相邻仓库不参与依赖选择。发布前自动执行完整构建。
协议正文见工程仓 `docs/AppManifestProtocol/README.md` 与
`docs/keymaster.cc/requirements/应用发布与公钥身份.md`。
