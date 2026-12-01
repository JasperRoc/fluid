# Local development

- 当前目标版本为 v0.2.0；正式发布前本地开发使用 v0.1.x 编号。
- 可以构建、更新本地 Fluid，并将开发代码推送 GitHub。v0.2.0 的版本标签和 GitHub Release 必须等用户明确通知后才发布。
- 小修改先在当前开发分支集中修改、验证，不自动递增版本号或发布。用户明确要求发布后，再发布 v0.1.x 开发预览版，提供应用内更新所需的标准安装包和校验值。
- Claude Desktop 普通聊天、Code 和 CLI 都统一走 Fluid Gateway，订阅与 API 由 Fluid 切换。
- 本机应用由用户自行更新，不替换安装、不安装、不重启用户的 Fluid 应用。
