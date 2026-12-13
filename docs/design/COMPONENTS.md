# MyMusic 公共组件规范

先从下表查找同一语义的组件或样式。以下记录现有组件的使用场景和行为。复用时保留状态、名称、键盘操作和平台差异。遇到新场景，可组合、扩展或新建组件，先检查共享调用处与已确认的行为。实体由封面与标题组成，密集数据优先使用列表，浮层按任务复杂度选择。颜色、字体与间距取值见[视觉设计规范](DESIGN_SYSTEM.md)。行为及验收见[交互规范](UX_GUIDELINES.md)和[UI 验收清单](UI_REVIEW_CHECKLIST.md)。

## 基础元素与反馈

| 组件或样式 | 使用规范与状态 | 实现入口 |
| --- | --- | --- |
| `.primary-button` / `.secondary-button` / `.text-button` | 一组操作中突出主要动作。次按钮用于同级的次要动作，文字按钮用于重试、返回和轻量操作。显示可操作、焦点、处理与禁用状态。危险确认使用明确的动词和影响范围。 | [style.css](../../frontend/src/style.css) |
| `IconButton`、`FavoriteButton`、`AddButton` | 图标用于熟悉或密集的操作。用动词给出可访问名称，收藏使用明确的切换状态。保持触控热区独立，图标动作与曲目行点击互不触发。 | [ui.tsx](../../frontend/src/ui.tsx) |
| `Cover` | 保留固定比例，使用已有的缺图、破图和加载占位。方形封面用于歌曲、专辑、歌单，艺人用圆形。邻接文字已提供身份时，封面图片作为装饰，所在播放按钮仍需有名称。 | [ui.tsx](../../frontend/src/ui.tsx) |
| `Loading`、`Empty`、`ErrorState` | 对应等待、无内容和失败。文案包含当前对象或可执行的后续操作。加载与空态保留内容区域，错误反馈放在受影响范围，支持重试时在原处提供入口。 | [ui.tsx](../../frontend/src/ui.tsx) |
| `SuccessToast` / `ErrorToast` | 用于短时反馈，保留持续状态在其控件或行内。成功提示与错误提示应可被辅助技术感知，且在固定栏上方保持可读。 | [ui.tsx](../../frontend/src/ui.tsx) |
| `Modal` 与 `.bottom-sheet` | 优先复用原生 `dialog` 模态容器，使用具体标题、关闭入口、合适的初始焦点与焦点回归。通用弹窗在桌面与移动端均居中，内容过长可在安全区内滚动。显式使用 `.bottom-sheet` 的面板在窄屏贴底。连接状态使用锚定顶栏的原生对话框，线路图标仅用于显示状态。涉及删除、清空等动作时把确认对象写全。 | [ui.tsx](../../frontend/src/ui.tsx) · [connection-selector.tsx](../../frontend/src/connection-selector.tsx) |

## 音乐浏览、搜索和管理

