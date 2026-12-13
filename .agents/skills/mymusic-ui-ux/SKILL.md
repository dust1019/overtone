---
name: mymusic-ui-ux
description: Design, implement, or review MyMusic Web, Android and Windows UI, shared components, layout, visual style, interaction, motion and accessibility.
---

# MyMusic UI/UX

按 [AGENTS.md](../../../AGENTS.md) 确认任务范围、分工和授权。界面改动包括样式、焦点、手势、控件和响应式修复。

1. **定位。** 从用户入口追踪到共享组件、样式和平台分支。核对[设计系统](../../../docs/design/DESIGN_SYSTEM.md)和[正式基准](../../../docs/design/approved/README.md)。按需查阅[交互](../../../docs/design/UX_GUIDELINES.md)、[组件](../../../docs/design/COMPONENTS.md)与[动效](../../../docs/design/MOTION.md)。
2. **选择工作量。** 只做评估或方案时，给出依据、预期效果与取舍。局部可逆修复说明问题、应保留的行为和通过条件即可，设计核对可与实现并行。新页面、导航调整、跨端行为或公共组件契约变更，先明确关键状态、平台差异与验收条件。涉及已确认设计时按 AGENTS.md 核对授权。
3. **实现与迭代。** 仅在获准实施时修改。优先复用合适的语义 token 和组件。现有方案妨碍识别、操作或适配时，可在范围内调整结构，检查受影响的调用处。保持播放、返回、焦点和业务状态的一致性。
4. **验证。** 用安全测试数据按[验收清单](../../../docs/design/UI_REVIEW_CHECKLIST.md)检查受影响入口，查看真实截图，修正发现的问题并复验。设计师与 Reviewer 可并行查看同一组证据，分别报告结论。记录环境、实测结果和缺口。私有截图留在仓库外。
