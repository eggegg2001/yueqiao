# 静态更新与公告

扩展打开时自动检查，15 分钟内复用上次检查结果；设置 → 关于 → 检查更新会立即重新请求版本与公告。发现新版本时显示提示，由用户下载并安装，不自动下载、覆盖程序或暂停任务。关闭某版本提示后不再重复提示；关于页始终保留可用更新。

## 服务器文件与接口

- 版本信息：`https://hwrite.cn/yq/updates/latest.json`（静态文件，对应 ZIP 上传到 `yq/dist/`）
- 公告：`https://hwrite.cn/yq/api/announcements`（动态接口，由后台 egg-admin 提供）

两个地址都应返回 `Cache-Control: no-cache`，避免 CDN 长时间保留旧内容。版本信息与公告各自独立获取，一个失败不影响另一个；失败时保留上次成功的内容，并在关于页提示获取失败。只发送无凭据 GET 请求，不发送 API Key、答题卡、日志或任务内容。远端内容仅按纯文本显示，不执行 HTML 或脚本。响应限制 64 KiB，8 秒超时。

旧版扩展（≤0.15.154）仍读 `https://hwrite.cn/yq/updates/announcements.json`；后台保存公告时会同时写这个静态文件（旧 items 格式，由单条公告派生）。

## 发布新版

先上传新 ZIP 并确认能下载，再修改 latest.json 中的 version、downloadUrl、notes 与 publishedAt。不要把未上传的包提前公布。版本为最多四段的整数版本号，与扩展 manifest.version 保持一致，不加 v 前缀。

```json
{
  "schemaVersion": 1,
  "version": "0.15.85",
  "publishedAt": "2026-11-11",
  "downloadUrl": "dist/yue-ai-extension-0.15.85.zip",
  "notes": "这里写更新说明，可用换行。"
}
```

## 发布公告

在后台 https://hwrite.cn/admin/ 的「04 阅桥专属后台 → 公告」里编辑保存，保存后立即生效。只有一条公告：

- `content`：公告内容（纯文本，支持换行，不支持 HTML，最多 6000 字）。**留空 = 没有公告**。
- `type`：`bar` 顶部滚动条（默认）或 `popup` 弹窗（打开阅桥时居中弹出，关闭后不再弹）。
- `url`：跳转链接，可空；任意 http/https 网页地址（需要扩展 0.15.154+）。
- `buttonText`：按钮文字，可空，最多 40 字，不填默认「查看详情」；填写了 `url` 才显示按钮。
- `id`：每次保存且内容非空时后台都会生成新的 `id`（`notice-保存时间-随机4位`）。扩展关闭公告后按 `id` 记为已读，所以内容相同再点一次保存也会重新弹出；内容为空时 `id` 也为空。

公开接口返回：

```json
{
  "schemaVersion": 1,
  "id": "notice-20270102100021-bb11",
  "content": "参与调查问卷",
  "type": "bar",
  "url": "https://www.baidu.com/",
  "buttonText": ""
}
```

没有公告时返回 `{"schemaVersion":1,"id":"","content":"","type":"bar","url":"","buttonText":""}`（仍为 200）。单条格式需要扩展 0.15.158+，以 `id` 区分公告需要 0.15.159+。

线上数据：版本文件位于服务器 `/var/www/eggstudio-apps/y/updates/latest.json`；公告的权威数据在 `/var/lib/egg-admin/yueqiao-announcement.json`，公开接口由 egg-admin 读取它返回，旧版静态 `updates/announcements.json` 每次保存时同步派生。Nginx `/yq/` 指向 `/var/www/eggstudio-apps/y/`，其中 `location = /yq/api/announcements` 转到 egg-admin（3320），其余 `/yq/api/*` 走阅桥反馈服务（3310）。后台写入后无需重载 Nginx 或重启服务，下一次请求即生效。发布网站时部署脚本会先备份服务器上已有的 `updates/*.json`，解包后优先保留服务器版本，不会用仓库里的旧文件覆盖后台改动。

本目录是待上传静态文件，修改本地文件不会自动部署到服务器。旧版扩展没有本功能，需要用户先手动安装 0.15.85 或后续版本，之后才能收到新版提示。
