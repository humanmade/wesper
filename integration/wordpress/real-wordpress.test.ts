/*
 * Executable contract against WordPress, not mocks. Run via
 * integration/wordpress/run-real-wordpress.sh (WORDPRESS_VERSION selects a
 * matrix member). Fixtures contain no private-site content.
 */
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { checkTokenReference, lookupBlock, lookupField, summarize, collect, sourceHash, stringifyManifest, validate } from '../../src/index.js';
import { coverageFor } from '../../src/warnings.js';

const url = required('WESPER_TEST_URL');
const user = required('WESPER_TEST_USER');
const password = required('WESPER_TEST_APP_PASSWORD');
const wp = new URL('./integration/wordpress/bin/wp-compose', `file://${process.cwd()}/`).pathname;

const wpOptions = { collector: 'wp-cli' as const, wpBinary: wp, wpPath: '/var/www/html' };
const [first, second] = await Promise.all([collect(wpOptions), collect(wpOptions)]);
const execFile = promisify(execFileCallback);

// Source hashing must be independent of collection time and PHP registry order.
assert.equal(first.provenance.sourceHash, second.provenance.sourceHash);
assert.equal(first.provenance.sourceHash, sourceHash(first));
const saved = await mkdtemp(join(tmpdir(), 'wesper-contract-'));
try {
  const manifest = join(saved, 'site.context.json');
  await writeFile(manifest, stringifyManifest(first));
  assert.equal(validate(JSON.parse(stringifyManifest(first))).ok, true);
  await cli('validate', manifest);
  await cli('summarize', manifest, '--format', 'json');
} finally {
  const trash = join(homedir(), '.Trash');
  await mkdir(trash, { recursive: true });
  await execFile('mv', [saved, join(trash, basename(saved))]);
}

assert.equal(first.theme?.settingsOrigin, 'merged');
const tokens = first.theme?.tokens?.colors ?? [];
const shared = tokens.find((token) => token.slug === 'wesper-shared');
assert.deepEqual(shared && {
  value: shared.value, origin: shared.origin, css: shared.references.cssCustomProperty,
  style: shared.references.blockStyle,
}, { value: '#224466', origin: 'user', css: '--wp--preset--color--wesper-shared', style: 'var:preset|color|wesper-shared' });
assert.ok(tokens.some((token) => token.slug === 'wesper-theme-only'));
assert.ok(tokens.some((token) => token.slug === 'wesper-user-only'));
const sharedFontSize = first.theme?.tokens?.fontSizes.find((token) => token.slug === 'wesper-shared');
const presetCss = await wpJson('echo wp_json_encode(wp_get_global_stylesheet(array("variables")));');
const effectiveFontSize = presetCss.match(/--wp--preset--font-size--wesper-shared:\s*([^;]+);/)?.[1].trim();
assert.ok(effectiveFontSize, 'WordPress emits the fixture font-size custom property');
assert.deepEqual(sharedFontSize && {
  id: sharedFontSize.id, value: sharedFontSize.value, origin: sharedFontSize.origin,
  css: sharedFontSize.references.cssCustomProperty, style: sharedFontSize.references.blockStyle,
}, { id: 'font-size:wesper-shared', value: effectiveFontSize, origin: 'user', css: '--wp--preset--font-size--wesper-shared', style: 'var:preset|font-size|wesper-shared' });
assert.notEqual(shared?.id, sharedFontSize?.id, 'identical slugs remain distinct across token kinds');

const mustUsePlugin = first.plugins?.find((plugin) => plugin.slug === 'wesper-mu-contract.php');
assert.deepEqual(mustUsePlugin && {
  name: mustUsePlugin.name, active: mustUsePlugin.active, kind: mustUsePlugin.kind,
}, { name: 'Wesper must-use contract fixture', active: true, kind: 'mu-plugin' });

const contractBlock = first.blocks?.types.find((block) => block.name === 'wesper/contract-child');
assert.ok(contractBlock, 'the synthetic block must be observed');
assert.deepEqual(contractBlock.parent, ['wesper/contract-parent']);
assert.deepEqual(contractBlock.ancestor, ['core/group']);
assert.deepEqual(contractBlock.usesContext, ['postId', 'postType']);
assert.deepEqual(contractBlock.providesContext, { 'wesper/itemId': 'itemId' });
assert.deepEqual(contractBlock.styles, [{ name: 'quiet', label: 'Quiet', isDefault: true }]);
assert.deepEqual(contractBlock.assets?.scripts, []);
assert.deepEqual(contractBlock.assets?.viewScripts, ['wesper-contract-view']);
assert.deepEqual(contractBlock.assets?.styles, ['wesper-contract-style']);
assert.equal(contractBlock.render?.isDynamic, true);

