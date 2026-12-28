const { randomBytes } = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

// The choices made on a mock-up, saved beside it: chairs.html has chairs.choices.json. Whoever drew it reads
// them there. A choice answers a question; it is no order to build something.

const SCHEMA = "lens.mockup-choices";
const VERSION = 1;
const MOST = 500;
const MAX_BYTES = 1024 * 1024;

const choicesFileOf = (file) => file.replace(/\.html$/i, "") + ".choices.json";
const words = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);

/** A choice as the page reports it, or null. */
function cleanChoice(value) {
  if (!value || !words(value.question) || !words(value.choice) || typeof value.chosen !== "boolean") return null;
  return { question: value.question, choice: value.choice, chosen: value.chosen };
}

async function readList(file) {
  let handle;
  try {
    handle = await fsp.open(choicesFileOf(file), fsp.constants.O_RDONLY | fsp.constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw Error("The choices of this mock-up can't be read.");
    const read = JSON.parse(await handle.readFile("utf8"));
    // Of another page, or of a newer Lens: it is neither shown nor written over.
    if (read?.schema !== SCHEMA || read.version !== VERSION || read.mockup !== path.basename(file) || !Array.isArray(read.choices)) {
      throw Error("The choices of this mock-up can't be read.");
    }
    return read.choices.filter((one) => words(one?.question) && words(one?.choice))
      .map(({ question, choice, at }) => ({ question, choice, at: typeof at === "string" ? at : "" }));
  } finally {
    await handle.close();
  }
}

const shown = (list) => Object.fromEntries(list.map(({ question, choice }) => [question, choice]));
const readChoices = async (file) => shown(await readList(file));

// One after the other for each file of choices: two quick presses must not write over each other.
const turns = new Map();
function saveChoice(file, change, now = () => new Date().toISOString()) {
  const one = cleanChoice(change);
  if (!one) return Promise.reject(Error("Invalid choice."));
  const target = choicesFileOf(file);
  const turn = (turns.get(target) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const before = await readList(file);
    // Taken back is only what is still chosen: another window can have chosen something else since.
    if (!one.chosen && !before.some(({ question, choice }) => question === one.question && choice === one.choice)) return shown(before);
    const list = before.filter(({ question }) => question !== one.question);
    if (one.chosen) list.push({ question: one.question, choice: one.choice, at: now() });
    if (list.length > MOST) throw Error("Too many choices on this mock-up.");
    const draft = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(draft, `${JSON.stringify({ schema: SCHEMA, version: VERSION, mockup: path.basename(file), choices: list }, null, 2)}\n`, { flag: "wx" });
      await fsp.rename(draft, target);
    } catch (error) {
      await fsp.rm(draft, { force: true });
      throw error;
    }
    return shown(list);
  });
  turns.set(target, turn);
  const done = () => { if (turns.get(target) === turn) turns.delete(target); };
  turn.then(done, done);
  return turn;
}

module.exports = { choicesFileOf, cleanChoice, readChoices, saveChoice };
