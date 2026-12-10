# Haowu 通行证（haowu-pass）

一套账号、余额、订单收款、软件授权，给 Haowu 旗下所有产品共用：

- **网站类应用**（write、tail、website…）：跳到通行证登录（单点登录），扣费、退费调通行证接口，余额按「用户 × 应用」分开记。
- **桌面软件**（Publisher、工具箱…）：用户买授权或兑换授权码，软件拿授权码激活，得到通行证用私钥签名的凭证，离线也能校验。
- **收款**：官方支付宝（网站支付 / 当面付扫码）和官方微信支付（APIv3 Native 扫码 / H5），或兑换码（闲鱼、淘宝卖卡密），以及后台手动充值。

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
| 账号中心（余额、授权、购买、兑换码、订单） | `/` |
| 登录 / 注册 / 找回密码 | `/login` |
| 后台 | `/admin` |

## 配置

环境变量（见 `.env.example`）：`PORT`、`HOST`、`APP_ORIGIN`（对外地址）、`DATA_DIR`、`BACKUP_DIR`、`ADMIN_EMAILS`、`TRUST_PROXY`、`LICENSE_SIGNING_KEY`（可选）。

支付宝、微信支付、发信邮箱（SMTP）、兑换码购买链接都在后台「收款与邮件」里配，存在数据库。没配 SMTP 时注册不需要验证码，也没有找回密码。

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
    redeem.js          兑换码（只存 SHA-256 + 尾号）
    licenses.js        授权、设备绑定、试用、Ed25519 签名
    mailer.js          极简 SMTP（465 TLS / 587 STARTTLS）
    admin.js           后台统计和列表
public/                原生 HTML + JS 前端（ui.js 共用工具）
scripts/backup.js      备份数据库 + 私钥
deploy/flow.yaml       Flow 流水线
```

## 网站接入（单点登录 + 余额）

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

服务端接口（都用上面的 Basic 认证，只能操作本应用的余额）：

| 接口 | 说明 |
| --- | --- |
| `GET /api/apps/v1/users/:id` | 用户信息 + 本应用余额 |
| `POST /api/apps/v1/wallet/consume` `{ userId, amount, idemKey, note }` | 扣费。余额不足返回 402 `INSUFFICIENT_POINTS`（带 `balance`、`need`）。同一 `idemKey` 只扣一次，重试安全 |
| `POST /api/apps/v1/wallet/refund` `{ userId, idemKey }` | 按扣费时的 `idemKey` 原数退回，只退一次 |
| `POST /api/apps/v1/wallet/grant` `{ userId, amount, idemKey, note }` | 赠送（活动、迁移老余额） |
| `GET /api/apps/v1/products` | 本应用在售商品，可在应用里展示价目表，购买跳回通行证 `/#shop` |
| `GET /api/apps/v1/users/:id/ledger` | 本应用的余额流水（最近 50 条）和当前余额 |
| `POST /api/apps/v1/users/import` `{ email, passwordHash, balance, idemKey, createdAt }` | 迁移老用户：邮箱不存在就用原 scrypt 密码哈希建号（用户用原密码登录），已存在就沿用；`balance` 按 `idemKey` 一次性转入。迁移过余额的用户第一次单点登录不再发新用户赠送 |

建议用法：任务开始前 `consume`（idemKey 用任务 ID），任务失败 `refund`。

## 桌面软件接入（授权）

后台「应用」接入新应用，类型选桌面软件，设授权码前缀（如 `PUB`）、试用天数、离线可用天数。再到「商品」建授权商品（年付填 365 天，永久留空）。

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

## 部署

Flow 流水线 `deploy/flow.yaml`：旧服务器 `/opt/haowu-pass`，拉代码核对提交号 → 测试 → 构建镜像 → 备份 → compose 发布（只绑 127.0.0.1）→ `/health`。部署环境变量 `PASS_PUBLIC_URL`、`PASS_PORT`、`PASS_ADMIN_EMAILS`，由 1Panel 反向代理到域名。
