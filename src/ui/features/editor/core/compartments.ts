import { Compartment } from "@codemirror/state";

export const compartments = Object.freeze({
  readOnly: new Compartment(),
  language: new Compartment(),
  view: new Compartment(),
  editable: new Compartment(),
  appearance: new Compartment(),
  mode: new Compartment(),
  wrap: new Compartment(),
  theme: new Compartment(),
  search: new Compartment(),
  vim: new Compartment(),
  keys: new Compartment(),
  markdownView: new Compartment(),
  notice: new Compartment(),
});
