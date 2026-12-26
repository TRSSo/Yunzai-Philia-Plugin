const logger = Object.create(global.logger)
for (const i of ["trace", "debug", "info", "mark", "warn", "error", "fatal"])
  logger[i] = (...args) => Bot.makeLog(i, args, "Philia")
logger.info(logger.yellow("- 正在加载 Philia 适配器插件"))

import Path from "node:path"
import * as Connect from "philia/connect"
import pkg from "philia/package.json" with { type: "json" }
import { Project } from "philia/project/project/philia.js"
import oicq from "philia/protocol/oicq"
import { getProjectDir } from "philia/util"
import { ulid } from "ulid"
import cfg from "../../lib/config/config.js"
import makeConfig from "../../lib/plugins/config.js"

const { config, configSave } = await makeConfig(
  "Philia",
  {
    tips: "",
    permission: "master",
    bot: {},
    connect: [],
  },
  {
    tips: [
      "欢迎使用 TRSS-Yunzai Philia Plugin ! 作者：时雨🌌星空",
      "参考：https://github.com/TRSSo/Yunzai-Philia-Plugin",
    ],
  },
)

function connectKey(item) {
  return `${item.type}:${item.role}:${item.path ?? Path.resolve(item.name || "Philia")}`
}

function getConnectionStatus(entry) {
  if (!entry) return { state: "离线", impl: "" }
  if (entry.role === "Server") {
    const server = entry.instance
    const clients = server?.clients ? Array.from(server.clients) : []
    const online = clients.find(c => c?.open)
    if (online) {
      const bot = online._botId ? Bot[online._botId] : undefined
      const impl = bot?.version_info?.impl
      const label = impl ? `${impl.name || impl.id}${impl.version ? ` ${impl.version}` : ""}` : ""
      return { state: "在线", impl: label }
    }
    const listener = server?.socket ?? server?.ws
    const active = listener ? Boolean(listener.listening || listener.address?.()) : Boolean(server)
    return { state: active ? "在线" : "离线", impl: "" }
  }
  const client = entry.instance
  if (client?.open) {
    const bot = entry.botId ? Bot[entry.botId] : undefined
    const impl = bot?.version_info?.impl
    const label = impl ? `${impl.name || impl.id}${impl.version ? ` ${impl.version}` : ""}` : ""
    return { state: "在线", impl: label }
  }
  if (client?.reconnect_timeout) return { state: "重连中", impl: "" }
  return { state: "离线", impl: "" }
}

