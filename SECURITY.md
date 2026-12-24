# Security Policy / 安全策略

## Security Model / 安全边界

- **Loopback-Only Listening / 仅限本机回环监听**：The standalone server (`bin/plugin-server.js`) binds exclusively to `127.0.0.1` and enforces loopback `Host` header checks (`127.0.0.1`, `localhost`, `[::1]`) plus restricted CORS origins. Do not expose plugin ports directly to untrusted public networks.
  独立服务（`bin/plugin-server.js`）默认仅绑定 `127.0.0.1` 并校验本机回环 `Host` 与受限 CORS 来源，严禁将插件端口直接暴露到不可信公网。
- **Token Authentication / 令牌鉴权**：Protected plugin, media bridge, and remote access endpoints require explicit token headers/credentials (e.g. `X-Takt-Media-Bridge-Token` or host-issued remote tokens). Remote access features should only be enabled through an authenticated host with TLS/mTLS.
  插件、媒体桥与远程访问接口均需携带有效令牌校验；远程访问能力仅建议在宿主已配置认证及 TLS/mTLS 保护时启用。
- **Credential & Privacy Hygiene / 凭据与隐私红线**：Never commit API keys, bridge tokens, `.env` files, cookies, SQLite databases, or private local filesystem paths into the repository.
  严禁向代码仓库提交任何 API 密钥、令牌、`.env` 配置、Cookie、本地数据库文件或个人私密路径。

## Reporting a Vulnerability / 漏洞反馈

- Please report security vulnerabilities privately via GitHub Security Advisories (preferred) or open a minimal issue **without** posting live tokens, credentials, exploit payloads against user data, or private environment details.
  请优先通过 GitHub Security Advisory 私密反馈安全漏洞；若需提交 Issue，请务必剔除真实令牌、凭据、用户数据或个人环境路径等敏感信息。
