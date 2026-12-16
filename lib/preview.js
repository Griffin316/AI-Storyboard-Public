/* A small copy of a picture, for showing it in the panel: at most maxWidth wide, as JPEG bytes. Uses the
 * page's own drawing (createImageBitmap, a canvas); plain old JavaScript, so it can be checked in a browser. */

async function shrinkImage(bytes, mime, maxWidth) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime || "image/png" }));
  const k = Math.min(1, maxWidth / Math.max(1, bmp.width));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));
  const size = { width: c.width, height: c.height };
  c.width = c.height = 0; // the drawing is let go at once
  if (!blob) throw new Error("no preview");
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ...size };
}

if (typeof module !== "undefined") module.exports = { shrinkImage };
