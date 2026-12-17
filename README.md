# Haowu 通行证（haowu-pass）

一套账号、余额、订单收款、软件授权，给 Haowu 旗下所有产品共用：

- **网站类应用**（write、tail、website…）：跳到通行证登录（单点登录），扣费、退费调通行证接口，余额按「用户 × 应用」分开记。
- **桌面软件**（Publisher、工具箱…）：用户买授权或兑换授权码，软件拿授权码激活，得到通行证用私钥签名的凭证，离线也能校验。
- **收款**：官方支付宝（网站支付 / 当面付扫码）和官方微信支付（APIv3 Native 扫码 / H5），或兑换码（闲鱼、淘宝卖卡密），以及后台手动充值。
- **通用会员**：一张会员覆盖多个网站应用，每 30 天自动给各应用发点数；邀请返利、渠道来源统计、引流口令。
- **运维接口**：给本机的工具箱、Publisher 读经营数据、一键建引流口令。

零第三方依赖：Node 内置 `http` + `node:sqlite` + `crypto`，Node ≥ 22.13（线上用 24）。

## 本地运行

```bash
cp .env.example .env      # 按需改 ADMIN_EMAILS
npm run dev               # http://127.0.0.1:3100
npm test
```

用 `ADMIN_EMAILS` 里的邮箱注册即为管理员，后台在 `/admin`。

| 页面 | 地址 |
| --- | --- |
| 账号中心（会员、余额、授权、购买、兑换码 / 口令、邀请、订单） | `/` |
| 登录 / 注册 / 找回密码 | `/login` |
| 通用会员介绍和购买、邀请好友 | `/members` |
| Publisher 落地页（卖点、截图、价格、下载） | `/publisher` |
| 导流链接：记来源渠道 30 天后跳到站内路径 | `/go/<渠道>?to=<站内路径>` |
| 后台 | `/admin` |

## 配置

环境变量（见 `.env.example`）：`PORT`、`HOST`、`APP_ORIGIN`（对外地址）、`DATA_DIR`、`BACKUP_DIR`、`ADMIN_EMAILS`、`TRUST_PROXY`、`LICENSE_SIGNING_KEY`（可选）。

支付宝、微信支付、发信邮箱（SMTP）、兑换码购买链接、运维令牌都在后台「收款与邮件」里配；邀请返利在「会员套餐」页、引流口令默认奖励在「引流口令」页配，都存在数据库。没配 SMTP 时注册不需要验证码，也没有找回密码。

**授权签名私钥**：第一次启动在 `DATA_DIR/license-signing.pem` 生成 Ed25519 私钥。私钥丢了或换了，已经发出去的授权全部失效，务必随数据目录一起备份（`npm run backup` 会一起拷）。

## 目录

```
src/
  server.js            启动、优雅退出
  app.js               全部路由（公共 / 账号中心 / 单点登录 / 应用接口 / 授权 / 支付回调 / 后台）
  config.js            环境变量
  http/server-kit.js   路由匹配、读 body、Cookie、静态文件、安全头
  db/                  连接、事务、迁移（只追加新版本）
  features/
    auth.js            邮箱密码、会话、邮箱验证码（scrypt，与 write / tail 同格式）
    apps.js            接入的应用、应用密钥、单点登录授权码
    wallet.js          余额与流水，idemKey 幂等
    products.js        商品（点数包 / 授权）
    orders.js          订单、到账（只执行一次）
    alipay.js          支付宝官方（RSA2 网站支付 / 当面付）
    wxpay.js           微信支付官方（APIv3 Native / H5）
    pay-helpers.js     支付通用密钥解析与金额转换
    redeem.js          兑换码（只存 SHA-256 + 尾号）；点数、授权、会员三种
    memberships.js     通用会员：套餐、开通/续期、按期发点数
    growth.js          邀请返利、来源渠道、引流口令、渠道统计
    ops.js             运维令牌和 /api/ops/summary
    licenses.js        授权、设备绑定、试用、Ed25519 签名
    mailer.js          极简 SMTP（465 TLS / 587 STARTTLS）
    admin.js           后台统计和列表
public/                原生 HTML + JS 前端，零依赖
  assets/style.css     设计系统（颜色 token 浅色/深色跟随系统、字号、间距、圆角、阴影）+ 通用组件 + 账号中心 / 登录 / 后台布局
  assets/site.css      /members、/publisher 落地页的额外样式（同一套 token）
  assets/ui.js         共用：请求、h() 建 DOM、表单弹窗、dataTable（窄屏每行变卡片）、邀请规则文案
  assets/account.js    账号中心：左侧导航（窄屏变横向标签）+ 概览（余额卡片、去使用）、兑换 / 会员、购买、邀请、授权、订单、账号
  assets/admin.js      后台：分组侧栏（窄屏抽屉）+ 顶栏面包屑，各分栏先渲染到新容器再换上，快速切换不串页
scripts/backup.js      备份数据库 + 私钥
deploy/flow.yaml       Flow 流水线
```

