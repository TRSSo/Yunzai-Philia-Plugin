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

function normalizeConnectItem(item) {
  if (!item || typeof item !== "object") return item
  const normalized = { ...item }
  if (normalized.type === "Socket" && normalized.role === "Client" && typeof normalized.path === "string") {
    const trimmed = normalized.path.trim()
    if (trimmed && !trimmed.startsWith("tcp://") && !trimmed.startsWith("file://")) {
      normalized.path = `file://${trimmed}`
    } else {
      normalized.path = trimmed
    }
  } else if (typeof normalized.path === "string") {
    normalized.path = normalized.path.trim()
  }
  if (typeof normalized.access_token === "string") {
    const tok = normalized.access_token.trim()
    if (tok) normalized.access_token = tok
    else delete normalized.access_token
  }
  return normalized
}

function connectKey(item) {
  return `${item.type}:${item.role}:${item.path ?? Path.resolve(item.name || "Philia")}`
}

function connectSignature(item) {
  const token = item?.access_token ?? item?.opts?.access_token ?? ""
  return `${connectKey(item)}|name=${item?.name || ""}|token=${token}`
}

function removeBotEntry(id, clientMatch) {
  if (!id) return
  if (clientMatch && Bot[id]?.client !== clientMatch) return
  if (Array.isArray(Bot.uin)) {
    for (let i = Bot.uin.length - 1; i >= 0; i--) {
      if (Bot.uin[i] === id && (!clientMatch || Bot[id]?.client === clientMatch)) {
        Bot.uin.splice(i, 1)
      }
    }
  }
  delete Bot[id]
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

    // Handle remote UIN switch cleanly on reconnecting client
    const prevId = client._botId
    if (prevId && prevId !== id) {
      logger.info(`[${prevId}] 检测到远端账号切换 -> ${id}，清理旧账号注册`)
      removeBotEntry(prevId, client)
    }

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
    if (is_server && key && this.servers.has(key)) {
      const serverEntry = this.servers.get(key)
      serverEntry.botIds ??= new Set()
      if (prevId && prevId !== id) serverEntry.botIds.delete(prevId)
      serverEntry.botIds.add(id)
    }

    bot.on("system.uin_change", data => {
      const newId = data?.new_uin ?? data?.uin ?? data?.id
      if (!newId || newId === client._botId) return
      const oldId = client._botId
      logger.info(`[${oldId}] 收到 system.uin_change -> ${newId}，重新注册账号`)
      removeBotEntry(oldId, client)
      this.login(client, send, is_server, key).catch(err =>
        logger.error(`[${newId}] 账号切换重新注册失败`, err),
      )
    })

    bot.on("system.offline", data => {
      Bot.em("system.offline", data)
      send(`[${id}] ${data.message}`)
      if (is_server) {
        removeBotEntry(id, client)
        if (key && this.servers.has(key)) {
          this.servers.get(key).botIds?.delete(id)
        }
      }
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
            if (peer?._botId) removeBotEntry(peer._botId, peer)
            peer?.forceClose?.()
          }
        }
        if (entry.botIds) {
          for (const bid of Array.from(entry.botIds)) {
            removeBotEntry(bid)
          }
          entry.botIds.clear()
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
    if (entry?.botId) {
      removeBotEntry(entry.botId, entry.instance)
    } else if (entry?.instance?._botId) {
      removeBotEntry(entry.instance._botId, entry.instance)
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
    const accessToken = item.access_token ?? item.opts?.access_token
    const opts = {
      ...item.opts,
      ...(accessToken ? { access_token: accessToken } : {}),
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
      this.clients.set(key, {
        role: "Client",
        instance: client,
        botId: undefined,
        signature: connectSignature(item),
      })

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
      this.servers.set(key, {
        role: "Server",
        instance: server,
        botIds: new Set(),
        signature: connectSignature(item),
      })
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

async function applyConnectConfig(nextConnect = [], send) {
  const normalizedList = Array.isArray(nextConnect)
    ? nextConnect.map(normalizeConnectItem).filter(Boolean)
    : []
  const prevList = Array.isArray(config.connect) ? config.connect : []
  const prevByKey = new Map(prevList.map(item => [connectKey(item), item]))
  const nextByKey = new Map(normalizedList.map(item => [connectKey(item), item]))

  // Close removed or modified connections
  for (const [key, prevItem] of prevByKey.entries()) {
    const nextItem = nextByKey.get(key)
    if (!nextItem || connectSignature(prevItem) !== connectSignature(nextItem)) {
      await adapter.closeConnection(prevItem)
    }
  }

  // Also close any orphaned live connections missing from prevList
  for (const map of [adapter.servers, adapter.clients]) {
    for (const [key, entry] of Array.from(map.entries())) {
      const nextItem = nextByKey.get(key)
      if (!nextItem || (entry.signature && entry.signature !== connectSignature(nextItem))) {
        const [type, role, ...rest] = key.split(":")
        await adapter.closeConnection({ type, role, path: rest.join(":") })
      }
    }
  }

  config.connect = normalizedList
  await configSave()

  const errors = []
  for (const item of normalizedList) {
    const key = connectKey(item)
    const active = item.role === "Server" ? adapter.servers.get(key) : adapter.clients.get(key)
    if (active && active.signature === connectSignature(item)) continue
    try {
      await adapter.connect(item, send)
    } catch (err) {
      logger.error({ ...item, error: err })
      errors.push({ item, error: err })
    }
  }
  return { count: normalizedList.length, errors }
}

Bot.adapter.push(adapter)

export {
  adapter,
  applyConnectConfig,
  config,
  configSave,
  connectKey,
  normalizeConnectItem,
}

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
          reg: "^#(P|p)(hilia)?设置(?:\\s+(.+))?$",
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
    const inlineToken = (this.e?.msg ?? "")
      .replace(/^#(P|p)(hilia)?设置/, "")
      .trim()
    const connect = {
      ...(inlineToken ? { access_token: inlineToken } : {}),
      opts: {
        ...(inlineToken ? { access_token: inlineToken } : {}),
        meta: { id: ulid(), name: "TRSS-Yunzai" },
      },
    }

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
