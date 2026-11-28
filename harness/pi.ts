/**
 * aoe-llm-tags — per-request tags, and the session's activity, for this session.
 *
 * Written into this session's private config copy by the Agent of Empires
 * "LLM Tags" plugin, and only after you approved this exact file: the plugin
 * keeps a receipt with this file's SHA-256, and a change to the file stops it
 * from being installed until you approve it again.
 *
 * What it does:
 *  - before each model request, re-read the session's live file and set the
 *    request headers it names, so a tag edited while this session runs reaches
 *    the *next* request instead of the next launch;
 *  - register one tool, `aoe_activity`, which sets what this session is doing by
 *    running this plugin's own binary — the same write the `aoe-llm-tags
 *    activity` command makes, validated against the same pinned word list;
 *  - tell the model what the activity currently is: one line when a run starts,
 *    one line whenever the value changes, and one reminder if many tool turns
 *    pass with the value unchanged.
 *
 * What it does not do: it never reads your prompts, transcript, files or
 * credentials; it opens no socket of its own, and the only program it runs is
 * `$AOE_LLM_TAGS_BIN` — this plugin's binary, whose path the launch exported. It
 * is inert unless AOE_LLM_TAGS_LIVE names a readable file, so a stray copy
 * outside an aoe launch does nothing at all.
 *
 * Fail-open by construction: if the file is missing, half-written or not JSON,
 * the request goes out with the headers the launch already set, the reminder is
 * just absent, and the tool reports that it could not read the session. Losing a
 * tag is a shame; losing a request is not acceptable. Nothing here ever decides
 * what the activity should be.
 */
import { readFileSync, statSync } from "node:fs";
import { Type } from "typebox";

const LIVE = process.env.AOE_LLM_TAGS_LIVE ?? "";
const BIN = process.env.AOE_LLM_TAGS_BIN ?? "";

type Target = { kind?: string; name?: string; value?: string };
type Word = { key?: string; label?: string; when?: string };
type Activity = {
  session?: string;
  family?: string;
  source?: string;
  value?: string | null;
  label?: string | null;
  note?: string;
  nudge?: number;
  words?: Word[];
};
type Live = { enabled?: boolean; targets?: Target[]; activity?: Activity };

let cache: { mtimeMs: number; data: Live | null } = { mtimeMs: -1, data: null };

function live(): Live | null {
  if (!LIVE) return null;
  try {
    const stat = statSync(LIVE);
    if (stat.mtimeMs === cache.mtimeMs) return cache.data;
    const data = JSON.parse(readFileSync(LIVE, "utf8")) as Live;
    cache = { mtimeMs: stat.mtimeMs, data };
    return data;
  } catch {
    // Missing, half-written, not JSON, or unreadable: no dynamic value this
    // request, and the launch-time headers stay in place.
    cache = { mtimeMs: -1, data: null };
    return null;
  }
}

/** Who is talking to the model, in one line. */
function describe(activity: Activity): string {
  const family = activity.family ?? "default";
  const words = (activity.words ?? [])
    .map((word) => word.key)
    .filter((key): key is string => typeof key === "string" && key.length > 0);
  const value = activity.value ?? "";
  const where = activity.note ? ` ${activity.note}.` : "";
  const choice = words.length > 0 ? ` This session accepts: ${words.join(", ")}.` : "";
  return value
    ? `This session's activity is \`${value}\` (${family} family).${where}${choice}`
    : `This session has no activity set (${family} family).${where}${choice}`;
}

