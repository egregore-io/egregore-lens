/** For a write: the file that the screen shows. Nothing where the store knows files by path only. */
export const shownFile = (file: { file_id?: string } | null | undefined): { file_id?: string } =>
  (file?.file_id ? { file_id: file.file_id } : {});
