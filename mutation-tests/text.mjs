/** Text from the code, on one line as Markdown code. */
export const code = (text) => {
  const line = String(text).replace(/[\r\n`]+/gu, " ");
  return "`" + (line.length > 120 ? `${line.slice(0, 117)}...` : line) + "`";
};
