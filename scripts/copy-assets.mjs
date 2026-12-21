import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outWeb = path.join(root, 'dist', 'web');
const outVendor = path.join(outWeb, 'vendor');

fs.mkdirSync(outVendor, { recursive: true });

const copies = [
  ['web/index.html', 'dist/web/index.html'],
  ['web/styles.css', 'dist/web/styles.css'],
  ['web/favicon.svg', 'dist/web/favicon.svg'],
  ['node_modules/@xterm/xterm/lib/xterm.js', 'dist/web/vendor/xterm.js'],
  ['node_modules/@xterm/xterm/css/xterm.css', 'dist/web/vendor/xterm.css'],
  ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'dist/web/vendor/addon-fit.js'],
  ['node_modules/@xterm/addon-canvas/lib/addon-canvas.js', 'dist/web/vendor/addon-canvas.js'],
];

for (const [srcRel, dstRel] of copies) {
  fs.copyFileSync(path.join(root, srcRel), path.join(root, dstRel));
}
