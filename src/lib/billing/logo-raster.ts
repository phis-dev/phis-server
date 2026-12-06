import sharp from "sharp";

import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES } from "@phis/contracts/billing-renderer";

/** The widest and tallest a rasterised SVG logo is, in pixels (aspect kept; the picture fits inside the box). */
export const PHIS_BILLING_RENDER_LOGO_RASTER_BOX = 600;

/**
 * Anything an SVG may pull from outside itself: a `href`/`src` that is not an in-document `#id` or a `data:`
 * URI, a `url(...)` of the same kind, `@import`, and a DOCTYPE (entities). librsvg, which libvips renders SVG
 * with, reads a relative file only below the SVG's own base directory (a buffer has none, so it reads no
 * file) and fetches no `http(s)` address; this check refuses such references outright instead of relying on
 * that, since a logo is one picture and needs none.
 */
const EXTERNAL_REFERENCE = [
  /<!DOCTYPE/iu,
  /<!ENTITY/iu,
  /<script[\s>]/iu,
  /\b(?:xlink:)?href\s*=\s*["'](?!#|data:)/iu,
  /\bsrc\s*=\s*["'](?!#|data:)/iu,
  /url\(\s*["']?(?!#|data:)/iu,
  /@import/iu,
];

/**
 * An SVG logo as the PNG a billing renderer draws: at most 600 x 600 px (aspect kept, transparent background
 * kept), at most `PHIS_BILLING_RENDER_LOGO_MAX_BYTES`. Throws, with the reason, for an SVG that references
 * anything outside itself, is not an SVG sharp can render, or whose PNG is too large. Nothing is kept: a
 * rendering runs once per document.
 */
export async function rasterisePhisBillingSvgLogo(svg: Uint8Array): Promise<Uint8Array> {
  const source = Buffer.from(svg).toString("utf8");
  if (EXTERNAL_REFERENCE.some(pattern => pattern.test(source))) {
    throw new Error("The SVG logo references something outside itself (an address, a script or a DOCTYPE); only a self-contained SVG is rasterised.");
  }
  let png: Buffer;
  try {
    png = await sharp(Buffer.from(svg), { failOn: "error", limitInputPixels: 4096 * 4096 })
      .resize(PHIS_BILLING_RENDER_LOGO_RASTER_BOX, PHIS_BILLING_RENDER_LOGO_RASTER_BOX, { fit: "inside", withoutEnlargement: false })
      .png()
      .toBuffer();
  } catch (error) {
    throw new Error(`The SVG logo cannot be rendered: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (png.byteLength > PHIS_BILLING_RENDER_LOGO_MAX_BYTES) throw new Error(`The SVG logo's PNG is at most ${PHIS_BILLING_RENDER_LOGO_MAX_BYTES} bytes.`);
  return new Uint8Array(png);
}
