# AGY CDP 自动注入 · 调试端口保活（AGY CDP Keeper）

[English (`README.md`)](./README.md)

**AGY CDP Keeper** 是一个轻量、零第三方依赖的 Antigravity 插件：当客户端更新覆盖 `resources/app.asar` 导致本机调试端口（CDP）失效时，插件侧栏后台服务会自动检测并在三道安全护栏保护下重新注入调试端口开关，让依赖 CDP 的插件在版本更新后继续正常工作。

## 核心能力

- **全启动方式通用的 CDP 调试端口保活**：向 `resources/app.asar` 的 `dist/main.js` 入口写入极简 `appendSwitch('remote-debugging-port','0')` 并重算 ASAR 块级 SHA-256 校验，无论从桌面快捷方式、任务栏固定图标、更新后自启还是直接双击可执行文件都会自动生成 `DevToolsActivePort`。
- **三道更新自启安全闸门**：
  1. **显式开启 + 兜底拉起**：默认需手动开启 `autoApplyOnUpdate`；独立子进程在 `finally` 中确保无论补丁成功或失败都会重新启动 Antigravity。
  2. **单版本熔断**：按 `版本号:文件大小:修改时间` 生成指纹写入 `lastAutoAttemptFingerprint`，同一版本最多自动触发 1 次，失败后立即熔断停止重启。
  3. **运行对话避让**：通过本机 `127.0.0.1` 的官方 `ConversationService/ListConversations` 接口检查活跃会话，有对话正在执行时延后等待空闲后再触发。
- **可逆还原与绿色便携**：所有配置与执行日志保存在插件自身的 `data/` 目录；点击「还原官方原版」可从 `app.asar.bak` 或剥离补丁复原，卸载直接删除插件目录即清理干净。

## 本地命令行

```bash
node manage.mjs install     # 安装到 ~/.gemini/config/plugins/agy-cdp-keeper
node manage.mjs status      # 查看安装位置、配置与当前补丁状态
node manage.mjs dry-run     # 只读预检本机 app.asar 与自动触发条件（不重启客户端）
node manage.mjs uninstall   # 彻底卸载本地插件
npm test                    # 运行单元测试
```
