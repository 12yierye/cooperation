# Handoff

在已组网的机器之间实时同步文件夹。双方都打开 Handoff，一方授权文件夹，另一方粘贴授权码，改动会自动同步。

![接收页](docs/screenshot.png)

## 使用

```powershell
npm install
npm start
```

- **接收**：授权文件夹 → 复制授权码 → 发给对方。
- **发送**：添加同步 → 粘贴授权码 → 选择本地文件夹。
- 授权码里的地址连不上时，可以在「添加同步」里填「指定地址」，先用它握手，成功就直接使用。
- 授权和同步都可以在卡片「⋯」里编辑。
- 无法粘贴授权码时，让对方在「接收」页卡片「⋯」→「连接信息」提供地址、端口、共享 ID 和令牌。
- 共享 ID 用来定位具体授权的文件夹；令牌是写入凭证，等同于该文件夹的密码。
- 排除规则逐条添加，不填就同步全部内容。
- 关闭窗口默认最小化到托盘继续同步；可在左下角「设置」里改成直接退出、切换主题、修改节点名称。
- 传输记录里会显示每个收到/重命名的文件来自哪个节点（节点名称在「设置」里修改）。

首次运行需要让 Windows 防火墙放行；默认端口 8787（IPv4 / IPv6 双栈监听）。

## 打包

```powershell
npm run pack           # release\win-unpacked\Handoff.exe
npm run dist           # release\Handoff-Setup-1.0.1.exe
npm run dist:portable  # release\Handoff-Portable-1.0.1.exe
npm run dist:all       # 安装包 + 便携版
```

国内网络可先设置镜像：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run dist
```

没有代码签名，SmartScreen 提示时选择「更多信息 → 仍要运行」。

## 说明

- 单向同步，同名文件以后发送的版本为准。
- 默认不删除远端；开启「同步删除」后才会跟随本地删除，空文件夹也会一起删除。
- 重命名会同步到对方，不会留下两个名字。
- 默认不排除任何文件，规则由用户逐条添加。
- 大文件失败会整文件重传；需要历史版本请配合版本控制工具。
- 左下角显示的 IP 会按路由检测（优先显示与对端同局域网的本机地址）；悬停可查看全部地址。
- 配置和日志在 `%APPDATA%\Handoff`，日志超过 5 MB 自动轮转为 `handoff.log.1`。

## 目录

```text
electron/          主进程、预加载、同步服务
src/               界面
tests/             服务端到端测试
docs/              截图
release/           打包产物
```
