import { readFileSync, writeFileSync } from 'node:fs'

const tokens = JSON.parse(readFileSync('packages/tokens/tokens.json', 'utf8'))
const css = `:root {
  --text: ${tokens.color.text};
  color: var(--text);
  --base: ${tokens.color.base};
  --surface: ${tokens.color.surface};
  --light: ${tokens.color.light};
  --line: ${tokens.color.line};
  --muted: ${tokens.color.muted};
  --action-radius: ${tokens.radius.action};
  --choice-radius: ${tokens.radius.choice};
  --panel-radius: ${tokens.radius.panel};
  --control-line: ${tokens.color.controlLine};
  --control-hover: ${tokens.color.controlHover};
  --selected-line: ${tokens.color.selectedLine};
  --selected-text: ${tokens.color.selectedText};
  --accent: ${tokens.color.accent};
  --focus: var(--selected-text);
  --danger: ${tokens.color.danger};
  --ease: ${tokens.motion.ease};
}
`
writeFileSync('packages/tokens/tokens.css', css)
