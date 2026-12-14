# GhSec

在浏览器中集中维护 GitHub Actions 配置，批量写入多个仓库的 **Secrets** 和 **Variables**。适合自用。前端由 Vite、React、React Router 和 Ant Design 构建，可部署到 GitHub Pages。Supabase 只处理 GitHub 登录，无需自建 API 或业务数据表。

## 本地试用

推荐使用 Node.js 24 和 pnpm 12.21.0。在项目目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

访问 [http://localhost:5173/](http://localhost:5173/)。未登录时使用内存中的示例数据，演示主密码为 `ghsec-demo`，解锁窗口可一键填入。示例仓库的写入只做模拟，刷新会重置。**请勿在演示模式中输入真实凭据。**

## 接入 GitHub 登录

1. 创建 Supabase 项目。在 [GitHub 登录提供方设置](https://supabase.com/docs/guides/auth/social-sign-in/auth-github) 中找到项目的 Callback URL，通常为 `https://<project-ref>.supabase.co/auth/v1/callback`。
2. 在 GitHub [创建 OAuth App](https://github.com/settings/applications/new)。Homepage URL 填前端地址，Authorization callback URL 填上一步的 Supabase Callback URL。将 Client ID 和 Client Secret 填入 Supabase 的 GitHub 提供方并启用。Client Secret 只放在 Supabase。
3. 在 Supabase Auth → URL Configuration 中设置 Site URL，并将本地和线上前端地址加入 [Redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls)。地址要包含实际端口、子路径和末尾的斜杠，不含 `#`。此仓库的默认地址为 `http://localhost:5173/` 和 `https://dingshaohuax.github.io/gh-sec/`。使用 Fork 或自定义域名时替换成自己的地址。
4. 在本地执行 `cp .env.example .env.local`，填入下表中的前端参数，重新启动 Vite。Supabase 项目设置中的 API URL 和 publishable key 可以公开使用。
5. 确认登录账号下已有名为 `gh-sec` 的仓库，或者配置 `VITE_STORAGE_REPO` 指向自己有读写权限的仓库。点击页面右上角「GitHub 登录」，完成授权后会加载真实配置和仓库列表。真实会话默认不勾选任何项。

| 前端参数 | 用途 |
| --- | --- |
| `VITE_SUPABASE_URL` | Supabase 项目 URL，如 `https://<project-ref>.supabase.co` |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Supabase 的 `sb_publishable_...` 公开密钥。旧项目也可单独配置 `VITE_SUPABASE_ANON_KEY` |
| `VITE_STORAGE_REPO` | 可选，格式为 `owner/repo`。留空时为当前 GitHub 用户的 `<login>/gh-sec`。固定后所有登录用户将尝试访问同一仓库，权限由 GitHub 决定 |

**所有 `VITE_` 参数都按公开信息处理。** 不要填 GitHub Token、OAuth Client Secret、Supabase secret / service_role 密钥、SSH 私钥或主密码。

## 发布到 GitHub Pages

1. 在前端仓库的 Settings → Secrets and variables → Actions → Variables 下添加上述前端参数。只需两个 Supabase 参数即可使用默认配置仓库。
2. 在 Settings → Pages 中选择 **GitHub Actions** 作为发布源。
3. 将代码推送到 `main`，或手动运行 [Deploy gh-sec to Pages](.github/workflows/pages.yml)。工作流会安装锁定的依赖、运行测试、构建并发布 `dist/`。未设置登录参数时可以发布演示版。
4. 从部署任务打开 Pages 链接，检查该地址与 Supabase 的跳转白名单一致。相对资源路径和 HashRouter 支持 Pages 子路径，无需服务端路由重写。

修改前端参数后需重新构建。日常配置通过 GitHub API 实时读取和保存，无需重新部署。

## 使用与存储

- 在「配置管理」新建 Variable 或 Secret。名称自动转成大写。编辑时可替换值，名称和类型保持固定。删除源配置不会删除已写入其他仓库的值。
- 第一次保存 Secret 时设置主密码。请使用独立的随机长密码并妥善备份。之后可解锁同一仓库的全部密钥。原文不会在列表或编辑框中回显。丢失主密码时无法恢复原值。
- 在「批量注入」筛选并勾选配置和仓库。「全选」作用于当前筛选结果，改变筛选条件会保留之前的选择。配置仓库、归档仓库和已知只读仓库不可勾选。
- 核对确认窗口中的所有目标。已有的同名同类型项会被覆盖，已写入的项无法自动回滚。写入按顺序执行，可在当前项结束后停止，在结果窗口重试未成功项。授权失效或触发限流时停止后续写入。
- 10 分钟未操作会自动锁定、关闭未保存的配置编辑和解锁窗口，并停止含 Secret 的批次中后续的写入。已经发出的请求仍可能完成。
- 「注入记录」只在本次页面会话内保留仓库名、配置名和执行结果，不记录值。刷新网页后需重新登录，页面内的「刷新」只重新加载数据并锁定密钥。

应用仅管理配置仓库中带专用前缀的 **Actions Variables**。前缀区分存储类型，避免误改仓库已有的变量。写入目标时会移除前缀。

| 在页面中创建 | 配置仓库里的 Variable | 目标仓库里的 Actions 配置 |
| --- | --- | --- |
| Variable · `SERVER_HOST` | `GHSEC_VAR_SERVER_HOST`，明文 | Variable · `SERVER_HOST` |
| Variable · `SERVER_PORT` | `GHSEC_VAR_SERVER_PORT`，明文 | Variable · `SERVER_PORT` |
| Secret · `MAIN_SERVER_SSH_KEY` | `GHSEC_SEC_MAIN_SERVER_SSH_KEY`，密文 | Secret · `MAIN_SERVER_SSH_KEY` |

已有的无前缀变量不会自动导入。可以在页面中按原名新建对应配置。GitHub 的 [Variables API](https://docs.github.com/en/rest/actions/variables) 支持读取原值，[Secrets API](https://docs.github.com/en/rest/actions/secrets) 只支持读取元数据。无法从已存在的 GitHub Secret 反向导入私钥。

## 安全边界

- 登录使用 [PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow)。仅登录跳转所需的临时校验值存入 sessionStorage。GitHub provider token 和 Supabase 会话只保留在页面内存中。退出登录会清理当前会话。若要撤销 GitHub 授权，请到 [Authorized OAuth Apps](https://github.com/settings/applications) 操作。
- GitHub OAuth 的 [`repo` 权限](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) 涵盖公有和私有仓库，范围较大。只在可信站点登录，限制前端仓库和发布流程的写权限。避免和不可信网页共用同一域名。分发前确认目标仓库及工作流可信，尽量为不同项目分配独立、权限有限的凭据。
- 浏览器使用 PBKDF2-HMAC-SHA-256（600,000 次、随机 16 字节盐）派生不可导出的 AES-256-GCM 密钥。每次保存使用独立的 12 字节随机 IV，并认证版本和配置名。密文可被有权限的用户读取，弱主密码存在离线猜解风险。不要手工改名或混用不同密钥库的密文。每次解锁会校验所有 Secret。
- 写入目标 Secret 时，浏览器将解密后的值用该仓库公钥封装为 libsodium sealed box，提交密文和 key ID。普通 Variable 以明文提交。GitHub 的[单个变量上限为 48 KB](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#limits-for-configuration-variables)，再扣除密文封装与 Base64 开销，当前格式单个 Secret 最多支持 36,809 个 UTF-8 字节。
- 写入前会复查源配置。GitHub 的多次请求没有跨仓库事务，避免在多个页面同时修改配置，尤其是同时创建第一个 Secret。网络中断时请核对目标端状态。
- 若遇到 403 或 404，检查仓库名、读写权限、组织对 OAuth App 的限制和 SSO 授权。认证过期时退出并重新登录。

## 验证

```sh
pnpm test
pnpm build
pnpm preview
```

单测使用模拟 HTTP 和本地临时密钥，覆盖 OAuth 回调、仓库分页、密文校验、配置冲突、目标公钥加密、部分失败和停止写入。构建前会运行 TypeScript 类型检查。