const post = first.contentModel?.postTypes.find((type) => type.name === 'post');
assert.ok(post, 'the real post type must be observed');
const fields = new Map(post.fields.map((field) => [field.key, field]));
assert.equal(fields.get('wesper_global_meta')?.source, 'core/post-meta');
assert.equal(fields.get('wesper_subtype_meta')?.type, 'integer');
assert.ok(!fields.has('wesper_token_collision'), 'the globally hidden collision wins over the REST-visible subtype registration');
assert.ok(!fields.has('wesper_filtered_meta'), 'is_protected_meta filter excludes protected registrations');
const brief = first.contentModel?.postTypes.find((type) => type.name === 'wesper_brief');
assert.ok(brief, 'the synthetic post type must be observed');
assert.equal(brief.hierarchical, true);
assert.equal(brief.supports?.title, true);
assert.equal(brief.supports?.revisions, true);
assert.deepEqual(brief.owner, {
  status: 'matched', kind: 'plugin', slug: 'wesper-contract/wesper-contract.php',
  evidence: 'registration-call', path: 'wesper-contract.php',
});
assert.deepEqual(post.owner, {
  status: 'matched', kind: 'core', slug: 'wordpress',
  evidence: 'registration-call', path: 'wp-includes/post.php',
});
const topic = first.contentModel?.taxonomies?.find((taxonomy) => taxonomy.name === 'wesper_topic');
assert.ok(topic, 'the registered taxonomy must be observed');
assert.deepEqual(topic.objectTypes, ['wesper_brief']);
assert.deepEqual(topic.owner, brief.owner, 'post types and taxonomies use the same package identity');


const core = await wpJson(`
  $subtype = get_registered_meta_keys('post', 'post');
  $global = get_registered_meta_keys('post', '');
  $sources = array_keys(get_all_registered_block_bindings_sources());
	$post = get_page_by_title('Wesper fixture', OBJECT, 'post');
	$effective_collision = _block_bindings_post_meta_get_value(
		array('key' => 'wesper_token_collision'),
		(object) array('context' => array('postId' => $post->ID, 'postType' => 'post'))
	);
  echo wp_json_encode(array(
    'subtype' => $subtype['wesper_token_collision'],
    'global' => $global['wesper_token_collision'],
	'effectiveCollision' => $effective_collision,
    'protected' => is_protected_meta('wesper_filtered_meta', 'post'),
    'sources' => $sources
  ));
`);
assert.equal(core.subtype.type, 'integer');
assert.equal(core.global.type, 'string');
assert.equal(core.effectiveCollision, null, 'the core post-meta binding lookup uses the global collision registration');
assert.equal(core.protected, true);
assert.ok(first.bindings?.sources.some((source) => source.name === 'wesper/contract-source'));
assert.equal(first.bindings?.sources.some((source) => source.name === 'core/post-data'), core.sources.includes('core/post-data'));
assert.equal(post.fields.some((field) => field.source === 'core/post-data'), core.sources.includes('core/post-data'), 'an absent source produces no invented fields');
assert.ok(first.patterns?.items.some((pattern) => pattern.name === 'wesper-contract/registered-pattern'));
assert.ok(coverageFor(first, ['contentModel', 'patterns']).every((entry) => entry.status === 'complete'));
// Core also contains context mappings whose attributes are absent from its
// registry. Preserve those facts and require the corresponding evidence gaps.
const missingContextSurfaces = first.blocks!.types.flatMap((block) =>
  Object.entries(block.providesContext ?? {})
    .filter(([, attribute]) => !Object.hasOwn(block.attributes, attribute))
    .map(([context]) => `blocks.types.${block.name}.providesContext.${context}`),
).sort();
const blockWarnings = first.warnings.filter((warning) => warning.surface === 'blocks' || warning.surface.startsWith('blocks.'));
assert.ok(blockWarnings.every((warning) => warning.code === 'blocks.provides_context_attribute_missing'), 'no block collection or ownership scan failures');
assert.deepEqual(blockWarnings.map((warning) => warning.surface).sort(), missingContextSurfaces);
assert.equal(coverageFor(first, ['blocks'])[0].status, missingContextSurfaces.length ? 'partial' : 'complete');

