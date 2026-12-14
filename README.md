# GhSec

管理 GitHub Actions 的 Secrets 和 Variables。可以直接维护单个仓库的配置，也可以将常用配置保存到自己的配置仓库，核对后批量写入多个仓库。使用 GitHub 账号登录，无需数据库。

- [apps/web](apps/web) 使用 Vite、React、React Router 和 Ant Design。浏览器自动加密保存 Secret，注入时用目标仓库的公钥重新加密。
- [apps/worker](apps/worker) 使用 [Hono](https://hono.dev/docs/getting-started/cloudflare-workers) 处理 GitHub OAuth、会话和受限的 GitHub API 请求。Cloudflare Workers [静态资源托管](https://developers.cloudflare.com/workers/static-assets/) 提供同域前端。
- [shared](shared) 包含两端共用的数据类型、命名和配置校验规则。

## 部署到 Cloudflare Workers

使用 Node.js 24 和 pnpm 12.21.0。在仓库根目录执行以下命令。首次发布后，Wrangler 会输出站点地址。此时可以查看登录配置指引，完成下方设置后即可授权。

```sh
pnpm install --frozen-lockfile
pnpm run wrangler:login
pnpm run deploy
```

1. 打开站点，点击「登录尚未配置」查看当前域名的回调地址。在 GitHub [创建 OAuth App](https://github.com/settings/applications/new)。Application name 填 `GhSec`，Homepage URL 填站点首页，Authorization callback URL 填同一站点的 `/api/auth/callback`。示例见下表。
2. 在 GitHub 的 OAuth App 设置中获取 Client ID，生成 Client Secret。进入 Cloudflare 控制台的 **Workers & Pages → gh-sec → Settings → Variables and Secrets**，添加下表的配置并部署。自用时建议先设置 `ALLOWED_GITHUB_USER`。
3. 刷新站点，点击「使用 GitHub 登录」。确保登录账号已有 `gh-sec` 仓库且能读写其中的 Actions Variables，或通过 `STORAGE_REPO` 指定其他配置仓库。授权后会自动读取仓库和已保存的配置，默认不勾选任何项。

| 环境 | Homepage URL | Authorization callback URL |
| --- | --- | --- |
| Workers 示例 | `https://gh-sec.example.workers.dev/` | `https://gh-sec.example.workers.dev/api/auth/callback` |
| 本地开发 | `http://localhost:5173/` | `http://localhost:5173/api/auth/callback` |
| 本地构建预览 | `http://localhost:8787/` | `http://localhost:8787/api/auth/callback` |

生产环境请使用实际的 HTTPS 地址。自定义域名也需要更新 GitHub OAuth App 的首页和回调地址。建议本地和线上分别创建 OAuth App。

### Worker 运行时配置

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | 必填，文本或 Secret | GitHub OAuth App 的 Client ID |
| `GITHUB_CLIENT_SECRET` | 必填，Secret | 同一 OAuth App 的 Client Secret |
| `SESSION_SECRET` | 必填，Secret | 用于派生会话密钥和配置密钥的根密钥。至少 32 个随机字符，首次设置可用 `openssl rand -hex 32` 生成 |
| `ALLOWED_GITHUB_USER` | 可选，文本 | 仅允许指定的 GitHub 用户名登录。留空时，任何能完成授权的用户均可使用自己的 GitHub 权限访问 |
| `STORAGE_REPO` | 可选，文本 | 格式为 `owner/repo`，默认 `<当前用户>/gh-sec`。所有登录用户都会尝试访问指定的仓库，权限由 GitHub 决定 |
| `APP_ORIGIN` | 可选，文本 | 限制 API 访问来源，例如 `https://gh-sec.example.workers.dev`，只填协议和域名。默认使用访问站点的来源 |

**请在密码管理器中备份 `SESSION_SECRET`。** 已配置的站点沿用原值。更换它会使所有会话失效，也会改变配置密钥。丢失原值后，无法从配置仓库的密文恢复 Secret。请勿把 Worker 密钥写入任何 `VITE_` 变量或仓库源码。

也可通过 [Wrangler](https://developers.cloudflare.com/workers/configuration/secrets/) 的交互提示设置必填项。请分别粘贴对应的值，避免将密钥写入命令历史。Worker 使用运行时配置，更新后无需重新构建前端。

```sh
pnpm -F gh-sec-worker exec wrangler secret put GITHUB_CLIENT_ID
pnpm -F gh-sec-worker exec wrangler secret put GITHUB_CLIENT_SECRET
pnpm -F gh-sec-worker exec wrangler secret put SESSION_SECRET
```

### 使用 Cloudflare Workers Builds 自动部署

在 Cloudflare 控制台的 **Workers & Pages → gh-sec → 设置 → 构建** 中连接 GitHub 仓库，按下表配置 [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)。

| 设置 | 值 |
| --- | --- |
| 生产分支 | `main` |
| 根目录 | `apps/worker` |
| 构建命令 | `pnpm -w run test && pnpm -w run build` |
| 部署命令 | `pnpm run deploy` |

推送到 `main` 后，Cloudflare 会先运行前端和 Worker 的单元测试，再进行类型检查和前端构建。全部通过后才会部署 Worker 和静态资源。

## 本地开发

```sh
pnpm install --frozen-lockfile
cp -n apps/worker/.dev.vars.example apps/worker/.dev.vars
# 在 .dev.vars 中填写本地 OAuth App 凭据和 SESSION_SECRET
pnpm dev
```

打开 [http://localhost:5173/](http://localhost:5173/)。Vite 将 `/api/` 请求代理至本地 Hono Worker。GitHub OAuth App 中的本地 Redirect URI 填 `http://localhost:5173/api/auth/callback`，无需开启通配匹配。登录和回调请始终使用同一主机名，避免在 `localhost` 和 `127.0.0.1` 之间切换导致授权 Cookie 失效。

修改 `.dev.vars` 后重启开发服务。该文件已被 Git 忽略。**本地授权后会访问真实 GitHub 仓库**，建议先使用测试仓库。

如果本地与线上要共用加密配置，两个环境必须使用同一个 GitHub 账号、相同的配置仓库全名和同一个 `SESSION_SECRET`。站点域名和 OAuth App 可以不同。只有在本地环境也可信时才共享根密钥，否则请使用独立的测试仓库和密钥。

## 使用与存储

### 仓库管理

打开「仓库管理」，搜索并选择目标仓库。页面会按需读取该仓库的 **Actions 仓库级配置**，包括直接在 GitHub 上创建的条目。这里不包含组织共享配置、命名环境（如 `production`）的配置或工作流文件中的 `env`。

- **Variable** 显示名称、值和更新时间，可新建、编辑值或删除。
- **Secret** 只显示名称和更新时间。新建或替换时可手动输入，也可从配置库选择已有的 Secret。浏览器会用目标仓库公钥加密。替换时保留目标名称，源配置可以不同名。
- 保存和确认删除会直接修改所选仓库，不影响配置库或其他仓库。删除或替换后不能从 GitHub 取回旧密钥。直接修改不计入「注入记录」。
- 归档仓库和已知只读仓库只提供查看。配置仓库由「配置管理」维护。若只有一类配置读取失败，仍可管理另一类。配置库不可用时仍可手动输入新值。
- 新建前核对同类型名称是否已存在，编辑和删除前核对更新时间。遇到冲突请刷新仓库配置。核对和写入是两次请求，同一秒内或核对后发生的并发变更仍可能被覆盖。

### 配置管理与批量注入

- 在「配置管理」点击「新建组」。选择「服务器」可一次创建 `SERVER_IP` 和 `SERVER_PORT` 两个 Variable，以及 `SERVER_SSH_KEY` 这个 Secret。端口默认 `22`，可改为 1 到 65535 的整数。选择「空白组」可自行添加配置。组名支持中文，组内配置移出或删除后可删除空组。
- 旧配置保留在「未分组」。编辑时可改名、换组或替换值，类型保持不变。仅移动或改名时，将「替换密钥」留空，浏览器会重新加密原值。名称自动转为大写，组内的 Variable 和 Secret 不能重名，不同组可使用相同名称。
- 例如两台服务器各建一组，分两批选取各自的组和目标仓库。工作流统一读取 `${{ vars.SERVER_IP }}`、`${{ vars.SERVER_PORT }}` 和 `${{ secrets.SERVER_SSH_KEY }}`。组名不会写入目标。向同一仓库再次注入另一组会覆盖同名同类型项。
- 修改名称或删除源配置不会改动已注入的仓库。再次注入将使用新名称，旧配置会保留。请检查工作流中的引用，确认不再需要旧配置后可到「仓库管理」删除。
- 登录后即可保存和注入 Secret，无需再输入密码。保存后列表和编辑框都不显示原文。批量写入前会先校验选中的全部 Secret，密钥不匹配时整个批次都不会写入。
- 在「批量注入」按组名或配置名称搜索，可选整组或单项。组勾选框和「全选」只作用于当前筛选结果，改变筛选条件会保留之前的选择。所选配置中出现同名项时须先取消重复选择。配置仓库、归档仓库和已知只读仓库不可勾选。
- 核对确认窗口中的所有目标。已有的同名同类型项会被覆盖，已写入的项无法自动回滚。写入按顺序执行，可在当前项结束后停止，在结果窗口重试未成功项。授权失效或触发限流时停止后续写入。
- 10 分钟未操作会关闭未保存的配置编辑窗口，并停止含 Secret 的批次中后续的写入。已经发出的请求仍可能完成。
- 「注入记录」只在本次页面会话内保留仓库名、来源组、配置名和执行结果，不记录值。刷新网页会清空记录，有效的 GitHub 登录仍会保留。使用共享电脑后请退出登录。

「配置管理」仅管理配置仓库中带专用前缀的 **Actions Variables**。前缀区分存储类型，避免误改仓库已有的变量。写入目标时会移除前缀。

| 在页面中创建 | 配置仓库里的 Variable | 目标仓库里的 Actions 配置 |
| --- | --- | --- |
| Variable · `SERVER_HOST` | `GHSEC_VAR_SERVER_HOST`，明文 | Variable · `SERVER_HOST` |
| Variable · `SERVER_PORT` | `GHSEC_VAR_SERVER_PORT`，明文 | Variable · `SERVER_PORT` |
| Secret · `MAIN_SERVER_SSH_KEY` | `GHSEC_SEC_MAIN_SERVER_SSH_KEY`，密文 | Secret · `MAIN_SERVER_SSH_KEY` |

每个组使用一个 `GHSEC_GROUP_<ID>` 变量保存组名。组内配置以 `GHSEC_GVAR_<ID>_<名称>` 和 `GHSEC_GSEC_<ID>_<名称>` 保存，Secret 的密文绑定组 ID 和配置名。改组名不影响组 ID。创建服务器组会依次写入组名和三项配置，中断后请刷新并补齐缺少的项目。

已有的无前缀变量不会自动导入配置库。可以在页面中按原名新建对应配置。GitHub 的 [Variables API](https://docs.github.com/en/rest/actions/variables) 支持读取原值，[Secrets API](https://docs.github.com/en/rest/actions/secrets) 只支持读取元数据。无法从已存在的 GitHub Secret 反向导入私钥。

## 安全边界

- [GitHub OAuth](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) 使用随机 `state` 和 PKCE。Worker 用 Client Secret 换取访问令牌，并将会话用 AES-GCM 加密后保存在 HttpOnly Cookie 中。线上 Cookie 启用 Secure 和 SameSite=Lax。页面脚本拿不到 GitHub Token。
- 登录最长保留 8 小时。页面请求会校验当前会话标识，避免切换账号后旧标签页继续写入。退出会清除浏览器 Cookie，已复制的 Cookie 在到期前仍可能有效。如要撤销 GitHub 授权，请到 [Authorized OAuth Apps](https://github.com/settings/applications) 操作。
- GitHub OAuth 的 [`repo` 权限](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) 涵盖公有和私有仓库，范围较大。只在可信站点登录，限制前端仓库和发布流程的写权限。避免和不可信网页共用同一域名。分发前确认目标仓库及工作流可信，尽量为不同项目分配独立、权限有限的凭据。
- Worker 通过 HKDF-SHA-256 从 `SESSION_SECRET` 分别派生 Cookie 密钥和配置密钥。配置密钥绑定 GitHub 用户数字 ID 和配置仓库全名。更换账号或重命名配置仓库会改变密钥，同一仓库的不同用户不能互相解密。
- 使用配置库中的 Secret 时，Worker 重新检查 GitHub 身份和源仓库的 Variables 读取权限后，将配置密钥返回给当前页面。根密钥留在 Worker。浏览器将配置密钥导入为不可导出的 AES-256-GCM 密钥，仅在当前操作中使用。每次保存使用独立的 12 字节随机 IV，并认证版本和配置名。请在 GhSec 中改名，直接在 GitHub 上重命名存放密文的变量会导致解密失败。在「仓库管理」手动输入 Secret 直接写入目标仓库时，无需配置库密钥。
- Worker 能派生配置密钥，能控制 Worker 或使用你登录会话的人也能取得该密钥。请保护部署权限和已登录的浏览器。
- 写入目标 Secret 时，浏览器将解密后的值用该仓库公钥封装为 libsodium sealed box，提交密文和 key ID。普通 Variable 以明文提交。GitHub 的[单个变量上限为 48 KB](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#limits-for-configuration-variables)，再扣除密文封装与 Base64 开销，当前格式单个 Secret 最多支持 36,827 个 UTF-8 字节。
- 写入前会复查源配置。GitHub 的多次请求没有跨仓库事务，避免在多个页面同时修改配置，尤其是同时创建第一个 Secret。网络中断时请核对目标端状态。
- 若遇到 403 或 404，检查仓库名、读写权限、组织对 OAuth App 的限制和 SSO 授权。认证过期时退出并重新登录。

## 验证

```sh
pnpm test
pnpm typecheck
pnpm run deploy:check
pnpm preview
```

单测使用模拟 HTTP 和临时密钥，覆盖 OAuth 回调、跨站请求、会话切换、仓库分页、密文校验、配置冲突、目标公钥加密、部分失败和停止写入。`deploy:check` 构建前端并执行 Wrangler 部署预检，不会发布。`pnpm preview` 通过本地 Worker 同时提供构建产物和 API，与开发模式共用 8787 端口，请先关闭 `pnpm dev`。
