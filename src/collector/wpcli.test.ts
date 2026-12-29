import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectorSourceForTests, registrationObserverForTests } from './wpcli.js';
import { COLLECTOR_VERSION, normalizeCollectorOutput } from './normalize.js';
import { collect, sourceHash, stringifyManifest, validate } from '../index.js';
import { coverageFor, strictCoverageGaps } from '../warnings.js';

let mockedOutput = wpOutput();
let mockedError: Error | null = null;
let mockedStdout: string | undefined;
let waitForAbort = false;

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn((_file, _args, options, callback) => {
      if (waitForAbort) {
        (options as { signal?: AbortSignal }).signal?.addEventListener('abort', () => {
          callback(Object.assign(new Error('aborted'), { name: 'AbortError' }), { stdout: '', stderr: '' });
        }, { once: true });
        return;
      }
      callback(mockedError, { stdout: mockedStdout ?? JSON.stringify(mockedOutput), stderr: '' });
    }),
  };
});

function trashFixture(directory: string): void {
  try {
    execFileSync('trash', [directory]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const destination = join(homedir(), '.Trash');
    mkdirSync(destination, { recursive: true });
    renameSync(directory, join(destination, basename(directory)));
  }
}

describe('block metadata ownership', () => {
  it('discovers included nested MU packages without listing inactive files', () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'wesper-mu-')));
    try {
      mkdirSync(join(directory, 'active'));
      mkdirSync(join(directory, 'inactive'));
      const active = join(directory, 'active', 'plugin.php');
      const inactive = join(directory, 'inactive', 'plugin.php');
      writeFileSync(active, '<?php /* Plugin Name: Active */');
      writeFileSync(inactive, '<?php /* Plugin Name: Inactive */');
      const output = runEmbeddedCollector({ muRoot: directory, includedFiles: [active], pluginData: { [active]: { Name: 'Active' }, [inactive]: { Name: 'Inactive' } } });
      expect(output.plugins).toEqual([{ slug: 'active/plugin.php', name: 'Active', version: '', active: true, kind: 'mu-plugin' }]);
    } finally {
      trashFixture(directory);
    }
  });

  it('matches exact names, preserves ambiguous owners, and reports incomplete scans', () => {
    const directory = mkdtempSync(join(tmpdir(), 'wesper-owners-'));
    try {
      for (const name of ['one', 'two', 'broken']) mkdirSync(join(directory, name));
      writeFileSync(join(directory, 'one', 'block.json'), JSON.stringify({ name: 'unrelated-namespace/statistic' }));
      writeFileSync(join(directory, 'two', 'block.json'), JSON.stringify({ name: 'unrelated-namespace/statistic' }));
      writeFileSync(join(directory, 'broken', 'block.json'), '{');
      const source = collectorSourceForTests();
      const helper = source.slice(source.indexOf('function wesper_block_metadata_owners('), source.indexOf('$owner_roots = array();'));
      const run = (names: string[]) => JSON.parse(execFileSync('php', ['-r', `
        function wesper_warning($code, $surface, $message) { return compact('code', 'surface', 'message'); }
        ${helper}
        $warnings = array();
        $roots = json_decode(getenv('WESPER_OWNER_ROOTS'), true);
        $result = wesper_block_metadata_owners($roots, $warnings);
        echo json_encode(array($result, $warnings));
      `], { encoding: 'utf8', env: { ...process.env, WESPER_OWNER_ROOTS: JSON.stringify(names.map(name => ({ directory: join(directory, name), kind: 'mu-plugin', slug: `${name}/plugin.php` }))) } }));
      const [single] = run(['one']);
      expect(single[1]).toBe(true);
      expect(single[0]['unrelated-namespace/statistic']).toEqual({ status: 'matched', kind: 'mu-plugin', slug: 'one/plugin.php', evidence: 'block-metadata', path: 'block.json' });
      mkdirSync(join(directory, 'one', 'build'));
      writeFileSync(join(directory, 'one', 'build', 'block.json'), JSON.stringify({ name: 'unrelated-namespace/statistic' }));
      expect(run(['one'])[0][0]['unrelated-namespace/statistic'].status).toBe('matched');
      const [ambiguous] = run(['two', 'one']);
      expect(ambiguous[0]['unrelated-namespace/statistic']).toEqual({ status: 'unknown', reason: 'ambiguous_metadata' });
      const [incomplete, warnings] = run(['one', 'broken']);
      expect(incomplete[1]).toBe(false);
      expect(warnings[0].code).toBe('blocks.owner_scan_incomplete');
    } finally {
      trashFixture(directory);
    }
  });
});

