// What a person chooses on a mock-up. The page marks a key with data-lens-choice="A" and what it answers
// with data-lens-question="Which chair?" on the key or around it. A press on it is saved by Lens; the page
// only sees the mark data-lens-chosen, and can draw it as it likes.
//
// Runs in the page beside the picker, on the desktop in Lens's isolated world. Keep it self-contained.
function mockupChoiceKeys(doc, tell) {
  let saved = {};
  let on = true;
  const words = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "");
  const at = (node) => {
    const key = node instanceof Element ? node.closest("[data-lens-choice]") : null;
    if (!key) return null;
    const choice = words(key.getAttribute("data-lens-choice"));
    const question = words(key.closest("[data-lens-question]")?.getAttribute("data-lens-question"));
    return choice && question ? { choice, question } : null;
  };
  const mark = () => {
    for (const key of doc.querySelectorAll("[data-lens-choice]")) {
      const one = at(key);
      const chosen = Boolean(one && Object.hasOwn(saved, one.question) && saved[one.question] === one.choice);
      if (key.hasAttribute("data-lens-chosen") !== chosen) key.toggleAttribute("data-lens-chosen", chosen);
    }
  };
  // The page can draw its keys anew at any time, as when it goes on to the next question.
  new MutationObserver(mark).observe(doc.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["data-lens-choice", "data-lens-question"],
  });
  doc.defaultView.addEventListener("click", (event) => {
    // Only a real press of the person counts, never one that the page makes itself.
    const one = on && event.isTrusted ? at(event.target) : null;
    if (!one) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const chosen = saved[one.question] !== one.choice;
    saved = { ...saved };
    if (chosen) saved[one.question] = one.choice;
    else delete saved[one.question];
    mark();
    tell({ type: "choice", ...one, chosen });
  }, true);
  return {
    at,
    show(next) { saved = next && typeof next === "object" ? { ...next } : {}; mark(); },
    listen(next) { on = next; },
  };
}

if (typeof module !== "undefined") module.exports = { mockupChoiceKeys };
