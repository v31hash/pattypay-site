/* -----------------------------------------------------------------------
  QR-CODE
  ------------------------------------------------------------------------ */
// Draws a QR code as an SVG, for the scan to pay screen on the register.
// Uses the MIT-licensed qrcode-generator by Kazuhiko Arase, kept in
// src/vendor so cPanel needs no new npm install.
const qrcode = require('../vendor/qrcode');

// One path of 1x1 squares, with a 4-module quiet zone so phones read it
// easily off a screen.
function svg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = n + 8;
  let d = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

module.exports = { svg };
