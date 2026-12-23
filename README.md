# DSH Profile Sync · 开源通用版

一个独立的、MIT 许可的 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 社区插件：用**你自己的私有 git 仓库**，在多台电脑之间同步 DSH 已安装插件、设置、人格与可选凭据。

> 本仓库是非官方社区版本，不代表 DeepSeek 官方。这里发布的是**不处理加密文件的公开通用版**，与任何个人的私有同步仓库、凭据或数据无关。

## 2.1.5 拉取增量更新与状态自动核对

- **拉取不再清理本机独有插件**：`package.json` 与 `cordis.patch.yml` 采用同样的增量合并规则——云端 payload 携带的依赖与 bundles 覆盖/新增到本机，本机已有而云端没有的条目保留；不想同步的插件在面板「插件同步范围」里取消勾选即可。
- **保存/拉取后自动核对状态**：每次提交或拉取都会清除本机增量状态缓存，并强制重新读取云端与本机状态，不必再手动点「刷新状态」才能看到最新提交。

## 2.1.4 修复了什么

- **同版本重打的 tarball 会真正更新**：对 `file:` 引入的 `.tgz`，把归档的 SHA-512 与 pnpm 锁文件记录的 integrity 对账；内容变了或旧数据没有指纹，就移除后重装，并在重装后再核对摘要。内容未变时不会反复重装，普通目录链接插件不受影响。
- **保存前拉取失败不再先提交**：无法确认远端状态时，在导出、提交前停止并返回未提交；只有远端可达且本分支确实不存在时才允许首次推送。离线的本机编辑仍保留，不会因一次失败保存变成分叉。

## 这个版本处理什么、不处理什么

- **只读写普通 UTF-8 文本。** 不读取、解密、修复或尝试破解加密文件，不启动外部解密程序，仓库中也没有任何 `.exe` / 解密二进制。
- 遇到含 NUL 字节、异常替换字符、UTF-16 或损坏的文本，会**直接报错并拒绝导出/导入**，不会修改源文件，也不会把坏字节当配置写入。
- **不兼容透明加密 / DLP 驱动自动改写后的文件。** 如果安装或运行 DSH 的账户无法直接读取干净的 UTF-8 配置，请使用相应环境允许的工具，或不要使用本版本。本版本不绕过任何企业安全策略。
- 除上述边界外，正常文本配置的首次基线、增量保存/拉取、只读状态刷新与可选凭据同步都保留。

## 功能

- 侧栏独立的「配置同步」面板：保存到仓库、从仓库拉取、查看待保存/可更新变化；切到其他页再回来保留状态，另有只读的「刷新状态」按钮。
- 首次连接建立完整基线；以后复用本机检查点，只核对变化并写入有变化的文件，不整体重新初始化。
- 拉取只做安全的快进合并；真实冲突才让你选本地或云端，不会悄悄覆盖本机独有内容。
- 面板里的「插件同步范围」会动态列出本机已安装插件：勾选纳入同步，不勾选只留本机；不预置个人插件名单，范围保存在自己仓库的 `sync-blacklist.json` 中。
- 凭据同步默认关闭；开启也只写入你自己的私有仓库。**永远不要把含真实密钥的同步仓库公开或发给别人。**
- 不导出 `.git`、`node_modules`、会话记录或记忆库；每台机器的检查点留在本机。

## 目前怎么下载安装

当前已验证的安装途径是 **GitHub Release 安装包 + 手动安装**。npm 包名预留给 `dsh-profile-sync-open`，但**尚未发布到 npm**，因此本仓库暂未完成第三方插件市场的 npm 收录。

### 准备

- Windows 桌面版 DSH，已启动过至少一次（`%USERPROFILE%\.dsh` 已生成）。
- 已安装 `git`，能推送到你自己的远端。
- **你自己的一个空私有仓库**，不是本公开仓库，也不要给本仓库提含私人配置的 PR。

### 1. 把发布包变成你自己的私有同步仓库

