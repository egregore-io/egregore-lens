import {
  revokeAttachmentPreview,
  type ComposerImageAttachment,
} from "../attachments/useImageAttachment";

/** A pane owns this volatile draft across temporary composer unmounts. */
export class ComposerDraft {
  private listeners = new Set<() => void>();
  private retired = false;
  private state = { text: "", attachments: [] as ComposerImageAttachment[], revision: 0, submitting: false };

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<typeof this.state>) {
    if (this.retired) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  setText(text: string) {
    this.update({ text, revision: this.state.revision + 1 });
  }

  addAttachment(attachment: ComposerImageAttachment) {
    if (this.retired) {
      revokeAttachmentPreview(attachment);
      return;
    }
    this.update({ attachments: [...this.state.attachments, attachment], revision: this.state.revision + 1 });
  }

  removeAttachment(id: string) {
    const attachment = this.state.attachments.find(item => item.id === id);
    if (!attachment) return;
    revokeAttachmentPreview(attachment);
    this.update({ attachments: this.state.attachments.filter(item => item !== attachment), revision: this.state.revision + 1 });
  }

  setSubmitting(submitting: boolean) {
    this.update({ submitting });
  }

  dispose() {
    this.retired = true;
    this.state.attachments.forEach(revokeAttachmentPreview);
    this.state = { text: "", attachments: [], revision: this.state.revision + 1, submitting: false };
    this.listeners.clear();
  }
}
