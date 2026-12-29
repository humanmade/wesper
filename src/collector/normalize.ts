import { canonicalize, sourceHash } from '../canonical.js';
import { hasOwn, recordArray, recordOrUndefined, recordWithRecordArray, stringArrayMap } from '../evidence.js';
import { redactManifest, redactSecrets } from '../redact.js';
import { siteContextSchema } from '../schema.js';
import { parseThemeJsonSettings, themeWarnings } from '../theme.js';
import { coverageFor } from '../warnings.js';
import { CONTEXT_VERSION, SCHEMA_URL, CollectionTransportError, type ContextWarning, type SiteContext } from '../types.js';

/**
 * Revision of the shared WP-CLI/REST collection semantics. This is deliberately
 * independent of the package and manifest compatibility versions; bump it only
 * when the collector's observed/normalized output semantics change.
 */
export const COLLECTOR_VERSION = '0.3.1';

export function normalizeCollectorOutput(
  raw: Record<string, unknown>,
  opts: { collector: 'wp-cli' | 'rest'; collectorVersion: string },
): SiteContext {
  // Redact before deriving either hash. This also makes every subsequent
  // normalization step operate on the exact content we may return.
  const filtered = redactManifest(raw);
  const redactedRaw = record(withoutUndefined(filtered.value));
  const warnings = warningArray(redactedRaw.warnings);
  for (const warning of filtered.warnings) {
    if (!warnings.some((existing) => existing.code === warning.code && existing.surface === warning.surface)) warnings.push(warning);
  }
  const themeRaw = themeSection(redactedRaw);
  if (themeRaw) warnings.push(...themeWarnings(themeRaw.settings));

  const site = recordOrUndefined(redactedRaw.site);
  if (!site) {
    warnings.push({
      code: 'site.unavailable',
      severity: 'warning',
      surface: 'site',
      message: 'Site metadata was not returned by the collector.',
      coverage: 'unavailable',
    });
  }

  const collected: Record<string, unknown> = {
    $schema: SCHEMA_URL,
    contextVersion: CONTEXT_VERSION,
    // The required `site` envelope is retained, but an absent raw value is
    // warned about rather than being mistaken for successfully read emptiness.
    site: site ?? {},
    provenance: {
      collectedAt: new Date().toISOString(),
      collector: opts.collector,
      collectorVersion: opts.collectorVersion,
      sourceHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      partial: false,
      ...collectorMetrics(redactedRaw.provenance),
    },
    warnings,
  };
  const wordpress = recordOrUndefined(redactedRaw.wordpress);
  warnIfMalformed(warnings, redactedRaw, 'wordpress', Boolean(wordpress));
  if (wordpress) {
    collected.wordpress = wordpress;
  }
  warnIfMalformed(warnings, redactedRaw, 'theme', Boolean(themeRaw));
  if (themeRaw) {
    const settings = themeRaw.settings;
    const settingsAvailable = settings !== undefined && !Array.isArray(settings) && settings !== null && typeof settings === 'object';
    const { fontSizeValues: _fontSizeValues, ...themeEvidence } = themeRaw;
    const parsed = settingsAvailable ? parseThemeJsonSettings(settings, themeRaw.fontSizeValues, warnings) : undefined;
    const { additionalPresets, duotones, ...tokens } = parsed ?? {};
    const layerOnly = opts.collector === 'rest' && parsed;
    if (layerOnly) warnings.push({
      code: 'theme.effective_tokens_unknown', surface: 'theme.tokens', severity: 'info', coverage: 'partial',
      message: 'Theme declarations exclude user overrides. Effective token values require merged settings.',
    });
    collected.theme = {
      ...themeEvidence,
      // The core REST theme endpoint uses get_merged_data('theme'); WP-CLI's
      // wp_get_global_settings() also includes the custom/user layer.
      ...(settingsAvailable ? { settingsOrigin: opts.collector === 'rest' ? 'theme' : 'merged' } : {}),
      ...(settingsAvailable ? { themeJsonHash: sourceHash({ settings }) } : {}),
      // Older readers fall back to raw settings if presets is omitted. An
      // explicit empty match list and partial coverage prevent unsafe repairs.
      ...(layerOnly ? { layerPresets: layerOnly.presets, tokens: { presets: [] } } : parsed ? { tokens } : {}),
      ...(parsed ? { additionalPresets, duotones } : {}),
      ...(settingsAvailable ? { settings } : {}),
    };
  }
  const plugins = redactedRaw.plugins;
  const validPlugins = recordArray(plugins);
  warnIfMalformed(warnings, redactedRaw, 'plugins', validPlugins);
  if (validPlugins) {
    collected.plugins = sortPlugins(plugins);
  }
  const blocks = recordWithRecordArray(redactedRaw.blocks, 'types');
  warnIfMalformed(warnings, redactedRaw, 'blocks', Boolean(blocks));
  if (blocks) {
    collected.blocks = {
      types: sortBlocks(array(blocks.types), warnings),
    };
  }
  const bindingsRaw = bindingSection(redactedRaw);
  warnIfMalformed(warnings, redactedRaw, 'bindings', Boolean(bindingsRaw));
  if (bindingsRaw) {
    collected.bindings = {
      available: bindingsRaw.available,
      sources: sortBindingSources(array(bindingsRaw.sources)),
      supportedAttributes: sortSupportedAttributes(record(bindingsRaw.supportedAttributes)),
      warnings: sortWarnings(warningArray(bindingsRaw.warnings)),
    };
  }
  warnForBindingAttributeConsistency(warnings, collected);
  const contentModel = recordWithRecordArray(redactedRaw.contentModel, 'postTypes');
  const completeContentModel = contentModel && hasCompletePostTypes(contentModel.postTypes) ? contentModel : undefined;
  warnIfMalformed(warnings, redactedRaw, 'contentModel', Boolean(completeContentModel));
  if (completeContentModel) {
    const validTaxonomies = !hasOwn(completeContentModel, 'taxonomies') || taxonomyArray(completeContentModel.taxonomies);
    if (!validTaxonomies) {
      warnings.push({
        code: 'contentModel.taxonomies.invalid_evidence',
        severity: 'warning',
        surface: 'contentModel.taxonomies',
        message: 'The collector returned incomplete contentModel.taxonomies evidence; the taxonomy slice was omitted rather than normalized as empty.',
        coverage: 'partial',
      });
    }
    collected.contentModel = {
      postTypes: sortPostTypes(array(completeContentModel.postTypes)),
      ...(validTaxonomies && hasOwn(completeContentModel, 'taxonomies') ? { taxonomies: sortTaxonomies(array(completeContentModel.taxonomies)) } : {}),
    };
  }
  const patterns = recordWithRecordArray(redactedRaw.patterns, 'items');
  warnIfMalformed(warnings, redactedRaw, 'patterns', Boolean(patterns));
  if (patterns) {
    collected.patterns = {
      items: sortPatterns(array(patterns.items)),
    };
  }
  const media = recordWithRecordArray(redactedRaw.media, 'imageSizes');
  warnIfMalformed(warnings, redactedRaw, 'media', Boolean(media));
  if (media) {
    collected.media = {
      ...media,
      imageSizes: sortByName(array(media.imageSizes)),
    };
  }

  // Coverage derives from explicit observed surfaces and evidence-gap warnings,
  // never from severity. In particular, informational REST gaps still make the
  // manifest partial and are considered by strict collection.
  materializeOmittedEvidence(warnings, collected);
  collected.warnings = sortWarnings(warnings);
  // Redact synthesized values and materialize defaults once. Coverage only
  // changes the typed boolean, so it does not require another full parse.
  const context = siteContextSchema.parse(redactSecrets(withoutUndefined(collected)));
  context.provenance.partial = coverageFor(context).some((entry) => entry.status !== 'complete');
  context.provenance.sourceHash = sourceHash(context);
  return context;
}

