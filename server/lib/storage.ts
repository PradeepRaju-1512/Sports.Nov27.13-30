import fs from "fs";
import path from "path";
import crypto from "crypto";
import multer from "multer";
import { detectAllowedUploadMime } from "./security.ts";

export const UPLOADS_DIR = path.resolve(process.cwd(), "uploads");
export const PLAYER_UPLOADS_DIR = path.resolve(process.cwd(), "public/uploads/players");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(PLAYER_UPLOADS_DIR)) {
  fs.mkdirSync(PLAYER_UPLOADS_DIR, { recursive: true });
}

const ALLOWED_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
};

export const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB strict limit
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      cb(new Error("Unsupported file type. Allowed: JPEG, PNG, WebP, GIF, PDF."));
      return;
    }
    cb(null, true);
  },
});

/**
 * Inspects file buffer magic bytes before persisting to disk (blocks SVG/HTML masquerading).
 */
export function saveValidatedUpload(
  buffer: Buffer,
  subdir?: "players"
): {
  filename: string;
  url: string;
  mimeType: string;
  size: number;
} {
  const detectedMime = detectAllowedUploadMime(buffer);
  if (!detectedMime) {
    const err = new Error("File signature rejected. Only valid JPEG, PNG, WebP, GIF, or PDF files are allowed.");
    (err as Error & { status?: number }).status = 400;
    throw err;
  }

  if (subdir === "players" && detectedMime === "application/pdf") {
    const err = new Error("Player portrait upload must be an image (JPEG, PNG, WebP, or GIF).");
    (err as Error & { status?: number }).status = 400;
    throw err;
  }

  const ext = MIME_TO_EXT[detectedMime] ?? ".bin";
  const filename = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`;
  const targetDir = subdir === "players" ? PLAYER_UPLOADS_DIR : UPLOADS_DIR;
  const fullPath = path.join(targetDir, filename);
  fs.writeFileSync(fullPath, buffer);

  return {
    filename,
    url: subdir === "players" ? `/uploads/players/${filename}` : `/uploads/${filename}`,
    mimeType: detectedMime,
    size: buffer.length,
  };
}
