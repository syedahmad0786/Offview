// The words a person gives their agent to set Offview up and record a task. This file is the one place they are
// written: every page that shows the line imports it from here, and the release check compares this text with the
// line that works from the packed file. Do not reword it in a page.
export const AGENT_LINE = 'Set up Offview on this computer and record your work with it. Run `npx offview install --yes`. I agree that agents on this computer may start their own recorded browser and save recordings here. Then read the skill file it names, follow it, and do this task:';

// What the line does, shown beside it.
export const AGENT_LINE_NOTE = 'This installs Offview in a private folder in your account, adds the short command `offview`, and gives Claude Code, Codex and Aside its instructions if you use them. Agents can then record their own browser here: pages with typed text (never passwords), video of each tab, and the agent\u2019s chat log with its commands and results. Agents may save the tab videos without blur, and may save a complete, unblurred recording as a file and pass it on. Your own browser is not changed, and nothing is uploaded by itself. `offview uninstall` removes Offview and keeps your recordings.';

// What must be true before the line works.
export const AGENT_LINE_NEEDS = 'It needs Node.js 24 or newer and an agent that can run commands on this computer, such as Claude Code or Codex. Add your task at the end of the line.';
