# X Auto Unfollow / X 自动取关助手

**English** · [中文](#中文)

A **Chrome / Chromium Manifest V3** browser extension that helps you **scan your own X (Twitter) Following list**, pick accounts in a checklist, and **unfollow in a controlled way** (delays, whitelist, real success checks).

> Author: [@pietehao](https://x.com/pietehao) · Site: [www.skyzg.com](https://www.skyzg.com)

---

## What this tool does

| Feature | Description |
|--------|-------------|
| **Scan Following** | Opens your own Following page, scrolls the list, and builds a per-account list of people you follow |
| **Checklist manager** | Filter (e.g. not following you back), select users, run unfollow from a bound tab |
| **Safer unfollow** | Only on **your** Following page; verifies button/dialog state; failures are not counted as success |
| **Settings** | Unfollow delay range, scan speed (fast / normal / careful), whitelist, scan size limit |
| **Keeps running** | Job runs in the page content script; closing the popup does not stop it; badge shows progress |

## What it does **not** do

- Does **not** log into X for you (you must already be logged in)
- Does **not** run on someone else’s Following page
- Does **not** upload your list to a remote server (data stays in the extension’s browser storage)
- Is **not** affiliated with X Corp. / Twitter

## Install (Load unpacked)

1. Clone or download this repository.
2. Open Chrome → `chrome://extensions/`
3. Enable **Developer mode**
4. **Load unpacked** → select this folder (the one containing `manifest.json`)
5. Open [https://x.com](https://x.com), log in, then use the extension popup:
   - **Scan Following list**
   - Open the **manager** to check users and unfollow

## Suggested safe use

- Prefer a dedicated account; start with **1–3** unfollows to verify behavior
- Keep reasonable delays (default range is already conservative for unfollow)
- Do not leave the **x.com** tab closed while a job is running (background tabs are OK; closing the tab stops the script)

## Project layout

```
manifest.json          Extension manifest (MV3)
background.js          Job lock, storage, heartbeat
content/               Page scripts (scan / unfollow / network hook)
popup/                 Toolbar popup
manager/               Checklist UI
lib/                   Shared pure logic (testable)
verify-*.js / *.ps1    Local automated checks
```

## Development checks

```bash
node verify-behavior.js
node verify-background-integration.js
# Windows:
powershell -File verify-full.ps1
```

## Disclaimer

Automating actions on X may violate X’s terms of service or rate limits. Use at your own risk. The authors are not responsible for account restrictions or data loss.

## License

See [LICENSE](./LICENSE) (MIT).

---

## 中文

**Chrome / Chromium（Manifest V3）** 扩展：扫描**自己的** X（Twitter）「正在关注」列表，在勾选名单里筛选后，**按间隔、白名单与成功校验**执行取关。

> 作者：[@pietehao](https://x.com/pietehao) · 网站：[www.skyzg.com](https://www.skyzg.com)

### 这个工具是干什么的

| 能力 | 说明 |
|------|------|
| **扫描关注列表** | 进入自己的「正在关注」页，滚动收集名单（按登录账号隔离） |
| **勾选名单** | 筛选（如未回关）、勾选用户，在绑定标签页执行取关 |
| **相对稳妥的取关** | 仅允许在**自己的**关注列表页；校验按钮/确认框；失败不记成功 |
| **设置** | 取关间隔、扫描速度（快/中/稳）、白名单、扫描人数上限 |
| **关闭弹窗仍可跑** | 任务在页面内容脚本中执行；扩展角标可看进度 |

### 它不会做什么

- **不会**替你登录 X（需你已登录）
- **不会**在别人的 following 页执行
- **不会**把名单上传到远程服务器（数据在浏览器扩展存储内）
- **与** X / Twitter 官方无关

### 安装（开发者模式加载）

1. 克隆或下载本仓库  
2. Chrome 打开 `chrome://extensions/`  
3. 打开 **开发者模式**  
4. **加载已解压的扩展程序** → 选中含 `manifest.json` 的本目录  
5. 打开 [x.com](https://x.com) 并登录，用弹窗：  
   - **扫描关注列表**  
   - 打开**勾选名单**进行筛选与取关  

### 使用建议

- 建议专用号；先对 **1～3 人**试取关确认正常  
- 取关间隔勿过短，以免触发平台限制  
- 任务进行中请**不要关闭**对应的 x.com 标签页（可切到其它标签；关掉该页脚本会停）  

### 免责声明

自动化操作可能违反 X 服务条款或触发限流。风险自负；作者不对封号、限流或数据问题负责。

### 许可

见 [LICENSE](./LICENSE)（MIT）。
