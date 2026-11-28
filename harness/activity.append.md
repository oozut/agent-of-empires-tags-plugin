## Session activity (Agent of Empires)

This session reports what it is currently doing as one word, and that word travels in the
session's request headers. Keep it true as the work moves between phases, not on every tool call.

- If the `aoe_activity` tool is available, call `aoe_activity` with `show: true` once to learn the
  words this session's family allows, then `aoe_activity` with `value: "<word>"` when a phase
  starts, or `clear: true` to drop it. That is the same write the command below makes.
- Otherwise run `"${AOE_LLM_TAGS_BIN:-aoe-llm-tags}" activity --show` once, then
  `"${AOE_LLM_TAGS_BIN:-aoe-llm-tags}" activity <word>`.

`activity --clear` removes it. The `aoe-activity` skill has the details and the mapping from
situations to words.
