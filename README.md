<p align="center">
  <a href="https://hwrite.cn/yq/">
    <img src="./extension/icons/yueqiao-128.png" width="80" height="80" alt="阅桥 logo" />
  </a>
</p>

<h1 align="center">阅桥</h1>

<p align="center">在浏览器里给答题卡自动打分的 AI 阅卷工具。</p>

<p align="center">
  <a href="https://hwrite.cn/yq/get-started.html"><strong>下载</strong></a> ·
  <a href="https://hwrite.cn/yq/ai.html">接入 AI</a> ·
  <a href="https://hwrite.cn/yq/article/">使用教程</a> ·
  <a href="https://hwrite.cn/yq/privacy.html">隐私政策</a> ·
  <a href="https://github.com/eggegg2001/yueqiao/issues">问题反馈</a>
</p>

<p align="center">
  <a href="https://hwrite.cn/yq/get-started.html">
    <img src="./docs/readme/hero.png" width="100%" alt="左侧是一张学生答题卡原图，中间是 AI 评分与填分提交，右侧是阅桥侧栏中的任务列表" />
  </a>
</p>

阅桥是一个 Chrome / Edge 扩展。它不替代你的阅卷平台，只是坐在浏览器里，替你把「看答卷、问 AI、填分数、点提交」这套动作重复下去。

你在自己的阅卷网页上点选三个位置——答题图片、分数框、提交按钮——再选一个 AI 模型、填好参考答案和评分标准，就可以让它一份一份地批下去。图片直接读网页上的原图地址，不是截屏，放大了也清楚。

还可以再选一个「题号」位置：题号文字一旦变化，阅桥会立即暂停任务并提醒，避免把这份答卷的分数填到另一道题上。

## 你能得到什么

- **任意阅卷平台。** 不需要平台提供接口或配合改造，能打开网页就能用。
- **你自己的模型。** DeepSeek、通义千问、豆包、Kimi、智谱、MiniMax、OpenAI、Gemini、讯飞星火、小米 MiMo、OpenAI 兼容接口、本机 Ollama / LM Studio，或任意中转站；不经过阅桥中转。
- **先试改再正式。** 先真实评一份，确认效果和分数框都正常，再开始跑整批。
- **多任务并行。** 一个侧栏管理多个任务，各自绑定一个标签页，后台运行，可以同时做别的事。
- **每一步都留痕。** 分数、学生作答、答题图片、完整 AI 对话和提示词都能回看，可筛选、排序、导出 JSON。
- **交给 AI 总结。** 阅卷结束后可以一键把阅卷记录导出为 JSON，附上教程和示例提示词，交给 AI 总结错例、做讲评课件、出变式题。
- **免费开源。** 自有部分 MIT 许可，第三方组件保留各自许可。

## 它怎么工作

1. **打开阅卷页。** 用浏览器打开你平时批卷的网站。
2. **点三下。** 把答题图片、分数框、提交按钮指给阅桥，三个位置只需要指一次；也可以再选「题号」，题号变化时自动暂停。
3. **接上 AI。** 选服务商和模型，填参考答案、评分标准、满分。
4. **试改一份。** 阅桥会真实评分、填分、提交一份，你看结果决定要不要调。
5. **正式阅卷。** 评分、填分、核对、提交循环执行，直到本轮份数用完。

AI 每次只收到评分需要的东西：这张答卷的图片、题干、参考答案、评分标准。它必须回一个固定格式的 JSON（分数、逐项理由、置信度、是否需要人工复核）；格式不对或需要复核就停下来，不会硬猜一个分数。

