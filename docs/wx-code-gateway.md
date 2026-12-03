# 微信 Code 网关

[← 返回项目首页](../README.md)

农场已内置应用宝 PC 插件协议，扫码后的微信长凭据除了给农场换 Code，也可以给其他小程序签发一次性
`wx.login` Code。Code 网关把这个能力以 **兼容 yyb_go** 的接口开放给同一内网中的脚本面板（如青龙），
不需要再单独部署 yyb_go。

> [!WARNING]
> 外部脚本与农场共用同一份微信凭据。脚本触发小程序或微信风控时，可能连带影响农场的自动续期与重连。
> 网关 Token 等同于"以你的微信身份登录白名单内小程序"的权限，请勿泄露或暴露到公网。

## 接口

所有接口都以 `/yyb/<token>` 为前缀，`wx_server_url` 直接填写到这一级即可。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/yyb/<token>/accounts` | 列出开放给网关的账号：`{"code":0,"data":[{"openid","nickname","online"}]}` |
| `POST` | `/yyb/<token>/wxapp/getCode` | 请求体 `{"app_id":"wx...","ref":"openid"}`，成功返回 `{"code":0,"msg":"success","data":{"openid","result":{"code","errMsg":"login:ok"}}}` |
| `GET` | `/yyb/<token>/health` | 健康检查 |

`ref` 填写账号 openid（也接受农场账号 ID）。暂不提供 yyb_go 的 `getPhoneNumber` 与 `operateWxData`。

## 安全边界

- **默认关闭**：总开关关闭、白名单为空、没有开放账号时，网关对任何请求都返回 404。
- **部署层不映射端口**：只有设置了 `WX_CODE_GATEWAY_PORT` 才会监听，并且示例 compose 不做 `ports` 映射。
- **仅内网来源**：回环、`10/8`、`172.16/12`、`192.168/16`、`100.64/10`（CGNAT / Tailscale）与 IPv6 ULA；公网来源即使带对 Token 也会被拒绝。
- **Token 鉴权**：Token 错误与网关关闭返回相同的 404，不暴露网关是否存在；可在面板一键重置，旧地址立即失效。
- **白名单**：AppID 与微信账号都需要管理员逐一开放。账号按微信 openid 开放：删除账号后重新扫码添加，农场账号 ID 会变化，但开放状态自动保留；已删除但仍处于开放状态的 openid 会在卡片中单独列出，可随时取消。
- **限流**：单账号单 AppID 每小时 20 次、单账号合计每小时 60 次；同一账号同一 AppID 的并发重复请求合并为一次换码。
- **凭据处理**：只读复用长凭据，不改写账号的游戏 Code、不重启农场；临近过期时与农场共用凭据锁续期，明确授权失效时与农场一致地阻断凭据。
- **审计**：面板展示最近 30 次调用（不记录 Code 本身），签发成功或失败同时写入系统日志（`docker logs` 可见）。

## Docker 部署（与青龙同机）

1. 创建共享网络（只需一次）：

   ```bash
   docker network create farm-shared
   ```

2. 在农场仓库目录启用网关覆盖配置并重建：

   ```bash
   cp docker-compose.wx-gateway.example.yml docker-compose.override.yml
   ./compose.sh up -d --build qq-farm-bot
   ```

3. 青龙加入同一网络。新建容器时加 `--network farm-shared`；已有容器执行：

   ```bash
   docker network connect farm-shared qinglong
   ```

4. 打开管理面板「系统配置 → 微信 Code 网关」：
   - 确认"内网监听"显示 `0.0.0.0:3009`；
   - 添加 AppID 白名单（可一键添加"顺丰速运"），勾选开放的微信账号；
   - 打开总开关并保存，复制网关地址与 openid。

5. 在青龙环境变量中填写，以顺丰脚本 `sfsy.py` 为例：

   ```text
   wx_server_url = http://qq-farm-bot:3009/yyb/<token>
   sf_openid     = <面板中复制的 openid，多个用 & 分隔>
   ```

## 排查

- **网关地址返回 404**：检查总开关是否已保存、Token 是否与面板一致、路径是否带 `/yyb/<token>` 前缀。
- **`403 仅允许内网来源访问`**：调用方不在内网，或经过了会改写来源地址的公网代理。
- **`403 AppID 不在网关白名单中`**：在面板白名单中添加该 AppID。
- **`404 账号未开放给网关或不存在`**：勾选对应账号，并确认 `ref` 与面板中的 openid 一致。
- **`429`**：触发每小时限流，检查脚本是否在循环重试。
- **换码耗时**：系统日志中的"微信换码成功/失败 appId=…"会记录总耗时、命中节点与失败节点。
