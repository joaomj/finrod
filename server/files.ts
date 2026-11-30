import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import photon from "@silvia-odwyer/photon-node";
import { extractText, getDocumentProxy } from "unpdf";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Longer text is cut, so that one file cannot fill the chat's context. */
const MAX_FILE_CHARS = 100_000;
/** Anthropic refuses images over 5 MB, and scales down itself those over about 1,600 pixels a side; pi uses the same bounds. */
const MAX_IMAGE_SIDE = 2000;
const MAX_IMAGE_BASE64 = 4.5 * 1024 * 1024;

/** A file the server cannot read; `status` is the HTTP status. */
export class FileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** What the model receives for one file: its text in a tagged block, or the image itself. */
export async function fileContent(name: string, type: string, bytes: Buffer): Promise<TextContent | ImageContent> {
  if (bytes.length === 0) throw new FileError(400, "The file is empty.");
  const image = imageType(bytes);
  if (image) return { type: "image", ...(await fitImage(bytes, image)) };
  if (type === "application/pdf" || bytes.subarray(0, 5).toString("latin1") === "%PDF-") return document(name, await pdfText(bytes));
  if (type.startsWith("text/") || /\.(txt|md)$/i.test(name)) return document(name, new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  throw new FileError(415, "Only images, PDF, and plain text files can be read.");
}

function document(name: string, text: string): TextContent {
  const trimmed = text.trim();
  if (!trimmed) throw new FileError(422, "The file has no text; a scanned PDF cannot be read yet.");
  const cut = trimmed.length > MAX_FILE_CHARS ? `${trimmed.slice(0, MAX_FILE_CHARS)}\n[Cut here: the file has ${trimmed.length} characters and only the first ${MAX_FILE_CHARS} are shown.]` : trimmed;
  return { type: "text", text: `<file name="${name.replace(/["<>]/g, "")}">\n${cut}\n</file>` };
}

async function pdfText(bytes: Buffer): Promise<string> {
  try {
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: true });
    return text;
  } catch {
    // The parser's message can quote the document, and errors reach the system log.
    throw new FileError(422, "The PDF could not be read.");
  }
}

/** The image's format from its first bytes; the sender's type can be wrong, and a provider refuses a mismatch on every later turn. */
function imageType(bytes: Buffer): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

/** The image as base64, scaled down until it fits the provider's limits. */
async function fitImage(bytes: Buffer, mimeType: string): Promise<{ data: string; mimeType: string }> {
  let image: InstanceType<typeof photon.PhotonImage>;
  try {
    image = photon.PhotonImage.new_from_byteslice(new Uint8Array(bytes));
  } catch {
    throw new FileError(422, "The image could not be read.");
  }
  try {
    let width = image.get_width();
    let height = image.get_height();
    if (width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE && Math.ceil(bytes.length / 3) * 4 <= MAX_IMAGE_BASE64) return { data: bytes.toString("base64"), mimeType };
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height));
    [width, height] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
    for (;;) {
      const resized = photon.resize(image, width, height, photon.SamplingFilter.Lanczos3);
      try {
        // PNG keeps flat images such as screenshots small and sharp; JPEG suits photos.
        const png = resized.get_bytes();
        const jpeg = resized.get_bytes_jpeg(80);
        const [best, type] = png.length <= jpeg.length ? [png, "image/png"] : [jpeg, "image/jpeg"];
        const data = Buffer.from(best).toString("base64");
        if (data.length <= MAX_IMAGE_BASE64) return { data, mimeType: type };
      } finally {
        resized.free();
      }
      if (width === 1 && height === 1) throw new FileError(422, "The image could not be made small enough.");
      [width, height] = [Math.max(1, Math.floor(width * 0.75)), Math.max(1, Math.floor(height * 0.75))];
    }
  } finally {
    image.free();
  }
}