describe('content registration ownership across site layouts', () => {
  it('observes wrappers, themes, single-file MU plugins, replacements and unknown callers', () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'wesper-registration-')));
    try {
      for (const name of ['plugin', 'replacement', 'theme', 'mu', 'shared', 'wordpress/wp-includes']) mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, 'shared/wrapper.php'), '<?php function wrapped_registration($name) { register_post_type($name); }');
      writeFileSync(join(directory, 'plugin/register.php'), "<?php register_post_type('plain'); wrapped_registration('wrapped'); register_taxonomy('topic'); register_post_type('replace');");
      writeFileSync(join(directory, 'replacement/register.php'), "<?php register_post_type('replace');");
      writeFileSync(join(directory, 'theme/functions.php'), "<?php register_post_type('landing');");
      writeFileSync(join(directory, 'mu/single.php'), "<?php register_post_type('single');");
      writeFileSync(join(directory, 'shared/unknown.php'), "<?php register_post_type('unmapped');");
      writeFileSync(join(directory, 'wordpress/wp-includes/post.php'), "<?php register_post_type('post');");
      symlinkSync(join(directory, 'theme'), join(directory, 'theme-link'), 'dir');
      const roots = [
        { directory: join(directory, 'plugin'), kind: 'plugin', slug: 'plugin/plugin.php' },
        { directory: join(directory, 'replacement'), kind: 'plugin', slug: 'replacement/plugin.php' },
        { directory: join(directory, 'theme-link'), kind: 'theme', slug: 'example-theme' },
        { directory: join(directory, 'mu'), entry: join(directory, 'mu/single.php'), kind: 'mu-plugin', slug: 'single.php' },
      ];
      const source = collectorSourceForTests();
      const helper = source.slice(source.indexOf('function wesper_registration_owner('), source.indexOf('$registration_roots = $owner_roots;'));
      const output = JSON.parse(execFileSync('php', ['-r', `
        ${registrationObserverForTests()}
        function register_post_type($name) { foreach ($GLOBALS['wp_filter']['registered_post_type'][PHP_INT_MAX] as $hook) call_user_func($hook['function'], $name); }
        function register_taxonomy($name) { foreach ($GLOBALS['wp_filter']['registered_taxonomy'][PHP_INT_MAX] as $hook) call_user_func($hook['function'], $name); }
        $base = getenv('WESPER_REGISTRATION_BASE');
        define('ABSPATH', $base . '/wordpress/');
        foreach (array('shared/wrapper.php', 'plugin/register.php', 'replacement/register.php', 'theme/functions.php', 'mu/single.php', 'shared/unknown.php', 'wordpress/wp-includes/post.php') as $file) require $base . '/' . $file;
        ${helper}
        function deep_registration($depth) { if ($depth) deep_registration($depth - 1); else register_post_type('deep'); }
        deep_registration(80);
        $roots = json_decode(getenv('WESPER_REGISTRATION_ROOTS'), true);
        $output = array();
        foreach (array('plain', 'wrapped', 'replace', 'landing', 'single', 'unmapped', 'post', 'unobserved', 'deep') as $name) $output[$name] = wesper_registration_owner('post_type', $name, $roots);
        $output['topic'] = wesper_registration_owner('taxonomy', 'topic', $roots);
        $library_roots = $roots; $library_roots[] = array('directory' => $base . '/shared', 'kind' => 'plugin', 'slug' => 'framework/framework.php');
        $output['sharedPlugin'] = wesper_registration_owner('post_type', 'wrapped', $library_roots);
        $duplicate = $roots[0]; $duplicate['slug'] = 'other/plugin.php'; $roots[] = $duplicate;
        $output['ambiguous'] = wesper_registration_owner('post_type', 'plain', $roots);
        echo json_encode($output);
      `], { encoding: 'utf8', env: { ...process.env, WESPER_REGISTRATION_BASE: directory, WESPER_REGISTRATION_ROOTS: JSON.stringify(roots) } }));
      for (const name of ['plain', 'wrapped', 'topic']) expect(output[name]).toEqual({ status: 'matched', kind: 'plugin', slug: 'plugin/plugin.php', evidence: 'registration-call', path: 'register.php' });
      expect(output.replace.slug).toBe('replacement/plugin.php');
      expect(output.landing).toMatchObject({ kind: 'theme', slug: 'example-theme', path: 'functions.php' });
      expect(output.single).toMatchObject({ kind: 'mu-plugin', slug: 'single.php', path: 'single.php' });
      expect(output.post).toMatchObject({ kind: 'core', slug: 'wordpress', path: 'wp-includes/post.php' });
      expect(output.deep).toEqual({ status: 'unknown', reason: 'incomplete_registration_trace' });
      expect(output.unmapped).toEqual({ status: 'unknown', reason: 'unmapped_registration' });
      expect(output.unobserved).toEqual({ status: 'unknown', reason: 'registration_not_observed' });
      expect(output.sharedPlugin).toEqual({ status: 'unknown', reason: 'ambiguous_registration' });
      expect(output.ambiguous).toEqual({ status: 'unknown', reason: 'ambiguous_registration' });
    } finally {
      trashFixture(directory);
    }
  });
});

