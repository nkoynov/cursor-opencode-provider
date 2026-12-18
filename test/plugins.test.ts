import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { collectPlugins } from "../src/context/plugins.js"

describe("collectPlugins", () => {
  let root: string
  let prevXdgConfig: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "cursor-plugins-"))
    prevXdgConfig = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = path.join(root, "xdg")
  })

  afterEach(async () => {
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdgConfig
    await rm(root, { recursive: true, force: true })
  })

  async function localPlugin(name: string): Promise<string> {
    const dir = path.join(root, ".opencode", "plugins")
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${name}.js`)
    await writeFile(file, "export {}")
    return file
  }

  it("does not report an opt-out entry as a plugin", async () => {
    const plugins = await collectPlugins(root, {
      plugins: ["cursor-opencode-provider@0.8.0", "-opencode.provider.claude-context-caps"],
    })
    expect(plugins).toEqual([{ id: "cursor-opencode-provider@0.8.0", source: "npm" }])
  })

  it("reports ordinary entries in config order, then local plugins", async () => {
    const zeta = await localPlugin("zeta")
    const plugins = await collectPlugins(root, { plugin: ["b-plugin", "a-plugin"], plugins: ["c-plugin", "b-plugin"] })
    expect(plugins).toEqual([
      { id: "b-plugin", source: "npm" },
      { id: "a-plugin", source: "npm" },
      { id: "c-plugin", source: "npm" },
      { id: "zeta", source: "local", path: zeta },
    ])
  })

  it("drops plugins an opt-out disables, as OpenCode applies them in order", async () => {
    await localPlugin("zeta")
    const plugins = await collectPlugins(root, {
      plugins: ["foo", "acme.one", "-foo", "-acme.*", "-zeta", "bar", "-baz", "baz"],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["bar", "baz"])
  })

  it("re-enables a disabled plugin named again after its opt-out", async () => {
    await localPlugin("zeta")
    const plugins = await collectPlugins(root, { plugins: ["foo", "-*", "foo", "bar"] })
    expect(plugins).toEqual([
      { id: "foo", source: "npm" },
      { id: "bar", source: "npm" },
    ])
  })

  it("does not report built-in plugin selectors as packages", async () => {
    const plugins = await collectPlugins(root, {
      plugins: ["*", "opencode.*", "opencode.provider.claude-context-caps", "-", "real-plugin"],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["real-plugin"])
  })

  it("reports the package of an entry given with options", async () => {
    const plugins = await collectPlugins(root, {
      plugin: [["legacy-plugin", { level: 1 }]],
      plugins: [{ package: "native-plugin", options: { level: 2 } }, { options: {} }, 42],
    })
    expect(plugins.map((plugin) => plugin.id)).toEqual(["legacy-plugin", "native-plugin"])
  })
})
