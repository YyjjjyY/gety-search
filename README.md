# Gety Search

Gety Search 是一款独立开发的 Obsidian 插件，可搜索 Gety 已索引的本地笔记、PDF、Office 文件和图片。扫描件的文字来自 Gety 已完成的 OCR。插件显示正文片段，可打开原件，也可复制 Markdown 链接到项目笔记。原件由原目录或数据源管理。

## 安装

1. 先启动 Gety。Obsidian 需要桌面版 1.11.4 或更新版本。Office 版式预览需要 Windows 和已安装的 Microsoft Office，扫描页和图片的系统 OCR 预览需要 Windows。
2. 在 [GitHub Releases](https://github.com/YyjjjyY/gety-search/releases/latest) 的 Assets 中下载 `gety-search-<版本>.zip`。解压得到 `gety-search` 文件夹，并将其放入目标库的 `.obsidian/plugins/` 目录。如果使用了自定义库配置目录，把它放入该配置目录的 `plugins/`。检查 `manifest.json`、`main.js`、预览脚本和 `vendor` 目录都位于 `plugins/gety-search/` 下。
3. 重启 Obsidian，在「设置 → 第三方插件」里启用 `Gety Search`。建议先在测试库试用。
4. 打开 Gety 的「设置 → AI 集成 → 更多方式 → API」，创建一个名为 `Obsidian Gety Search` 的集成。API 页面会显示 Base URL 和 API Key。这个插件使用这里的 API 集成。
5. 打开 Obsidian 的「设置 → Gety Search」，在「Gety API 密钥」处创建或选择一项密钥，并把 Gety 的 API Key 填进去。默认地址是 `http://127.0.0.1:31226/api/v1`。API Key 保存在 Obsidian 的密钥存储，设置文件只引用密钥名称。点「测试连接」确认可以读取来源。

已安装旧版时，将新版 `gety-search` 文件夹合并到原插件目录，覆盖同名文件后重启 Obsidian。保留现有的 `data.json`，可继续使用已保存的密钥引用和目录设置。

## 搜索

- 点左侧功能区的放大镜，或在 `Ctrl + P` 里运行 `Gety Search: 全文搜索`。可以在 Obsidian「快捷键」里为这条命令指定快捷键。
- 在编辑器选中文字后，可运行 `Gety Search: 搜索选中的文字`。
- 输入关键词后按回车。默认关闭「语义搜索」，需要按含义匹配时可手动勾选。
- 「仅笔记」默认关闭。勾选后，在当前 Obsidian 库搜索文件夹名称、笔记标题与正文，以及笔记引用的本地附件文件名。附件结果只显示名称、路径及引用笔记。这一模式使用本地库，范围和 Gety 来源筛选在退出该模式后恢复。
- 默认在「当前 Obsidian 库」搜索全部 Markdown 笔记、Gety 已索引的库内附件，以及笔记通过 `file:///` 链接引用的库外本地附件。Gety 搜索库外文件时，结果只保留库中笔记实际链接到的文件。
- 也可切换到全部已索引来源或指定目录。常用目录可在设置中逐行填写，搜索时单独选择。
- 当前库和指定目录也可按文件名找到未被 Gety 索引的可预览附件。指定目录会逐个检查本地文件名，范围较大时可选更具体的子目录。
- 点「加载来源」可按 Gety 连接器筛选。来源和目录同时指定时取交集。排序可选「相关性」或「最近更新」。
- 「打开原件」在 Obsidian 里打开库内的 Markdown 或 PDF，其他常见本地文档交给系统默认程序。网络来源在默认浏览器打开，其他本地格式会在资源管理器中定位。点击「复制链接」可将指向原件的 Markdown 链接粘贴进笔记。
- 每次打开时，搜索窗宽度为整个 Obsidian 窗口的 50%。来源和结果数量位于「仅笔记」右侧，排序靠右对齐。窗口较窄时筛选项会自动换行。有命中时加宽并展开结果列表。单击一条结果后，结果在左栏自动换行，预览在右栏显示，窗口高度随可用空间增加。点预览标题旁的 × 可收起。搜索框按 ↓ 进入列表，使用 ↑ / ↓ 移动焦点，按 Enter 或空格打开预览。拖动搜索标题可移动窗口，拖动右下角可调整大小。
- PDF、PowerPoint、Word、Excel 的版式预览可翻页和缩放，优先定位到命中页。Office 版式预览使用 Windows 上已安装的 Microsoft Office，使用临时副本生成分页视图。Excel 按工作簿的打印版式预览。
- 预览顶部显示当前命中序号和文件内命中总数，左右按钮逐处跳转。同一页多次出现时也逐处定位，当前命中标为橙色。普通翻页在预览右下角。扫描页使用 Windows OCR，统计时显示省略号，若部分页面无法识别，总数后显示 `+`。
- 版式和图片预览默认适应页面高度。鼠标悬停在预览页面上，按住 Ctrl 滚动滚轮即可缩放。点击缩放百分比可恢复适应页面高度。
- 可缩放预览 PSD、PSB、PNG、JPEG、GIF、WebP、BMP、AVIF、ICO 和 TIFF。PSD 和 PSB 使用文件内的合成图或内置缩略图。TIFF 显示首页，使用 Windows 图像解码。本地 Office 源文件上限为 512 MB，PSD、PSB 上限为 256 MB，其余原件和 Gety 下载的原件上限为 40 MB。
- 当前库的 Markdown 笔记使用 Obsidian 渲染正文，在可见内容中标出命中。PDF 优先用文字层在原页标出命中。Windows 上，扫描页和图片可用已安装的系统 OCR 在原图定位。原页无法定位时，下方显示 Gety 返回的黄色高亮命中片段。其他文档可预览正文或命中片段。

例如，一篇笔记通过本地链接引用了库外的会议纪要 PDF。保持「当前 Obsidian 库」，搜索 `工作计划`，可以查找笔记正文和该 PDF 的内容。附件的命中情况取决于 Gety 的索引和 OCR 状态。

## 排查

- **无法连接 Gety**。确认 Gety 正在运行，API 集成已创建，插件地址和 Gety 显示的 Base URL 一致。插件连接本机回环地址。
- **HTTP 401 或 403**。核对密钥是否来自 Gety 的 API 集成，或查看 Gety 是否拦截了请求。如果 Gety 提示确认共享，按你现有的权限设置处理。
- **能搜到文件名，搜不到扫描件上的字**。在 Gety 客户端用同一关键词搜索，检查相关文件的 OCR 是否处理完毕，以及该目录是否在索引范围内。
- **需要停用**。在 Obsidian 的第三方插件列表里关闭 `Gety Search` 即可。如需撤销密钥，可在 Gety 的 AI 集成里管理该 API 集成。

## 参考文档

- [Gety 连接器概览](https://docs.gety.ai/zh-Hans/connectors)
- [Gety 本地 REST API](https://docs.gety.ai/zh-Hans/api)
- [Obsidian 插件开发与本地加载](https://docs.obsidian.md/Plugins/Getting%20started/Build%20a%20plugin)
- [第三方依赖许可](vendor/LICENSES.txt)