// Authenticated and anonymous REST calls establish permitted and denied core
// surfaces. Their overlap is compared only where REST and WP-CLI are intended
// to describe the same API surface.
const observedMethods: string[] = [];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  observedMethods.push(init?.method ?? (input instanceof Request ? input.method : 'GET'));
  return nativeFetch(input, init);
};
let permitted;
let denied;
try {
  permitted = await collect({ collector: 'rest', wpUrl: url, wpUser: user, wpAppPassword: password });
  denied = await collect({ collector: 'rest', wpUrl: url });
} finally { globalThis.fetch = nativeFetch; }
assert.ok(observedMethods.length > 0 && observedMethods.every((method) => method === 'GET'), 'REST collection only issued read requests');
assert.ok(permitted.blocks?.types.length, 'authenticated REST exposes block types');
const permittedContractBlock = permitted.blocks?.types.find((block) => block.name === 'wesper/contract-child');
assert.ok(permittedContractBlock, 'authenticated REST exposes the synthetic block');
assert.deepEqual(permittedContractBlock.assets?.scripts, []);
assert.deepEqual(permittedContractBlock.assets?.styles, ['wesper-contract-style']);
assert.equal(permittedContractBlock.render?.isDynamic, true, 'REST reports WordPress core dynamic-render evidence');
const coreTypes = await restJson('/wp-json/wp/v2/types?context=edit');
const permittedBrief = permitted.contentModel?.postTypes.find((type) => type.name === 'wesper_brief');
assert.deepEqual(permittedBrief?.supports, coreTypes.wesper_brief.supports, 'authenticated type supports match edit-context core evidence');
assert.equal(permitted.contentModel?.postTypes.find((type) => type.name === 'post')?.restBase, 'posts');
assert.equal(permittedBrief?.restNamespace, coreTypes.wesper_brief.rest_namespace);
assert.equal(permitted.contentModel?.taxonomies?.find((taxonomy) => taxonomy.name === 'category')?.restBase, 'categories');
assert.equal(permittedBrief?.public, undefined, 'REST viewability is not raw WordPress public registration');
assert.equal(denied.contentModel?.postTypes.find((type) => type.name === 'wesper_brief')?.supports, undefined, 'anonymous view context does not invent support flags');
const queryRoute = await collect({ collector: 'rest', wpUrl: `${url}/?rest_route=/`, wpUser: user, wpAppPassword: password });
assert.deepEqual(queryRoute.blocks, permitted.blocks, 'explicit query-route collection matches pretty routes');
const permalinkStructure = await wpJson('echo wp_json_encode(get_option("permalink_structure"));');
try {
  await execFile(wp, ['--path=/var/www/html', 'rewrite', 'structure', '', '--hard']);
  const plain = await collect({ collector: 'rest', wpUrl: url, wpUser: user, wpAppPassword: password });
  assert.deepEqual(plain.blocks, permitted.blocks, 'plain-permalink collection preserves the core block registry');
  assert.deepEqual(plain.contentModel, permitted.contentModel, 'plain-permalink collection preserves edit-context types');
} finally {
  await execFile(wp, ['--path=/var/www/html', 'rewrite', 'structure', permalinkStructure, '--hard']);
}
const anonymousTheme = await anonymousRequest('/wp-json/wp/v2/themes?status=active');
assert.ok([401, 403].includes(anonymousTheme.status), 'anonymous core theme access is explicitly denied');
const deniedThemeCoverage = coverageFor(denied, ['theme'])[0]!;
assert.equal(deniedThemeCoverage.status, 'unavailable', 'the denied theme endpoint is represented as unavailable coverage');
assert.ok(deniedThemeCoverage.warnings.some((warning) => warning.reason === 'authentication_failed' || warning.reason === 'permission_denied'), 'theme coverage records the core denial reason');
assert.ok(permitted.patterns?.items.some((pattern) => pattern.name === 'wesper-contract/registered-pattern'), 'REST exposes the controlled fixture pattern');
const coreBlocks = await restJson('/wp-json/wp/v2/block-types?_fields=name');
const corePatterns = await restJson('/wp-json/wp/v2/block-patterns/patterns?_fields=name');
assert.ok(corePatterns.some((pattern: { name: string }) => pattern.name === 'wesper-contract/registered-pattern'));
assert.deepEqual(
  permitted.blocks?.types.map((block) => block.name).sort(),
  coreBlocks.map((block: { name: string }) => block.name).sort(),
  'block registry names agree across WP-CLI and real REST',
);
assert.deepEqual(first.blocks?.types.map((block) => block.name).sort(), coreBlocks.map((block: { name: string }) => block.name).sort());
assert.equal(permitted.theme?.settingsOrigin, 'theme');
assert.equal(permitted.provenance.partial, true, 'REST explicitly records unavailable native-only surfaces');
assert.ok(permitted.theme?.layerPresets?.some((token) => token.slug === 'wesper-theme-only'));
assert.ok(!permitted.theme?.layerPresets?.some((token) => token.slug === 'wesper-user-only'), 'REST is compared with its theme-only surface, not merged user settings');

