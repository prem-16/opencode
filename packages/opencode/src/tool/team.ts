import { Tool } from "./tool"
import DESCRIPTION from "./team.txt"
import z from "zod"
import { Session } from "../session"
import { MessageV2 } from "../session/message-v2"
import { Identifier } from "../id/id"
import { Agent } from "../agent/agent"
import { SessionPrompt } from "../session/prompt"
import { defer } from "@/util/defer"
import { Config } from "../config/config"
import { PermissionNext } from "@/permission/next"
import { Bus } from "../bus"
import { BusEvent } from "../bus/bus-event"

export const TeamEvent = {
  Started: BusEvent.define(
    "team.started",
    z.object({
      sessionID: z.string(),
      messageID: z.string(),
      callID: z.string(),
      memberCount: z.number(),
    }),
  ),
  MemberStatus: BusEvent.define(
    "team.member.status",
    z.object({
      teamSessionID: z.string(),
      memberSessionID: z.string(),
      agent: z.string(),
      description: z.string(),
      status: z.enum(["running", "completed", "error"]),
      error: z.string().optional(),
    }),
  ),
  Completed: BusEvent.define(
    "team.completed",
    z.object({
      sessionID: z.string(),
      messageID: z.string(),
      callID: z.string(),
      succeeded: z.number(),
      failed: z.number(),
    }),
  ),
}

const MemberSchema = z.object({
  description: z.string().describe("A short (3-5 words) description of this member's task"),
  prompt: z.string().describe("The full task prompt for this member"),
  subagent_type: z.string().describe("The type of specialized agent to use for this member"),
})

const parameters = z.object({
  description: z.string().describe("A short (3-5 words) overall description of the team's combined goal"),
  members: z.array(MemberSchema).min(2).describe("Two or more agents to run in parallel"),
})

