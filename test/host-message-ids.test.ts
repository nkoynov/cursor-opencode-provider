import { describe, expect, it } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { hostMessageEntries, hostMessageId, matchHostMessages, noteSentMessage } from "../src/host-message-ids.js"
import { restoreSelectedVideos } from "../src/native-media.js"
import { selectTurnVideos } from "../src/opencode2/native-video.js"
import { CURSOR_MESSAGE_IDS_OPTION } from "../src/shared.js"

type Message = LanguageModelV3Prompt[number]
type Listed = { id?: string; role: string; content: unknown }

const SESSION = "ses_ids"
const REMINDER = "<system-reminder>\nBe brief.\n</system-reminder>"
const text = (value: string) => ({ type: "text" as const, text: value })
const user = (...parts: Array<string | { type: "file"; filename: string }>) => ({ role: "user", content: parts.map((part) =>
  typeof part === "string" ? text(part) : { ...part, mediaType: "image/png", data: "AA==" }) }) as Message
const file = (filename: string) => ({ type: "file" as const, filename })
const listed = (id: string | undefined, message: Message, sent = true): Listed => {
  if (id && sent) noteSentMessage(SESSION, id)
  return { id, role: message.role, content: message.content }
}
const match = (messages: Listed[], prompt: Message[]) => {
  matchHostMessages({ prompt, providerOptions: { cursor: { [CURSOR_MESSAGE_IDS_OPTION]: hostMessageEntries(SESSION, messages) } } } as never, SESSION)
  return prompt.map(hostMessageId)
}

describe("OpenCode's message ids in the prompt", () => {
  it("go by order among messages that say the same", () => {
    expect(match([listed("m1", user("continue")), listed("m2", user("Write")), listed("m3", user("continue"))],
      [user("continue"), user("Write"), user("continue")])).toEqual(["m1", "m2", "m3"])
  })

  it("go to no message of a text one side has more often, and still to the others", () => {
    const three = [listed("m1", user("continue")), listed("m2", user("Write")), listed("m3", user("continue"))]
    expect(match(three, [user("Write"), user("continue")])).toEqual(["m2", undefined])
    expect(match(three.slice(0, 2), [user("continue"), user("continue"), user("Attached media from tool result:"), user("Write")]))
      .toEqual([undefined, undefined, undefined, "m2"])
  })

  it("don't depend on a reminder added before or after", () => {
    expect(match([listed("m1", user("Write")), listed("m2", user(REMINDER, "Read"))], [user("Write", REMINDER), user("Read")])).toEqual(["m1", "m2"])
  })

  it("know a message with only files by their names", () => {
    expect(match([listed("m1", user(file("a.png"), file("b.png"))), listed("m2", user(file("a.png")))],
      [user(file("a.png"), file("b.png")), user(file("a.png"))])).toEqual(["m1", "m2"])
    expect(match([listed("m1", user("", file("a.png"))), listed("m2", user("", file("b.png")))], [user(file("b.png")), user(file("a.png"))])).toEqual(["m2", "m1"])
    // One was trimmed: the two can't be told apart from here.
    expect(match([listed("m1", user(file("a.png"), file("b.png"))), listed("m2", user(file("a.png")))],
      [user(file("a.png")), user(file("a.png"))])).toEqual([undefined, undefined])
    expect(match([listed("m1", user(file("a.png")))], [user("ERROR: this model can't read a.png")])).toEqual([undefined])
  })

  it("are left out for OpenCode's own messages, and keep their place", () => {
    expect(match([listed("n1", user("continue"), false), listed("m1", user("continue")), listed(undefined, user("continue"))],
      [user("continue"), user("continue"), user("continue")])).toEqual([undefined, "m1", undefined])
  })

  it("are none without the option, or with one that isn't a list of entries", () => {
    for (const cursor of [undefined, {}, { [CURSOR_MESSAGE_IDS_OPTION]: "m1" }, { [CURSOR_MESSAGE_IDS_OPTION]: [null, "m1", { id: "m1" }] }]) {
      const prompt = [user("Write")]
      matchHostMessages({ prompt, providerOptions: cursor && { cursor } } as unknown as LanguageModelV3CallOptions, SESSION)
      expect(prompt.map(hostMessageId)).toEqual([undefined])
    }
  })

  it("stay with a document the host sends as an option", () => {
    noteSentMessage(SESSION, "m1")
    const event = { sessionID: SESSION, model: { providerID: "cursor" }, options: {} as Record<string, unknown>, messages: [{ id: "m1", role: "user",
      content: [{ type: "media", filename: "a.pdf", media: { mediaType: "application/pdf", source: { type: "base64", data: "JVBERi0xLjQK" } } }] }] }
    selectTurnVideos(event as never, "composer-2.5", undefined, false, true)
    const call = { prompt: event.messages.map(({ role, content }) => ({ role, content })),
      providerOptions: { cursor: { ...event.options, [CURSOR_MESSAGE_IDS_OPTION]: hostMessageEntries(SESSION, event.messages) } } } as unknown as LanguageModelV3CallOptions
    matchHostMessages(call, SESSION)
    const { prompt } = restoreSelectedVideos(call, "composer-2.5", { pdfModels: ["composer-2.5"] } as never)
    expect(prompt[0]!.content[0]).toMatchObject({ type: "file", filename: "a.pdf" })
    expect(hostMessageId(prompt[0]!)).toBe("m1")
  })
})
