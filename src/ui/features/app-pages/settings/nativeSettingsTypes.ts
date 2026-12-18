/** Props the Settings host passes to every native settings page. */
export type NativeSettingsRenderProps = Readonly<{
  /** Active section key (C15 addendum), from the user, search or a deep link. */
  sectionId?: string;
  /** Row the host is revealing, if any. */
  rowId?: string;
  /** Bumps on every search jump or deep link, even to the same section. */
  focusSeq?: number;
  /** Report a section the user picked inside the page, so the host remembers it. */
  onSectionChange?: (sectionId: string) => void;
  /** `scope: "project"` pages: the project picked in the host Project picker. */
  projectId?: string;
}>;
