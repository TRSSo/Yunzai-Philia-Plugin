<div align="center">

# TRSS-Yunzai Philia Plugin

TRSS-Yunzai Philia 适配器 插件

[![Stars](https://img.shields.io/github/stars/TRSSo/Yunzai-Philia-Plugin?color=yellow&label=收藏)](../../stargazers)
[![Downloads](https://img.shields.io/github/downloads/TRSSo/Yunzai-Philia-Plugin/total?color=blue&label=下载)](../../archive/main.tar.gz)
[![Releases](https://img.shields.io/github/v/release/TRSSo/Yunzai-Philia-Plugin?color=green&label=发行版)](../../releases/latest)

</div>

## 安装教程

1. 准备：[TRSS-Yunzai](../../../../TimeRainStarSky/Yunzai) 和 [Philia](../../../Philia)
2. 终端输入：

```sh
git clone --depth 1 https://gitee.com/TRSSo/Yunzai-Philia-Plugin plugins/Philia-Plugin
cd plugins/Philia-Plugin
pnpm i philia@link:Philia安装路径
cd ../..
```

3. 启动，输入：`#Philia设置`

## 使用教程

- `#Philia设置`（可选附带访问令牌：`#Philia设置 <access_token>`）
- `#Philia连接`：查看所有已保存连接的在线状态与实现端版本
- `#Philia重连[序号]`：重连指定序号连接，省略序号则批量重连全部连接
- `#Philia删除<序号>`：删除并热关闭指定连接，自动清理 `Bot` 与 `Bot.uin` 注册

## Guoba-Plugin 可视化配置

安装 [Guoba-Plugin](https://github.com/guoba-yunzai/guoba-plugin) 后，可在面板中直接管理：

- 管理命令权限（`permission`）
- Bot 行为参数（`bot.cache_group_member`、`bot.ignore_self`、`bot.reconn_interval`）
- 连接列表（`connect`）：支持 `type`、`role`、`path`、`name` 与可选 `access_token`
- 保存后自动对比当前活动连接，热关闭已移除或变更的旧连接并连接新增/修改的连接，无需重启 Yunzai。

## 本地回归测试

使用 Node.js 24，在已按安装教程链接并构建 Philia 的插件目录运行 `pnpm test`。
测试会加载原版插件并通过回环 TCP / WebSocket 连接本地实现端；Yunzai 宿主、账号和消息均为测试替身，不登录 QQ。

GitHub Actions 会在推送到 `main`、向 `main` 提交 PR 或手动触发时运行同一套回归测试。
工作流固定 Philia 的源码提交，不依赖移动的 `lib` 分支；更新该提交时应一起验证插件测试。
