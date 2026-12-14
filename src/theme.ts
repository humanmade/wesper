import type { ContextWarning } from './types.js';

export const additionalKinds = ['gradient', 'shadow', 'text-shadow', 'aspect-ratio', 'border-radius', 'dimension'] as const;
export type ThemeTokenKind = 'color' | 'font-family' | 'font-size' | 'spacing' | typeof additionalKinds[number];
export interface DuotonePreset {
  slug: string;
  label?: string;
  colors: string[];
  origin: ThemeTokenOrigin;
}
export type ThemeTokenOrigin = 'core' | 'theme' | 'user' | 'unknown';
export type ThemeTokenValueSource = 'resolved' | 'declared';
export interface ThemeToken { id: string; kind: ThemeTokenKind; slug: string; label?: string; value: string; valueSource: ThemeTokenValueSource; origin: ThemeTokenOrigin; references: { cssCustomProperty: string; cssValue: string; blockStyle: string }; }
export interface NormalizedThemeTokens {
  presets: ThemeToken[];
  colors: ThemeToken[];
  fontFamilies: ThemeToken[];
  fontSizes: ThemeToken[];
  spacing: ThemeToken[];
  additionalPresets: ThemeToken[];
  duotones: DuotonePreset[];
}

type Preset = Record<string, unknown>;
type Origin = { origin: ThemeTokenOrigin; precedence: number };