export default function aoeLlmTags(pi: any) {
  if (!LIVE) return;

  // Bumped whenever the model is told something new, so the same sentence is not
  // repeated on every request: the value it last heard, and the tool-call count
  // at which it was last reminded.
  let told: string | null = null;
  let turns = 0;
  let nudgedAt = 0;

  pi.on("before_provider_headers", (event: any) => {
    const data = live();
    if (!data || data.enabled === false || !Array.isArray(data.targets)) return;
    for (const target of data.targets) {
      if (!target || target.kind !== "header" || !target.name) continue;
      event.headers[target.name] = String(target.value ?? "");
    }
  });

  // The run's prompt carries the tool; the current value is stated here so that a
  // session that changed its activity mid-run still names the right one at the
  // next run, and a fresh process does not have to guess from the launch's
  // paragraph (which cannot know about a later write).
  pi.on("before_agent_start", (event: any) => {
    const data = live();
    if (!data || data.enabled === false || !data.activity) return;
    const line = describe(data.activity);
    const options = event.systemPromptOptions;
    if (!options) return;
    options.sections = options.sections ?? {};
    options.sections["aoe-activity"] = line;
    told = data.activity.value ?? "";
  });

  // Count tool turns, and say one sentence if the value has gone stale. This is a
  // statement of fact, never a decision: nothing here sets an activity, and no
  // word is ever chosen for the agent.
  pi.on("tool_execution_end", () => {
    turns += 1;
  });

  // Per model request: when the value changed since the model last heard it, or
  // when a nudge is due, add one system line to the conversation. The transcript
  // is not rewritten — one entry is appended, and only when there is something to
  // say.
  pi.on("context", (event: any) => {
    const data = live();
    const activity = data?.enabled === false ? undefined : data?.activity;
    if (!activity) return;
    const value = activity.value ?? "";
    const nudge = typeof activity.nudge === "number" ? activity.nudge : 8;
    const messages = event.messages;
    if (!Array.isArray(messages)) return;
    const stale = nudge > 0 && turns > 0 && turns - nudgedAt >= nudge;
    if (value !== told) {
      told = value;
      nudgedAt = turns;
      return {
        messages: [...messages, { role: "system", content: describe(activity), timestamp: Date.now() }],
      };
    }
    if (stale) {
      nudgedAt = turns;
      const still = value
        ? `This session's activity is still \`${value}\` after ${turns} tool turns. If the work has moved phase, set it with aoe_activity.`
        : `This session has no activity set after ${turns} tool turns. Say what it is doing with aoe_activity.`;
      return {
        messages: [...messages, { role: "system", content: still, timestamp: Date.now() }],
      };
    }
    return;
  });

  pi.registerTool({
    name: "aoe_activity",
    label: "Session activity",
    description:
      "Set what this session is doing right now. The dashboard row, the terminal, and the next model request all say it. Words come from this session's pinned family; `show` lists them.",
    promptSnippet:
      "Say what this session is doing (its activity) so the dashboard row and the next request carry it",
    promptGuidelines: [
      "Use aoe_activity when the kind of work changes (exploring → coding → testing → reviewing), not after every tool call.",
      "Call aoe_activity with show:true to read the current value and the words this session accepts instead of guessing one.",
    ],
    parameters: Type.Object({
      value: Type.Optional(Type.String({ description: "One word from this session's family." })),
      show: Type.Optional(
        Type.Boolean({ description: "Read the current value and the accepted words; changes nothing." }),
      ),
      clear: Type.Optional(
        Type.Boolean({ description: "Drop the activity: this session stops saying what it is doing." }),
      ),
    }),

    async execute(
      _toolCallId: string,
      params: { value?: string; show?: boolean; clear?: boolean },
      signal?: AbortSignal,
    ) {
      const show = async () => {
        const data = live();
        const activity = data?.activity;
        if (!activity) {
          return {
            content: [
              {
                type: "text",
                text: "This session has no live file to read, so it is not reporting an activity.",
              },
            ],
            details: {},
          };
        }
        return { content: [{ type: "text", text: describe(activity) }], details: {} };
      };

      if (params.show === true || (!params.value && !params.clear)) return show();
      if (!BIN) {
        return {
          content: [
            {
              type: "text",
              text: "The session's activity cannot be set from here: this launch did not export AOE_LLM_TAGS_BIN. Run `aoe-llm-tags activity <word>` in a shell instead.",
            },
          ],
          details: {},
        };
      }

      const args = params.clear === true ? ["activity", "--clear"] : ["activity", String(params.value)];
      const result = await pi.exec(BIN, args, { signal });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
      if (result.code !== 0) {
        return {
          content: [
            {
              type: "text",
              text: `The activity was not changed (exit ${result.code}). ${output}`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      told = null; // The next request states the new value.
      const after = await show();
      return { content: after.content, details: { ...after.details, output } };
    },
  });
}
