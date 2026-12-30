// What a person does with a ticket on the board or in the list beside it.
import { fireEvent, screen } from "@testing-library/react";

const ticket = (title: string) => screen.findByRole("button", { name: new RegExp(`^Open (T-\\d+ )?${title}$`) });

/** Stages of the board that stand closed show no tickets. */
export function openStages() {
  for (const name of document.querySelectorAll<HTMLElement>('.board-stage-name[aria-expanded="false"]')) fireEvent.click(name);
}

/** Chooses from the menu of a ticket, which is drawn once the pointer or the focus comes near. */
export async function fromTicketMenu(title: string, choice: RegExp) {
  openStages();
  fireEvent.focus(await ticket(title));
  fireEvent.keyDown(await screen.findByRole("button", { name: `More actions for ${title}` }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: choice }));
}

/** Takes a ticket in hand; the answer lets go of it over a stage. */
export async function takeTicket(title: string) {
  openStages();
  const held = new Map<string, string>();
  const dataTransfer = { effectAllowed: "", setData: held.set.bind(held), getData: held.get.bind(held) };
  fireEvent.dragStart(await ticket(title), { dataTransfer });
  return (stage: string) => fireEvent.drop(document.querySelector(`.board-stage[data-stage="${stage}"]`)!, { dataTransfer });
}

/** Opens the menu of the status on a ticket's line in the list. */
export async function openStatusOf(title: string) {
  fireEvent.focus(await ticket(title));
  fireEvent.keyDown(await screen.findByRole("button", { name: new RegExp(`^Change status of ${title}`) }), { key: "Enter" });
}

/** The field for a new subtask under a story, in the list by stories. */
export async function openSubtaskField(story: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Add subtask" }));
  return screen.getByRole<HTMLInputElement>("textbox", { name: `New subtask of ${story}` });
}
