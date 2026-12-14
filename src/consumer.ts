import { additionalKinds, type ThemeToken, type ThemeTokenKind } from './theme.js';
import type { BindingField, BlockType, ContextWarning, SiteContext } from './types.js';
import { coverageFor, declaredWarningsFor, type CoverageStatus } from './warnings.js';

/** Whether a lookup was established by the manifest, disproved by complete evidence, or remains uncollected. */
export type LookupStatus = 'found' | 'absent' | 'unknown';

export type LookupResult<T> = FoundLookupResult<T> | UnresolvedLookupResult;

export interface FoundLookupResult<T> {
  status: 'found';
  /** The exact record reported by the manifest. */
  value: T;
  /** Evidence coverage for the registry queried by this lookup. */
  coverage: CoverageStatus;
  warnings: ContextWarning[];
  sourceManifestHash: string;
}

export interface UnresolvedLookupResult {
  status: 'absent' | 'unknown';
  /** Evidence coverage for the registry queried by this lookup. */
  coverage: CoverageStatus;
  warnings: ContextWarning[];
  sourceManifestHash: string;
}

/** Coverage and warnings for a registry queried by a consumer helper. */
export interface RegistryCoverage {
  /** Manifest surface whose collection establishes this registry's coverage. */
  surface: 'blocks' | 'contentModel' | 'theme.tokens';
  coverage: CoverageStatus;
  warnings: ContextWarning[];
}

export interface NativeTokenReference {
  kind: ThemeTokenKind;
  slug: string;
}

export type FieldReference = {
  postType: string;
  source?: string;
} & (
  /** Match a field's stable key when it is reported. */
  { key: string; name?: string }
  /** Match a field by its reported name when no stable key is available. */
  | { key?: never; name: string }
);

export interface FocusOptions {
  postTypes?: readonly string[];
  blocks?: readonly string[];
  tokenKinds?: readonly ThemeTokenKind[];
}

/**
 * A deliberately non-manifest projection. `sourceManifestHash` identifies its
 * parent only; it is not a hash of this view.
 */
export interface FocusedContext {
  kind: 'wesper.focused-context';
  settingsOrigin?: NonNullable<SiteContext['theme']>['settingsOrigin'];
  derived: true;
  sourceManifestHash: string;
  selection: {
    postTypes: string[];
    blocks: string[];
    tokenKinds: ThemeTokenKind[];
  };
  coverage: {
    postTypes: CoverageStatus;
    blocks: CoverageStatus;
    nativeTokens: CoverageStatus;
  };
  warnings: ContextWarning[];
  postTypes: Array<{ name: string; fields: BindingField[] }>;
  blocks: BlockType[];
  tokens: ThemeToken[];
}

/** Look up an emitted native WordPress preset without reimplementing its reference syntax. */
export function lookupNativeToken(context: SiteContext, reference: NativeTokenReference): LookupResult<ThemeToken> {
  const evidence = nativeTokenCoverage(context, reference.kind);
  const matches = nativeTokens(context).filter((token) => token.kind === reference.kind && token.slug === reference.slug);
  if (matches.length > 1) {
    return { status: 'unknown', coverage: 'partial', sourceManifestHash: context.provenance.sourceHash,
      warnings: [...evidence.warnings, { code: 'token.ambiguous', surface: 'theme.tokens', severity: 'warning', coverage: 'partial', message: 'Multiple native presets report this token identity.' }] };
  }
  return lookupResult(context, evidence, matches[0]);
}

/** Look up a registered block type. */
export function lookupBlock(context: SiteContext, name: string): LookupResult<BlockType> {
  const value = context.blocks?.types.find((block) => block.name === name);
  return lookupResult(context, blockRegistryCoverage(context, value?.name), value);
}

/** Registry membership survives gaps in individual block definitions.
 * Keep unknown warning codes conservative and strict collection unchanged. */
export function blockRegistryCoverage(context: SiteContext, name?: string): RegistryCoverage {
  const evidence = surfaceEvidence(context, 'blocks');
  const warnings = evidence.warnings.filter((warning) => {
    if (warning.coverage !== 'partial') return true;
    if (warning.code === 'blocks.owner_scan_incomplete' || warning.code === 'blocks.rest_legacy_metadata_unavailable') {
      return name !== undefined;
    }
    if (warning.code === 'blocks.provides_context_attribute_missing' || warning.code === 'blocks.style_conflict') {
      if (!warning.surface.startsWith('blocks.types.')) return true;
      return name !== undefined && warning.surface.startsWith(`blocks.types.${name}.`);
    }
    return true;
  });
  const coverage = context.blocks && warnings.every((warning) => warning.coverage === 'complete')
    ? 'complete' : evidence.coverage;
  return { surface: 'blocks', coverage, warnings };
}

