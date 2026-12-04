# AGY CDP 自动注入 · 调试端口与汉化（AGY CDP Keeper）

[English (`README.md`)](./README.md)

**AGY CDP Keeper** 是一个轻量、零第三方依赖的 Antigravity 插件：当客户端更新覆盖 `resources/app.asar` 导致本机调试端口（CDP）失效时，插件侧栏后台服务会自动检测并在安全护栏保护下重新注入调试端口开关，同时支持可选配合上游开源中文汉化仓库一并完成自动汉化注入。

## 核心能力

- **自动注入 CDP 调试端口（全启动方式通用）**：向 `resources/app.asar` 的 `dist/main.js` 入口写入极简 `appendSwitch('remote-debugging-port','0')` 并重算 ASAR 块级 SHA-256 校验，无论从桌面快捷方式还是直接启动客户端可执行文件都会自动生成 `DevToolsActivePort`。
- **可选顺便自动注入中文汉化**：独立开关（默认关闭），开启后自动同步更新外部开源汉化仓库最新词典，并在临时目录仅提取 `localization_engine.js` 与 `dicts/` 以 `--no-kill` 执行注入，不污染上游 Git 工作区；上游自带的用量胶囊默认不安装，可以在面板设置中按需开启。
- **三道更新自启安全闸门**：
  1. **显式开启 + 兜底拉起**：默认需手动开启 `autoApplyOnUpdate`；独立子进程在 `finally` 中确保无论汉化或补丁成功失败都会重新启动 Antigravity。
  2. **单版本熔断**：按 `版本号:文件大小:修改时间` 生成指纹写入 `lastAutoAttemptFingerprint`，同一版本最多自动触发 1 次，失败后立即熔断停止重启。
  3. **运行对话避让**：通过本机 `127.0.0.1` 的官方 `ConversationService/ListConversations` 接口检查活跃会话，有对话正在执行时延后等待空闲后再触发。
- **可逆还原与绿色便携**：所有配置与执行日志保存在插件自身的 `data/` 目录；点击「还原官方原版」可从 `app.asar.bak` 或剥离补丁复原，卸载直接删除插件目录即清理干净。

## 开源汉化署名与声明

本插件**不打包第三方汉化源码或词典**。当用户主动启用中文汉化功能时，插件从 MIT 开源项目 [`Silas-02/antigravity-desktop-cn`](https://github.com/Silas-02/antigravity-desktop-cn)（版权归原作者 Silas-02、qqxpee 及汉化贡献者所有）同步并调用其汉化引擎。

## 本地命令行

```bash
node manage.mjs install     # 安装到 ~/.gemini/config/plugins/agy-cdp-keeper
node manage.mjs status      # 查看安装位置、配置与当前补丁状态
node manage.mjs dry-run     # 只读预检本机 app.asar 与自动触发条件（不重启客户端）
node manage.mjs uninstall   # 彻底卸载本地插件
npm test                    # 运行单元测试
```