| 组件或样式 | 使用规范与状态 | 实现入口 |
| --- | --- | --- |
| 应用外壳、`Navigation`、`SidebarPlaylists` | 桌面使用侧栏与顶栏，窄屏 Web 和 Android 使用底部导航。保留当前入口指示、折叠侧栏按钮的可访问名称、顶部返回和底部播放区的层次。Android 在线与离线沿用对应导航。 | [app.tsx](../../frontend/src/app.tsx) · [navigation.tsx](../../frontend/src/navigation.tsx) |
| `GlobalSearch`、`SearchForm`、`PageNav`、`.tabs` | 全局搜索进入搜索页，表单及筛选使用明确名称。分页、筛选和选中态贴近对应结果。局部更新保留其余可用内容。搜索结果来源分区复用 `ResourceSection` 显示加载、数量、无结果或失败。 | [navigation.tsx](../../frontend/src/navigation.tsx) · [pages.tsx](../../frontend/src/pages.tsx) · [resources.tsx](../../frontend/src/resources.tsx) |
| `TrackRow` / `TrackList` / `TrackResults` | 曲名与艺人优先，可按场景显示封面、专辑、序号、时长、品质和操作。NAS 和无损标签排在曲名后面，设备缓存图标跟在标签后。列表的收藏固定在左侧，卡片的收藏位于艺人行左侧，下载固定在操作区最右侧。搜索中的网络与 NAS 曲目均可打开下载位置对话框。长名称截断时保留可访问名称或可进入详情的路径。检查正在播放、正在加载、已收藏、已缓存以及按输入方式显示的行操作。 | [ui.tsx](../../frontend/src/ui.tsx) · [pages.tsx](../../frontend/src/pages.tsx) |
| `OnlineRow`、`TrackQuality`、`DownloadButton`、`SearchDownloadButton`、`AlbumDownloadButton`、`OnlineFavoriteButton`、`DownloadSpinner` | 在线资源沿用曲目行结构。匹配到 NAS 曲目时关联其播放和管理操作。音质、文件大小、NAS 收录只在有数据时显示。下载提交、排队、处理和转存期间，按钮及任务状态图标使用单个空心转圈。减少动态效果时保留静态缺口圆环。保留可朗读的阶段、完成和失败反馈。收藏并下载会在入库后自动收藏，设备缓存使用独立反馈。 | [pages.tsx](../../frontend/src/pages.tsx) · [ui.tsx](../../frontend/src/ui.tsx) · [downloads.tsx](../../frontend/src/downloads.tsx) |
| `EntityGrid`、`EntityPage`、`HomeTracks` | 歌手和专辑网格用封面、标题、可用的副文案建立识别力。详情复用紧凑封面、标题和成组操作。首页桌面曲目按组横向浏览，紧凑视图提供单列预览与「查看全部」。 | [entity-grid.tsx](../../frontend/src/entity-grid.tsx) · [library-pages.tsx](../../frontend/src/library-pages.tsx) · [pages.tsx](../../frontend/src/pages.tsx) |
| `CreatePlaylistDialog`、`PlaylistManagement`、歌单选择、设置行 | 编辑已有或新建歌单复用表单和模态容器。选择歌单时呈现已在歌单及可添加状态。设置入口使用 `.setting-link` 行样式，设备缓存和线路选择在各自界面显示独立状态与确认。 | [navigation.tsx](../../frontend/src/navigation.tsx) · [collections.tsx](../../frontend/src/collections.tsx) · [pages.tsx](../../frontend/src/pages.tsx) |
| `SortButton`、`DisplayControls` | 可切换排序的页面在工具栏或「播放全部」旁直接显示方向图标和「正序／倒序」。收藏页标题区仅保留「播放全部」和按收藏时间排序，逐曲菜单保留。 | [catalog-display.tsx](../../frontend/src/catalog-display.tsx) |
| 收藏、自建歌单与 NAS 详情 `CollectionHero`、`CollectionTracks`、`CollectionMenu` | 封面和「播放全部」底端对齐，序号与红心位于歌名左侧，列表根据总数为序号预留统一列宽。六位以内完整显示，超过列宽的数字可在序号内横向滚动，距歌名至少 8px。Android 收藏随纵向滚动分批加载，其他分页列表跨页连续编号。收藏页最新收藏的歌曲为 1 号，默认从新到旧递增编号，切到最早在前时从总数递减。其他列表正序从 1 递增，倒序从总数递减。NAS／无损紧跟歌名，时长和操作位于末列。窄屏把歌手、专辑收进副标题，保留触控目标。专辑表不重复显示专辑名，NAS 歌手表在时长之后显示实际大小。歌单设置只显示改名和删除，删除必须确认。 | [collection-layout.tsx](../../frontend/src/collection-layout.tsx) · [song-actions.tsx](../../frontend/src/song-actions.tsx) · [navigation.tsx](../../frontend/src/navigation.tsx) |

## 播放组件

| 组件 | 使用规范与状态 | 实现入口 |
| --- | --- | --- |
| `PlaybackBar` | 桌面封面贴左铺满栏高，红心和添加至歌单并排在曲目信息右侧。进度条横跨顶边，播放键居中。迷你播放器的方形封面贴左铺满栏内高度，点击封面或曲目信息可展开播放页。宽度不超过 350px 时，双标签移到艺人下方，省略专辑副标题。覆盖无曲目、就绪、暂停、播放、在线加载或错误。 | [playback-ui.tsx](../../frontend/src/playback-ui.tsx) |
| `PlayingPage`、播放控制、同步歌词 | 复用同一播放状态和带名称的范围控件。桌面歌词页嵌在侧栏右侧，复用底部播放栏。手机默认显示大封面与两行歌词预览，点按预览进入小封面与滚动歌词视图。手机两个视图的红心靠歌曲信息右侧居中，保留 44×44 点击区域。两个视图共用进度条和播放控制。歌词有时间戳时支持跳转并保留手动阅读控制，无时间戳或无歌词使用对应降级状态。Android 歌词页检查安全区和紧凑控制布局。 | [playback-ui.tsx](../../frontend/src/playback-ui.tsx) · [playing.css](../../frontend/src/playing.css) |
| `TaskbarMiniPlayer`（Windows） | 透明控件保持 388 × 40 逻辑像素。拖动左侧竖条，控件边缘距主屏水平任务栏 48 逻辑像素以内时吸附到最近空位，拉开超过 80 逻辑像素时脱离。松手记住位置，Esc 撤销，左右方向键微调。临时探测失败时保留停靠位，切换应用或进入无边框全屏时维持置顶并保留原窗口焦点。 | [控件](../../frontend/src/windows-taskbar.tsx) · [窗口](../../desktop/windows-shell.cjs) · [定位](../../desktop/taskbar-layout.cjs) |
| `Queue` | 在适用视图复用队列抽屉或内嵌区域。显示当前曲目、等待项、空队列及移除范围。支持点按播放、移除，播放队列没有手动重排功能。清空待播放使用二次确认。 | [playback-ui.tsx](../../frontend/src/playback-ui.tsx) |

新增公共组件时，记录适用场景、实现入口、关键状态及平台差异。检查黑色和柔白主题、相关输入方式与系统辅助显示模式。独立系统控件按实际背景验证。存量差异按任务范围处理。
