/**
 * dsh-path-tool — 为 DSH 的 shell 工具注入 PATH（Host 半边）。
 *
 * ## 背景
 *
 * 模型执行的 shell 命令需要两件事：找得到非默认 PATH 下的 CLI（macOS 上从
 * Finder/Dock 启动只继承 `/usr/bin:/bin:/usr/sbin:/sbin`，没有 `/opt/homebrew/bin`），
 * 以及写得了 workspace-write 沙盒之外的 Go 全局缓存。DSH 自身不去读用户的
 * shell 配置：
 *
 * - `dsh-app-boot` 的 `BOOTSTRAP_NAMES` 硬编码拒绝从 `.env` 设置 `PATH`；
 * - `ctx.shellEnv` 注册表只管 `DSH_*` 命名空间；
 * - shell 工具以 `bash -c` 非交互非登录方式执行，不会加载 `~/.zshenv`。
 *
 * 插件因此提供两项能力：PATH 注入与沙盒可写目录放宽。
 *
 * ## PATH 注入
 *
 * 包装 `ctx.shell` 实例（官方 profile 中由 `@deepseek-ai/dsh-bash-sandbox`
 * 提供 `SandboxBashExecutor`）的 `resolve` 与 `execute`。`execute(spec)` 是每个执行
 * 请求的唯一收口——前台、超时转后台与 `run_in_background` 三条路径都由
 * `dsh-tool-bash` 经 `ctx.shell.resolve()` 得到 spec 后再调用它——因此在
 * `spec.env.PATH` 注入即可覆盖默认值。`spec.env` 最终由 `ctx.subprocess`
 * 按 `${ENV_OVERRIDES, spec.env, spec.dshEnv}` 合并，故显式项生效。
 *
 * cordis 的 traceable 代理会把对 `ctx.shell.X` 的赋值落到真实 service 实例的
 * 自身属性上，因此 root、各 agent preset 子树与 `ctx.get('shell')` 看到的是同一份
 * 包装。
 *
 * 注意：**不能**通过重新 `provide` 一个同名 service 来替换 `ctx.shell`——cordis
 * 会抛 `service "shell" has been registered`；`ctx.isolate` 也只在本子树内生效，
 * 而 `tool-bash` 挂在 preset 子树里。
 *
 * ## 沙盒放宽
 *
 * 包装 `ctx.sandbox.confine()`，在 workspace-write 下把配置目录追加进后端
 * profile：macOS Seatbelt 追加 SBPL 允许规则，Linux bwrap 在 `--` 前追加
 * `--bind`，Landlock 回退追加 `--rw`（各后端形状见 `lib/sandbox.mjs`）。
 * 沙箱本体不变，只是可写集合变大；read-only 与 danger-full-access 不受影响。
 * 文件工具（dsh-fs-sandbox）的可写集合仍按原规则计算，本插件只放宽 shell。
 *
 * ## 图形配置界面
 *
 * settings 命名空间注册表已移除，自带页面的插件用 `configure({ auto: false })`
 * 声明并自行持久化。本插件因此：
 *
 * - 偏好存 `$DSH_HOME/dsh-path-tool/prefs.json`；
 * - 用 `ctx.webServer` 注册 `GET/PUT /dsh-path-tool/prefs`；
 * - 浏览器半边注册 `plugins.bundle.config`（key = npm 包名）与
 *   `plugins.row.config`（key = `<包名>#<行 id>`）。
 */
import { patchExecutor } from './lib/path.mjs'
import { DEFAULT_PREFS, ensureRoots, loadPrefs, savePrefs, sanitizePrefs } from './lib/prefs.mjs'
import { patchSandboxWrites } from './lib/sandbox.mjs'

export { parsePathEntries, composePath, patchExecutor } from './lib/path.mjs'
export { patchSandboxWrites, widen } from './lib/sandbox.mjs'

/** Cordis 插件名。 */
export const name = 'dsh-path-tool'

/**
 * 需要 webServer 注册偏好路由、shell 包装执行器注入 PATH。
 *
 * `sandbox` **不**放进这里：它是可选能力。若把它列为硬依赖而该服务在挂载时刻
 * 不可解析，整行会永不激活（连 PATH 注入也一起失效）。沙盒放宽改为经
 * `ctx.get('sandbox')` + `ctx.inject(['sandbox'], …)` 可选接入。
 */
export const inject = ['webServer', 'shell']

/** 偏好设置路由路径。 */
const PREFS_PATH = '/dsh-path-tool/prefs'

/** 请求体上限，防止异常请求占用内存。 */
const MAX_BODY_BYTES = 256 * 1024

/**
 * 发送 JSON 响应。
 * @param res - Node 响应对象。
 * @param body - 待序列化的响应体。
 * @param status - HTTP 状态码。
 */
