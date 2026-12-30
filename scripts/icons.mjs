import { execFileSync } from 'node:child_process'
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temp = mkdtempSync(join(tmpdir(), 'kuritv-icons-'))
try {
  const logo = readFileSync('packages/tokens/public/mark.svg', 'utf8')
  const art = logo
    .replace('<svg ', '<svg x="149" y="149" width="726" height="726" ')
    .replace('fill="url(#cream)"', 'fill="url(#apricot)"')
  const source = join(temp, 'app.svg')
  writeFileSync(
    source,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" height="1024" width="1024">
      <defs>
        <linearGradient id="porcelain" x1=".44" x2=".56" y1="0" y2="1">
          <stop stop-color="#ffffff"/>
          <stop offset=".48" stop-color="#fffdf9"/>
          <stop offset="1" stop-color="#f1eee9"/>
        </linearGradient>
        <linearGradient id="edge" x2="0" y2="1">
          <stop stop-color="#ffffff"/>
          <stop offset=".48" stop-color="#f1ede7"/>
          <stop offset="1" stop-color="#d9d4cd"/>
        </linearGradient>
        <linearGradient id="apricot" x2="0" y2="1">
          <stop stop-color="#ffe4c1"/>
          <stop offset="1" stop-color="#ffad64"/>
        </linearGradient>
        <filter id="shadow" color-interpolation-filters="sRGB">
          <feDropShadow dx="0" dy="7" stdDeviation="8" flood-color="#a84512" flood-opacity=".16"/>
        </filter>
      </defs>
      <path fill="url(#porcelain)" stroke="url(#edge)" stroke-width="5" d="M372 82H652C757 82 818 88 871 137C923 185 942 246 942 372V652C942 778 923 839 871 887C818 936 757 942 652 942H372C267 942 206 936 153 887C101 839 82 778 82 652V372C82 246 101 185 153 137C206 88 267 82 372 82Z"/>
      <g filter="url(#shadow)">${art}</g>
    </svg>`,
  )
  execFileSync('npx', ['tauri', 'icon', source, '--output', temp], { shell: process.platform === 'win32' })
  mkdirSync('apps/desktop/src-tauri/icons', { recursive: true })
  for (const name of readdirSync(temp).filter((n) => /\.(png|ico|icns)$/.test(n)))
    copyFileSync(join(temp, name), join('apps/desktop/src-tauri/icons', name))
} finally {
  rmSync(temp, { recursive: true, force: true })
}
