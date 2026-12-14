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
- 授权和同步都可以在卡片「⋯」里编辑。
- 无法粘贴授权码时，让对方在「接收」页卡片「⋯」→「连接信息」提供地址、端口、共享 ID 和令牌。
- 共享 ID 用来定位具体授权的文件夹；令牌是写入凭证，等同于该文件夹的密码。
- 排除规则逐条添加，不填就同步全部内容。

首次运行需要让 Windows 防火墙放行；默认端口 8787。

## 打包

```powershell
npm run pack           # release\win-unpacked\Handoff.exe
npm run dist           # release\Handoff-Setup-1.0.0.exe
npm run dist:portable  # release\Handoff-Portable-1.0.0.exe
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
- 默认不删除远端；开启「同步删除」后才会跟随本地删除。
- 重命名会同步到对方，不会留下两个名字。
- 默认不排除任何文件，规则由用户逐条添加。
- 大文件失败会整文件重传；需要历史版本请配合版本控制工具。
- 配置和日志在 `%APPDATA%\Handoff`。

## 目录

```text
electron/          主进程、预加载、同步服务
src/               界面
tests/             服务端到端测试
docs/              截图
release/           打包产物
```
