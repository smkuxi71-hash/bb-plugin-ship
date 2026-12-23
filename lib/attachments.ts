// Вложения задачи Ship: нормализация путей, размещение в ветке среза и
// список для первого сообщения ролей (localFile/localImage BB).
import type {
  AttachmentInput,
  AttachmentState,
} from "./types";

export const MAX_ATTACHMENTS = 100;
export const MAX_NATIVE_ATTACHMENTS = 30;

export type PromptAttachment = {
  type: "localFile" | "localImage";
  path: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  sourceProjectId?: string;
};

/** Безопасный относительный путь внутри docs/ship/<slug>/attachments. */
export function sanitizeAttachmentPath(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/\\/gu, "/")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
    .map((segment) => segment.replace(/^\.+/u, ""))
    .filter((segment) => segment !== "");
  const fallbackSegments = fallback
    .replace(/\\/gu, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..");
  const segments = cleaned.length > 0 ? cleaned : fallbackSegments;
  const safeSegments = (segments.length > 0 ? segments : ["attachment"]).map(
    (segment) => segment.replace(/[<>:"|?*]/gu, "_").slice(0, 180),
  );
  return safeSegments.join("/").slice(0, 400);
}

/**
 * Каноническое состояние вложений запуска. Дубли путей получают суффикс,
 * чтобы не перезаписывать друг друга в ветке среза.
 */
export function buildAttachmentStates(
  attachments: AttachmentInput[] | undefined,
  slug: string,
): AttachmentState[] {
  const out: AttachmentState[] = [];
  const used = new Set<string>();
  for (const raw of attachments ?? []) {
    if (out.length >= MAX_ATTACHMENTS) break;
    const name = raw.name.trim();
    if (name === "" || raw.path.trim() === "") continue;
    let relativePath = sanitizeAttachmentPath(
      raw.relativePath ?? name,
      name,
    );
    if (used.has(relativePath.toLowerCase())) {
      const dot = relativePath.lastIndexOf(".");
      const slash = relativePath.lastIndexOf("/");
      const hasExt = dot > slash && dot >= 0;
      const base = hasExt ? relativePath.slice(0, dot) : relativePath;
      const ext = hasExt ? relativePath.slice(dot) : "";
      let n = 2;
      while (used.has(`${base}-${n}${ext}`.toLowerCase())) n += 1;
      relativePath = `${base}-${n}${ext}`;
    }
    used.add(relativePath.toLowerCase());
    const mime = raw.mimeType?.trim();
    const type =
      raw.type ??
      (mime && mime.toLowerCase().startsWith("image/")
        ? "localImage"
        : "localFile");
    out.push({
      name,
      uploadedPath: raw.path.trim(),
      relativePath,
      repoPath: `docs/ship/${slug}/attachments/${relativePath}`,
      type,
      ...(mime ? { mimeType: mime } : {}),
      ...(raw.sizeBytes !== undefined ? { sizeBytes: raw.sizeBytes } : {}),
      ...(raw.sourceProjectId
        ? { sourceProjectId: raw.sourceProjectId }
        : {}),
    });
  }
  return out;
}

/** Вложения для первого сообщения потока: сначала изображения, затем файлы. */
export function promptAttachments(
  attachments: AttachmentState[] | undefined,
): PromptAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  const images = attachments.filter((item) => item.type === "localImage");
  const files = attachments.filter((item) => item.type !== "localImage");
  const selected = [...images, ...files].slice(0, MAX_NATIVE_ATTACHMENTS);
  return selected.map((item) =>
    item.type === "localImage"
      ? {
          type: "localImage" as const,
          path: item.uploadedPath,
          ...(item.sourceProjectId
            ? { sourceProjectId: item.sourceProjectId }
            : {}),
        }
      : {
          type: "localFile" as const,
          path: item.uploadedPath,
          name: item.name,
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
          ...(item.sourceProjectId
            ? { sourceProjectId: item.sourceProjectId }
            : {}),
        },
  );
}