// Older REST collectors synthesised non-bindable core/post-data rows.
// Keep the hashed document intact while excluding guesses from derived views.
function observedFields(context: SiteContext, fields: BindingField[]): BindingField[] {
  return context.provenance.collector === 'rest'
    ? fields.filter((field) => field.source !== 'core/post-data' || field.bindable !== false)
    : fields;
}

/** Look up a reported field, retaining its collector-provided binding arguments verbatim. */
export function lookupField(context: SiteContext, reference: FieldReference): LookupResult<BindingField> {
  if (reference.key === undefined && reference.name === undefined) {
    throw new TypeError('A field lookup requires a key or name.');
  }
  const evidence = surfaceEvidence(context, 'contentModel');
  const fields = context.contentModel?.postTypes.find((postType) => postType.name === reference.postType)?.fields ?? [];
  const matches = observedFields(context, fields).filter((field) =>
    (reference.key === undefined || field.key === reference.key) &&
    (reference.name === undefined || field.name === reference.name) &&
    (reference.source === undefined || field.source === reference.source),
  );
  // Field identities are unique within a source, not across sources.
  const ambiguous = matches.length > 1;
  const unmodelled = !matches.length && reference.source !== undefined &&
    !['core/post-meta', 'core/post-data'].includes(reference.source) &&
    context.bindings?.sources.some((source) => source.name === reference.source);
  if (ambiguous || unmodelled) {
    const warning: ContextWarning = {
      code: ambiguous ? 'field.ambiguous' : 'field.unmodelled_source',
      message: ambiguous ? 'Multiple sources match this field. Specify a binding source.'
        : 'The registered source has no established post-field catalogue for this selector.',
      surface: 'contentModel', severity: 'info', coverage: 'partial',
    };
    return { status: 'unknown', coverage: evidence.coverage === 'unavailable' ? 'unavailable' : 'partial',
      sourceManifestHash: context.provenance.sourceHash, warnings: [...evidence.warnings, warning] };
  }
  return lookupResult(context, evidence, matches[0]);
}

/**
 * Select a small, deterministic task view. This is intentionally not a
 * `SiteContext`: no source hash is asserted for data derived from a manifest.
 */
export function focusContext(context: SiteContext, options: FocusOptions = {}): FocusedContext {
  const selection = {
    postTypes: sortedUnique(options.postTypes ?? []),
    blocks: sortedUnique(options.blocks ?? []),
    tokenKinds: sortedUnique(options.tokenKinds ?? []) as ThemeTokenKind[],
  };
  const postTypes = (context.contentModel?.postTypes ?? [])
    .filter((postType) => selection.postTypes.includes(postType.name))
    .map((postType) => ({ ...postType, fields: [...observedFields(context, postType.fields)].sort(compareFields) }))
    .sort((left, right) => compare(left.name, right.name));
  const blocks = (context.blocks?.types ?? [])
    .filter((block) => selection.blocks.includes(block.name))
    .slice()
    .sort((left, right) => compare(left.name, right.name));
  const tokens = nativeTokens(context)
    .filter((token) => selection.tokenKinds.includes(token.kind))
    .slice()
    .sort(compareTokens);
  const warnings = relevantWarnings(context, selection);

  return {
    kind: 'wesper.focused-context',
    derived: true,
    sourceManifestHash: context.provenance.sourceHash,
    selection,
    ...(selection.tokenKinds.length && context.theme?.settingsOrigin ? { settingsOrigin: context.theme.settingsOrigin } : {}),
    coverage: {
      postTypes: surfaceEvidence(context, 'contentModel').coverage,
      blocks: surfaceEvidence(context, 'blocks').coverage,
      nativeTokens: focusedTokenCoverage(context, selection.tokenKinds),
    },
    warnings,
    postTypes,
    blocks,
    tokens,
  };
}

function focusedTokenCoverage(context: SiteContext, kinds: ThemeTokenKind[]): RegistryCoverage['coverage'] {
  if (!kinds.length) return nativeTokenCoverage(context).coverage;
  const statuses = kinds.map((kind) => nativeTokenCoverage(context, kind).coverage);
  if (statuses.every((status) => status === 'complete')) return 'complete';
  if (statuses.every((status) => status === 'unavailable')) return 'unavailable';
  return 'partial';
}

function lookupResult<T>(context: SiteContext, evidence: RegistryCoverage, value: T | undefined): LookupResult<T> {
  if (value !== undefined) {
    return { status: 'found', value, coverage: evidence.coverage, warnings: evidence.warnings, sourceManifestHash: context.provenance.sourceHash };
  }
  return { status: evidence.coverage === 'complete' ? 'absent' : 'unknown', coverage: evidence.coverage, warnings: evidence.warnings, sourceManifestHash: context.provenance.sourceHash };
}

function surfaceEvidence(context: SiteContext, surface: 'blocks' | 'contentModel'): RegistryCoverage {
  const result = coverageFor(context, [surface])[0];
  if (!result) throw new Error(`Coverage was not returned for ${surface}.`);
  return { surface, coverage: result.status, warnings: result.warnings };
}

