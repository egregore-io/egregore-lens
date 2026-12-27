// The tags the chat's Markdown draws as HTML; the sanitizer drops every other one.
const HTML_TAGS = new Set((
  "a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li ol p picture pre q rp rt ruby s " +
  "samp section source span strike strong sub summary sup table tbody td tfoot th thead tr tt ul var"
).split(" "));

export function isHtmlTag(name: string): boolean {
  return HTML_TAGS.has(name.toLowerCase());
}