describe('WP-CLI collector', () => {
  afterEach(() => {
    mockedOutput = wpOutput();
    mockedError = null;
    mockedStdout = undefined;
    waitForAbort = false;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('uses execFile argv rather than shell interpolation', async () => {
    const context = await collect({
      collector: 'wp-cli',
      wpPath: '/tmp/wp',
      wpUrl: 'https://example.test',
      ssh: 'example',
      wpBinary: 'wp',
    });

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledWith(
      'wp',
      expect.arrayContaining(['--ssh=example', '--path=/tmp/wp', '--url=https://example.test', `--exec=${registrationObserverForTests()}`, 'eval']),
      expect.objectContaining({ encoding: 'utf8' }),
      expect.any(Function),
    );
    expect(context.bindings?.supportedAttributes['core/paragraph']).toEqual(['content']);
    expect(context.theme?.tokens?.colors[0]).toMatchObject({ id: 'color:primary', value: '#0057ff' });
    expect(context.provenance.partial).toBe(false);
    expect(context.provenance.collectorVersion).toBe(COLLECTOR_VERSION);
  });

  it('keeps unavailable global settings absent instead of serializing an authoritative empty array', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("$settings = function_exists('wp_get_global_settings') ? wp_get_global_settings() : null;");
    expect(source).toContain("if (is_array($settings)) {");
  });

  it('uses WordPress to resolve the CSS value of font-size presets', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("wp_get_typography_font_size_value($preset, $settings)");
    expect(source).toContain("$theme_data['fontSizeValues'] = $font_size_values;");
  });

  it('collects consumer-neutral extension, content-model, and authoring facts', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("function_exists('get_mu_plugins') ? get_mu_plugins() : array()");
    expect(source).toContain("'kind' => 'mu-plugin'");
    expect(source).toContain("'allowedBlocks' => isset($block_type->allowed_blocks)");
    expect(source).toContain("'providesContext' => wesper_json_map(isset($block_type->provides_context)");
    expect(source).toContain("'viewScriptModules' => array_values((array) (isset($block_type->view_script_module_ids)");
    expect(source).toContain("'render' => array('isDynamic' => method_exists($block_type, 'is_dynamic')");
    expect(source).toContain("'supports' => wesper_json_map(function_exists('get_all_post_type_supports')");

    const context = normalizeCollectorOutput(
      {
        site: {},
        plugins: [{ slug: 'site-context.php', name: 'Site Context', active: true, kind: 'mu-plugin' }],
        blocks: {
          types: [{
            name: 'example/child',
            attributes: {},
            supports: {},
            source: 'plugin',
            parent: ['example/parent'],
            ancestor: null,
            allowedBlocks: null,
            usesContext: ['postType', 'postId'],
            providesContext: { 'example/itemId': 'itemId' },
            styles: [{ name: 'quiet', label: 'Quiet', isDefault: true }],
            assets: {
              editorScripts: ['example-editor'], scripts: [], viewScripts: ['example-view'],
              viewScriptModules: ['example/module'], editorStyles: [], styles: ['example-style'], viewStyles: [],
            },
            render: { isDynamic: true },
          }],
        },
        contentModel: {
          postTypes: [{
            name: 'brief', label: 'Briefs', public: false, showInRest: true, hierarchical: true,
            supports: { title: true, revisions: true }, taxonomies: ['topic'], fields: [],
          }],
        },
        warnings: [],
      },
      { collector: 'wp-cli', collectorVersion: 'test' },
    );

    expect(context.plugins?.[0]).toMatchObject({ kind: 'mu-plugin', active: true });
    expect(context.blocks?.types[0]).toMatchObject({
      parent: ['example/parent'],
      usesContext: ['postId', 'postType'],
      render: { isDynamic: true },
      assets: { viewScripts: ['example-view'], viewScriptModules: ['example/module'] },
    });
    expect(context.contentModel?.postTypes[0]).toMatchObject({
      hierarchical: true,
      supports: { title: true, revisions: true },
    });
  });

  it('ignores empty block asset handles without losing the block or changing its hash', async () => {
    const assets = { scripts: ['', 'form-z', '0', '', 'form-a'], styles: [''], viewScriptModules: ['', 'form/view'] };
    const block = { name: 'example/form', attributes: {}, supports: {}, source: 'plugin', assets };
    mockedOutput.blocks = { types: [block] };
    const read = () => collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const context = await read();
    const clean = { scripts: ['0', 'form-a', 'form-z'], styles: [], viewScriptModules: ['form/view'] };
    expect(context.blocks?.types[0]).toMatchObject({ name: block.name, assets: clean });
    expect(context.provenance.partial).toBe(false);

    mockedOutput.blocks = { types: [{ ...block, assets: clean }] };
    expect((await read()).provenance.sourceHash).toBe(context.provenance.sourceHash);
  });

  it('rejects URL userinfo before it enters WP-CLI argv', async () => {
    const password = 'synthetic-wpcli-app-password';

    await expect(
      collect({ collector: 'wp-cli', wpPath: '/tmp/wp', wpUrl: `https://synthetic-user:${password}@example.test` }),
    ).rejects.toThrow('--wp-url must not contain URL credentials.');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('does not expose failing WP-CLI command arguments', async () => {
    const password = 'synthetic-command-password';
    mockedError = new Error(`Command failed: wp --url=https://synthetic-user:${password}@example.test eval`);

    let failure: Error | undefined;
    try {
      await collect({ collector: 'wp-cli', wpPath: '/tmp/wp', wpUrl: 'https://example.test' });
    } catch (error) {
      failure = error as Error;
    }

    expect(failure).toMatchObject({
      code: 'WESPER_TRANSPORT',
      reason: 'process_failed',
      message: 'WP-CLI collector failed to run. Check WP-CLI availability and collector options.',
    });
    expect(failure?.message).not.toContain(password);
  });

  it('reports caller cancellation while WP-CLI is in flight', async () => {
    waitForAbort = true;
    const controller = new AbortController();
    const pending = collect({ collector: 'wp-cli', wpPath: '/tmp/wp', signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'WESPER_TRANSPORT', reason: 'cancelled' });
    expect(execFile).toHaveBeenCalledOnce();
  });

  it('reports the collection deadline while WP-CLI is in flight', async () => {
    waitForAbort = true;

    await expect(collect({ collector: 'wp-cli', wpPath: '/tmp/wp', timeoutMs: 1 })).rejects.toMatchObject({
      code: 'WESPER_TRANSPORT', reason: 'deadline_exceeded',
    });
    expect(execFile).toHaveBeenCalledOnce();
  });

  it('does not expose malformed collector output in parser failures', async () => {
    const password = 'synthetic-collector-output-password';
    mockedStdout = `{\"error\": \"Authorization: Basic ${password}\"`;

    let failure: Error | undefined;
    try {
      await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    } catch (error) {
      failure = error as Error;
    }

    expect(failure).toMatchObject({
      code: 'WESPER_TRANSPORT',
      message: 'Collector failed: WP-CLI collector returned malformed JSON.',
    });
    expect(failure?.message).not.toContain(password);
  });

  it('rejects unclassified binding evidence warnings in strict mode', async () => {
    mockedOutput = {
      ...wpOutput(),
      warnings: [
        {
          code: 'bindings.read_failed',
          severity: 'info',
          surface: 'bindings',
          message: 'Binding source evidence could not be read.',
        },
      ],
    };

    await expect(collect({ collector: 'wp-cli', wpPath: '/tmp/wp', strict: true })).rejects.toMatchObject({
      code: 'WESPER_STRICT_POLICY',
      message: expect.stringContaining('bindings (partial)'),
    });
    await expect(collect({ collector: 'wp-cli', wpPath: '/tmp/wp' })).resolves.toMatchObject({
      provenance: { partial: true },
    });
  });

  it('preserves omitted raw surfaces instead of fabricating empty sections', async () => {
    mockedOutput = {
      ...wpOutput(),
      warnings: [
        {
          code: 'patterns.unavailable',
          severity: 'warning',
          surface: 'patterns',
          message: 'Patterns could not be collected.',
        },
      ],
    };
    delete mockedOutput.patterns;

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });

    expect(context.patterns).toBeUndefined();
    expect(context.warnings).toContainEqual({
      code: 'patterns.unavailable',
      severity: 'warning',
      surface: 'patterns',
      message: 'Patterns could not be collected.',
    });
  });

  it('does not normalize malformed collector data as successful empty evidence', () => {
    const context = normalizeCollectorOutput(
      {
        site: { environment: 'local', isMultisite: false },
        blocks: {},
        bindings: { available: true },
        contentModel: { postTypes: [{ name: 'post' }] },
        warnings: [],
      },
      { collector: 'wp-cli', collectorVersion: 'test' },
    );

    expect(context.blocks).toBeUndefined();
    expect(context.bindings).toBeUndefined();
    expect(context.contentModel).toBeUndefined();
    expect(context.provenance.partial).toBe(true);
    expect(context.warnings.map((warning) => warning.code)).toEqual(
      expect.arrayContaining(['blocks.invalid_evidence', 'bindings.invalid_evidence', 'contentModel.invalid_evidence']),
    );
  });

  it('rejects malformed identifier-list members instead of coercing them to strings', () => {
    for (const categories of [[null], [42], [{}]]) {
      expect(() => normalizeCollectorOutput({ site: {}, patterns: { items: [{ name: 'test/pattern', categories }] } },
        { collector: 'wp-cli', collectorVersion: 'test' })).toThrow('malformed identifier list');
    }
  });

  it('preserves unavailable versus successfully empty PHP pattern registries', () => {
    const unavailable = runEmbeddedCollector({});
    expect(unavailable.patterns).toBeUndefined();
    expect(unavailable.warnings).toContainEqual(expect.objectContaining({ code: 'patterns.unavailable', coverage: 'unavailable' }));
    const empty = runEmbeddedCollector({ patternsApi: true });
    expect(empty.patterns).toEqual({ items: [] });
    expect(warningCodes(empty)).not.toContain('patterns.unavailable');
  });

  it('normalizes only explicit PHP empty-array dictionary transport values', () => {
    const context = normalizeCollectorOutput(
      {
        site: {},
        blocks: { types: [{ name: 'test/block', attributes: [], supports: [], source: 'plugin' }] },
        bindings: { available: true, sources: [], supportedAttributes: [], warnings: [] },
        contentModel: { postTypes: [] },
        warnings: [],
      },
      { collector: 'wp-cli', collectorVersion: 'test' },
    );

    expect(context.blocks?.types[0]).toMatchObject({ attributes: {}, supports: {} });
    expect(context.bindings?.supportedAttributes).toEqual({});
    expect(validate(JSON.parse(stringifyManifest(context))).ok).toBe(true);
    expect(context.provenance.sourceHash).toBe(sourceHash(context));

    expect(() => normalizeCollectorOutput(
      {
        site: {},
        blocks: { types: [{ name: 'test/block', attributes: ['not-a-map'], supports: {}, source: 'plugin' }] },
        warnings: [],
      },
      { collector: 'wp-cli', collectorVersion: 'test' },
    )).toThrow();
  });

  it('serializes PHP empty dictionary boundaries as JSON objects', () => {
    const helper = collectorSourceForTests().match(/function wesper_json_map\(\$value\) \{[\s\S]*?\n\}/)?.[0];
    expect(helper).toBeDefined();

    const output = execFileSync(
      'php',
      ['-r', `${helper}\necho json_encode(array('attributes' => wesper_json_map(array()), 'supports' => wesper_json_map(array()), 'supportedAttributes' => wesper_json_map(array())));`],
      { encoding: 'utf8' },
    );

    expect(JSON.parse(output)).toEqual({ attributes: {}, supports: {}, supportedAttributes: {} });
  });

  it('does not default missing nested binding-source evidence to empty/null', () => {
    const context = normalizeCollectorOutput(
      {
        site: { environment: 'local', isMultisite: false },
        blocks: { types: [] },
        bindings: {
          available: true,
          sources: [{ name: 'acme/incomplete-source' }],
          supportedAttributes: {},
          warnings: [],
        },
        contentModel: { postTypes: [] },
        warnings: [],
      },
      { collector: 'wp-cli', collectorVersion: 'test' },
    );

    expect(context.bindings).toBeUndefined();
    expect(context.warnings).toContainEqual({
      code: 'bindings.invalid_evidence',
      severity: 'warning',
      surface: 'bindings',
      coverage: 'partial',
      message: expect.any(String),
    });
    expect(context.provenance.partial).toBe(true);
    expect(coverageFor(context, ['bindings'])).toMatchObject([{ status: 'partial' }]);
    expect(strictCoverageGaps(context)).toContainEqual(expect.objectContaining({ surface: 'bindings', status: 'partial' }));
  });

  it('uses names from WordPress indexed registry records', async () => {
    mockedOutput = {
      ...wpOutput(),
      // WP_Block_Patterns_Registry::get_all_registered() returns an indexed list.
      patterns: {
        items: [
          { name: 'example/banner', title: 'Banner' },
          { name: 'plugin/call-to-action', title: 'Call to action' },
        ],
      },
    };

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const source = collectorSourceForTests();

    expect(context.patterns?.items.map((item) => item.name)).toEqual(['example/banner', 'plugin/call-to-action']);
    expect(source).toContain('get_all_registered() as $pattern)');
    expect(source).toContain("'name' => $pattern['name']");
    expect(source).toContain("!is_string($pattern['name'])");
    expect(source).toContain("'patterns.invalid_identifier'");
    expect(source).not.toContain('get_all_registered() as $name => $pattern)');
  });

  it('preserves the same pattern identifiers as REST for equivalent patterns', async () => {
    const patterns = [
      { name: 'example/banner', title: 'Banner', categories: ['featured'], blockTypes: ['core/group'], postTypes: ['page'] },
      { name: 'plugin/call-to-action', title: 'Call to action', categories: [], blockTypes: [], postTypes: [] },
    ];
    mockedOutput = { ...wpOutput(), patterns: { items: patterns } };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = String(input);
        let body: unknown;
        if (new URL(url).pathname.endsWith('/wp-json/')) {
          body = { name: 'Example' };
        } else if (url.includes('/wp/v2/themes')) {
          body = [];
        } else if (url.includes('/wp/v2/block-types')) {
          body = [];
        } else if (url.includes('/wp/v2/types')) {
          body = {};
        } else if (url.includes('/wp/v2/block-patterns/patterns')) {
          body = patterns.map((pattern) => ({
            name: pattern.name,
            title: pattern.title,
            categories: pattern.categories,
            block_types: pattern.blockTypes,
            post_types: pattern.postTypes,
          }));
        } else {
          return Promise.reject(new Error(`unexpected fetch: ${url}`));
        }
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
      }),
    );

    const wpCli = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const rest = await collect({ collector: 'rest', wpUrl: 'https://example.test' });

    expect(rest.patterns?.items.map((item) => item.name)).toEqual(wpCli.patterns?.items.map((item) => item.name));
  });

  it('redacts secrets from all normalized collector surfaces before returning a manifest', async () => {
    mockedOutput = {
      ...wpOutput(),
      theme: {
        ...(wpOutput().theme as Record<string, unknown>),
        settings: {
          color: { palette: [{ slug: 'primary', color: '#0057ff' }] },
          custom: { apiKey: 'secret-value' },
        },
      },
      blocks: {
        types: [
          {
            name: 'core/paragraph',
            attributes: { appPassword: 'block-secret' },
            supports: {},
            source: 'core',
          },
        ],
      },
    };

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const serialized = stringifyManifest(context);

    expect(context.theme?.settings).toMatchObject({ custom: { apiKey: '[REDACTED]' } });
    expect(context.blocks?.types[0]).toMatchObject({ attributes: { appPassword: '[REDACTED]' } });
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('block-secret');
  });

  it('sanitises credentials embedded in collector warning messages', async () => {
    const camelCasedPassword = 'synthetic-warning-app-password';
    const groupedPassword = 'abcd efgh ijkl mnop qrst uvwx';
    const authorization = 'Basic synthetic-warning-authorization';
    mockedOutput = {
      ...wpOutput(),
      warnings: [
        {
          code: 'collector.partial',
          severity: 'warning',
          surface: 'site',
          message: `wpAppPassword=${camelCasedPassword}; WP_API_PASSWORD=${groupedPassword}; Authorization: ${authorization}`,
        },
      ],
    };

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const serialized = stringifyManifest(context);

    expect(JSON.stringify(context)).not.toContain(camelCasedPassword);
    expect(JSON.stringify(context)).not.toContain(authorization);
    expect(serialized).not.toContain(camelCasedPassword);
    expect(serialized).not.toContain(authorization);
    for (const group of groupedPassword.split(' ')) {
      expect(JSON.stringify(context)).not.toContain(group);
      expect(serialized).not.toContain(group);
    }
    expect(JSON.stringify(context)).toContain('wpAppPassword: [REDACTED]');
    expect(JSON.stringify(context)).toContain('WP_API_PASSWORD: [REDACTED]');
  });

  it('hashes the final redacted, schema-normalized manifest and survives a JSON validation round trip', async () => {
    mockedOutput = {
      site: { url: 'https://example.test' },
      wordpress: {},
      theme: { settings: { custom: { apiKey: 'theme-secret' } } },
      plugins: [{ slug: 'example/example.php', name: 'Example', active: true }],
      blocks: { types: [] },
      bindings: {
        available: true,
        sources: [{ name: 'example/source', usesContext: ['postType', 'postId'] }],
        supportedAttributes: { 'example/block': ['z', 'a'] },
      },
      contentModel: {
        postTypes: [{ name: 'post', fields: [{ name: 'example', source: 'example/source', args: {}, bindable: true }] }],
      },
      patterns: { items: [] },
      media: {},
      warnings: [],
    };

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    const validated = validate(JSON.parse(stringifyManifest(context)));

    expect(context.site).toMatchObject({ environment: 'unknown', isMultisite: false });
    expect(context.bindings?.sources[0]).toMatchObject({ usesContext: ['postId', 'postType'], argsSchema: null });
    expect(context.contentModel?.postTypes[0]?.fields[0]?.bindable).toBe(true);
    expect(context.theme?.settings).toEqual({ custom: { apiKey: '[REDACTED]' } });
    expect(context.theme?.themeJsonHash).toBe(sourceHash({ settings: { custom: { apiKey: '[REDACTED]' } } }));
    expect(context.provenance.sourceHash).toBe(sourceHash(context));
    expect(validated.ok).toBe(true);
    expect(validated.context?.provenance.sourceHash).toBe(context.provenance.sourceHash);
    expect(sourceHash(validated.context)).toBe(context.provenance.sourceHash);
  });

  it('normalizes set-like collections but preserves meaningful theme-settings array order', async () => {
    const output = (reverse: boolean): Record<string, unknown> => ({
      ...wpOutput(),
      theme: {
        settings: {
          color: {
            palette: reverse
              ? [{ slug: 'second', color: '#222' }, { slug: 'first', color: '#111' }]
              : [{ slug: 'first', color: '#111' }, { slug: 'second', color: '#222' }],
          },
        },
      },
      plugins: reverse
        ? [{ slug: 'z/z.php', name: 'Zed', active: true }, { slug: 'a/a.php', name: 'Aye', active: true }]
        : [{ slug: 'a/a.php', name: 'Aye', active: true }, { slug: 'z/z.php', name: 'Zed', active: true }],
      blocks: {
        types: reverse
          ? [{ name: 'z/block', attributes: {}, supports: {}, source: 'plugin' }, { name: 'a/block', attributes: {}, supports: {}, source: 'plugin' }]
          : [{ name: 'a/block', attributes: {}, supports: {}, source: 'plugin' }, { name: 'z/block', attributes: {}, supports: {}, source: 'plugin' }],
      },
      bindings: {
        available: true,
        sources: reverse
          ? [{ name: 'z/source', usesContext: ['z', 'a'] }, { name: 'a/source', usesContext: ['z', 'a'] }]
          : [{ name: 'a/source', usesContext: ['a', 'z'] }, { name: 'z/source', usesContext: ['a', 'z'] }],
        supportedAttributes: { 'example/block': reverse ? ['z', 'a'] : ['a', 'z'] },
        warnings: [],
      },
      contentModel: {
        postTypes: [
          {
            name: 'post',
            taxonomies: reverse ? ['z', 'a'] : ['a', 'z'],
            fields: reverse
              ? [
                  { name: 'z', source: 'a/source', args: {}, bindable: true },
                  { name: 'a', source: 'a/source', args: {}, bindable: true },
                ]
              : [
                  { name: 'a', source: 'a/source', args: {}, bindable: true },
                  { name: 'z', source: 'a/source', args: {}, bindable: true },
                ],
          },
        ],
      },
      patterns: {
        items: [
          {
            name: 'example/pattern',
            categories: reverse ? ['z', 'a'] : ['a', 'z'],
            blockTypes: reverse ? ['z/block', 'a/block'] : ['a/block', 'z/block'],
            postTypes: reverse ? ['z', 'a'] : ['a', 'z'],
          },
        ],
      },
      media: {
        imageSizes: reverse
          ? [{ name: 'z', width: 1, height: 1, crop: false }, { name: 'a', width: 1, height: 1, crop: false }]
          : [{ name: 'a', width: 1, height: 1, crop: false }, { name: 'z', width: 1, height: 1, crop: false }],
      },
      warnings: reverse
        ? [
            { code: 'z', severity: 'info', surface: 'example', message: 'z' },
            { code: 'a', severity: 'info', surface: 'example', message: 'a' },
          ]
        : [
            { code: 'a', severity: 'info', surface: 'example', message: 'a' },
            { code: 'z', severity: 'info', surface: 'example', message: 'z' },
          ],
    });

    const forward = output(false);
    const reorderedSets = output(true);
    (reorderedSets.theme as Record<string, unknown>).settings = (forward.theme as Record<string, unknown>).settings;
    const reorderedPalette = output(false);
    (reorderedPalette.theme as Record<string, unknown>).settings = (output(true).theme as Record<string, unknown>).settings;

    mockedOutput = forward;
    const first = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    mockedOutput = reorderedSets;
    const second = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });
    mockedOutput = reorderedPalette;
    const third = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });

    expect(first.plugins?.map((plugin) => plugin.slug)).toEqual(['a/a.php', 'z/z.php']);
    expect(second.plugins?.map((plugin) => plugin.slug)).toEqual(['a/a.php', 'z/z.php']);
    expect(first.provenance.sourceHash).toBe(second.provenance.sourceHash);
    expect(first.provenance.sourceHash).not.toBe(third.provenance.sourceHash);
    expect(first.theme?.settings).toEqual({
      color: { palette: [{ slug: 'first', color: '#111' }, { slug: 'second', color: '#222' }] },
    });
    expect(third.theme?.settings).toEqual({
      color: { palette: [{ slug: 'second', color: '#222' }, { slug: 'first', color: '#111' }] },
    });
  });

  it('normalizes collector arrays with code-unit ordering', async () => {
    mockedOutput = {
      ...wpOutput(),
      blocks: {
        types: [
          { name: 'a', attributes: {}, supports: {}, source: 'plugin' },
          { name: 'Z', attributes: {}, supports: {}, source: 'plugin' },
          { name: '_internal', attributes: {}, supports: {}, source: 'plugin' },
        ],
      },
      bindings: {
        ...(wpOutput().bindings as Record<string, unknown>),
        supportedAttributes: {
          'core/a': ['a', 'Z', '_internal'],
          'core/Z': [],
          'core/_internal': [],
        },
      },
      contentModel: {
        postTypes: [
          {
            name: 'a',
            label: 'a',
            public: true,
            showInRest: true,
            taxonomies: ['a', 'Z', '_internal'],
            fields: [
              { name: 'date', source: 'core/post-data', args: { field: 'date' }, bindable: true },
              { name: 'link', source: 'core/post-data', args: { field: 'link' }, bindable: true },
            ],
          },
          { name: 'Z', label: 'Z', public: true, showInRest: true, taxonomies: [], fields: [] },
          { name: '_internal', label: '_internal', public: true, showInRest: true, taxonomies: [], fields: [] },
        ],
      },
    };

    const context = await collect({ collector: 'wp-cli', wpPath: '/tmp/wp' });

    expect(context.blocks?.types.map((block) => block.name)).toEqual(['Z', '_internal', 'a']);
    expect(Object.keys(context.bindings?.supportedAttributes ?? {})).toEqual(['core/Z', 'core/_internal', 'core/a']);
    expect(context.bindings?.supportedAttributes['core/a']).toEqual(['Z', '_internal', 'a']);
    expect(context.contentModel?.postTypes.map((postType) => postType.name)).toEqual(['Z', '_internal', 'a']);
    expect(context.contentModel?.postTypes[2]?.taxonomies).toEqual(['Z', '_internal', 'a']);
    expect(context.contentModel?.postTypes[2]?.fields.map((field) => field.name)).toEqual(['date', 'link']);
  });

  it('keeps collector post-data fields aligned with WordPress core bindings', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("in_array('core/post-data', $binding_source_names, true) && version_compare($wp_version, '6.9', '>='))");
    expect(source).toContain("'name' => 'date', 'key' => 'date', 'source' => 'core/post-data'");
    expect(source).toContain("'args' => array('field' => 'date')");
    expect(source).toContain("'name' => 'modified', 'key' => 'modified', 'source' => 'core/post-data'");
    expect(source).toContain("'args' => array('field' => 'modified')");
    expect(source).toContain("'name' => 'link', 'key' => 'link', 'source' => 'core/post-data'");
    expect(source).toContain("'args' => array('field' => 'link')");
    expect(source).toContain("'source' => 'core/post-meta'");
    expect(source).toContain("'args' => array('key' => (string) $meta_key)");
    expect(source).not.toContain("array('key' => 'title', 'source' => 'core/post-data'");
    expect(source).not.toContain("array('key' => 'excerpt', 'source' => 'core/post-data'");
    expect(source).not.toContain("array('key' => 'featured_media', 'source' => 'core/post-data'");
  });

  it('mirrors core post-meta registration and protection checks', () => {
    const source = collectorSourceForTests();

    expect(source).toContain('$fields = array();');
    expect(source).toContain("in_array('core/post-meta', $binding_source_names, true) && function_exists('get_registered_meta_keys')");
    expect(source).toContain("$subtype_meta = get_registered_meta_keys('post', $post_type_name);");
    expect(source).toContain("$global_meta = get_registered_meta_keys('post', '');");
    // This is the order used by _block_bindings_post_meta_get_value(): global
    // registrations overwrite an identically named subtype registration.
    expect(source).toContain('$registered_meta = array_merge($subtype_meta, $global_meta);');
    expect(source).toContain("is_protected_meta($meta_key, 'post')");
    expect(source).toContain("$show_in_rest = !empty($args['show_in_rest']);");
    expect(source).toContain("'args' => array('key' => (string) $meta_key)");
    expect(source).not.toContain("args['protected']");
    expect(source).not.toContain("strpos((string) $meta_key, '_')");
  });

  it('bounds legacy supported-attribute fallback evidence to pre-6.9 WordPress', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("version_compare($wp_version, '6.5', '>=') && version_compare($wp_version, '6.9', '<')");
    expect(source).toContain("'bindings.supported_attributes_unavailable'");
    expect(source).toContain("'core/image' => array('id', 'url', 'title', 'alt')");
    expect(source).not.toContain("'core/image' => array('id', 'url', 'title', 'alt', 'caption')");
  });

  it('keeps unavailable bindings free of supported-attribute fallback evidence', () => {
    const source = collectorSourceForTests();

    expect(source).toContain("if ($bindings_available) {");
    expect(source).toContain("$supported_attributes = wesper_json_map($supported_attributes);");
    expect(source).toContain("'bindings.unavailable'");
  });

  it('only warns about missing registered meta on public REST post types', () => {
    const source = collectorSourceForTests();

    expect(source).toContain(
      "if ($registered_meta_read && (bool) $post_type_object->public && (bool) $post_type_object->show_in_rest && $rest_visible_meta_count === 0)",
    );
    expect(source).toContain('$rest_visible_meta_count++;');
  });

  it('executes post-meta discovery with WordPress API stubs', () => {
    const absentSource = runEmbeddedCollector({ sources: [] });
    expect(postFields(absentSource)).toEqual([]);
    expect(warningCodes(absentSource)).not.toContain('content_model.post_meta_unknown');

    const unavailableDiscovery = runEmbeddedCollector({ bindingsApi: false });
    expect(warningCodes(unavailableDiscovery)).toContain('bindings.unavailable');
    expect(postFields(unavailableDiscovery)).toEqual([]);

    const globalOnly = runEmbeddedCollector({ globalMeta: { headline: { show_in_rest: true, type: 'string', single: true } } });
    expect(postFields(globalOnly)).toEqual([
      expect.objectContaining({ name: 'headline', args: { key: 'headline' }, type: 'string', single: true }),
    ]);

    const collision = runEmbeddedCollector({
      subtypeMeta: { shared: { show_in_rest: false, type: 'integer', single: false } },
      globalMeta: { shared: { show_in_rest: true, type: 'boolean', single: true } },
    });
    expect(postFields(collision)).toEqual([
      expect.objectContaining({ name: 'shared', args: { key: 'shared' }, type: 'boolean', single: true }),
    ]);

    const filteredProtection = runEmbeddedCollector({
      globalMeta: {
        ordinary: { show_in_rest: true },
        _exposed: { show_in_rest: true },
        _still_protected: { show_in_rest: true },
        hidden: { show_in_rest: false },
      },
      protected: ['ordinary'],
      unprotected: ['_exposed'],
    });
    expect(postFields(filteredProtection)).toEqual([
      expect.objectContaining({ name: '_exposed', args: { key: '_exposed' } }),
    ]);
  });

  it('does not turn an unavailable meta registry into complete empty evidence', () => {
    const unavailable = runEmbeddedCollector({ metaApi: false });
    expect(warningCodes(unavailable)).toContain('content_model.post_meta_unknown');
    expect(warningCodes(unavailable)).not.toContain('content_model.no_registered_meta');

    const empty = runEmbeddedCollector({});
    expect(warningCodes(empty)).toContain('content_model.no_registered_meta');
  });

  it('executes legacy binding-attribute fallback boundaries', () => {
    for (const version of ['6.4', '6.9']) {
      const output = runEmbeddedCollector({ version, attributeApi: false });
      expect(output.bindings.supportedAttributes).toEqual({});
      expect(warningCodes(output)).toContain('bindings.supported_attributes_unavailable');
    }
    for (const version of ['6.5', '6.8']) {
      const output = runEmbeddedCollector({ version, attributeApi: false });
      expect(output.bindings.supportedAttributes['core/image']).toEqual(['id', 'url', 'title', 'alt']);
      expect(warningCodes(output)).toContain('bindings.supported_attributes_partial');
    }
    for (const version of ['6.4', '6.5', '6.8', '6.9']) {
      const apiOutput = runEmbeddedCollector({ version, attributeApi: true, supportedAttributes: ['id'] });
      expect(apiOutput.bindings.supportedAttributes['core/image']).toEqual(['id']);
      expect(warningCodes(apiOutput)).not.toContain('bindings.supported_attributes_partial');
    }
  });
});