function collectorMetrics(value: unknown): Record<string, unknown> {
  const provenance = recordOrUndefined(value);
  const metrics = provenance && recordOrUndefined(provenance.collectionMetrics);
  return metrics ? { collectionMetrics: metrics } : {};
}

function warningArray(value: unknown): ContextWarning[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((warning): warning is ContextWarning => {
    return Boolean(
      warning &&
        typeof warning === 'object' &&
        typeof (warning as ContextWarning).code === 'string' &&
        typeof (warning as ContextWarning).severity === 'string' &&
        typeof (warning as ContextWarning).message === 'string' &&
        typeof (warning as ContextWarning).surface === 'string',
    );
  });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * A missing collection key is unknown, rather than an empty result. Collectors
 * express a successful empty read with an explicit key such as `{ types: [] }`.
 */
function completeRecordSection(
  raw: Record<string, unknown>,
  section: string,
  requiredKeys: readonly string[],
): Record<string, unknown> | undefined {
  const value = recordOrUndefined(raw[section]);
  return value && requiredKeys.every((key) => hasOwn(value, key)) ? value : undefined;
}

function themeSection(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = recordOrUndefined(raw.theme);
  const evidenceKeys = ['settings', 'stylesheet', 'template', 'name', 'version', 'isBlockTheme'];
  return value && evidenceKeys.some((key) => hasOwn(value, key)) ? value : undefined;
}

function bindingSection(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = completeRecordSection(raw, 'bindings', ['available', 'sources', 'supportedAttributes']);
  const supportedAttributes = value && emptyArrayMap(value.supportedAttributes);
  return value &&
    typeof value.available === 'boolean' &&
    bindingSourceArray(value.sources) &&
    stringArrayMap(supportedAttributes)
    ? { ...value, supportedAttributes }
    : undefined;
}

/**
 * PHP's json_encode serializes an empty array as `[]`. At these known
 * dictionary boundaries only, retain an explicit empty transport value as an
 * empty object map. Missing values and non-empty arrays remain invalid.
 */
function emptyArrayMap(value: unknown): unknown {
  return Array.isArray(value) && value.length === 0 ? {} : value;
}

function hasCompletePostTypes(value: unknown): boolean {
  return Array.isArray(value) && value.every((postType) => {
    const record = recordOrUndefined(postType);
    return record && recordArray(record.fields);
  });
}

function taxonomyArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every((taxonomy) => {
    const record = recordOrUndefined(taxonomy);
    return Boolean(
      record &&
        typeof record.name === 'string' &&
        record.name.length > 0 &&
        Array.isArray(record.objectTypes) &&
        record.objectTypes.every((item) => typeof item === 'string'),
    );
  });
}