function object(value: unknown): value is Preset {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Normalize one family at a time so a malformed entry cannot erase other registries. */
export function parseThemeJsonSettings(
  settings: unknown, fontSizeValues?: unknown, warnings: ContextWarning[] = [],
): NormalizedThemeTokens {
  const read = (kind: ThemeTokenKind, group: string, key: string, property: string) =>
    effectivePresets(settings, group, key, kind, warnings, (entry, slug, origin, bucket, index) => {
      const resolved = kind === 'font-size' && (bucket === undefined
        ? arrayValue(fontSizeValues, index) : nestedArrayValue(fontSizeValues, bucket, index));
      const value = text(resolved) ? resolved : entry[property];
      if (!text(value)) return;
      return makeToken(kind, slug, value, text(entry.name) ? entry.name : undefined, origin, text(resolved) ? 'resolved' : 'declared');
    });
  const colors = read('color', 'color', 'palette', 'color');
  const fontFamilies = read('font-family', 'typography', 'fontFamilies', 'fontFamily');
  const fontSizes = read('font-size', 'typography', 'fontSizes', 'size');
  const spacing = read('spacing', 'spacing', 'spacingSizes', 'size');
  const presets = [...colors, ...fontFamilies, ...fontSizes, ...spacing].sort(byToken);
  // V1 readers use a closed four-kind registry. Keep new families adjacent
  // to it in the manifest so those readers retain their original contract.
  const additionalPresets = [
    ...read('gradient', 'color', 'gradients', 'gradient'),
    ...read('shadow', 'shadow', 'presets', 'shadow'),
    ...read('text-shadow', 'typography', 'textShadowPresets', 'textShadow'),
    ...read('aspect-ratio', 'dimensions', 'aspectRatios', 'ratio'),
    ...read('border-radius', 'border', 'radiusSizes', 'size'),
    ...read('dimension', 'dimensions', 'dimensionSizes', 'size'),
  ].sort(byToken);
  // WordPress generates duotone filters separately from scalar CSS variables.
  const duotones = effectivePresets(settings, 'color', 'duotone', 'duotone', warnings, (entry, slug, origin) => {
    if (!Array.isArray(entry.colors) || entry.colors.length < 2 || !entry.colors.every(text)) return;
    return { slug, origin, colors: [...entry.colors], ...(text(entry.name) ? { label: entry.name } : {}) };
  });
  return { presets, colors, fontFamilies, fontSizes, spacing, additionalPresets, duotones };
}

export function themeWarnings(settings: unknown): ContextWarning[] {
  return !settings || typeof settings !== 'object' || Array.isArray(settings)
    ? [{ code: 'theme.settings_unavailable', severity: 'warning', surface: 'theme.settings', message: 'Theme settings could not be normalized.', coverage: 'partial' }]
    : [];
}
function effectivePresets<T>(
  settings: unknown, group: string, key: string, kind: string, warnings: ContextWarning[],
  parse: (entry: Preset, slug: string, origin: ThemeTokenOrigin, bucket: string | undefined, index: number) => T | undefined,
): T[] {
  if (!object(settings) || !Object.hasOwn(settings, group)) return [];
  const section = settings[group];
  const winners = new Map<string, { value: T | undefined; precedence: number }>();
  let malformed = !object(section);
  const collection = object(section) ? section[key] : undefined;
  const visit = (entries: unknown, bucket?: string) => {
    if (!Array.isArray(entries)) { malformed = true; return; }
    const { origin, precedence }: Origin = originForBucket(bucket ?? '');
    entries.forEach((entry, index) => {
      if (!object(entry) || !text(entry.slug)) { malformed = true; return; }
      const slug = normalizePresetSlug(entry.slug);
      if (!slug) { malformed = true; return; }
      const value = parse(entry, slug, origin, bucket, index);
      if (value === undefined) malformed = true;
      // Do not resurrect a lower-precedence declaration under a broken override.
      const current = winners.get(slug);
      if (!current || precedence >= current.precedence) winners.set(slug, { value, precedence });
    });
  };
  if (object(collection)) {
    for (const [bucket, entries] of Object.entries(collection)) visit(entries, bucket);
  } else if (collection !== undefined) visit(collection);
  if (malformed) warnings.push({
    code: 'theme.invalid_preset', surface: `theme.tokens.presets.${kind}`,
    message: `One or more ${kind} presets could not be normalized.`, severity: 'warning', coverage: 'partial',
  });
  return [...winners.keys()].sort(compareStrings).flatMap((slug) => {
    const value = winners.get(slug)!.value;
    return value === undefined ? [] : [value];
  });
}

function makeToken(kind: ThemeTokenKind, slug: string, value: string, label: string | undefined, origin: ThemeTokenOrigin, valueSource: ThemeTokenValueSource): ThemeToken {
  const cssCustomProperty = `--wp--preset--${kind}--${slug}`;
  return { id: `${kind}:${slug}`, kind, slug, ...(label ? { label } : {}), value, valueSource, origin, references: { cssCustomProperty, cssValue: `var(${cssCustomProperty})`, blockStyle: `var:preset|${kind}|${slug}` } };
}
function arrayValue(values: unknown, index: number): string | undefined { return Array.isArray(values) && typeof values[index] === 'string' ? values[index] : undefined; }
function nestedArrayValue(values: unknown, bucket: string, index: number): string | undefined {
  return values && typeof values === 'object' && !Array.isArray(values)
    ? arrayValue((values as Record<string, unknown>)[bucket], index)
    : undefined;
}

/** Exact port of WordPress `_wp_to_kebab_case()` for theme.json preset slugs. */
function normalizePresetSlug(slug: string): string {
  const lower = 'a-z\\u00df-\\u00f6\\u00f8-\\u00ff';
  const upper = 'A-Z\\u00c0-\\u00d6\\u00d8-\\u00de';
  const breaks = '\\u0000-\\u002f\\u003a-\\u0040\\u005b-\\u0060\\u007b-\\u00bf\\u2000-\\u206f \\t\\v\\f\\u00a0\\ufeff\\n\\r\\u2028\\u2029\\u1680\\u180e\\u202f\\u205f\\u3000';
  const lowerChar = `[${lower}]`;
  const upperChar = `[${upper}]`;
  const breakChar = `[${breaks}]`;
  const misc = `[^${breaks}\\d${lower}${upper}]`;
  const miscLower = `(?:${lowerChar}|${misc})`;
  const miscUpper = `(?:${upperChar}|${misc})`;
  const expression = new RegExp([
    `${upperChar}?${lowerChar}+(?=${breakChar}|${upperChar}|$)`,
    `${miscUpper}+(?=${breakChar}|${upperChar}${miscLower}|$)`,
    `${upperChar}?${miscLower}+`,
    `${upperChar}+`,
    '\\d*(?:1ST|2ND|3RD|(?![123])\\dTH)(?=\\b|[a-z_])',
    '\\d*(?:1st|2nd|3rd|(?![123])\\dth)(?=\\b|[A-Z_])',
    '\\d+',
  ].join('|'), 'gu');
  return (slug.replaceAll("'", '').match(expression) ?? []).join('-').toLowerCase();
}
function originForBucket(bucket: string): { origin: ThemeTokenOrigin; precedence: number } {
  switch (bucket) {
    case 'default': case 'core': return { origin: 'core', precedence: 1 };
    // WordPress exposes this as an intermediate merge bucket, but it is not a
    // supported token-origin label: retain its precedence without inventing one.
    case 'blocks': return { origin: 'unknown', precedence: 2 };
    case 'theme': return { origin: 'theme', precedence: 3 };
    case 'user': case 'custom': return { origin: 'user', precedence: 4 };
    default: return { origin: 'unknown', precedence: 0 };
  }
}
function byToken(left: ThemeToken, right: ThemeToken): number { return compareStrings(left.kind, right.kind) || compareStrings(left.slug, right.slug) || compareStrings(left.label ?? '', right.label ?? '') || compareStrings(left.value, right.value); }
function compareStrings(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