function runEmbeddedCollector(options: Record<string, unknown>): any {
  const config = {
    version: '6.8',
    patternsApi: false,
    bindingsApi: true,
    metaApi: true,
    attributeApi: false,
    sources: ['core/post-meta'],
    subtypeMeta: {},
    globalMeta: {},
    protected: [],
    unprotected: [],
    supportedAttributes: ['content'],
    ...options,
  };
  const bindingsApi = config.bindingsApi === false ? '' : `
function get_all_registered_block_bindings_sources() {
    return array_reduce(cfg('sources', array()), function($out, $name) { $out[$name] = (object) array('label' => $name, 'uses_context' => array()); return $out; }, array());
}`;
  const metaApi = config.metaApi === false ? '' : `
function get_registered_meta_keys($object_type, $subtype = '') { return $subtype === '' ? cfg('globalMeta', array()) : cfg('subtypeMeta', array()); }`;
  const attributeApi = config.attributeApi === true ? `
function get_block_bindings_supported_attributes($name) { return cfg('supportedAttributes', array()); }` : '';
  const prelude = String.raw`
$config = json_decode(getenv('WESPER_TEST_CONFIG'), true);
function cfg($key, $default = null) { global $config; return array_key_exists($key, $config) ? $config[$key] : $default; }
$wp_version = cfg('version', '6.8');
define('ABSPATH', sys_get_temp_dir() . '/');
define('WP_PLUGIN_DIR', sys_get_temp_dir());
if (cfg('muRoot')) define('WPMU_PLUGIN_DIR', cfg('muRoot'));
foreach (cfg('includedFiles', array()) as $file) require $file;
class TestTheme { function get_stylesheet() { return 'test'; } function get_template() { return 'test'; } function get($key) { return ''; } }
class WP_Block_Type_Registry { static function get_instance() { return new self; } function get_all_registered() { return array('core/image' => (object) array('attributes' => array(), 'supports' => array())); } }
function wp_get_theme() { return new TestTheme; }
function wp_get_global_settings() { return array(); }
function get_plugin_data($path = '') { $data = cfg('pluginData', array()); return isset($data[$path]) ? $data[$path] : array(); }
function get_option($key, $default = '') { return $default; }
function is_multisite() { return false; }
function get_post_types() { return array('post' => (object) array('label' => 'Posts', 'public' => true, 'show_in_rest' => true)); }
function get_object_taxonomies() { return array(); }
function is_protected_meta($key) { if (in_array($key, cfg('unprotected', array()), true)) return false; if (in_array($key, cfg('protected', array()), true)) return true; return substr($key, 0, 1) === '_'; }
function get_bloginfo($key) { return $key === 'url' ? 'https://example.test' : 'Example'; }
function get_locale() { return 'en_US'; }
function wp_json_encode($value) { return json_encode($value); }
${config.patternsApi === true ? 'class WP_Block_Patterns_Registry { static function get_instance() { return new self; } function get_all_registered() { return array(); } }' : ''}
${bindingsApi}
${metaApi}
${attributeApi}
`;
  return JSON.parse(
    execFileSync('php', ['-r', `${prelude}\n${collectorSourceForTests()}`], {
      encoding: 'utf8',
      env: { ...process.env, WESPER_TEST_CONFIG: JSON.stringify(config) },
    }),
  );
}