/**
 * Binding-source defaults distinguish a read empty/null value from an omitted
 * value, so validate these keys before Zod has a chance to apply defaults.
 */
function bindingSourceArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every((source) => {
    const record = recordOrUndefined(source);
    return Boolean(
      record &&
        typeof record.name === 'string' &&
        record.name.length > 0 &&
        hasOwn(record, 'usesContext') &&
        Array.isArray(record.usesContext) &&
        record.usesContext.every((item) => typeof item === 'string') &&
        (!hasOwn(record, 'argsSchema') || isJsonValue(record.argsSchema)) &&
        (!hasOwn(record, 'label') || record.label === null || typeof record.label === 'string'),
    );
  });
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  const object = recordOrUndefined(value);
  return object !== undefined && Object.values(object).every(isJsonValue);
}

function warnIfMalformed(
  warnings: ContextWarning[],
  raw: Record<string, unknown>,
  surface: string,
  valid: boolean,
): void {
  if (!valid && hasOwn(raw, surface)) {
    warnings.push({
      code: `${surface}.invalid_evidence`,
      severity: 'warning',
      surface,
      message: `The collector returned incomplete ${surface} evidence; the surface was omitted rather than normalized as empty.`,
      coverage: 'partial',
    });
  }
}

function materializeOmittedEvidence(warnings: ContextWarning[], collected: Record<string, unknown>): void {
  for (const surface of COLLECTION_SURFACES) {
    if (collected[surface] !== undefined || hasSurfaceWarning(warnings, surface)) {
      continue;
    }
    warnings.push({
      code: `${surface}.absent_evidence`,
      severity: 'warning',
      surface,
      message: `The collector omitted ${surface} evidence; the surface is unavailable rather than empty.`,
      coverage: 'unavailable',
    });
  }
}

