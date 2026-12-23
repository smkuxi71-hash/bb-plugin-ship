import { describe, expect, it } from "vitest";
import {
  buildAttachmentStates,
  promptAttachments,
  sanitizeAttachmentPath,
} from "../lib/attachments";

describe("вложения Ship", () => {
  it("sanitizeAttachmentPath не выпускает из папки вложений", () => {
    expect(sanitizeAttachmentPath("../../etc/passwd", "x")).toBe("etc/passwd");
    expect(sanitizeAttachmentPath("/abs/path/file.txt", "x")).toBe(
      "abs/path/file.txt",
    );
    expect(sanitizeAttachmentPath("папка\\вложенный\\файл.png", "x")).toBe(
      "папка/вложенный/файл.png",
    );
    expect(sanitizeAttachmentPath("..", "fallback.txt")).toBe("fallback.txt");
    expect(sanitizeAttachmentPath("  ", "fallback.txt")).toBe("fallback.txt");
  });

  it("buildAttachmentStates раскладывает файлы в docs/ship/<slug>/attachments", () => {
    const states = buildAttachmentStates(
      [
        {
          path: "p1/a.png",
          name: "a.png",
          relativePath: "папка/a.png",
          mimeType: "image/png",
          sizeBytes: 10,
          sourceProjectId: "proj_1",
        },
        {
          path: "p1/doc.pdf",
          name: "doc.pdf",
          relativePath: "папка/doc.pdf",
          mimeType: "application/pdf",
        },
        {
          path: "p1/a-2.png",
          name: "a-2.png",
          relativePath: "папка/a.png",
          mimeType: "image/png",
        },
      ],
      "smoke",
    );
    expect(states).toHaveLength(3);
    expect(states[0]).toMatchObject({
      name: "a.png",
      uploadedPath: "p1/a.png",
      relativePath: "папка/a.png",
      repoPath: "docs/ship/smoke/attachments/папка/a.png",
      type: "localImage",
      sourceProjectId: "proj_1",
    });
    expect(states[1]?.type).toBe("localFile");
    expect(states[2]?.relativePath).toBe("папка/a-2.png");
  });

  it("promptAttachments: изображения первыми, localFile/localImage для BB", () => {
    const states = buildAttachmentStates(
      [
        { path: "p/doc.txt", name: "doc.txt", mimeType: "text/plain" },
        {
          path: "p/img.jpg",
          name: "img.jpg",
          mimeType: "image/jpeg",
          sourceProjectId: "proj_1",
        },
      ],
      "run",
    );
    const parts = promptAttachments(states);
    expect(parts).toEqual([
      {
        type: "localImage",
        path: "p/img.jpg",
        sourceProjectId: "proj_1",
      },
      {
        type: "localFile",
        path: "p/doc.txt",
        name: "doc.txt",
        mimeType: "text/plain",
      },
    ]);
    expect(promptAttachments([])).toEqual([]);
  });
});
