import { useDeferredValue, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { PhoneFind, PhoneGroup, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { PhonePage } from "@/ui/workbench/frame/PhonePage";
import { usePhonePreview } from "@/lib/phoneHistory";
import type { PageListProps } from "./PageList";

/** The same list as beside a page, as a page of the phone. */
export function PhonePageList({ title, groups, find = "Search", search, foot }: PageListProps) {
  const [query, setQuery] = useState<string | null>(null);
  const leave = () => setQuery(null);
  usePhonePreview(query !== null, leave);
  const asked = useDeferredValue(query?.trim() ?? "");
  const hits = useMemo(() => (asked ? search?.(asked) ?? [] : []), [asked, search]);
  return (
    <PhonePage title={title} art="nerve"
      signs={search && <PhoneSign bare label={find} data-testid="settings-compact-search" onClick={() => setQuery("")}><Search aria-hidden="true" /></PhoneSign>}>
      {query !== null && <PhoneFind label={find} value={query} onChange={setQuery} onClose={leave} />}
      {asked ? <>
        {hits.map(({ key, label, page, icon, onOpen }) => <PhoneRow key={key} data-testid={`settings-finder-hit-${key}`} lead={icon} title={label} line={page} onPress={onOpen} />)}
        {!hits.length && <p className="lens-phone-none">Nothing found for “{asked}”.</p>}
      </> : <nav aria-label={title}>{groups.map(({ id, label, items }, at) => <section key={id} aria-label={label}>
        {at > 0 && label && <PhoneGroup title={label} />}
        {items.map((item) => <PhoneRow key={item.id} className={item.featured ? undefined : "phone-page-line"} data-testid={item.testid} lead={item.icon}
          title={item.featured ? item.subtitle ?? item.label : item.label} line={item.featured ? "Your profile" : undefined} end={item.note} onPress={item.onOpen} />)}
      </section>)}</nav>}
      {foot && <p className="lens-phone-none">{foot}</p>}
    </PhonePage>
  );
}
