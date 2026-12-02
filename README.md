# 狼声夜宴独立测试站

本仓库用于《狼声夜宴》双主持、房间管理和同步功能测试。

## 来源
- 源仓库：`junglestar9/acho-werewolf-test`
- 源分支：`feature/room-creation-dual-host`
- 源提交：`af209b7bc0eb315792592fd80ab1a1d33cba0281`

## 测试入口
启用 GitHub Pages 后，游戏页面入口为：

`https://junglestar9.github.io/acho-werewolf-test-site/crossborder-v1/`

## 静态素材
为避免在此处重复上传大型图片文件，页面中的图片资源暂时通过 GitHub Raw 从源仓库开发分支读取。源分支素材路径或文件名如有变化，需要同步更新本测试站引用。

## 安全边界
- 本仓库与原仓库分开。
- 不修改原仓库 `main`，不改原正式 Pages 发布来源。
- 前端连接 Supabase Singapore Test 项目：`qhvjirspzbuqwkeiijzg`。
- 测试时请使用专用测试房间，不要拿旧房间做删除/恢复测试。
- `backend/` 与 `supabase/migrations/` 是代码/迁移备份；本次复制没有执行数据库迁移，也没有再次部署 Edge Functions。