function postFields(output: any): any[] {
  return output.contentModel.postTypes.find((postType: any) => postType.name === 'post').fields;
}

function warningCodes(output: any): string[] {
  return output.warnings.map((warning: any) => warning.code);
}

function wpOutput(): Record<string, unknown> {
  return {
    site: { url: 'https://example.test', name: 'Example', environment: 'local', isMultisite: false },
    wordpress: {
      version: '6.9',
      locale: 'en_US',
      permalinkStructure: '/%postname%/',
      features: { blockBindings: true, blockBindingsSupportedAttributesApi: true, patterns: true },
    },
    theme: {
      stylesheet: 'example',
      template: 'example',
      name: 'Example',
      version: '1.0.0',
      isBlockTheme: true,
      settings: { color: { palette: [{ slug: 'primary', color: '#0057ff' }] } },
    },
    plugins: [],
    blocks: { types: [{ name: 'core/paragraph', attributes: { content: { type: 'string' } }, supports: {}, source: 'core' }] },
    bindings: {
      available: true,
      sources: [
        { name: 'core/post-data', label: 'Post Data', usesContext: ['postId', 'postType'], argsSchema: null },
        { name: 'core/post-meta', label: 'Post Meta', usesContext: ['postId', 'postType'], argsSchema: null },
      ],
      supportedAttributes: { 'core/paragraph': ['content'] },
      warnings: [],
    },
    contentModel: {
      postTypes: [
        {
          name: 'post',
          label: 'Posts',
          public: true,
          showInRest: true,
          taxonomies: ['category'],
          fields: [
            {
              name: 'date',
              key: 'date',
              source: 'core/post-data',
              args: { field: 'date' },
              type: 'string',
              bindable: true,
            },
          ],
        },
      ],
    },
    patterns: { items: [] },
    media: { imageSizes: [], maxUploadSize: 10485760 },
    warnings: [],
  };
}