export const TeamTool = Tool.define("team", async (initCtx) => {
  const agents = await Agent.list().then((x) => x.filter((a) => a.mode !== "primary"))
  const caller = initCtx?.agent
  const accessibleAgents = caller
    ? agents.filter((a) => PermissionNext.evaluate("task", a.name, caller.permission).action !== "deny")
    : agents

  const description = DESCRIPTION.replace(
    "{agents}",
    accessibleAgents
      .map((a) => `- ${a.name}: ${a.description ?? "No description."}`)
      .join("\n"),
  )

  return {
    description,
    parameters,
    async execute(params: z.infer<typeof parameters>, ctx) {
      const config = await Config.get()

      // Validate all subagent_types upfront before doing anything else
      const agentMap = new Map<string, Agent.Info>()
      for (const member of params.members) {
        if (agentMap.has(member.subagent_type)) continue
        const agent = await Agent.get(member.subagent_type)
        if (!agent) throw new Error(`Unknown agent type: ${member.subagent_type} is not a valid agent type`)
        agentMap.set(member.subagent_type, agent)
      }

      // Single permission check listing all unique member agents
      await ctx.ask({
        permission: "task",
        patterns: [...new Set(params.members.map((m) => m.subagent_type))],
        always: ["*"],
        metadata: {
          description: params.description,
          members: params.members.map((m) => m.subagent_type),
        },
      })

      // Get the calling message for model info
      const msg = await MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID })
      if (msg.info.role !== "assistant") throw new Error("Not an assistant message")
      const baseModel = {
        modelID: msg.info.modelID,
        providerID: msg.info.providerID,
      }

      // Create all child sessions upfront in parallel
      const memberSessions = await Promise.all(
        params.members.map(async (member) => {
          const agent = agentMap.get(member.subagent_type)!
          const hasTaskPermission = agent.permission.some((r) => r.permission === "task")

          const session = await Session.create({
            parentID: ctx.sessionID,
            title: member.description + ` (@${agent.name} team member)`,
            permission: [
              { permission: "todowrite", pattern: "*", action: "deny" },
              { permission: "todoread", pattern: "*", action: "deny" },
              // Prevent team members from spawning their own teams (no recursion)
              { permission: "team" as const, pattern: "*" as const, action: "deny" as const },
              ...(hasTaskPermission
                ? []
                : [{ permission: "task" as const, pattern: "*" as const, action: "deny" as const }]),
              ...(config.experimental?.primary_tools?.map((t) => ({
                pattern: "*",
                action: "allow" as const,
                permission: t,
              })) ?? []),
            ],
          })
          return { member, agent, session }
        }),
      )

      // Publish team.started event
      Bus.publish(TeamEvent.Started, {
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        callID: ctx.callID ?? "",
        memberCount: params.members.length,
      })

      // Set metadata so the TUI can show the team panel immediately
      ctx.metadata({
        title: params.description,
        metadata: {
          members: memberSessions.map((ms) => ({
            sessionID: ms.session.id,
            agent: ms.agent.name,
            description: ms.member.description,
          })),
        },
      })

      // Register abort propagation: cancelling orchestrator cascades to all children
      const cancels = memberSessions.map((ms) => {
        const cancel = () => SessionPrompt.cancel(ms.session.id)
        ctx.abort.addEventListener("abort", cancel)
        return cancel
      })
      using _cleanup = defer(() => {
        cancels.forEach((cancel) => ctx.abort.removeEventListener("abort", cancel))
      })

      // Launch all members in parallel — one failure never cancels others
      const memberResults = await Promise.allSettled(
        memberSessions.map(async (ms) => {
          Bus.publish(TeamEvent.MemberStatus, {
            teamSessionID: ctx.sessionID,
            memberSessionID: ms.session.id,
            agent: ms.agent.name,
            description: ms.member.description,
            status: "running",
          })

          const messageID = Identifier.ascending("message")
          const model = ms.agent.model ?? baseModel
          const promptParts = await SessionPrompt.resolvePromptParts(ms.member.prompt)

          const result = await SessionPrompt.prompt({
            messageID,
            sessionID: ms.session.id,
            model,
            agent: ms.agent.name,
            tools: {
              todowrite: false,
              todoread: false,
              team: false,
              ...(ms.agent.permission.some((r) => r.permission === "task") ? {} : { task: false }),
              ...Object.fromEntries((config.experimental?.primary_tools ?? []).map((t) => [t, false])),
            },
            parts: promptParts,
          })

          const text = result.parts.findLast((x) => x.type === "text")?.text ?? ""

          Bus.publish(TeamEvent.MemberStatus, {
            teamSessionID: ctx.sessionID,
            memberSessionID: ms.session.id,
            agent: ms.agent.name,
            description: ms.member.description,
            status: "completed",
          })

          return { ms, text }
        }),
      )

      // Emit error status for any failed members
      for (let i = 0; i < memberResults.length; i++) {
        const r = memberResults[i]
        if (r.status === "rejected") {
          Bus.publish(TeamEvent.MemberStatus, {
            teamSessionID: ctx.sessionID,
            memberSessionID: memberSessions[i].session.id,
            agent: memberSessions[i].agent.name,
            description: memberSessions[i].member.description,
            status: "error",
            error: String(r.reason),
          })
        }
      }

      const succeeded = memberResults.filter((r) => r.status === "fulfilled").length
      const failed = memberResults.filter((r) => r.status === "rejected").length

      Bus.publish(TeamEvent.Completed, {
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        callID: ctx.callID ?? "",
        succeeded,
        failed,
      })

      // Build aggregated output
      const lines: string[] = [
        `Team task: ${params.description}`,
        `Results: ${succeeded} succeeded, ${failed} failed`,
        "",
      ]

      for (let i = 0; i < memberResults.length; i++) {
        const ms = memberSessions[i]
        const r = memberResults[i]
        lines.push(`## Member: ${ms.member.description} (@${ms.agent.name})`)
        lines.push(`task_id: ${ms.session.id} (pass to Task tool to resume this member's session)`)
        if (r.status === "fulfilled") {
          lines.push("<member_result>")
          lines.push(r.value.text)
          lines.push("</member_result>")
        } else {
          lines.push("<member_error>")
          lines.push(String(r.reason))
          lines.push("</member_error>")
        }
        lines.push("")
      }

      return {
        title: params.description,
        metadata: {
          members: memberSessions.map((ms) => ({
            sessionID: ms.session.id,
            agent: ms.agent.name,
            description: ms.member.description,
          })),
          succeeded,
          failed,
        },
        output: lines.join("\n"),
      }
    },
  }
})
