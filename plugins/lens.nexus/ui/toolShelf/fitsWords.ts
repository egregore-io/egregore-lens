/** Every word of the query stands somewhere in the text. */
export const fitsWords = (query: string, ...text: readonly string[]) => {
  const hay = text.join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => hay.includes(word));
};
