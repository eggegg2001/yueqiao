# 第三方声明

本项目自身的 MIT 许可不适用于下列第三方材料；这些材料继续适用各自许可证，完整原文随仓库及扩展包提供。

| 材料 | 用途 | 许可与原文 |
| --- | --- | --- |
| LobeHub Icons / `@lobehub/icons-static-svg` 1.56.0 | `extension/icons/providers/*.svg` 服务商图标 | MIT，`licenses/LobeHub-MIT.txt` |
| 豆包官网头像 | `extension/icons/providers/doubao.png` 服务识别图标 | 品牌素材，权益属于原权利人；不适用本项目或 LobeHub 的许可证 |
| Lucide / `lucide-static` 0.468.0 | `extension/icons/ui/` 操作图标 | ISC，`licenses/Lucide-ISC.txt`；原声明同时保留于图标目录 |
| Desktop Agent UI | 界面设计参考；保守保留上游声明 | MIT，`licenses/Desktop-Agent-UI-MIT.txt` |
| 模型兼容目录（extension/lib/model-catalog.js） | 服务商、模型标识与接口能力，供配置界面选择 | 数据整理自服务商公开文档与第三方产品的随包目录；本项目不主张这些标识与数据的权利，也不表示合作或背书 |

上游：

- https://github.com/lobehub/lobe-icons
- https://github.com/lucide-icons/lucide
- https://github.com/Ludi-Herry/desktop-agent-ui

服务商商标权益独立于图标文件许可证，见 TRADEMARKS.md。

豆包头像来源：https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/favicon/new-doubao/128x128.png （2026-11-09 获取）。仅用于标识所配置服务，不表示合作或背书；本项目不授予该品牌素材的独立再利用权。图片随扩展保存，运行时不访问该 CDN。

模拟阅卷的 48 张答题卡为用户提供的原图，图片权益独立于本项目代码许可证；选择示例由 `dev/generate-demo.py` 基于内置原图生成。字体仅在开发时本机栅格化，未随项目分发字体文件。Pillow 是可选的开发工具依赖，不包含在扩展发行包内。
