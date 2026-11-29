# 安全与漏洞报告

- API Key、ChatGPT OAuth 凭据和已保存的 Google 账号副本使用 Electron `safeStorage` 写入 Lab 的用户数据目录。在 macOS 上，`safeStorage` 依赖系统钥匙串；在 Windows 上依赖 DPAPI，并绑定当前 Windows 用户上下文。Linux 的保护取决于所用的密钥环；如果 Electron 报告 `basic_text`，它使用固定密码加密，不能防止能读取 Lab 文件的其他程序解密。Lab 仍允许保存，并在「账号与模型连接…」窗口提示保护较弱。
- 当前 Google 账号的凭据由语言服务管理。Linux 使用 Secret Service 时，Lab 的条目是 `service=gemini`、`username=agy-lab-001`；Lab 不读写原版的登录条目。没有 Secret Service 时，语言服务使用 Lab 独立的本地文件回退，Lab 不用该文件做多账号切换。移除 Google 账号只删除本机凭据，不撤销授权。
- 本地代理和 ChatGPT OAuth 回调仅监听 `127.0.0.1`。登录等走 Google 的请求不会改投第三方；Lab 会在官方模型目录中加入本地连接。外部模型请求重新构造，不复制 Google 的请求头或项目元数据，但会将生成所需的对话和工具数据发给选定服务商。
- 第三方模型接口默认要求 HTTPS。未加密的 HTTP 仅接受本机和内网地址，判断只看地址或主机名的写法，不做 DNS 解析；使用内网 HTTP 时，API Key 和对话内容在该网络中明文传输，可被同一网络上的其他设备截获。请求不跟随重定向。

发现漏洞请优先通过 GitHub 仓库 **Security → Report a vulnerability** 私下报告，不要先发公开 Issue。请提供受影响版本、影响范围及使用测试数据的复现说明，不要附真实 API Key、令牌、Cookie、账号资料或会话文件。