assert.deepEqual(permitted.theme?.tokens?.presets, []);
assert.equal(checkTokenReference(permitted, { kind: 'color', slug: 'wesper-user-only' }).status, 'unknown');
assert.equal(lookupField(permitted, { postType: 'post', source: 'core/post-data', key: 'date' }).status, 'unknown');
assert.equal(lookupBlock(first, 'wesper/absent').status, 'absent');
const restTopic = permitted.contentModel?.taxonomies?.find((taxonomy) => taxonomy.name === 'wesper_topic');
assert.deepEqual(restTopic?.objectTypes, ['wesper_brief']);
assert.equal(restTopic?.owner, undefined);
assert.equal(restTopic?.public, undefined);
for (const context of [first, permitted]) {
  const button = context.blocks?.types.find((block) => block.name === 'core/button');
  assert.deepEqual(button?.styles?.map((style) => style.name), ['fill', 'outline', 'wesper-extra']);
  assert.equal(button?.styles?.find((style) => style.name === 'fill')?.isDefault, true);
  assert.equal(context.blocks?.types.find((block) => block.name === 'core/table')?.styles?.find((style) => style.name === 'regular')?.isDefault, true);
}

if (first.wordpress?.version?.startsWith('7.2')) {
  assert.deepEqual(first.bindings?.supportedAttributes['core/icon'], ['icon']);
  assert.deepEqual(first.bindings?.supportedAttributes['core/list-item'], ['content']);
  for (const context of [first, permitted]) {
    const block = (name: string) => context.blocks!.types.find((entry) => entry.name === name)!;
    assert.equal((block('core/math').attributes.latex as any).source, 'text');
    assert.equal((block('core/playlist-track').attributes.src as any).role, 'content');
    assert.ok(block('core/term-count').usesContext?.includes('termData'));
    assert.equal((block('core/paragraph').supports.typography as any).textShadow, true);
  }
  for (const id of ['text-shadow:light', 'gradient:wesper-fade', 'shadow:wesper-deep',
    'dimension:wesper-wide', 'aspect-ratio:wesper-wide', 'border-radius:wesper-round']) {
    const token = first.theme?.additionalPresets?.find((entry) => entry.id === id);
    assert.ok(token, `missing ${id}`);
    const cssValue = presetCss.split(token.references.cssCustomProperty + ':')[1]?.split(';')[0]?.trim();
    assert.equal(cssValue, token.value, `CSS value for ${id}`);
  }
  assert.deepEqual(first.theme?.duotones?.find((entry) => entry.slug === 'wesper-ink')?.colors, ['#112233', '#ffffff']);
  assert.match(presetCss, /--wp--preset--color--wesper-shared:\s*#224466;/);
  if (process.env.WESPER_GUTENBERG) {
    assert.equal(first.plugins?.find((plugin) => plugin.slug === 'gutenberg/gutenberg.php')?.version, '24.6.0');
    assert.ok(first.blocks?.types.find((block) => block.name === 'core/group')?.supports.transform);
    assert.ok(summarize(first).blockOwners!.ambiguous > 0);
  }
}
if (process.env.WESPER_PROOF_DIR) {
  await mkdir(process.env.WESPER_PROOF_DIR, { recursive: true });
  for (const context of [first, permitted]) {
    await writeFile(join(process.env.WESPER_PROOF_DIR, context.provenance.collector + '.json'), stringifyManifest(context));
  }
}
console.log('Observed fixture', summarize(first).counts, summarize(first).blockOwners);

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} must be set by run-real-wordpress.sh`);
  return value;
}

async function wpJson(php: string): Promise<any> {
  const { stdout } = await execFile(wp, ['--path=/var/www/html', 'eval', php]);
  return JSON.parse(stdout);
}

async function restJson(path: string): Promise<any> {
  const response = await nativeRequest(path);
  assert.equal(response.status, 200, `core REST request succeeded: ${path}`);
  return response.json();
}

function nativeRequest(path: string): Promise<Response> {
  const target = new URL(path, `${url}/`);
  return nativeFetch(target, { headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } });
}

function anonymousRequest(path: string): Promise<Response> {
  return nativeFetch(new URL(path, `${url}/`));
}

async function cli(...args: string[]): Promise<void> {
  try {
    await execFile('npx', ['tsx', 'src/cli.ts', ...args]);
  } catch (error: any) {
    assert.ok([0, 1].includes(error.code), `CLI command ran: ${error.message}`);
  }
}
