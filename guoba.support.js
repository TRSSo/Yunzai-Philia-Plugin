import { applyConnectConfig, config, configSave } from "./index.js"

/**
 * 支持锅巴插件（Guoba-Plugin）可视化配置 Philia 适配器
 * @see https://github.com/guoba-yunzai/guoba-plugin
 */
export function supportGuoba() {
  return {
    pluginInfo: {
      name: "Philia-Plugin",
      title: "Philia 适配器",
      description: "TRSS-Yunzai Philia 适配器可视化配置与热重载管理",
      author: ["@TimeRainStarSky"],
      authorLink: ["https://github.com/TimeRainStarSky"],
      link: "https://github.com/TRSSo/Yunzai-Philia-Plugin",
      isV3: true,
      isV2: false,
      showInMenu: "auto",
      icon: "mdi:connection",
      iconColor: "#3b82f6",
    },
    configInfo: {
      schemas: [
        {
          field: "permission",
          label: "管理命令权限",
          bottomHelpMessage: "控制 #Philia设置 / #Philia连接 / #Philia重连 / #Philia删除 命令权限",
          component: "Select",
          componentProps: {
            options: [
              { label: "主人 (master)", value: "master" },
              { label: "所有人 (all)", value: "all" },
            ],
          },
        },
        {
          field: "bot.cache_group_member",
          label: "缓存群成员列表",
          component: "Switch",
        },
        {
          field: "bot.ignore_self",
          label: "过滤自身消息",
          component: "Switch",
        },
        {
          field: "bot.reconn_interval",
          label: "断线重连间隔（秒）",
          component: "InputNumber",
          componentProps: {
            min: 0,
            placeholder: "例如 5",
          },
        },
        {
          field: "connect",
          label: "连接列表",
          bottomHelpMessage:
            "保存时自动热关闭已移除或修改的连接，并连接新增/变更的连接；自定义 Socket 路径自动补全 file:// 前缀。",
          component: "GSubForm",
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: "type",
                label: "协议类型",
                component: "Select",
                required: true,
                componentProps: {
                  options: [
                    { label: "Socket", value: "Socket" },
                    { label: "WebSocket", value: "WebSocket" },
                  ],
                },
              },
              {
                field: "role",
                label: "连接角色",
                component: "Select",
                required: true,
                componentProps: {
                  options: [
                    { label: "服务端 (Server)", value: "Server" },
                    { label: "客户端 (Client)", value: "Client" },
                  ],
                },
              },
              {
                field: "path",
                label: "连接地址 / 端口",
                bottomHelpMessage:
                  "Socket 客户端支持 file://、tcp:// 或本地路径；WebSocket 支持 ws:// 地址或监听端口",
                component: "Input",
                componentProps: {
                  placeholder: "tcp://127.0.0.1:2536 或 ws://127.0.0.1:2536",
                },
              },
              {
                field: "name",
                label: "项目名称",
                component: "Input",
                componentProps: {
                  placeholder: "Philia",
                },
              },
              {
                field: "access_token",
                label: "访问令牌 (access_token)",
                bottomHelpMessage: "可选；用于鉴权的连接令牌",
                component: "InputPassword",
                componentProps: {
                  placeholder: "留空不设置",
                },
              },
            ],
          },
        },
      ],
      getConfigData() {
        return {
          permission: config.permission ?? "master",
          bot: {
            cache_group_member: config.bot?.cache_group_member,
            ignore_self: config.bot?.ignore_self,
            reconn_interval: config.bot?.reconn_interval,
          },
          connect: Array.isArray(config.connect)
            ? config.connect.map(item => ({
                ...item,
                access_token: item.access_token ?? item.opts?.access_token ?? "",
              }))
            : [],
        }
      },
      async setConfigData(data, { Result }) {
        try {
          if (data.permission !== undefined) {
            config.permission = data.permission
          }
          if (data.bot && typeof data.bot === "object") {
            config.bot = { ...config.bot, ...data.bot }
          }
          let errors = []
          if (Array.isArray(data.connect)) {
            const res = await applyConnectConfig(data.connect)
            errors = res.errors
          } else {
            await configSave()
          }
          if (errors.length) {
            const msg = errors.map(e => e.error?.message ?? String(e.error)).join("；")
            return Result.ok({}, `保存成功，但部分连接启动失败：${msg}`)
          }
          return Result.ok({}, "保存成功并已热更新连接！")
        } catch (err) {
          return Result.error(err?.message ?? String(err))
        }
      },
    },
  }
}