/**
 * Theme settings and the native preset registry are independently collected.
 * Only an explicit `theme.tokens.presets` array attests the native registry;
 * the legacy color/spacing/typography arrays are readable data, not evidence
 * that native references were collected.
 */
export function nativeTokenCoverage(context: SiteContext, kind?: ThemeTokenKind): RegistryCoverage {
  const warnings = tokenWarnings(context).filter((warning) => !kind ||
    scopedWarningMatches(warning.surface, 'theme.tokens.presets', [kind]));
  const directUnavailable = warnings.some((warning) => warning.surface === 'theme.tokens' && warning.coverage === 'unavailable');
  const incomplete = warnings.some((warning) => warning.coverage === undefined || warning.coverage === 'partial' || warning.coverage === 'unavailable');
  const observed = kind && additionalKinds.some((extra) => extra === kind)
    ? Array.isArray(context.theme?.additionalPresets)
    : Array.isArray(context.theme?.tokens?.presets);
  return {
    surface: 'theme.tokens',
    coverage: directUnavailable ? 'unavailable' : incomplete ? 'partial' : observed ? 'complete' : 'unavailable',
    warnings,
  };
}

/** Theme-wide and native-registry warnings can affect token evidence; settings-only warnings cannot. */
function isNativeTokenWarning(warning: ContextWarning): boolean {
  return warning.surface === 'theme' || warning.surface === 'theme.tokens' || warning.surface.startsWith('theme.tokens.');
}

function nativeTokens(context: SiteContext): ThemeToken[] {
  return [
    ...(context.theme?.layerPresets ?? context.theme?.tokens?.presets ?? []),
    ...(context.theme?.additionalPresets ?? []),
  ].filter(isThemeToken);
}

function isThemeToken(value: unknown): value is ThemeToken {
  if (!value || typeof value !== 'object') return false;
  const token = value as Partial<ThemeToken>;
  return typeof token.id === 'string' && typeof token.kind === 'string' && typeof token.slug === 'string' &&
    typeof token.value === 'string' && token.references !== undefined;
}

// Older REST manifests only flagged theme.settings. Derive the gap without
// changing the hashed content or requiring new collectors to run again.
function tokenWarnings(context: SiteContext): ContextWarning[] {
  const warnings = declaredWarningsFor(context).filter(isNativeTokenWarning);
  if ((context.provenance.collector === 'rest' || context.theme?.settingsOrigin === 'theme') &&
      context.theme?.tokens?.presets && !warnings.some((warning) => warning.code === 'theme.effective_tokens_unknown')) {
    warnings.push({ code: 'theme.effective_tokens_unknown', surface: 'theme.tokens', severity: 'info',
      coverage: 'partial', message: 'Theme declarations exclude user overrides. Effective token values require merged settings.' });
  }
  return warnings;
}

function relevantWarnings(context: SiteContext, selection: FocusedContext['selection']): ContextWarning[] {
  return [...declaredWarningsFor(context).filter((warning) => !isNativeTokenWarning(warning)), ...tokenWarnings(context)]
    .filter((warning) => warningAppliesToSelection(warning, selection))
    .slice()
    .sort((left, right) => compare(left.surface, right.surface) || compare(left.code, right.code) || compare(left.message, right.message));
}

function warningAppliesToSelection(warning: ContextWarning, selection: FocusedContext['selection']): boolean {
  if (warning.surface === 'contentModel' || warning.surface.startsWith('contentModel.')) {
    return selection.postTypes.length > 0 && scopedWarningMatches(warning.surface, 'contentModel.postTypes', selection.postTypes);
  }
  if (warning.surface === 'blocks' || warning.surface.startsWith('blocks.')) {
    return selection.blocks.length > 0 && scopedWarningMatches(warning.surface, 'blocks.types', selection.blocks);
  }
  if (isNativeTokenWarning(warning)) {
    return selection.tokenKinds.length > 0 && scopedWarningMatches(warning.surface, 'theme.tokens.presets', selection.tokenKinds);
  }
  return false;
}

/** A warning beneath a named registry applies only when that named item was selected. */
function scopedWarningMatches(surface: string, prefix: string, selected: readonly string[]): boolean {
  if (!surface.startsWith(`${prefix}.`)) return true;
  const name = surface.slice(prefix.length + 1).split('.')[0];
  return name !== undefined && selected.includes(name);
}

function sortedUnique(values: readonly string[]): string[] { return [...new Set(values)].sort(compare); }
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function compareTokens(left: ThemeToken, right: ThemeToken): number { return compare(left.kind, right.kind) || compare(left.slug, right.slug); }
function compareFields(left: BindingField, right: BindingField): number { return compare(left.source, right.source) || compare(left.key ?? '', right.key ?? '') || compare(left.name, right.name); }
