// How messages are marked up. The functions here that put a name, or a value to type, in a message
// take a style, so that Discord's Markdown stays in the bot (see STYLE in
// discord-bot/src/utils/format.js):
// - bold(text) and code(text) give a text someone chose, or a value, as the message shows it, with
//   whatever the mark-up needs escaped;
// - skipCheck names the way to save a ban list source without checking it, as it follows "use".
// This style, the default, is plain text.
export const PLAIN_STYLE = {
  bold: (text) => text,
  code: (text) => text,
  skipCheck: 'the option to save without checking'
};