## 网站接入（单点登录 + 余额）

后台「应用」里给网站填「网站地址」（留空用第一个回调地址的域名）和「一句话介绍」：账号中心的余额卡片和兑换、领口令成功的弹窗里显示介绍和「去 XX 使用」按钮，用户才知道点数拿去哪用。

1. 后台「应用」→ 接入新应用，类型选网站，填登录回调地址，记下**只显示一次**的应用密钥（放应用服务端环境变量）。
2. 用户点登录时跳到：
   `https://pass.haowu.fun/oauth/authorize?client_id=<应用ID>&redirect_uri=<回调地址>&state=<随机串>`
   未登录会先到通行证登录页，登录后带 `code` 和 `state` 跳回回调地址。
3. 应用服务端校验 `state` 后换用户信息（授权码 5 分钟内有效、只能用一次）：

```http
POST /oauth/token
Authorization: Basic base64(<应用ID>:<应用密钥>)
Content-Type: application/json

{ "code": "...", "redirect_uri": "https://write.haowu.fun/auth/callback" }
→ { "user": { "id": 12, "email": "...", "displayName": "...", ... }, "balance": 2 }
```

第一次换取时发放该应用的「新用户赠送」。应用自己建会话，用 `user.id` 关联本地数据。

返回里还有 `membership`（老字段不变，不用的应用忽略即可）：

```json
"membership": { "active": true, "expiresAt": "2027-03-16T08:00:00.000Z", "plans": [{ "name": "季卡", "expiresAt": "2027-03-16T08:00:00.000Z" }] }
```

`active` 是有没有任一套餐没到期，`expiresAt` 取最晚的到期日（没有会员时为 null），`plans` 只列没到期的套餐。会员送的点数直接进各应用余额，应用照常 `consume` 即可。

服务端接口（都用上面的 Basic 认证，只能操作本应用的余额）：

| 接口 | 说明 |
| --- | --- |
| `GET /api/apps/v1/users/:id` | 用户信息 + 本应用余额 + `membership`（同上） |
| `POST /api/apps/v1/wallet/consume` `{ userId, amount, idemKey, note }` | 扣费。余额不足返回 402 `INSUFFICIENT_POINTS`（带 `balance`、`need`）。同一 `idemKey` 只扣一次，重试安全 |
| `POST /api/apps/v1/wallet/refund` `{ userId, idemKey }` | 按扣费时的 `idemKey` 原数退回，只退一次 |
| `POST /api/apps/v1/wallet/grant` `{ userId, amount, idemKey, note }` | 赠送（活动、迁移老余额） |
| `GET /api/apps/v1/products` | 本应用在售商品，可在应用里展示价目表，购买跳回通行证 `/#shop` |
| `GET /api/apps/v1/users/:id/ledger` | 本应用的余额流水（最近 50 条）和当前余额 |
| `POST /api/apps/v1/users/import` `{ email, passwordHash, balance, idemKey, createdAt }` | 迁移老用户：邮箱不存在就用原 scrypt 密码哈希建号（用户用原密码登录），已存在就沿用；`balance` 按 `idemKey` 一次性转入。迁移过余额的用户第一次单点登录不再发新用户赠送 |

建议用法：任务开始前 `consume`（idemKey 用任务 ID），任务失败 `refund`。

## 桌面软件接入（授权）

后台「应用」接入新应用，类型选桌面软件，设授权码前缀（如 `PUB`）、试用天数、离线可用天数。再到「商品」建授权商品（年付填 365 天，永久留空）。商品可以删除：订单里存了快照，删除只把订单上的商品关联置空，不影响已下的单；只想暂停售卖就改成下架。

软件端流程：