const adapter = new (class PhiliaAdapter {
  constructor() {
    this.id = "Philia"
    this.name = "Philia"
    this.version = `v${pkg.version}`
    this.handles = {}
    this.servers = new Map()
    this.clients = new Map()
  }

  async login(client, send = Bot.sendMasterMsg.bind(Bot), is_server, key) {
    const { id } = await client.request("getSelfInfo")
    if (!client.open)
      throw Object.assign(Error("Philia 连接已断开"), { code: "RPC_DISCONNECTED" })

    const prevBot = Bot[id]
    if (prevBot?.client && prevBot.client !== client) {
      logger.warn(`[${id}] 检测到重复连接，关闭旧连接`)
      try {
        prevBot.client.forceClose?.()
      } catch (err) {
        logger.debug(`[${id}] 关闭旧连接失败`, err)
      }
    }

    const botLogger = {}
    for (const i of ["trace", "debug", "info", "mark", "warn", "error", "fatal"])
      botLogger[i] = (...args) => Bot.makeLog(i, args, id)
    client.logger = botLogger
    client._botId = id

    const bot = oicq.createClient(client, {
      cache_group_member: cfg.bot.cache_group_member,
      ...config.bot,
      ...config.bot[id],
      logger: botLogger,
    })
    Object.defineProperty(bot, "version", { get: () => bot.version_info?.impl })

    await bot.login()
    Bot[id] = bot
    if (key && this.clients.has(key)) {
      this.clients.get(key).botId = id
    }

    bot.on("system.offline", data => {
      Bot.em("system.offline", data)
      send(`[${id}] ${data.message}`)
      if (is_server)
        Bot.uin.some((i, index) => {
          if (Bot[i]?.client === client) {
            Bot.uin.splice(index, 1)
            delete Bot[i]
            return true
          }
          return false
        })
    })

    bot.on("message", data =>
      Bot.em(`${data.post_type}.${data.message_type}.${data.sub_type}`, data),
    )
    bot.on("notice", data => Bot.em(`${data.post_type}.${data.notice_type}.${data.sub_type}`, data))
    bot.on("request", data =>
      Bot.em(`${data.post_type}.${data.request_type}.${data.sub_type}`, data),
    )

    botLogger.mark(`${bot.version?.name}(${bot.version?.id}) ${bot.version?.version} 已连接`)
    Bot.em(`connect.${id}`, { self_id: id })
    return true
  }

  async closeConnection(item) {
    const key = connectKey(item)
    if (item.role === "Server") {
      const entry = this.servers.get(key)
      this.servers.delete(key)
      if (entry?.instance) {
        if (entry.instance.clients) {
          for (const peer of Array.from(entry.instance.clients)) {
            peer?.forceClose?.()
          }
        }
        if (typeof entry.instance.close === "function") {
          await entry.instance.close()
        }
      }
      return Boolean(entry)
    }
    const entry = this.clients.get(key)
    this.clients.delete(key)
    if (entry?.instance) {
      entry.instance.reconnect_allow = false
      entry.instance.forceClose?.()
    }
    if (entry?.botId && Bot[entry.botId]?.client === entry.instance) {
      const idx = Bot.uin.indexOf(entry.botId)
      if (idx >= 0) Bot.uin.splice(idx, 1)
      delete Bot[entry.botId]
    }
    return Boolean(entry)
  }

  async reconnectConnection(item, send) {
    await this.closeConnection(item)
    return this.connect(item, send)
  }

  getConnectionInfo(item) {
    const key = connectKey(item)
    const entry = item.role === "Server" ? this.servers.get(key) : this.clients.get(key)
    return getConnectionStatus(entry)
  }

  async connect(item, send) {
    const key = connectKey(item)
    const opts = {
      ...item.opts,
      meta: {
        id: item.opts?.meta?.id || ulid(),
        name: "TRSS-Yunzai",
        ...item.opts?.meta,
      },
    }
    if (item.role === "Client") {
      let path = item.path
      if (item.type === "Socket") {
        if (path.startsWith("file://")) path = path.slice(7)
        else if (!path.startsWith("tcp://")) path = getProjectDir(path, item.name || "Philia")
      }

      const client = new Connect[item.type].Client(logger, this.handles, opts)
      this.clients.set(key, { role: "Client", instance: client, botId: undefined })

      // Interactive setup must report a failed connection instead of leaving an unsaved retry.
      if (send) {
        try {
          await client.connect(path, 0)
          const result = await this.login(client, send, false, key)
          client.reconnect_allow = true
          return result
        } catch (err) {
          this.clients.delete(key)
          client.forceClose()
          throw err
        }
      }

      // During startup, wait for a transport that is ready before trying to register the bot.
      const ready = Promise.withResolvers()
      const closed = client.closed_fn
      const login = () => {
        this.login(client, undefined, false, key).then(ready.resolve, err => {
          if (err?.code === "RPC_DISCONNECTED" || !client.open) {
            // OICQ may have installed its own callbacks before initial login was interrupted.
            client.connected_fn = login
            client.closed_fn = closed
          } else {
            this.clients.delete(key)
            client.forceClose()
            ready.reject(err)
          }
        })
      }
      client.connected_fn = login
      client.connect(path)
      return ready.promise
    } else {
      const server = new Connect[item.type].Server(logger, this.handles, {
        ...opts,
        connected_fn: client => this.login(client, send, true, key),
      })
      this.servers.set(key, { role: "Server", instance: server })
      await server.listen(item.path ?? Path.resolve(item.name || "Philia"))
    }
  }

  async load() {
    for (const item of config.connect)
      await Bot.sleep(
        5000,
        this.connect(item).catch(error => logger.error({ ...item, error })),
      )
  }
})()

Bot.adapter.push(adapter)

export class PhiliaAdapter extends plugin {
  constructor() {
    super({
      name: "PhiliaAdapter",
      dsc: "Philia 适配器设置",
      event: "message",
      rule: [
        {
          reg: "^#(P|p)(hilia)?连接$",
          fnc: "List",
          permission: config.permission,
        },
        {
          reg: "^#(P|p)(hilia)?删除\\d+$",
          fnc: "Del",
          permission: config.permission,
        },
        {
          reg: "^#(P|p)(hilia)?重连\\d*$",
          fnc: "Reconnect",
          permission: config.permission,
        },
        {
          reg: "^#(P|p)(hilia)?设置$",
          fnc: "Set",
          permission: config.permission,
        },
      ],
    })
  }