function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/**
 * 挂载插件：注册偏好路由，并把 PATH 注入打进 shell 执行器。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  // 1. 偏好：内存中的权威副本；路由改写它并落盘，执行器每次执行时读取它。
  let prefs = loadPrefs()
  // 沙盒放宽是否已经挂到 ctx.sandbox 上；随 GET 返回，便于诊断「为什么没有生效」。
  let sandboxAttached = false
  // 沙盒后端只接受存在的路径，先把配置里的目录补齐（失败只在沙盒侧跳过）。
  const createdRoots = ensureRoots(prefs.sandboxRoots)
  if (createdRoots.length > 0) {
    ctx.logger?.info?.(`[dsh-path-tool] 已创建缺失的可写目录: ${createdRoots.join(', ')}`)
  }

  // 2. 声明本插件自带配置页面，禁用由 Config 自动生成的表单
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.settings
    if (settings === null || typeof settings !== 'object') return
    if (typeof settings.configure === 'function') {
      settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber))
    }
  })

  // 3. 偏好路由：GET 读取，PUT/POST 合并写入。
  //    注册直接在 apply 内完成（cordis 的 ctx.effect 同步执行），清理函数交回 effect。
  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: PREFS_PATH,
    // 偏好页只在已登录的 Web UI 内使用，显式声明需要认证准入。
    auth: 'required',
    handler: (req, res) => {
      if (req.method === 'PUT' || req.method === 'POST') {
        let body = ''
        let aborted = false
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > MAX_BODY_BYTES) {
            aborted = true
            req.destroy()
          }
        })
        req.on('end', () => {
          if (aborted) return
          try {
            const parsed = JSON.parse(body)
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('prefs 必须是对象')
            }
            prefs = sanitizePrefs({ ...prefs, ...parsed })
            const created = ensureRoots(prefs.sandboxRoots)
            if (created.length > 0) {
              ctx.logger?.info?.(`[dsh-path-tool] 已创建缺失的可写目录: ${created.join(', ')}`)
            }
            savePrefs(prefs)
            sendJson(res, { ok: true, prefs })
          } catch (error) {
            sendJson(res, { ok: false, error: String(error?.message ?? error) }, 400)
          }
        })
        req.on('error', () => {})
        return
      }
      // defaults 由 Host 生成：客户端「恢复默认」必须补当前平台的路径。
      sendJson(res, {
        ok: true,
        prefs,
        defaults: sanitizePrefs(DEFAULT_PREFS),
        status: { platform: process.platform, sandboxAttached }
      })
    }
  })
  ctx.effect(() => disposeRoute, 'dsh-path-tool: prefs route')
  ctx.logger?.info?.(`[dsh-path-tool] 已注册偏好路由 ${PREFS_PATH}`)

  // 4. PATH 注入：包装执行器；每次执行都读取上面那份内存偏好
  const restoreExecutor = patchExecutor(ctx.shell, () => prefs)
  if (restoreExecutor === undefined) {
    ctx.logger?.warn?.('[dsh-path-tool] ctx.shell 不支持 execute，PATH 注入未生效')
  } else {
    ctx.effect(() => restoreExecutor)
  }

  // 5. 沙盒放宽（可选能力）：workspace-write 下额外放行配置里的可写目录。
  //    用可选注入：沙盒服务此刻缺席也不会影响本行其余功能；它随后就绪时再接入。
  const attachSandbox = (sandboxCtx) => {
    const provider = sandboxCtx.sandbox ?? sandboxCtx.get?.('sandbox')
    const restore = patchSandboxWrites(provider, () => prefs.sandboxRoots)
    if (restore === undefined) {
      ctx.logger?.warn?.('[dsh-path-tool] ctx.sandbox 不可用，沙盒放宽未生效')
      return
    }
    sandboxAttached = true
    sandboxCtx.effect(() => () => {
      sandboxAttached = false
      restore()
    })
    ctx.logger?.info?.(`[dsh-path-tool] 已包装 ctx.sandbox.confine（${process.platform}）`)
  }
  const existingSandbox = ctx.get?.('sandbox')
  if (existingSandbox !== undefined && existingSandbox !== null) {
    attachSandbox({ sandbox: existingSandbox, effect: (fn) => ctx.effect(fn) })
  } else {
    ctx.inject(['sandbox'], attachSandbox)
  }

  // 6. 服务热重载会换新实例（新实例没有包装），需重新包装
  ctx.on('internal/service', (serviceName, value) => {
    if (value === undefined || value === null) return
    if (serviceName === 'shell') patchExecutor(value, () => prefs)
    else if (serviceName === 'sandbox') {
      const restore = patchSandboxWrites(value, () => prefs.sandboxRoots)
      if (restore !== undefined) sandboxAttached = true
    }
  })

  ctx.logger?.info?.(
    `[dsh-path-tool] PATH ${prefs.mode}: ${prefs.pathEntries.join(', ') || '(无条目，PATH 不变)'}`
  )
  ctx.logger?.info?.(
    `[dsh-path-tool] workspace-write 额外可写: ${prefs.sandboxRoots.join(', ') || '(无)'}`
  )
  ctx.logger?.info?.(`[dsh-path-tool] 平台 ${process.platform}，沙盒后端由 dsh-sandbox-local 选择`)
}