| 接口（无需认证） | 说明 |
| --- | --- |
| `GET /api/license/public-key` | `{ alg: "Ed25519", kid, publicKey }`，publicKey 是 32 字节原始公钥的 base64。**编进软件里**，不要每次联网取 |
| `POST /api/license/trial` `{ app, fingerprint }` | 试用凭证。同一台电脑重复申请拿到的还是原来的到期时间 |
| `POST /api/license/activate` `{ key, fingerprint, deviceName, app }` | 激活，新电脑占一个名额，满了返回 409 `DEVICE_LIMIT` |
| `POST /api/license/refresh` `{ key, fingerprint }` | 续签，只认已绑定的电脑；被解绑返回 403 `DEVICE_REMOVED` |
| `POST /api/license/deactivate` `{ key, fingerprint }` | 软件里「退出授权」，释放名额 |

`fingerprint` 由软件生成，8-128 位字母数字或 `:_-`，建议 `mg:` + sha256(MachineGuid) 前 32 位。

返回的 `token` = `base64url(JSON 载荷) + "." + base64url(Ed25519 签名)`，签名对象是点号前那段字符串。载荷：

```json
{ "v": 1, "kid": "1a2b3c4d", "lic": "PUB-XXXX-XXXX-XXXX-XXXX", "app": "publisher", "plan": "专业版",
  "sub": 12, "fp": "mg:…", "iat": "…", "exp": "2027-12-09T…" , "renewBefore": "…" }
```

软件判定有效：签名对 + `fp` 是本机 + 现在早于 `renewBefore` + （`exp` 为 null 或现在早于 `exp`）。`renewBefore` = 签发时间 + 离线可用天数（不超过 `exp`），软件每天联网 `refresh` 一次即可；联网失败时在 `renewBefore` 之前照常可用。试用凭证 `plan` 为 `trial`、`lic` 为 null。

Go 校验示例：

```go
func verify(token string, pub ed25519.PublicKey) (map[string]any, bool) {
	p, s, ok := strings.Cut(token, ".")
	if !ok { return nil, false }
	sig, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || !ed25519.Verify(pub, []byte(p), sig) { return nil, false }
	raw, _ := base64.RawURLEncoding.DecodeString(p)
	var payload map[string]any
	return payload, json.Unmarshal(raw, &payload) == nil
}
```

用户在账号中心可自行解绑电脑（30 天内最多 3 次）；管理员解绑不限次数。续费沿用原授权码：从「现在」和「原到期日」较晚的一天起算。

## 收款

- **支付宝官方**：后台填 AppID、应用私钥、支付宝公钥，选接入方式（自动/电脑网站/手机网站/当面付扫码）后开启。异步通知地址 `<APP_ORIGIN>/api/payments/alipay/notify`。
- **微信支付官方（APIv3）**：后台填商户号、AppID、证书序列号、商户私钥、APIv3 密钥、微信支付公钥/平台证书，选接入方式（自动/Native 扫码/H5）后开启。异步通知地址 `<APP_ORIGIN>/api/payments/wxpay/notify`。
- **通用保障**：回调验签 + 核对商户号/AppID 和金额，同一订单只到账一次；扫码弹窗自动轮询、用户点「我已付款」或管理员点「查单」会主动向官方接口查单，防止回调丢失。订单 24 小时过期，过期后才付的照样到账。
- **兑换码**：后台按应用生成点数或授权兑换码（16 位，明文只在生成时显示一次）；「收款与邮件」里填购买链接，没开在线支付时账号中心显示它。
- **手动确认**：用户转账找客服时，后台订单里「确认收款」，记操作日志，不计入概览收入。

## 通用会员

后台「会员套餐」建套餐：名称、说明、价格、天数（30 / 90 / 365…）、每 30 天给哪些网站应用各发多少点、上下架、排序。用户在 `/members` 或账号中心购买，走同样的下单和支付流程（订单 `kind = membership`，挂在内置应用 `member`「通用会员」下，订单里存套餐快照）。

- **到账**：按套餐延长该套餐的到期日（从「现在」和「原到期」较晚的一天起算），新开通或过期后重开立刻发第一期点数。
- **按期发点数**：每 30 天一期，直到到期；最后不足 30 天的一期按天折算（所以送 7 天会员只发 7/30）。服务端每 10 分钟跑一次，用户打开账号中心或应用调接口时也会顺手补发；用钱包 idemKey `mem:<会员ID>:<期号>`，和已发期数在同一个事务里改，重启、重复跑都只发一次，停机期间欠的期会补上。发的数量按套餐当前设置算，改权益从下一期生效。
- **多个套餐**：各算各的到期日和发放，权益叠加；同一套餐再买就是续期。
- **兑换码**：「兑换码」页可生成会员兑换码（选套餐和天数），闲鱼卖卡用；兑换和在线购买效果一样。
- **后台发会员**：用户列表每行和用户详情都有「发会员」（例如闲鱼卖出的月卡），选套餐，天数留空 = 套餐天数；填负数是缩短（只改到期日，已发的点数不收回），记操作日志。

