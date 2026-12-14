import { applySections } from './sender';

// Ersetzt {{name}}, {{email}} und beliebige {{feld}} aus vars – identisch zur Backend-Logik.
// Bedingte Abschnitte ({{#feld}}…{{/feld}}) zuerst: ohne Wert fallen sie weg.
export function personalize(str: string, vars: Record<string, string>): string {
  if (!str) return str;
  return applySections(str, vars).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
}
