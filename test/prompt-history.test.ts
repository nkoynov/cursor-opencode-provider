import { describe, it, expect, afterEach } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import {
  buildOpenCodeInteractionGuidance,
  estimateTokens,
  extractPromptHistory,
  groundCheckpointTurnText,
} from "../src/language-model.js"
import { buildSeedConversationState, seedHistoryParts } from "../src/protocol/request.js"
import { resetHostAgentModeSwitchForTests, setHostAgentModeSwitch } from "../src/host-agent-mode.js"
import { decodeMessage } from "../src/protocol/messages.js"

describe("estimateTokens", () => {
  it("ceil-divides by 4", () => {
    expect(estimateTokens(0)).toBe(0)
    expect(estimateTokens(1)).toBe(1)
    expect(estimateTokens(4)).toBe(1)
    expect(estimateTokens(5)).toBe(2)
  })
})

describe("buildOpenCodeInteractionGuidance", () => {
  it("makes tool-less input a text-only task even when a previous catalog exists", () => {
    const cases = [false, true].flatMap(isCompaction =>
      [[], [{ name: "read" }, { name: "question" }]].map(tools => ({ isCompaction, tools })),
    )
    expect(cases.map(({ isCompaction, tools }) => {
      const guidance = buildOpenCodeInteractionGuidance(tools, isCompaction, "/workspace", { allowTools: false })!
      return {
        isCompaction,
        tools: tools.map(tool => tool.name),
        textOnly: guidance.includes("text output only"),
        discovery: guidance.includes("dynamic tool discovery"),
        material: guidance.includes("material to process, not work to execute"),
        listedTool: guidance.includes("call a listed tool"),
        createPlan: guidance.includes("CreatePlan is accepted"),
      }
    })).toEqual(cases.map(({ isCompaction, tools }) => ({
      isCompaction,
      tools: tools.map(tool => tool.name),
      textOnly: true,
      discovery: true,
      material: true,
      listedTool: false,
      createPlan: false,
    })))
  })
  it("redirects questions and planning only to tools advertised this turn", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "question" },
      { name: "todowrite" },
      { name: "todoread" },
    ], false, "/workspace/project")
    expect(guidance).toContain("use Cursor-native AskQuestion; the provider asks it through the OpenCode `question` tool")
    expect(guidance).toContain("OpenCode `todowrite` / `todoread`")
    expect(guidance).toContain("do not use Cursor TodoWrite")
    expect(guidance).toContain("do not narrate Cursor-vs-OpenCode todo-tool differences")
    expect(guidance).not.toContain("opencode-todowrite")
    expect(guidance).not.toContain("TodoRead is missing")
    expect(guidance).toContain("Cursor-native CreatePlan is accepted as a Cursor interaction")
    expect(guidance).toContain("Call a supplied top-level function directly with its schema and never look it up")
    expect(guidance).toContain("Routes are per tool and per turn: one tool's route says nothing about another's, and a mode switch can change them")
    expect(guidance).toContain("Look up a tool only in the turn that invokes it")
    expect(guidance).toContain("invoke it through CallDynamicTool using the discovered `namespace`, `toolName` and `arguments`")
    expect(guidance).not.toContain("not in the OpenCode list")
    expect(guidance).toContain("Do not narrate that CreatePlan is missing")
    expect(guidance).toContain("Emit the actual tool call")
    expect(guidance).toContain("`namespace` and `toolName` FIRST, before `arguments`")
    expect(guidance).toContain("All three are required outer fields")
    expect(guidance).toContain("on every invocation including each parallel call")
    expect(guidance).not.toContain("`plan_enter`")
    expect(guidance).not.toContain("`webfetch`")
  })

  it("says background shells report back wherever a shell tool is advertised", () => {
    const line = "Background shells report back"
    expect(buildOpenCodeInteractionGuidance([{ name: "shell" }], false, "/workspace")).toContain(line)
    expect(buildOpenCodeInteractionGuidance([{ name: "read" }], false, "/workspace")).not.toContain(line)
  })

  it("gates native question and helper guidance independently by the canonical catalog", () => {
    const cases = [false, true].flatMap(question =>
      [undefined, "task", "subagent"].map(executor => ({ question, executor })),
    )
    expect(cases.map(({ question, executor }) => {
      const tools = [
        { name: "read" },
        ...(question ? [{ name: "question" }] : []),
        ...(executor ? [{ name: executor }] : []),
      ]
      const guidance = buildOpenCodeInteractionGuidance(tools, false, "/workspace")!
      const bridgeList = question ? "AskQuestion, SwitchMode, CreatePlan" : "SwitchMode, CreatePlan"
      return {
        question,
        executor: executor ?? null,
        bridge: guidance.includes(`Bridged Cursor interactions named below (${bridgeList})`),
        askBlocked: guidance.includes("Cursor-native AskQuestion cannot reach the user"),
        taskBlocked: guidance.includes("Do not invoke Cursor-native Task"),
        executorRoute: executor ? guidance.includes(`executed through OpenCode \`${executor}\``) : !guidance.includes("executed through OpenCode"),
        permitted: executor
          ? guidance.includes("requests are permitted because a compatible host executor is listed")
          : !guidance.includes("requests are permitted"),
      }
    })).toEqual(cases.map(({ question, executor }) => ({
      question,
      executor: executor ?? null,
      bridge: true,
      askBlocked: !question,
      taskBlocked: !executor,
      executorRoute: true,
      permitted: true,
    })))
  })

  describe("plan entry without plan_enter", () => {
    afterEach(() => resetHostAgentModeSwitchForTests())
    const tools = [{ name: "question" }, { name: "read" }]

    it("invokes dynamically advertised SwitchMode instead of inventing a top-level function", () => {
      const guidance = buildOpenCodeInteractionGuidance(tools, false, "/workspace/project")!
      expect(guidance).toContain("call the Cursor-native SwitchMode tool with target_mode_id `plan`")
      expect(guidance).toContain("call CallDynamicTool with namespace `cursor`, toolName `SwitchMode`, and arguments containing target_mode_id `plan`")
      expect(guidance).toContain("A returned schema does not install a new top-level function")
      expect(guidance).toContain("Never invent a direct function call absent from the supplied definitions")
      expect(guidance).toContain("Discovery alone does not switch modes")
      expect(guidance).not.toContain("not in the OpenCode list")
      expect(guidance).not.toContain("Do not send either tool through CallDynamicTool")
      expect(guidance).not.toContain("moves the session to its `plan` agent")
    })

    it("says the plan agent continues the turn when the host switch resumes it", () => {
      setHostAgentModeSwitch(() => {}, { resumesTurn: true })
      const guidance = buildOpenCodeInteractionGuidance(tools, false, "/workspace/project")!
      expect(guidance).toContain("moves the session to its `plan` agent when this turn ends and continues there")
      expect(guidance).toContain("make no further tool calls and end this turn")
      expect(guidance).toContain("CreatePlan only in that next plan turn")
      expect(guidance).toContain("This completed handoff takes precedence over progress/tool instructions")
      expect(guidance).not.toContain("Raise it normally")
      expect(guidance).not.toContain("then keep investigating")
    })

    it("records CreatePlan in the SwitchMode turn when the host only switches agents", () => {
      setHostAgentModeSwitch(() => {})
      const guidance = buildOpenCodeInteractionGuidance(tools, false, "/workspace/project")!
      expect(guidance).toContain("record the plan with CreatePlan in this same turn")
      expect(guidance).toContain("will not start a later plan turn")
      expect(guidance).not.toContain("end the turn after the switch")
      expect(guidance).not.toContain("the next turn runs under the plan agent")
      const switchInstruction = guidance.split("\n").find(line => line.startsWith("- To enter plan mode,"))
      expect(switchInstruction).toBeDefined()
      expect(switchInstruction).not.toContain("make no further tool calls")
      const refusalInstruction = guidance.split("\n").find(line => line.startsWith("- An explicit No or dismissal"))
      expect(refusalInstruction).toContain("make no further tool calls")
      expect(refusalInstruction).toContain("wait for a new human message")
      expect(refusalInstruction).toContain("Typed freeform feedback")
      expect(refusalInstruction).toContain("revise the plan in this same turn")
      expect(guidance).not.toContain("Planning sequence:")
      expect(guidance).not.toContain("This completed handoff takes precedence")
    })
  })

  it("tells a staged plan to follow the host approval call", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "cursor_plan_stage" },
      { name: "plan_enter" },
      { name: "plan_exit" },
      { name: "write" },
    ], false, "/workspace/project")
    expect(guidance).toContain("waits for the host plan review")
    expect(guidance).toContain("Do not call `plan_exit` to submit or skip")
    expect(guidance).not.toContain("handles execution approval")
  })

  it("uses native plan tools and collision-safe custom web aliases", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "plan_enter" },
      { name: "plan_exit" },
      { name: "custom_websearch" },
      { name: "custom_webfetch" },
    ], false, "/workspace/project")
    expect(guidance).toContain("OpenCode `plan_enter` tool")
    expect(guidance).toContain("use Cursor-native SwitchMode with target plan or spec")
    expect(guidance).toContain("OpenCode `plan_exit` tool")
    expect(guidance).toContain("use Cursor-native SwitchMode with any non-plan target")
    expect(guidance).toContain("Cursor-native CreatePlan is accepted as a Cursor interaction")
    expect(guidance).toContain("`custom_websearch`")
    expect(guidance).toContain("`custom_webfetch`")
    expect(guidance).not.toContain("OpenCode `custom_web")
    expect(guidance).not.toContain("`todowrite`")
    // Without `question`, native AskQuestion is unavailable rather than bridged.
    expect(guidance).not.toContain("OpenCode `question` tool")
  })

  it("prefers OpenCode todos even when plan_enter is also advertised", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "plan_enter" },
      { name: "todowrite" },
      { name: "todoread" },
    ], false, "/workspace/project")
    expect(guidance).toContain("OpenCode `plan_enter` tool")
    expect(guidance).toContain("OpenCode `todowrite` / `todoread`")
    expect(guidance).toContain("do not use Cursor TodoWrite")
    expect(guidance).toContain("do not narrate Cursor-vs-OpenCode todo-tool differences")
  })

  it("does not alter compaction and clarifies bridged interactions are not MCP tools", () => {
    expect(buildOpenCodeInteractionGuidance([
      { name: "question" },
    ], true, "/workspace/project")).toBeUndefined()
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "bash" },
      { name: "read" },
    ], false, "/workspace/project")
    expect(guidance).toContain("- Through Cursor's native tools: `bash` (Shell), `read` (Read).")
    expect(guidance).toContain("Use only these host tools, each through its route above")
    expect(guidance).toContain("not an OpenCode or MCP catalog tool")
    expect(guidance).toContain("do not narrate that they are missing")
    expect(guidance).toContain("without claiming a missing MCP tool")
    expect(guidance).toContain("File/search/list tools do not execute `command`")
    expect(guidance).not.toContain("OpenCode `question` tool")
    expect(buildOpenCodeInteractionGuidance([], false, "/workspace/project")).toBeUndefined()
  })

  it("requires absolute path arguments when the host file tools use path", () => {
    const opencode2 = buildOpenCodeInteractionGuidance([
      {
        name: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
      { name: "shell" },
    ], false, "/workspace/project")
    expect(opencode2).toContain("take `path` as an absolute path")
    expect(opencode2).toContain("do not invent a different absolute prefix")

    const classic = buildOpenCodeInteractionGuidance([
      {
        name: "read",
        inputSchema: { type: "object", properties: { filePath: { type: "string" } } },
      },
      { name: "bash" },
    ], false, "/workspace/project")
    expect(classic).not.toContain("take `path` as an absolute path")
    const shared = [
      "including SwitchMode, CreatePlan and GenerateImage",
      "Call a supplied top-level function directly with its schema",
      "dynamically advertised Cursor tools need the same CallDynamicTool envelope",
      "SwitchMode requires `target_mode_id`",
      "invoke the tool and wait for its actual result instead of reporting it unavailable",
    ]
    const retired = "Native Cursor tools use their own schemas, not the CallDynamicTool envelope"
    expect([opencode2, classic].map((guidance, index) => {
      const text = guidance ?? ""
      return {
        index,
        present: shared.filter(phrase => !text.includes(phrase)),
        retired: text.includes(retired),
      }
    })).toEqual([
      { index: 0, present: [], retired: false },
      { index: 1, present: [], retired: false },
    ])
  })

  it("anchors paths to the exact workspace root", () => {
    const workspaceRoot = "/workspace/project “quoted”\nline"
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "bash" },
    ], false, workspaceRoot)

    expect(guidance).toContain(`Workspace root: ${JSON.stringify(workspaceRoot)}.`)
    expect(guidance).toContain("never invent an absolute prefix")
    expect(guidance).toContain("verify uncertain paths")
  })

  it("distinguishes OpenCode execute Code Mode from the shell tool", () => {
    const withShell = buildOpenCodeInteractionGuidance([
      { name: "execute" },
      { name: "shell" },
      { name: "read" },
    ], false, "/workspace/project")
    expect(withShell).toContain("OpenCode `execute` is Code Mode JavaScript (`code`), called through CallDynamicTool (namespace `opencode`); it is not a shell.")
    expect(withShell).toContain("For OS commands, use Cursor Shell (OpenCode `shell`).")
    expect(withShell).toContain("Do not pass `command` to `execute`")
    expect(withShell).toContain("Call each host tool listed above through its route there, even when a server instruction says to reach it through `execute`")
    expect(withShell).not.toContain("by their own names")
    expect(withShell).toContain("Use `execute` only for tools that appear in the host Code Mode catalog")
    expect(withShell).toContain("exact paths and signatures from that catalog or its `search` function")
    expect(withShell).toContain("call `execute` with `{ code }`")
    expect(withShell).not.toContain("including MCP server tools")

    const withBash = buildOpenCodeInteractionGuidance([
      { name: "execute" },
      { name: "bash" },
    ], false, "/workspace/project")
    expect(withBash).toContain("For OS commands, use Cursor Shell (OpenCode `bash`).")

    const withBoth = buildOpenCodeInteractionGuidance([
      { name: "execute" },
      { name: "shell" },
      { name: "bash" },
    ], false, "/workspace/project")
    expect(withBoth).toContain("For OS commands, use Cursor Shell (OpenCode `bash`).")

    const executeOnly = buildOpenCodeInteractionGuidance([
      { name: "execute" },
    ], false, "/workspace/project")
    expect(executeOnly).toContain("Do not pass `command` to `execute`")
    expect(executeOnly).not.toContain("Cursor Shell")
    expect(executeOnly).toContain("host Code Mode catalog")
    expect(executeOnly).toContain("GetDynamicTools")
    expect(executeOnly).toContain('"namespace":"opencode","toolName":"execute"')
    expect(executeOnly).toContain('"arguments":{"code":')
    expect(executeOnly).toContain("return search(")

    const withoutExecute = buildOpenCodeInteractionGuidance([
      { name: "shell" },
    ], false, "/workspace/project")
    expect(withoutExecute).not.toContain("host Code Mode catalog")
    expect(withoutExecute).not.toContain('"toolName":"execute"')
  })

  it("prefers edit and write over shell file mutation", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "bash" },
      { name: "edit" },
      { name: "write" },
    ], false, "/workspace/project")

    expect(guidance).toContain("use Cursor StrReplace (OpenCode `edit`) for targeted changes")
    expect(guidance).toContain("Cursor Write (OpenCode `write`) to create files")
    expect(guidance).toContain("do not use shell, Python, or heredocs")
    expect(guidance).toContain("Never use a read result as complete file content")
    expect(guidance).toContain("output is capped, partial")
  })

  it("documents Cursor-native Task subtype mapping when subagents are advertised", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      {
        name: "task",
        inputSchema: {
          properties: {
            subagent_type: { enum: ["general", "explore", "scout"] },
          },
        },
      },
    ], false, "/workspace/project")

    expect(guidance).toContain("Native Cursor Task/subagent requests are executed through OpenCode `task`")
    expect(guidance).toContain("`generalPurpose`")
    expect(guidance).toContain("`bugbot`, `security-review`, and `explore` select host `explore`")
    expect(guidance).toContain("Host `scout` is available")
    expect(guidance).toContain("local repository discovery still uses `bugbot`/`explore`")
  })

  it("documents Cursor-native Task routing through OpenCode 2 subagent", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      {
        name: "subagent",
        description: "Available subagents: - explore: Fast. - general: General-purpose.",
        inputSchema: {
          properties: {
            agent: { type: "string" },
          },
        },
      },
    ], false, "/workspace/project")

    expect(guidance).toContain("Native Cursor Task/subagent requests are executed through OpenCode `subagent`")
    expect(guidance).toContain("Spawnable host agents this turn: `explore`, `general`.")
    expect(guidance).not.toContain("OpenCode `task`")
  })

  it.each([
    ["OpenCode 1.x", "apply_patch", "bash"],
    ["OpenCode 2", "patch", "shell"],
  ] as const)("names %s's `%s` as the file tool on a GPT catalog", (_host, patchTool, shell) => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: patchTool },
      { name: "read" },
      { name: shell },
    ], false, "/workspace/project")!
    expect(guidance).toContain(`\`${patchTool}\` (StrReplace, Write)`)
    expect(guidance).toContain(`use Cursor StrReplace and Write; the provider converts them to OpenCode \`${patchTool}\` automatically`)
    expect(guidance).toContain("make a targeted edit/patch from complete context")
  })

  it("routes advertised skill and MCP tools through the dynamic catalog (issue #29)", () => {
    const withBoth = buildOpenCodeInteractionGuidance([
      { name: "skill" },
      { name: "context7_resolve-library-id" },
      { name: "context7_query-docs" },
      { name: "codesearch_find" },
      { name: "apply_patch" },
      { name: "read" },
      { name: "grep" },
    ], false, "/workspace/project", { knownMcpServers: ["context7", "codesearch"] })
    expect(withBoth).toContain("`skill`")
    expect(withBoth).toContain("MCP servers such as `context7`, `codesearch`")
    expect(withBoth).toContain("GetDynamicTools / CallDynamicTool")
    expect(withBoth).toContain("before Grep/Shell fallbacks")
    expect(withBoth).toContain("Do not narrate that they are unavailable")

    const skillOnly = buildOpenCodeInteractionGuidance([
      { name: "skill" },
      { name: "read" },
    ], false, "/workspace/project")
    expect(skillOnly).toContain("including `skill`")
    expect(skillOnly).not.toContain("MCP servers such as")

    const withoutExtras = buildOpenCodeInteractionGuidance([
      { name: "read" },
      { name: "grep" },
      { name: "custom_websearch" },
    ], false, "/workspace/project")
    expect(withoutExtras).not.toContain("GetDynamicTools / CallDynamicTool")

    const unconfigured = buildOpenCodeInteractionGuidance([
      { name: "context7_query-docs" },
      { name: "read" },
    ], false, "/workspace/project")
    expect(unconfigured).not.toContain("GetDynamicTools / CallDynamicTool")

    // Collision-safe aliases keep the OpenCode id on sourceName; guidance must
    // still resolve the configured MCP server from that id, not the alias.
    const aliased = buildOpenCodeInteractionGuidance([
      { name: "custom_docs", sourceName: "context7_query-docs" },
      { name: "read" },
    ], false, "/workspace/project", { knownMcpServers: ["context7"] })
    expect(aliased).toContain("MCP servers such as `context7`")
    expect(aliased).toContain("GetDynamicTools / CallDynamicTool")
  })

  it("never presents a dynamic-catalog tool as a top-level tool", () => {
    const tools = [
      { name: "edit" },
      { name: "execute" },
      { name: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "shell" },
      { name: "skill" },
      { name: "t3-code-abc_t3_thread_read" },
      { name: "linear_list_issues" },
      { name: "todowrite" },
      { name: "custom_websearch", sourceName: "websearch" },
      { name: "custom_webfetch", sourceName: "webfetch" },
      { name: "write" },
    ]
    const guidance = buildOpenCodeInteractionGuidance(tools, false, "/workspace/project", {
      knownMcpServers: ["servers"],
    })!
    expect(guidance).not.toContain("direct tools")
    expect(guidance).not.toContain("direct list")
    expect(guidance).toContain("None of these names is a Cursor top-level tool, so never call one by its own name as a top-level tool:")
    expect(guidance).toContain("- Through Cursor's native tools: `edit` (StrReplace), `read` (Read), `shell` (Shell), `write` (Write).")
    expect(guidance).toContain(
      "- Through CallDynamicTool with namespace `opencode` and the tool name shown: `execute`, `skill`, " +
        "`t3-code-abc_t3_thread_read`, `linear_list_issues`, `todowrite`, `custom_websearch`, `custom_webfetch`.",
    )
    expect(guidance).toContain("call OpenCode `todowrite` through CallDynamicTool (namespace `opencode`); do not use Cursor TodoWrite")
    expect(guidance).toContain("call `custom_websearch` through CallDynamicTool (namespace `opencode`); do not use Cursor's native WebSearch")
    expect(guidance).toContain("call `custom_webfetch` through CallDynamicTool (namespace `opencode`); do not use Cursor's native WebFetch")
    expect(buildOpenCodeInteractionGuidance(tools, false, "/workspace/project", { knownMcpServers: ["servers"] })).toBe(guidance)
  })

  describe("web pages when the host has no webfetch", () => {
    // OpenCode 2.7.0 `codemode/tool.ts`, `description`. 2.6.7's plain form is the same as 2.7.0's with `fetch`.
    const plain = "Run JavaScript in a confined Code Mode runtime to script tool calls and HTTP requests and compose their results.\nUse `fetch` for HTTP requests. Imports, direct filesystem access, and timers (`setTimeout`, sleep) aren't available; all other external access goes through `tools`."
    const full = "Use `fetch` for HTTP requests, and `file(path)` instead of Node's `fs`. Imports and timers (`setTimeout`, sleep) aren't available; all other external access goes through `tools`."
    const denied = "HTTP `fetch` is denied by permission policy. Imports, direct filesystem access, and timers (`setTimeout`, sleep) aren't available; all other external access goes through `tools`."
    const guide = (description: string | undefined, hostWithoutWebfetch: boolean, ...extra: Array<{ name: string; sourceName?: string }>) =>
      buildOpenCodeInteractionGuidance([{ name: "read" }, { name: "execute", description }, ...extra], false, "/workspace/project",
        hostWithoutWebfetch ? { executeWithoutWebfetch: description } : {})!

    it("names fetch() inside execute instead of Cursor's WebFetch", () => {
      const line = guide(plain, true, { name: "shell" }).split("\n").find((text) => text.includes("WebFetch"))!
      expect(line).toStartWith("- To read a known URL, use `fetch(url)` inside OpenCode `execute` through CallDynamicTool (namespace `opencode`); do not use Cursor's native WebFetch interaction")
      expect(line).toContain("return only the part you need from a large page")
      expect(line).toContain("to a file with a shell command instead of returning it.")
      expect(guide(full, true, { name: "shell" })).toContain("to a file with `await file(path).write(await fetch(url))` instead of returning it.")
      expect(guide(plain, true)).not.toContain("to a file with")
    })

    it("says nothing of it when execute may not fetch, another tool does, or there is no execute", () => {
      for (const text of [
        guide(denied, true, { name: "shell" }), guide(undefined, true),
        buildOpenCodeInteractionGuidance([{ name: "read" }], false, "/workspace/project", { executeWithoutWebfetch: plain })!,
      ]) expect(text).not.toContain("WebFetch")
      const own = guide(plain, true, { name: "custom_webfetch", sourceName: "docs_web_fetch" })
      expect(own).toContain("- To fetch a known URL, call `custom_webfetch`")
      expect(own).not.toContain("fetch(url)")
    })

    it("leaves the text as it was on a host that has webfetch, also for an agent that may not use it", () => {
      for (const extra of [[], [{ name: "custom_webfetch", sourceName: "webfetch" }]]) {
        expect(guide(plain, false, ...extra)).toBe(guide(undefined, false, ...extra))
        expect(guide(plain, false, ...extra)).not.toContain("fetch(url)")
      }
    })
  })

  it("names the Cursor tool for every bridged host tool it tells the model to use", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "question" },
      { name: "plan_enter" },
      { name: "plan_exit" },
      { name: "cursor_plan_stage" },
      { name: "apply_patch" },
      { name: "read" },
      { name: "execute" },
      { name: "shell" },
    ], false, "/workspace/project")!
    expect(guidance).not.toMatch(/call (the )?OpenCode `(question|plan_enter|plan_exit|shell|bash|edit|write|apply_patch)`/)
    expect(guidance).not.toMatch(/[Uu]se OpenCode `/)
    expect(guidance).toContain("- Through Cursor's native tools: `question` (AskQuestion), `plan_enter` (SwitchMode), `plan_exit` (SwitchMode), `apply_patch` (StrReplace, Write), `read` (Read), `shell` (Shell).")
    expect(guidance).toContain("namespace `opencode` and the tool name shown: `cursor_plan_stage`, `execute`.")
    expect(guidance).toContain("use Cursor StrReplace and Write; the provider converts them to OpenCode `apply_patch` automatically")
    expect(guidance).toContain("How to reach host tools and bridged Cursor interactions this turn:")
  })

  it("routes Cursor StrReplace and Write to OpenCode 2's `patch` on a GPT catalog", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "patch" },
      { name: "read" },
      { name: "shell" },
    ], false, "/workspace/project")!
    expect(guidance).toContain("`patch` (StrReplace, Write)")
    expect(guidance).toContain("use Cursor StrReplace and Write; the provider converts them to OpenCode `patch` automatically")
    expect(guidance).toContain("make a targeted edit/patch from complete context")
  })

  it("names a configured MCP server's namespace and bare tool names", () => {
    const guidance = buildOpenCodeInteractionGuidance([
      { name: "read" },
      { name: "context7_query-docs" },
      { name: "custom_list_mcp_resources" },
    ], false, "/workspace/project", { knownMcpServers: ["context7"] })!
    expect(guidance).toContain("- Through CallDynamicTool with namespace `context7` and the tool name shown: `query-docs`.")
    expect(guidance).toContain("call `custom_list_mcp_resources` through CallDynamicTool (namespace `opencode`)")
  })
})

describe("extractPromptHistory", () => {
  it("keeps prior turns without system messages and drops the trailing live user message", () => {
    const history = extractPromptHistory([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "Update the anchored summary" },
    ] as LanguageModelV3CallOptions["prompt"])
    expect(history).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ])
  })

  it("leaves out every message of the Run's user turn", () => {
    const history = extractPromptHistory([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "Is the build green?" }] },
      { role: "user", content: [{ type: "text", text: '<background-result kind="shell" id="sh_1" state="completed" command="make">\nok\n</background-result>' }] },
    ] as LanguageModelV3CallOptions["prompt"], { liveTurnStart: 2 })
    expect(history).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ])
  })

  const toolHistoryPrompt = [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking the debug log and recent tool-call behavior." },
          { type: "tool-call", toolCallId: "1", toolName: "bash", input: "{}" },
          { type: "tool-call", toolCallId: "2", toolName: "grep", input: "{}" },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "1", toolName: "bash", output: { type: "text", value: "ACTUAL DEBUG LOG OUTPUT" } },
          { type: "tool-result", toolCallId: "2", toolName: "grep", output: { type: "error-text", value: "ACTUAL GREP ERROR" } },
        ],
      },
      { role: "user", content: "Continue" },
    ] as LanguageModelV3CallOptions["prompt"]

  it("omits historical tool results from normal rebases", () => {
    const history = extractPromptHistory(toolHistoryPrompt)
    expect(history).toEqual([
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: "Checking the debug log and recent tool-call behavior.",
      },
    ])
    expect(JSON.stringify(history)).not.toContain("Tool result")
    expect(JSON.stringify(history)).not.toContain("ACTUAL DEBUG LOG OUTPUT")
  })

  it("keeps compaction tool evidence as OpenCode host observations", () => {
    const history = extractPromptHistory(toolHistoryPrompt, { toolResults: "all" })
    expect(history).toEqual([
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: "Checking the debug log and recent tool-call behavior.\n[called bash] {}\n[called grep] {}",
      },
      {
        role: "user",
        content:
          'OpenCode host observation {"source":"opencode-tool","tool":"bash","callId":"1","status":"completed"}:\n' +
          "ACTUAL DEBUG LOG OUTPUT\n\n" +
          'OpenCode host observation {"source":"opencode-tool","tool":"grep","callId":"2","status":"error"}:\n' +
          "ACTUAL GREP ERROR",
      },
    ])
    expect(history[2]?.content).not.toContain("Tool result")
  })

  it("keeps the results of every step when an interrupted continuation is rebuilt", () => {
    const history = extractPromptHistory([
      ...toolHistoryPrompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "3", toolName: "read", input: "{}" }],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "3", toolName: "read", output: { type: "text", value: "LATEST FILE" } },
        ],
      },
    ] as LanguageModelV3CallOptions["prompt"], { preserveTrailingUser: true, toolResults: "all" })
    const text = JSON.stringify(history)
    for (const result of ["ACTUAL DEBUG LOG OUTPUT", "ACTUAL GREP ERROR", "LATEST FILE"]) {
      expect(text.split(result)).toHaveLength(2)
    }
    // Fork: the call has an assistant entry of its own, between the request and its result.
    expect(history.at(-1)).toEqual({
      role: "user",
      content: 'OpenCode host observation {"source":"opencode-tool","tool":"read","callId":"3","status":"completed"}:\nLATEST FILE',
    })
  })

  it("keeps every call input and result whole for a transcript", () => {
    const long = "x".repeat(10_000)
    const prompt = [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running it." },
          { type: "tool-call", toolCallId: "1", toolName: "shell", input: { command: "echo charlie > third.txt" } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "1", toolName: "shell", output: { type: "text", value: long } }],
      },
      { role: "assistant", content: [{ type: "text", text: "DONE" }] },
      { role: "user", content: "Read it" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "2", toolName: "read", input: "{\"path\":\"third.txt\"}" }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "2", toolName: "read", output: { type: "text", value: long } }],
      },
    ] as LanguageModelV3CallOptions["prompt"]

    const history = extractPromptHistory(prompt, { preserveTrailingUser: true, toolResults: "transcript" })
    expect(history[1]).toEqual({
      role: "assistant",
      content: 'Running it.\n[called shell] {"command":"echo charlie > third.txt"}',
    })
    expect(history[2]!.content.endsWith(`:\n${long}`)).toBe(true)
    expect(history[3]).toEqual({ role: "assistant", content: "DONE" })
    expect(history.at(-2)).toEqual({ role: "assistant", content: '[called read] {"path":"third.txt"}' })
    expect(history.at(-1)!.content.endsWith(`:\n${long}`)).toBe(true)
  })

  it("leaves the live user turn out of the history, but not out of a rebased Run's", () => {
    const prompt = [
      { role: "user", content: [{ type: "text", text: "Read the notes" }] },
      { role: "assistant", content: [{ type: "text", text: "One mentions a zebra. And 17 * 23 = 391." }] },
      { role: "user", content: [{ type: "text", text: "Also, what is 17 * 23?" }] },
      { role: "user", content: [{ type: "text", text: "<system-update>\nSkill repro is available.\n</system-update>" }] },
    ] as LanguageModelV3CallOptions["prompt"]

    const fresh = extractPromptHistory(prompt, { toolResults: "transcript", liveTurnStart: 2 })
    expect(fresh.map((entry) => entry.content)).toEqual(["Read the notes", "One mentions a zebra. And 17 * 23 = 391."])

    const rebased = extractPromptHistory(prompt, { preserveTrailingUser: true, toolResults: "transcript", liveTurnStart: 2 })
    expect(rebased.find((entry) => entry.content === "Also, what is 17 * 23?")).toBeDefined()
    expect(rebased.at(-1)?.content).toContain("Skill repro is available.")
  })
})

describe("seed history", () => {
  it("leaves the seed ConversationStateStructure empty", () => {
    const cs = decodeMessage<any>("ConversationStateStructure", buildSeedConversationState())
    expect(cs.root_prompt_messages_json ?? []).toEqual([])
    expect(cs.turns ?? []).toEqual([])
  })

  it("renders history as earlier user turns", () => {
    expect(seedHistoryParts([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ])).toEqual([
      "[Earlier conversation, part 1 of 2]\n<conversation_history>\n<user>\nhi\n</user>\n</conversation_history>",
      "[Earlier conversation, part 2 of 2]\n<conversation_history>\n<assistant>\nhello\n</assistant>\n</conversation_history>",
    ])
  })

  it("returns no parts without usable history", () => {
    expect(seedHistoryParts(undefined)).toEqual([])
    expect(seedHistoryParts([{ role: "user", content: "" }])).toEqual([])
  })

  it("escapes closing tags so a message cannot end its block", () => {
    const [text] = seedHistoryParts([
      { role: "assistant", content: "a </assistant> b </USER> c </conversation_history> d </other>" },
    ])
    expect(text).toContain("a <\\/assistant> b <\\/USER> c <\\/conversation_history> d </other>")
    expect(text!.match(/<\/assistant>/g)).toHaveLength(1)
    expect(text!.match(/<\/conversation_history>/g)).toHaveLength(1)
  })
})

describe("groundCheckpointTurnText", () => {
  const root = "/workspace/project"
  const pathTools = [{
    name: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  }]
  const filePathTools = [
    {
      name: "read",
      inputSchema: { type: "object", properties: { filePath: { type: "string" } } },
    },
    { name: "bash" },
  ]

  it("leaves a fresh turn unchanged", () => {
    expect(groundCheckpointTurnText("fix it", false, root, pathTools)).toBe("fix it")
  })

  it("restates the root on a checkpoint and requires path only for that dialect", () => {
    const grounded = groundCheckpointTurnText("fix it", true, root, pathTools)
    expect(grounded.startsWith("fix it\n\nWorkspace root:")).toBe(true)
    expect(grounded).toContain(JSON.stringify(root))
    expect(grounded).toContain("take `path` as an absolute path")
    expect(grounded).toContain("never invent an absolute prefix")
    expect(groundCheckpointTurnText(grounded, true, "/other", pathTools)).toBe(grounded)

    const classic = groundCheckpointTurnText("fix it", true, root, filePathTools)
    expect(classic).toContain("Workspace root:")
    expect(classic).not.toContain("take `path` as an absolute path")

    const inferred = groundCheckpointTurnText("fix it", true, root, [{ name: "shell" }])
    expect(inferred).toContain("take `path` as an absolute path")
    expect(groundCheckpointTurnText("fix it", true, root, [{ name: "bash" }])).not.toContain(
      "take `path` as an absolute path",
    )
  })

  it("does not invent a root when none is known", () => {
    expect(groundCheckpointTurnText("fix it", true, "  ", pathTools)).toBe("fix it")
    expect(groundCheckpointTurnText("", true, root, pathTools).startsWith("Workspace root:")).toBe(true)
  })
})
