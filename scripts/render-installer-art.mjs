// 生成 NSIS 安装向导用的图片（src-tauri/installer/header.bmp、sidebar.bmp），并各存一份 PNG 供人工查看。
//   npm run installer:art
// 做法：playwright-core + 本机 Edge 渲染 HTML → 截取精确尺寸的 PNG → 在页面里用 canvas 解码出 RGBA 像素 → 在 Node 里手写 24 位未压缩 BMP。
// 不新增依赖，不下载浏览器。
import { chromium } from "playwright-core";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const COLORS = { bg: "#F4F5F4", deep: "#0B0D10", emerald: "#34D399" };
const logoSvg = readFileSync(join(root, "src/assets/logo.svg"), "utf8");

// 完整 Logo（带圆角方底），用于 header 与 sidebar
const fullLogo = (size) => logoSvg.replace(/width="512" height="512"/, `width="${size}" height="${size}"`);

const HEADER = { w: 150, h: 57 };
const SIDEBAR = { w: 164, h: 314 };

const headerHtml = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;width:${HEADER.w}px;height:${HEADER.h}px;background:${COLORS.bg};overflow:hidden;position:relative">
  <div style="position:absolute;left:${HEADER.w - 40 - 14}px;top:${(HEADER.h - 40) / 2}px;width:40px;height:40px">${fullLogo(40)}</div>
</body></html>`;

const sidebarHtml = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;width:${SIDEBAR.w}px;height:${SIDEBAR.h}px;background:radial-gradient(ellipse 90% 55% at 50% 34%, rgba(52,211,153,0.18), transparent 72%), ${COLORS.deep};overflow:hidden;position:relative;
  font-family:'Microsoft YaHei','微软雅黑','Segoe UI',sans-serif;color:#FAFAFA;text-align:center">
  <div style="position:absolute;left:0;top:56px;width:${SIDEBAR.w}px;display:flex;justify-content:center">${fullLogo(104)}</div>
  <div style="position:absolute;left:0;top:186px;width:${SIDEBAR.w}px;font-size:26px;font-weight:700;letter-spacing:0.5px;line-height:34px">Kovra</div>
  <div style="position:absolute;left:0;top:232px;width:${SIDEBAR.w}px;font-size:10.5px;color:#8A8F98;line-height:16px;letter-spacing:0.3px;white-space:nowrap">kovra.link</div>
</body></html>`;

// 在页面里把 PNG 解码成 RGBA 像素（data: URL 不会污染 canvas）
async function decodePng(page, pngBuffer, w, h) {
  const dataUrl = "data:image/png;base64," + pngBuffer.toString("base64");
  return page.evaluate(async ({ dataUrl, w, h }) => {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < data.length; i += chunk) {
      bin += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
    }
    return btoa(bin);
  }, { dataUrl, w, h });
}

// 24 位、BI_RGB（未压缩）、无 alpha 的 BMP；行自下而上，每行 4 字节对齐，像素 BGR
function encodeBmp24(rgba, w, h) {
  const rowSize = Math.ceil((w * 3) / 4) * 4;
  const pixelBytes = rowSize * h;
  const fileSize = 14 + 40 + pixelBytes;
  const buf = Buffer.alloc(fileSize);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // biBitCount
  buf.writeUInt32LE(0, 30); // biCompression = BI_RGB
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(2835, 38); // ~72 dpi
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);
  for (let y = 0; y < h; y++) {
    const srcRow = h - 1 - y; // bottom-up
    let o = 54 + y * rowSize;
    for (let x = 0; x < w; x++) {
      const i = (srcRow * w + x) * 4;
      buf[o++] = rgba[i + 2]; // B
      buf[o++] = rgba[i + 1]; // G
      buf[o++] = rgba[i]; // R
    }
  }
  return buf;
}

// 读回 BMP 文件头做校验
function checkBmp(file, expectW, expectH) {
  const b = readFileSync(file);
  const info = {
    file,
    signature: b.toString("ascii", 0, 2),
    bfOffBits: b.readUInt32LE(10),
    biSize: b.readUInt32LE(14),
    biWidth: b.readInt32LE(18),
    biHeight: b.readInt32LE(22),
    biBitCount: b.readUInt16LE(28),
    biCompression: b.readUInt32LE(30),
    fileSize: b.readUInt32LE(2),
  };
  const ok =
    info.signature === "BM" &&
    info.biSize === 40 &&
    info.biWidth === expectW &&
    info.biHeight === expectH &&
    info.biBitCount === 24 &&
    info.biCompression === 0 &&
    info.fileSize === b.length;
  console.log(JSON.stringify({ ...info, ok }));
  if (!ok) throw new Error("BMP 校验失败: " + file);
}

const outDir = join(root, "src-tauri/installer");
const shotDir = join(root, "docs/screenshots");
mkdirSync(outDir, { recursive: true });
mkdirSync(shotDir, { recursive: true });

const browser = await chromium.launch({ channel: "msedge" });
try {
  const ctx = await browser.newContext({ viewport: { width: 1, height: 1 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const targets = [
    { name: "header", html: headerHtml, ...HEADER },
    { name: "sidebar", html: sidebarHtml, ...SIDEBAR },
  ];
  for (const t of targets) {
    await page.setViewportSize({ width: t.w, height: t.h });
    await page.setContent(t.html);
    await page.evaluate(() => document.fonts.ready);
    const png = await page.screenshot({ clip: { x: 0, y: 0, width: t.w, height: t.h }, type: "png" });
    writeFileSync(join(shotDir, `installer-${t.name}.png`), png);
    const rgba = Buffer.from(await decodePng(page, png, t.w, t.h), "base64");
    if (rgba.length !== t.w * t.h * 4) throw new Error(`像素数不对: ${t.name}`);
    const bmp = encodeBmp24(rgba, t.w, t.h);
    const bmpPath = join(outDir, `${t.name}.bmp`);
    writeFileSync(bmpPath, bmp);
    checkBmp(bmpPath, t.w, t.h);
    console.log(`wrote src-tauri/installer/${t.name}.bmp and docs/screenshots/installer-${t.name}.png`);
  }
} finally {
  await browser.close();
}