任务、答卷、记录和 API Key 都保存在浏览器本地，也可以再导出一份到你选的文件夹。除了检查版本与公告，扩展不连接任何阅桥服务器。详细说明见[接入 AI](https://hwrite.cn/yq/ai.html)和[隐私政策](https://hwrite.cn/yq/privacy.html)。

## 安装

需要 Chrome / Edge 120 或更新版本。可以从商店安装，也可以从[官网](https://hwrite.cn/yq/get-started.html)下载安装包，或直接用本仓库源码：

- **Chrome 应用商店**：[安装阅桥](https://chromewebstore.google.com/detail/eacnmplemeeaajbgcaldcicfdakhbfoj)
- **Edge 加载项**：[安装阅桥](https://microsoftedge.microsoft.com/addons/detail/%E9%98%85%E6%A1%A5/mcekjihhhaohpaggipllgdgpeandmcem)
- **官网安装包**：下载解压后得到 `extension` 文件夹，再按下面的步骤加载。
- **本仓库源码**：直接使用 `extension` 文件夹。

1. 打开 `chrome://extensions` 或 `edge://extensions`，开启开发者模式。
2. 点「加载已解压的扩展程序」，选择 `extension` 文件夹；下载的 ZIP 要先解压。
3. 打开阅桥，先用内置的模拟阅卷页面试一遍完整流程，不需要平台账号。

商店版本通常比官网安装包更新得慢，想要最新功能可以从官网下载。升级后请重新加载扩展并刷新阅卷页面。

## 接上一个 AI

新配置默认 DeepSeek，请求超时默认 240 秒。填入 Key 后可以直接向所选服务的 `/models`（Ollama 为 `/api/tags`）查询可用模型。

所有服务商都可以改「访问地址」：填根地址或完整的 `/chat/completions` 走 Chat Completions 格式，填完整的 `/responses` 走 Responses 格式。豆包填 `https://ark.cn-beijing.volces.com/api/v3/responses` 和接入点 ID。选「中转接口」时只需粘贴中转站地址和 Key，地址可省略 `https://` 和 `/v1`，填完自动读取该站模型列表。

修改地址、模型或 Key 会让连接测试和试改失效，需要重新测试。

## 数据

- **本地保存。** 任务配置、答题卡图片、阅卷记录、运行日志、AI 对话和 API Key 存在浏览器本地；设置里可以把记录目录换成你自己授权的文件夹。
- **只发给你选的模型。** 答题卡图片、题干、参考答案、评分标准会发送到你配置的模型服务，按该服务商的条款处理。
- **没有账号、没有统计。** 没有阅桥账号、作者中转服务器或上报服务。
- **官网请求只有版本文件和公告接口。** 打开扩展时会取 `/yq/updates/latest.json` 和 `/yq/api/announcements` 检查版本与公告，不含任务、图片或 Key；远端内容按纯文本展示，不执行代码。
- **Key 不做额外加密。** 与浏览器保存的其他站点凭据同级，建议使用额度受限的 Key。

## 开发

需要 Node.js 22 或更新版本，无需安装 npm 依赖：

```sh
npm run check
```

Windows 下打包：

```sh
npm run pack
```

输出到 `dist/`。`npm run check` 会按文件清单核对发布范围，新增源码时需同步维护 `dev/extension-files.json` 与 `dev/repository-files.json`；`dist/` 不纳入 Git 提交。

重建内置示例需要 Python、Pillow 和本地中文字体，详见 `dev/generate-demo.py`；运行扩展本身不需要 Python。

## 文档

- [安装与使用教程](https://hwrite.cn/yq/get-started.html)
- [接入 AI](https://hwrite.cn/yq/ai.html)
- [教程文章](https://hwrite.cn/yq/article/)
- [隐私政策](https://hwrite.cn/yq/privacy.html)
- [服务条款](https://hwrite.cn/yq/terms.html)
- [更新数据协议](dev/STATIC-UPDATES.md)

## 授权

本项目自行创作部分采用 **MIT 许可**，可自由使用、修改、分发和商用，保留版权与许可声明即可，具体以 [LICENSE](LICENSE) 原文为准。

第三方组件继续适用各自许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 商标与分支

MIT 许可**只适用于源码**，不包含「阅桥」名称、标志和图标等品牌标识。

如果你 fork、重新分发或基于本项目源码构建：

- **使用你自己的品牌。** 在任何公开分支、重新分发的构建、网站、安装包或商店页面中，替换掉阅桥的名称、标志和图标。
- **明确说明你的项目不是官方版本。** 不要让自己的项目看起来与阅桥官方有关联或获得官方认可。

完整说明见 [TRADEMARKS.md](TRADEMARKS.md)。