从 [Releases](https://github.com/Xraytion-Git/DshProfileSync-Open/releases) 下载 `DshProfileSync-Open-2.1.5.zip`，解压到临时目录。里面是一层 `DshProfileSync-Open-2.1.5` 文件夹，根目录就是插件包（`package.json`、`lib/`、`LICENSE`）。

```powershell
$Repo = "$env:USERPROFILE\.dsh\profile-sync-repo"
if (Test-Path $Repo) { throw "目标目录已存在：$Repo，请先确认或改名，不要直接覆盖" }
Move-Item "$env:USERPROFILE\.dsh\_dps-unpack\DshProfileSync-Open-2.1.5" $Repo
Set-Location $Repo

# 换成你自己新建的空私有仓库地址；不要填本公开仓库或别人的仓库
$RemoteUrl = "https://github.com/你的账号/你的私有同步仓库.git"
git init -b main
git config user.name "你的名字"
git config user.email "you@example.com"
git remote add origin $RemoteUrl
git add -A
git commit -m "init: DshProfileSync-Open 2.1.4 private baseline"
git push -u origin main
```

这一步创建的 `.git` 和此后写入的 `payload/` 只属于你的私有同步仓库。本公开源码仓库只负责发布和接收问题反馈，**不要直接 clone 本仓库当作你的同步仓库**；插件也会识别并跳过来自本公开仓库的自动探测。

### 2. 安装插件到你当前的 DSH profile

默认 profile 名是 `desktop`，不同则替换路径。

**有 pnpm：**

```powershell
$Repo = "$env:USERPROFILE\.dsh\profile-sync-repo"
pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" add "file:$Repo"
```

**没有单独装 pnpm，用 DSH 自带的：**

```powershell
$Repo = "$env:USERPROFILE\.dsh\profile-sync-repo"
$rt = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies"
& "$rt\node\bin\node.exe" "$rt\pnpm\bin\pnpm.mjs" --dir "$env:USERPROFILE\.dsh\profiles\desktop" add "file:$Repo"
```

安装后**重启 DSH**，左侧栏会出现「配置同步」。请保持 `$Repo` 位置稳定；移动后需重新安装。

### 3. 第一次使用

1. 打开左侧栏「配置同步」。第一次没有 payload 时，会提示本机有尚未保存的配置。
2. 点 **保存到仓库**：插件将这台电脑可移植的配置写到 `$Repo\payload`，提交并推送到**你自己的**远端。
3. 状态变成绿色「已同步」即可。之后同一私有仓库的其他电脑可拉取。

默认同步：插件清单/设置、DSH 设置、人格。**凭据默认不勾选**；开启前请先读下面的安全提醒。

## 另一台自己的电脑

那台电脑已装 DSH 并启动过一次，且能访问你的私有仓库：

```powershell
$Repo = "$env:USERPROFILE\.dsh\profile-sync-repo"
git clone <你的私有仓库地址> $Repo
# 按上面第 2 步选 A/B 安装 $Repo，重启 DSH
```

插件启动后会自动检查并只做安全的快进拉取；本地仓库有未提交修改时不会覆盖。也可在面板手动点「从仓库拉取」，按提示重启。Session、记忆数据不跨机同步。

## 更新与反馈

- 更新：用新 Release 的 `lib/`、`locale/`、`icon.svg`、`cordis.patch.yml`、`package.json`、`README.md`、`LICENSE` 替换你**私有仓库根目录**中的同名源码；保留自己的 `.git`、`payload/`、`sync-blacklist.json`，重新执行第 2 步安装命令，提交推送并重启 DSH。
- 遇到问题或想提建议：请使用本仓库的 GitHub Issues，并先隐去仓库地址、API Key、账号名和任何私人配置。
- 安全漏洞请不要带真实凭据公开发 Issue；可先只描述复现所需的最小信息。

## 安全提醒与边界

- 凭据（`.credentials.yaml`）默认不同步；它含真实 API Key / 令牌。开启后可能写入你的私有仓库历史，取消勾选**不会清除历史中已经提交的 Key**。若曾误推到公开仓库，应立即吊销并轮换相关凭据。
- 本版本只验证过 Windows 桌面版 DSH；macOS / Linux 未承诺可用。
- 本版本不处理加密文件，也不提供任何加密、解密或绕过访问控制的功能。
- 目前只对发布包内的普通文本配置同步做验证；使用前建议先备份自己的 `.dsh` 目录。

## 开发与验证

需要 Node.js `>=22.19.0` 与 `git`。运行时无第三方 npm 依赖（由 DSH 提供 Cordis 运行时）。

```powershell
npm test
npm pack --dry-run
```

本包使用 MIT License，详见 [LICENSE](LICENSE)。