/**
 * Registry metadata can be extended by WordPress filters, so retain it as
 * collected while making mismatches with the registered block attributes
 * visible to consumers.
 */
function warnForBindingAttributeConsistency(warnings: ContextWarning[], collected: Record<string, unknown>): void {
  const blocks = recordOrUndefined(collected.blocks);
  const bindings = recordOrUndefined(collected.bindings);
  if (!blocks) return;

  const blocksByName = new Map<string, { attributes: Record<string, unknown>; providesContext?: Record<string, unknown> }>();
  for (const block of array(blocks.types)) {
    const attributes = recordOrUndefined(block.attributes);
    if (typeof block.name === 'string' && attributes) {
      blocksByName.set(block.name, { attributes, providesContext: recordOrUndefined(block.providesContext) });
    }
  }
  const supportedAttributes = bindings && recordOrUndefined(bindings.supportedAttributes);
  if (supportedAttributes) {
    for (const [blockName, supported] of Object.entries(supportedAttributes)) {
      const block = blocksByName.get(blockName);
      if (!block || !Array.isArray(supported)) continue;
      for (const attribute of supported) {
        if (typeof attribute !== 'string' || hasOwn(block.attributes ?? {}, attribute)) continue;
        warnings.push({
          code: 'bindings.supported_attribute_missing',
          severity: 'warning',
          surface: `bindings.supportedAttributes.${blockName}.${attribute}`,
          message: `Binding support reports "${attribute}" for "${blockName}", but the registered block attributes do not include it.`,
          coverage: 'partial',
        });
      }
    }
  }

  for (const [blockName, block] of blocksByName.entries()) {
    if (!block.providesContext) continue;
    for (const [context, attribute] of Object.entries(block.providesContext)) {
      if (typeof attribute !== 'string' || hasOwn(block.attributes ?? {}, attribute)) continue;
      warnings.push({
        code: 'blocks.provides_context_attribute_missing',
        severity: 'warning',
        surface: `blocks.types.${blockName}.providesContext.${context}`,
        message: `Block "${blockName}" provides context "${context}" from "${attribute}", but the registered block attributes do not include it.`,
        coverage: 'partial',
      });
    }
  }
}

const COLLECTION_SURFACES = [
  'site',
  'wordpress',
  'theme',
  'plugins',
  'blocks',
  'bindings',
  'contentModel',
  'patterns',
  'media',
] as const;

function hasSurfaceWarning(warnings: ContextWarning[], surface: string): boolean {
  return warnings.some((warning) => warning.surface === surface || warning.surface.startsWith(`${surface}.`));
}

function array(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? (value.filter((item) => item && typeof item === 'object') as Array<Record<string, unknown>>)
    : [];
}

function sortByName(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByFields(items, ['name', 'key']);
}

function sortPlugins(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByFields(items, ['slug', 'name']);
}

function sortBindingSources(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByName(items).map((source) => ({
    ...source,
    usesContext: sortStrings(source.usesContext),
  }));
}

// Metadata and registered styles can describe the same name. Combine
// complementary evidence and leave conflicting properties unknown.
function mergeStyles(block: Record<string, unknown>, warnings: ContextWarning[]) {
  const groups = new Map<unknown, Record<string, unknown>[]>();
  for (const style of sortByName(array(block.styles))) {
    const group = groups.get(style.name) ?? [];
    group.push(style);
    groups.set(style.name, group);
  }
  return Array.from(groups, ([name, entries]) => {
    if (entries.length === 1) return entries[0]!;
    const merged: Record<string, unknown> = { name };
    for (const key of ['label', 'isDefault']) {
      const values = new Set(entries.map((entry) => entry[key]).filter((value) => value != null));
      if (values.size === 1) merged[key] = values.values().next().value;
      if (values.size > 1) warnings.push({
        code: 'blocks.style_conflict', surface: `blocks.types.${block.name}.styles.${name}.${key}`,
        message: 'Conflicting block style declarations left this property unknown.',
        severity: 'warning', coverage: 'partial',
      });
    }
    return merged;
  });
}

