import { useState } from "react";
import { FileText, Search, Upload } from "lucide-react";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { PhoneCut, PhoneGroup, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { usePhonePreview } from "@/lib/phoneHistory";
import { isAbsolutePath } from "@/files/paths";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { AddressBar } from "./AddressBar";

/** The title of the files page on the phone, a line for a path, and the files that are open. */
export function PhoneFilesHead({ openPaths, openFile, goTo, upload }: {
  openPaths: readonly string[];
  openFile(path: string): void;
  goTo(path: string): void;
  /** Absent where Lens can not take files. */
  upload?: () => void;
}) {
  const [asks, setAsks] = useState(false);
  const leave = () => setAsks(false);
  usePhonePreview(asks, leave);
  return <>
    <PhoneTitle title="Files" art={<PhoneArt name="page" />} signs={<>
      <PhoneSign bare label="Go to a folder or a file" lit={asks} onClick={() => setAsks(!asks)}><Search aria-hidden="true" /></PhoneSign>
      {upload && <PhoneSign bare label="Upload file" onClick={upload}><Upload aria-hidden="true" /></PhoneSign>}
    </>} />
    <div className="lens-phone-page phone-files-open">
      {asks && <AddressBar ariaLabel="Folder or file path" autoFocus errorMessage="Enter an absolute path." placeholder="Folder or file path" submitLabel="Open path"
        validate={isAbsolutePath} onSubmit={(path) => { leave(); goTo(path); }} />}
      {openPaths.length > 0 && <>
        <PhoneGroup title="Open" count={openPaths.length} />
        <PhoneCut items={openPaths}>{(path) => <PhoneRow key={path} lead={<FileText aria-hidden="true" size={19} />} title={path.split(/[\\/]/).pop()} line={path.split(/[\\/]/).slice(-3, -1).join("/")} onPress={() => openFile(path)} />}</PhoneCut>
      </>}
    </div>
  </>;
}
