import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES } from "@phis/contracts/billing-renderer";

import { PHIS_BILLING_RENDER_LOGO_RASTER_BOX, rasterisePhisBillingSvgLogo } from "./logo-raster.ts";

const svg = (body: string, size = "width=\"120\" height=\"40\"") => new Uint8Array(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${size}>${body}</svg>`));

describe("an SVG logo as the PNG a renderer is handed", () => {
  it("is a PNG within 600 px, aspect kept, with its background transparent", async () => {
    const png = await rasterisePhisBillingSvgLogo(svg("<rect x=\"40\" y=\"10\" width=\"40\" height=\"20\" fill=\"#c35800\"/>"));
    expect(Buffer.from(png.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");
    const { width, height, hasAlpha } = await sharp(png).metadata();
    expect([width, height]).toEqual([PHIS_BILLING_RENDER_LOGO_RASTER_BOX, 200]);
    expect(hasAlpha).toBe(true);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(data[3]).toBe(0);
    const centre = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    expect(Array.from(data.subarray(centre, centre + 4))).toEqual([0xc3, 0x58, 0x00, 0xff]);
  });

  it("shrinks a larger picture to fit 600 x 600 and stays under the logo bound", async () => {
    const png = await rasterisePhisBillingSvgLogo(svg("<circle cx=\"500\" cy=\"1000\" r=\"400\"/>", "width=\"1000\" height=\"2000\""));
    const { width, height } = await sharp(png).metadata();
    expect([width, height]).toEqual([300, 600]);
    expect(png.byteLength).toBeLessThanOrEqual(PHIS_BILLING_RENDER_LOGO_MAX_BYTES);
  });

  it("refuses a script, a DOCTYPE and anything it would load from outside itself, but takes in-document and data references", async () => {
    for (const body of [
      "<script>1</script>",
      "<image href=\"https://example.com/a.png\" width=\"10\" height=\"10\"/>",
      "<image xlink:href=\"file:///etc/passwd\" width=\"10\" height=\"10\"/>",
      "<image href=\"logo.png\" width=\"10\" height=\"10\"/>",
      "<rect width=\"10\" height=\"10\" style=\"fill:url(http://example.com/x)\"/>",
      "<style>@import url(\"http://example.com/a.css\");</style>",
    ]) await expect(rasterisePhisBillingSvgLogo(svg(body))).rejects.toThrow(/outside itself/u);
    await expect(rasterisePhisBillingSvgLogo(new Uint8Array(Buffer.from("<!DOCTYPE svg [<!ENTITY x \"y\">]><svg xmlns=\"http://www.w3.org/2000/svg\"/>")))).rejects.toThrow(/outside itself/u);
    await expect(rasterisePhisBillingSvgLogo(svg("<defs><linearGradient id=\"g\"><stop offset=\"0\" stop-color=\"red\"/></linearGradient></defs><rect width=\"10\" height=\"10\" fill=\"url(#g)\"/>"))).resolves.toBeInstanceOf(Uint8Array);
    const dataPng = "data:image/png;base64," + (await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).png().toBuffer()).toString("base64");
    await expect(rasterisePhisBillingSvgLogo(svg(`<image href="${dataPng}" width="10" height="10"/>`))).resolves.toBeInstanceOf(Uint8Array);
  });

  it("says why a file that is no SVG cannot be rendered", async () => {
    await expect(rasterisePhisBillingSvgLogo(new Uint8Array(Buffer.from("not an svg")))).rejects.toThrow(/cannot be rendered/u);
  });
});