## 邀请返利

每个用户有 8 位邀请码，账号中心和 `/members` 显示邀请链接 `/login?mode=register&ref=<码>`（任何页面带 `?ref=` 都会记 30 天 Cookie）。注册时记邀请人。后台「会员套餐」页的「邀请返利」按网站应用分别设邀请人奖励点数和被邀请人注册奖励点数（每个网站一格，0 不发，默认都是 0），所有填了的网站一起发。奖励直接发点数，不发会员天数（2026-12-16 改：发会员天数容易让人误解）；旧的天数设置不再生效，旧的单应用点数设置当成只有那一个应用。设置存 `settings.referral = { reward: {应用ID: 点数}, invitee: {...} }`，接口 `PUT /api/admin/settings/referral` 同样结构；`/api/me/invite` 的 `reward` 是 `{ reward: [{appId, appName, pointsName, points}], invitee: [...] }`，`rewardedPoints` 按应用汇总已发的。

被邀请人**第一笔在线支付**到账时给邀请人按各网站发点数（`referral_rewards` 只记「奖励过了」和总点数，明细在流水，幂等键 `referral:<被邀请人>:<应用>`）：手动确认收款不算；同一个被邀请人只奖励一次；第一笔在线支付时没配奖励，以后也不补。

## 渠道来源和引流口令

- **导流链接** `/go/<渠道>?to=<站内路径>`：渠道名小写字母、数字、`-`、`_`，记来源 Cookie 30 天后跳转；`to` 只接受本站相对路径（`//`、`\`、带协议的一律跳 `/members`），默认 `/members`。注册时写进 `users.signup_source`。
- **引流口令**：后台「引流口令」增删改（口令 2–24 位字母、数字、汉字，不分大小写；渠道；奖励某应用点数或会员天数；总次数上限；到期日；启停）。多人共用一个口令，每人只能领一次。领过的口令也能删（单个删或「全部删除」）：领取记录一起删，已发的奖励不收回、用户来源渠道不变，但渠道统计的口令领取数会少，之后再建同名口令领过的人能再领一次。用户在账号中心「兑换码 / 口令」框里输入：先按 16 位兑换码查，查不到再按口令查。领口令时用户还没有来源渠道，就补成口令的渠道。
- **默认奖励**：「引流口令」页的「默认奖励」给运维接口一键建码用。
- **后台用户列表**有「注册渠道」列（没有渠道的显示好友邀请或直接访问），搜索框输渠道名能按渠道筛。
- **渠道统计**：后台「渠道」页，每个渠道近 7 / 30 天的注册数、口令领取数、付费人数、收入（用户按 `signup_source` 归属，收入只算在线支付）。

## 运维接口（工具箱、Publisher 用）

后台「收款与邮件」→「运维令牌」生成，明文只显示一次，库里存 SHA-256，只放本机工具的设置里。请求头 `Authorization: Bearer <令牌>`，错误格式同其他接口 `{ error: { code, message } }`（`OPS_AUTH_REQUIRED` / `OPS_AUTH_FAILED`）。

| 接口 | 说明 |
| --- | --- |
| `GET /api/ops/summary` | 收入（今天 / 7 天 / 30 天 / 累计）、订单、用户、会员、授权、各应用近 30 天、各渠道近 30 天。收入口径同后台概览：只算在线支付到账，「今天」按北京时间切日，7 / 30 天是滚动时间。`apps[].usersD30`：网站 = 近 30 天有余额流水的人，桌面软件 = 近 30 天有电脑联网的授权用户，内置应用 `member`（`kind: "member"`）= 近 30 天付款的人 |
| `POST /api/ops/promos` `{ code, channel, note }` | 按 code 忽略大小写幂等：已有就原样返回（不改），没有就按默认奖励建。没设默认奖励返回 409 `PROMO_DEFAULTS_UNSET`。返回 `{ promo: { code, channel, uses, active } }` |
| `GET /api/ops/promos` | `{ items: [ 同上 ] }` |

## 部署

Flow 流水线 `deploy/flow.yaml`：旧服务器 `/opt/haowu-pass`，拉代码核对提交号 → 测试 → 构建镜像 → 备份 → compose 发布（只绑 127.0.0.1）→ `/health`。部署环境变量 `PASS_PUBLIC_URL`、`PASS_PORT`、`PASS_ADMIN_EMAILS`，由 1Panel 反向代理到域名。