// Some plugins register an empty string for an unused asset. Leave other invalid values for validation.
export function withoutEmptyAssetHandles(handles: unknown): unknown {
  if (!Array.isArray(handles) || !handles.includes('')) return handles;
  return handles.filter((handle) => handle !== '');
}

function sortBlocks(items: Array<Record<string, unknown>>, warnings: ContextWarning[]): Array<Record<string, unknown>> {
  return sortByName(items).map((block) => {
    const assets = recordOrUndefined(block.assets);
    return {
      ...block,
      attributes: emptyArrayMap(block.attributes),
      supports: emptyArrayMap(block.supports),
      providesContext: emptyArrayMap(block.providesContext),
      ...(Array.isArray(block.parent) ? { parent: sortStrings(block.parent) } : {}),
      ...(Array.isArray(block.ancestor) ? { ancestor: sortStrings(block.ancestor) } : {}),
      ...(Array.isArray(block.allowedBlocks) ? { allowedBlocks: sortStrings(block.allowedBlocks) } : {}),
      ...(Array.isArray(block.usesContext) ? { usesContext: sortStrings(block.usesContext) } : {}),
      ...(Array.isArray(block.styles) ? { styles: mergeStyles(block, warnings) } : {}),
      ...(assets ? {
        assets: Object.fromEntries(
          Object.entries(assets).map(([key, handles]) => [key, sortStrings(withoutEmptyAssetHandles(handles))]),
        ),
      } : {}),
    };
  });
}

function sortPostTypes(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByName(items).map((postType) => ({
    ...postType,
    supports: emptyArrayMap(postType.supports),
    fields: sortByName(array(postType.fields)),
    taxonomies: sortStrings(postType.taxonomies),
  }));
}

function sortTaxonomies(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByName(items).map((taxonomy) => ({
    ...taxonomy,
    objectTypes: sortStrings(taxonomy.objectTypes),
  }));
}

function sortSupportedAttributes(value: Record<string, unknown>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([blockName, attributes]) => [
        blockName,
        sortStrings(attributes),
      ]),
  );
}

function sortPatterns(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sortByName(items).map((pattern) => sortSetProperties(pattern, ['categories', 'blockTypes', 'postTypes']));
}

function sortSetProperties(item: Record<string, unknown>, properties: string[]): Record<string, unknown> {
  const sorted = { ...item };
  for (const property of properties) {
    if (Array.isArray(item[property])) {
      sorted[property] = sortStrings(item[property]);
    }
  }
  return sorted;
}

function sortWarnings(warnings: ContextWarning[]): ContextWarning[] {
  return [...warnings].sort((left, right) => {
    for (const field of ['surface', 'code', 'severity', 'message'] as const) {
      const comparison = compareStrings(left[field], right[field]);
      if (comparison !== 0) {
        return comparison;
      }
    }
    return 0;
  });
}

function sortByFields(items: Array<Record<string, unknown>>, fields: string[]): Array<Record<string, unknown>> {
  return [...items].sort((left, right) => {
    for (const field of fields) {
      const comparison = compareStrings(String(left[field] ?? ''), String(right[field] ?? ''));
      if (comparison !== 0) {
        return comparison;
      }
    }
    return compareStrings(canonicalize(left), canonicalize(right));
  });
}

function sortStrings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new CollectionTransportError('Collector returned a malformed identifier list.', 'malformed_response');
  }
  return [...value].sort(compareStrings);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : withoutUndefined(item)));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([, nested]) => nested !== undefined)
      .map(([key, nested]) => [key, withoutUndefined(nested)]),
  );
}
