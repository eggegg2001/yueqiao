# 静态更新与公告

扩展打开时自动检查，15 分钟内复用上次检查结果；设置 → 关于 → 检查更新会立即重新请求版本与公告。发现新版本时显示提示，由用户下载并安装，不自动下载、覆盖程序或暂停任务。关闭某版本提示后不再重复提示；关于页始终保留可用更新。

## 服务器文件

将工作区的 `updates/` 文件夹上传到网站的 `yueqiao/updates/`，并将对应 ZIP 上传到 `yueqiao/dist/`。

- `https://eggegg.ccwu.cc/yueqiao/updates/latest.json`
- `https://eggegg.ccwu.cc/yueqiao/updates/announcements.json`

只需静态托管，不需要数据库、登录接口或后台程序。服务器应返回 JSON 文件本身，Content-Type 建议 application/json；这两个文件建议 Cache-Control: no-cache，避免 CDN 长时间保留旧内容。扩展有已有 HTTPS 访问权限，无需为扩展开 CORS。

## 发布新版

先上传新 ZIP 并确认能下载，再修改 latest.json 中的 version、downloadUrl、notes 与 publishedAt。不要把未上传的包提前公布。版本为最多四段的整数版本号，与扩展 manifest.version 保持一致，不加 v 前缀。

```json
{
  "schemaVersion": 1,
  "version": "0.15.85",
  "publishedAt": "2026-11-11",
  "downloadUrl": "https://eggegg.ccwu.cc/yueqiao/dist/yue-ai-extension-0.15.85.zip",
  "notes": "这里写更新说明，可用换行。"
}
```

## 发布公告

修改 announcements.json 即可；items 为空数组表示暂无公告。每条公告 ID 不重复，日期使用带时区的 ISO 时间。publishedAt、expiresAt、url 可以省略；未来公告到时间后随下次检查生效，过期公告自动隐藏。最多接收 50 条、展示最新 20 条。

```json
{
  "schemaVersion": 1,
  "items": [
    {
      "id": "notice-001",
      "title": "公告标题",
      "body": "这里写公告正文。\n支持换行，不支持 HTML。",
      "publishedAt": "2026-11-11T09:00:00+09:00",
      "expiresAt": "2026-12-01T00:00:00+09:00",
      "url": "https://eggegg.ccwu.cc/yueqiao/"
    }
  ]
}
```

下载和公告链接仅允许本站 HTTPS 的 /yueqiao/ 下地址。响应限制为 64 KiB，8 秒超时；失败保留最近有效内容，并在关于页提示获取失败。版本信息与公告分别处理，一个失败不影响另一个。只发送无凭据 GET 请求，不发送 API Key、答题卡、日志或任务内容。远端内容仅作为纯文本显示，不执行 HTML 或脚本。

本目录是待上传静态文件，修改本地文件不会自动部署到服务器。旧版扩展没有本功能，需要用户先手动安装 0.15.85 或后续版本，之后才能收到新版提示。