  List() {
    if (!config.connect.length) return this.reply("共0个连接", true)
    const lines = config.connect.map((i, id) => {
      const { state, impl } = adapter.getConnectionInfo(i)
      const target = i.path ?? Path.resolve(i.name || "Philia")
      const implText = impl ? ` [${impl}]` : ""
      return `${id + 1}. [${state}]${implText} ${i.type} ${i.role} ${target}`
    })
    return this.reply(`共${config.connect.length}个连接：\n${lines.join("\n")}`, true)
  }

  async Del() {
    const id = Number(this.e.msg.replace(/^#(P|p)(hilia)?删除/, "")) - 1
    if (!config.connect[id]) return this.reply("未找到该地址")
    const [removed] = config.connect.splice(id, 1)
    await adapter.closeConnection(removed)
    await configSave()
    return this.reply("删除成功并已关闭连接", true)
  }

  async Reconnect() {
    const raw = this.e.msg.replace(/^#(P|p)(hilia)?重连/, "").trim()
    if (!config.connect.length) return this.reply("当前没有已保存的连接")
    if (raw) {
      const id = Number(raw) - 1
      const item = config.connect[id]
      if (!item) return this.reply("未找到该地址")
      try {
        await adapter.reconnectConnection(item, this.reply.bind(this))
        return this.reply(`重连 ${id + 1} 成功`, true)
      } catch (err) {
        logger.error(err)
        return this.reply(`重连失败：${err.message}`, true)
      }
    }
    const results = []
    for (let i = 0; i < config.connect.length; i++) {
      try {
        await adapter.reconnectConnection(config.connect[i], this.reply.bind(this))
        results.push(`${i + 1}. 成功`)
      } catch (err) {
        logger.error(err)
        results.push(`${i + 1}. 失败：${err.message}`)
      }
    }
    return this.reply(`重连完成：\n${results.join("\n")}`, true)
  }

  async Set() {
    const get = async () =>
      (await this.awaitContext()).message
        .reduce((a, b) => (b.type === "text" ? a + b.text : a), "")
        .trim()
    const connect = { opts: { meta: { id: ulid(), name: "TRSS-Yunzai" } } }

    await this.reply("请选择 Philia 协议类型\n1. Socket\n2. WebSocket")
    let choose = await get()
    switch (choose) {
      case "1":
      case "Socket":
        connect.type = "Socket"
        break
      case "2":
      case "WebSocket":
        connect.type = "WebSocket"
        break
      default:
        return this.reply("请选择正确的选项")
    }

    await this.reply("请选择 Philia 协议端类型\n1. 服务端\n2. 客户端")
    choose = await get()
    switch (choose) {
      case "1":
      case "Server":
      case "服务端":
        connect.role = "Server"
        break
      case "2":
      case "Client":
      case "客户端":
        connect.role = "Client"
        break
      default:
        return this.reply("请选择正确的选项")
    }

    switch (connect.type) {
      case "Socket":
        if (connect.role === "Server") {
          await this.reply(`Philia Socket 服务器监听在 ${Path.resolve("Philia")}`)
        } else {
          const list = await Project.getClientProject("Impl")
          let msg = "请选择 Philia Socket 服务器地址\n0. 自定义"
          for (const i in list) msg += `\n${Number(i) + 1}. ${list[i][1]}`
          await this.reply(msg)
          const choose = await get()
          if (choose === "0") {
            await this.reply("请输入 Philia Socket 服务器地址")
            connect.path = await get()
            if (connect.path && !connect.path.startsWith("tcp://"))
              connect.path = `file://${connect.path}`
          } else {
            connect.path = list[Number(choose) - 1][0]
          }
          if (!connect.path) return this.reply("请输入正确的地址")
        }
        break
      case "WebSocket":
        if (connect.role === "Server") {
          await this.reply("请输入 Philia WebSocket 服务器监听端口")
          connect.path = await get()
        } else {
          await this.reply("请输入 Philia WebSocket 服务器地址")
          connect.path = await get()
        }
        break
    }
    if (
      config.connect.some(
        i => i.type === connect.type && i.role === connect.role && i.path === connect.path,
      )
    )
      return this.reply("已存在相同连接")
    try {
      await this.reply("正在连接中...")
      await adapter.connect(connect, this.reply.bind(this))
    } catch (err) {
      logger.error(err)
      return this.reply(`错误：${err.message}`)
    }
    config.connect.push(connect)
    await configSave()
  }
}

logger.info(logger.green("- Philia 适配器插件 加载完成"))
