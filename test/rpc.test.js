import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as Connect from "philia/connect"

const botId = "fixture-bot"
const contact = { id: "fixture-contact", name: "Fixture contact" }
const timeout = { send: 240, wait: 1400, idle: 20000 }
const logger = Object.fromEntries(
  ["trace", "debug", "info", "mark", "warn", "error", "fatal"].map(name => [name, () => {}]),
)
const options = { timeout }
const wait = (source, name) => once(source, name, { signal: AbortSignal.timeout(3500) })

async function loadPlugin(t) {
  const root = await mkdtemp(join(tmpdir(), "philia-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const dir of ["plugins/Philia", "node_modules", "lib/config", "lib/plugins"])
    await mkdir(join(root, dir), { recursive: true })

  const philiaPackage = fileURLToPath(import.meta.resolve("philia/package.json"))
  const requirePhilia = createRequire(philiaPackage)
  const ulidRoot = dirname(requirePhilia.resolve("ulid/package.json"))
  const junction = process.platform === "win32" ? "junction" : "dir"
  await symlink(dirname(philiaPackage), join(root, "node_modules/philia"), junction)
  await symlink(ulidRoot, join(root, "node_modules/ulid"), junction)
  await writeFile(join(root, "package.json"), '{"type":"module"}\n')
  await writeFile(
    join(root, "lib/config/config.js"),
    "export default { bot: { cache_group_member: false } }",
  )
  await writeFile(
    join(root, "lib/plugins/config.js"),
    "export default async (_, config) => ({ config: (globalThis.__philiaTestConfig = config), configSave: async () => {} })",
  )
  const entry = join(root, "plugins/Philia/index.js")
  await copyFile(new URL("../index.js", import.meta.url), entry)
  const guobaEntry = join(root, "plugins/Philia/guoba.support.js")
  await copyFile(new URL("../guoba.support.js", import.meta.url), guobaEntry)

  const events = new EventEmitter()
  const notices = []
  globalThis.logger = { ...logger, yellow: String, green: String }
  globalThis.plugin = class {}
  const botHost = {
    adapter: [],
    uin: [],
    makeLog() {},
    sendMasterMsg: message => notices.push(message),
    em(name, data) {
      for (;;) {
        events.emit(name, data)
        const at = name.lastIndexOf(".")
        if (at < 0) break
        name = name.slice(0, at)
      }
    },
  }
  globalThis.Bot = botHost
  events.on("connect", ({ self_id }) => {
    if (!botHost.uin.includes(self_id)) botHost.uin.push(self_id)
  })
  const mod = await import(pathToFileURL(entry).href)
  const guobaMod = await import(pathToFileURL(guobaEntry).href)
  return {
    adapter: botHost.adapter[0],
    PhiliaAdapter: mod.PhiliaAdapter,
    normalizeConnectItem: mod.normalizeConnectItem,
    applyConnectConfig: mod.applyConnectConfig,
    supportGuoba: guobaMod.supportGuoba,
    botHost,
    events,
    notices,
  }
}

function implementation(t, type, overrides = {}) {
  const subscriptions = []
  const sent = []
  const handlers = {
    getSelfInfo: () => ({ id: botId, name: "Local fixture" }),
    getVersion: () => ({
      proto: { id: "local", name: "Local fixture", version: "1" },
      impl: { id: "local", name: "Local fixture", version: "1" },
    }),
    getUserArray: () => [contact],
    getGroupArray: () => [],
    getSelfCookie: () => ({}),
    getSelfCSRFToken: () => 0,
    receiveEvent(req, peer) {
      assert.ok(req.event.some(item => item.handle === "message.user"))
      subscriptions.push(peer)
    },
    sendMsg(req) {
      assert.equal(req.scene, "user")
      assert.equal(req.id, contact.id)
      const text = req.data[0].data
      sent.push(text)
      return overrides.sendMsg ? overrides.sendMsg(text) : { id: "sent", time: 1234 }
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([name]) => name !== "sendMsg")),
  }
  const tcp = type === "Socket"
  const server = new Connect[type].Server(logger, handlers, {
    ...options,
    ...(tcp ? {} : { ws: { host: "127.0.0.1", port: 0 } }),
  })
  const listener = () => (tcp ? server.socket : server.ws)
  t.after(async () => {
    if (listener()?.address()) await server.close()
  })
  return { server, subscriptions, sent, listener }
}

async function inbound(events, peer, text) {
  const waiting = wait(events, "message.private.friend")
  await peer.request("message.user", {
    id: text,
    type: "message",
    scene: "user",
    time: 1234,
    user: contact,
    summary: text,
    message: [{ type: "text", data: text }],
  })
  const [message] = await waiting
  assert.equal(message.self_id, botId)
  assert.equal(message.user_id, contact.id)
  assert.equal(message.raw_message, text)
}

async function unusedTcpPath() {
  const reserve = createServer()
  reserve.listen(0, "127.0.0.1")
  await once(reserve, "listening")
  const { port } = reserve.address()
  await new Promise((resolve, reject) =>
    reserve.close(error => (error ? reject(error) : resolve())),
  )
  return "tcp://127.0.0.1:" + port
}

for (const [type, interactive] of [["Socket", false], ["WebSocket", false], ["Socket", true]]) {
  test(type + (interactive ? " interactive" : "") + ": ordinary calls and events recover without replaying an old send", {
    timeout: 6000,
  }, async t => {
    const { adapter, botHost, events, notices } = await loadPlugin(t)
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const done = { id: "sent", time: 1234 }
    const fixture = implementation(t, type, {
      sendMsg(text) {
        if (text !== "in flight") return done
        started.resolve()
        return finish.promise
      },
    })
    let bot
    t.after(() => {
      finish.resolve(done)
      bot?.client.forceClose()
    })
    const tcp = type === "Socket"
    await (tcp ? fixture.server.listen("tcp://127.0.0.1:0") : fixture.server.listen())
    const { port } = fixture.listener().address()
    await adapter.connect({
      type, role: "Client", path: (tcp ? "tcp" : "ws") + "://127.0.0.1:" + port, opts: options,
    }, interactive ? message => notices.push(message) : undefined)
    bot = botHost[botId]
    const [first] = fixture.server.clients
    assert.equal((await bot.sendPrivateMsg(contact.id, "before")).message_id, done.id)
    await inbound(events, first, "before-event")

    const held = assert.rejects(bot.sendPrivateMsg(contact.id, "in flight"), { code: "RPC_DISCONNECTED" })
    void held.catch(() => {})
    await started.promise
    const offline = wait(events, "system.offline")
    const recovered = wait(bot, "system.online")
    first.forceClose()
    await Promise.all([held, offline, recovered])
    finish.resolve(done)

    const [next] = fixture.server.clients
    assert.notEqual(next, first)
    assert.deepEqual(fixture.subscriptions, [first, next])
    assert.equal(notices.length, 1)
    assert.equal((await bot.sendPrivateMsg(contact.id, "after")).message_id, done.id)
    await inbound(events, next, "after-event")
    assert.deepEqual(fixture.sent, ["before", "in flight", "after"])
  })
}

test("configured client registers and subscribes when a late server becomes available", {
  timeout: 6000,
}, async t => {
  const { adapter, botHost, events } = await loadPlugin(t)
  const path = await unusedTcpPath()
  const fixture = implementation(t, "Socket")
  let client
  const connect = Connect.Socket.Client.prototype.connect
  t.mock.method(Connect.Socket.Client.prototype, "connect", function (...args) {
    client = this
    return connect.apply(this, args)
  })
  t.after(() => client?.forceClose())
  const open = adapter.connect({ type: "Socket", role: "Client", path, opts: options })
  void open.catch(() => {})
  for (let i = 0; i < 100 && !client?.reconnect_timeout; i++)
    await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(client.reconnect_timeout, "the first attempt must fail before starting the server")
  assert.equal(botHost[botId], undefined)

  await fixture.server.listen(path)
  await open
  const [peer] = fixture.server.clients
  assert.ok(botHost[botId].isOnline())
  assert.deepEqual(fixture.subscriptions, [peer])
  await inbound(events, peer, "ready-after-startup")
})

test("interactive setup does not keep an unconfigured connection retrying", async t => {
  const { adapter } = await loadPlugin(t)
  const path = await unusedTcpPath()
  const connect = Connect.Socket.Client.prototype.connect
  let client
  t.mock.method(Connect.Socket.Client.prototype, "connect", function (...args) {
    client = this
    return connect.apply(this, args)
  })
  t.after(() => client?.forceClose())
  await assert.rejects(
    adapter.connect({ type: "Socket", role: "Client", path, opts: options }, () => {}),
    { code: "ECONNREFUSED" },
  )
  assert.equal(client.reconnect_allow, false)
  assert.equal(client.reconnect_timeout, undefined)
})

test("configured client retries registration when transport drops during initial login", {
  timeout: 6000,
}, async t => {
  const { adapter, botHost, events } = await loadPlugin(t)
  const loading = Promise.withResolvers()
  const finishOld = Promise.withResolvers()
  const version = {
    proto: { id: "local", name: "Local fixture", version: "1" },
    impl: { id: "local", name: "Local fixture", version: "1" },
  }
  t.after(() => finishOld.resolve(version))
  let versionCalls = 0
  const fixture = implementation(t, "Socket", {
    getVersion() {
      if (++versionCalls !== 1) return version
      loading.resolve()
      return finishOld.promise
    },
  })
  await fixture.server.listen("tcp://127.0.0.1:0")
  const connect = Connect.Socket.Client.prototype.connect
  let client
  t.mock.method(Connect.Socket.Client.prototype, "connect", function (...args) {
    client = this
    return connect.apply(this, args)
  })
  t.after(() => (client ?? botHost[botId]?.client)?.forceClose())
  const registered = wait(events, "connect." + botId)
  void registered.catch(() => {})
  const open = adapter.connect({
    type: "Socket",
    role: "Client",
    path: "tcp://127.0.0.1:" + fixture.listener().address().port,
    opts: options,
  })
  void open.catch(() => {})
  await loading.promise
  assert.equal(botHost[botId], undefined)
  const [oldPeer] = fixture.server.clients
  oldPeer.forceClose()

  await Promise.all([registered, open])
  const [peer] = fixture.server.clients
  assert.notEqual(peer, oldPeer)
  finishOld.resolve(version)
  assert.equal(versionCalls, 2)
  assert.deepEqual(fixture.subscriptions, [peer])
  await inbound(events, peer, "registered-after-drop")
})

test("adapter initializes handles and servers Map, shows live status, hot-closes on delete, and reconnects", async t => {
  const { adapter, botHost } = await loadPlugin(t)
  assert.deepEqual(adapter.handles, {})
  assert.ok(adapter.servers instanceof Map)

  const fixture = implementation(t, "Socket")
  await fixture.server.listen("tcp://127.0.0.1:0")
  const item = {
    type: "Socket",
    role: "Client",
    path: "tcp://127.0.0.1:" + fixture.listener().address().port,
    opts: options,
  }

  await adapter.connect(item, () => {})
  const onlineInfo = adapter.getConnectionInfo(item)
  assert.equal(onlineInfo.state, "在线")
  assert.match(onlineInfo.impl, /Local fixture/)

  const stale = { forceCloseCalled: false, forceClose() { this.forceCloseCalled = true } }
  botHost[botId].client = stale
  await adapter.reconnectConnection(item, () => {})
  assert.equal(stale.forceCloseCalled, true)

  const closed = await adapter.closeConnection(item)
  assert.equal(closed, true)
  assert.equal(adapter.getConnectionInfo(item).state, "离线")
})

test("Server role reports 在线 while listening and bulk #Philia重连 forwards reply callback", async t => {
  const { adapter, PhiliaAdapter } = await loadPlugin(t)
  const testConfig = globalThis.__philiaTestConfig
  const serverItem = {
    type: "Socket",
    role: "Server",
    path: "tcp://127.0.0.1:0",
    opts: options,
  }
  t.after(() => adapter.closeConnection(serverItem))

  await adapter.connect(serverItem, () => {})
  assert.equal(adapter.getConnectionInfo(serverItem).state, "在线")
  await adapter.closeConnection(serverItem)
  assert.equal(adapter.getConnectionInfo(serverItem).state, "离线")

  const secondItem = { type: "Socket", role: "Server", path: "tcp://127.0.0.1:0", opts: options }
  testConfig.connect.push(serverItem, secondItem)
  const sendArgs = []
  const origReconnect = adapter.reconnectConnection.bind(adapter)
  adapter.reconnectConnection = async (item, send) => {
    sendArgs.push(typeof send)
    return origReconnect(item, send)
  }

  const replies = []
  const pluginInst = new PhiliaAdapter()
  pluginInst.e = { msg: "#Philia重连" }
  pluginInst.reply = msg => replies.push(msg)
  await pluginInst.Reconnect()

  assert.deepEqual(sendArgs, ["function", "function"])
  assert.equal(replies.length, 1)
  assert.match(replies[0], /重连完成/)
  assert.match(replies[0], /1\. 成功/)
  assert.match(replies[0], /2\. 成功/)
  await adapter.closeConnection(secondItem)
})

test("guoba.support.js exposes schemas, normalizes Socket paths, and hot-reloads connect diff cleanly", async t => {
  const { adapter, supportGuoba, normalizeConnectItem } = await loadPlugin(t)
  const guoba = supportGuoba()

  assert.equal(guoba.pluginInfo.name, "Philia-Plugin")
  const fields = guoba.configInfo.schemas.map(s => s.field)
  assert.deepEqual(fields, [
    "permission",
    "bot.cache_group_member",
    "bot.ignore_self",
    "bot.reconn_interval",
    "connect",
  ])
  const connectSubSchemas = guoba.configInfo.schemas.find(s => s.field === "connect").componentProps.schemas
  assert.ok(connectSubSchemas.some(s => s.field === "access_token"))

  // Path normalization matches Set() file:// rule for Socket Client
  assert.equal(
    normalizeConnectItem({ type: "Socket", role: "Client", path: "/tmp/custom.sock" }).path,
    "file:///tmp/custom.sock",
  )
  assert.equal(
    normalizeConnectItem({ type: "Socket", role: "Client", path: "tcp://127.0.0.1:2536" }).path,
    "tcp://127.0.0.1:2536",
  )

  const Result = {
    ok: (data, message) => ({ ok: true, data, message }),
    error: message => ({ ok: false, message }),
  }

  const s1 = { type: "Socket", role: "Server", path: "tcp://127.0.0.1:0", opts: options }
  const s2Path = await unusedTcpPath()
  const s2 = { type: "Socket", role: "Server", path: s2Path, name: "Second", opts: options }
  t.after(async () => {
    await adapter.closeConnection(s1)
    await adapter.closeConnection(s2)
  })

  // First save starts s1
  const res1 = await guoba.configInfo.setConfigData(
    {
      permission: "all",
      bot: { cache_group_member: true, ignore_self: true, reconn_interval: 8 },
      connect: [s1],
    },
    { Result },
  )
  assert.equal(res1.ok, true)
  assert.equal(adapter.servers.size, 1)
  assert.equal(guoba.configInfo.getConfigData().permission, "all")
  assert.equal(guoba.configInfo.getConfigData().bot.reconn_interval, 8)

  // Second save replaces s1 with s2 -> hot-closes s1 and starts s2
  const res2 = await guoba.configInfo.setConfigData(
    { connect: [{ ...s2, access_token: "tok-123" }] },
    { Result },
  )
  assert.equal(res2.ok, true)
  assert.equal(adapter.servers.size, 1)
  assert.equal(adapter.getConnectionInfo(s1).state, "离线")
  assert.equal(adapter.getConnectionInfo(s2).state, "在线")
  assert.equal(guoba.configInfo.getConfigData().connect[0].access_token, "tok-123")

  // Third save removes all -> hot-closes s2
  const res3 = await guoba.configInfo.setConfigData({ connect: [] }, { Result })
  assert.equal(res3.ok, true)
  assert.equal(adapter.servers.size, 0)
})

test("remote UIN switch cleans up old Bot[prevId]/Bot.uin and Server closeConnection cleans up Bot[id]/Bot.uin", async t => {
  const { adapter, botHost, events } = await loadPlugin(t)
  let currentUin = "uin-old"
  const fixture = implementation(t, "Socket", {
    getSelfInfo: () => ({ id: currentUin, name: "SwitchFixture" }),
  })
  await fixture.server.listen("tcp://127.0.0.1:0")
  const item = {
    type: "Socket",
    role: "Client",
    path: "tcp://127.0.0.1:" + fixture.listener().address().port,
    access_token: "secret-tok",
    opts: options,
  }

  t.after(() => adapter.closeConnection(item))

  await adapter.connect(item, () => {})
  const clientEntry = adapter.clients.get("Socket:Client:" + item.path)
  assert.match(clientEntry?.signature ?? "", /token=secret-tok/)
  assert.ok(botHost["uin-old"])
  assert.ok(botHost.uin.includes("uin-old"))

  // Simulate remote account switch on the same client connection
  const client = botHost["uin-old"].client
  currentUin = "uin-new"
  const connectedNew = wait(events, "connect.uin-new")
  await adapter.login(client, () => {}, false, "Socket:Client:" + item.path)
  await connectedNew
  assert.equal(botHost["uin-old"], undefined)
  assert.equal(botHost.uin.includes("uin-old"), false)
  assert.ok(botHost["uin-new"])
  assert.ok(botHost.uin.includes("uin-new"))

  await adapter.closeConnection(item)
  assert.equal(botHost["uin-new"], undefined)
  assert.equal(botHost.uin.includes("uin-new"), false)

  // Server role closeConnection cleans up connected Bot[id] and Bot.uin
  const serverItem = { type: "Socket", role: "Server", path: "tcp://127.0.0.1:0", opts: options }
  await adapter.connect(serverItem, () => {})
  const serverKey = "Socket:Server:" + serverItem.path
  const serverEntry = adapter.servers.get(serverKey)
  serverEntry.botIds.add("srv-bot-1")
  botHost["srv-bot-1"] = { client: { _botId: "srv-bot-1" } }
  botHost.uin.push("srv-bot-1")

  await adapter.closeConnection(serverItem)
  assert.equal(botHost["srv-bot-1"], undefined)
  assert.equal(botHost.uin.includes("srv-bot-1"), false)
})

