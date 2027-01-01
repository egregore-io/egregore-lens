import type { ReactNode } from "react";
import { PhoneSections } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { PhonePage } from "@/ui/workbench/frame/PhonePage";
import { appPageViewRef } from "@/stores/workbench/navigation/appPageViewRef";
import "./libraryPage.css";

const LIBRARIES = [{ id: "agents", label: "Agents" }, { id: "profiles", label: "Profiles" }, { id: "scaffolds", label: "Scaffolds" }] as const;
type Library = (typeof LIBRARIES)[number]["id"];

/** On the phone the three libraries are the parts of one page. Elsewhere each is a page of its own. */
export function LibraryPage({ at, children }: { at: Library; children: ReactNode }) {
  const navigation = useNavigation();
  if (!usePhoneLayout()) return <>{children}</>;
  return (
    <PhonePage title="Libraries" art="page">
      <PhoneSections<Library> label="Libraries" value={at} choices={LIBRARIES} onChange={(id) => navigation.to(appPageViewRef(id))} />
      <div className="phone-library">{children}</div>
    </PhonePage>
  );
}
