/** The review commands that a window may ask of the main process. An agent's return is taken in there and is none of them. */
export const REVIEW_OPERATIONS = ["open", "peek", "content", "note", "edit", "keep", "remove", "sendEntry", "replaceCopy", "recordSave",
  "suggestionCreate", "suggestionSetStatus", "restoreVersion"] as const;
export type ReviewOperation = typeof REVIEW_OPERATIONS[number];
/** Their names on the bridge, beside those of the comments. */
export const reviewOperation = (name: ReviewOperation) => "review." + name;
