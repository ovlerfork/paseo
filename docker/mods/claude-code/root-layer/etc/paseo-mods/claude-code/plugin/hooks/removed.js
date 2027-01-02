/**
 * What Claude Code does not send to the model: whole sections of its system prompt, by the program's own name, and
 * single texts inside other sections or tool descriptions, word for word. To send one again, delete its entry.
 * marking_check.py searches the requests for words of each; change its lists with these.
 */
export const SECTIONS = [
  "llm_rnd_capabilities",
  "original_works",
  "original_games", // the older wording of original_works
  "model_guidance",
  "pronouns",
  "fable_identity",
  "opus5_reduced_delegation",
];

export const TEXTS = [
  // the Agent tool's description
  "A fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. Its mistakes come back in the same confident register as its findings, and an agent handed your hypothesis tends to return it confirmed. Several at once spend tokens in a burst the user didn't ask for. Weigh those tokens against the accuracy they buy: the user pays for agents you did not need, and pays again for work you redo because you skipped one.\n\n",
  "Do the work yourself when it is a handful of tool calls or a lookup whose target you already know; don't delegate a check you could run inline. ",
  " When in doubt, don't spawn.",
];
