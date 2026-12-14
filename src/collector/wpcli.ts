import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { COLLECTOR_VERSION, normalizeCollectorOutput } from './normalize.js';
import { assertNoUrlCredentials } from './safe.js';
import { collectionControl } from './control.js';
import { CollectionTransportError, UsageError, type CollectOptions, type SiteContext } from '../types.js';

const execFileAsync = promisify(execFile);

export async function collectWpCli(options: CollectOptions): Promise<SiteContext> {
  if (!options.wpPath && !options.ssh) {
    throw new UsageError('WP-CLI collector requires --wp-path or --ssh.');
  }
  if (options.wpUrl) {
    assertNoUrlCredentials(options.wpUrl, '--wp-url');
  }

  const wpBinary = options.wpBinary ?? 'wp';
  const args = wpArgs(options, [`--exec=${PHP_REGISTRATION_OBSERVER}`, 'eval', PHP_COLLECTOR]);
  const control = collectionControl(options);
  let stdout: string;
  try {
    control.throwIfAborted();
    ({ stdout } = await execFileAsync(wpBinary, args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 20,
      signal: control.signal,
    }));
    control.throwIfAborted();
  } catch (error) {
    control.throwIfAborted();
    if (error instanceof CollectionTransportError) {
      throw error;
    }
    // execFile errors include the complete command line, which may have come
    // from untrusted CLI input. Keep the process error out of manifests/logs.
    throw new CollectionTransportError('WP-CLI collector failed to run. Check WP-CLI availability and collector options.', 'process_failed');
  } finally {
    control.dispose();
  }

  let raw: Record<string, unknown>;
  try {
    raw = parseCollectorJson(stdout);
  } catch {
    // JSON parser diagnostics can include fragments of collector output.
    throw new Error('WP-CLI collector returned malformed JSON.');
  }
  return normalizeCollectorOutput(raw, { collector: 'wp-cli', collectorVersion: COLLECTOR_VERSION });
}

function wpArgs(options: CollectOptions, command: string[]): string[] {
  const args: string[] = [];
  if (options.ssh) {
    args.push(`--ssh=${options.ssh}`);
  }
  if (options.wpPath) {
    args.push(`--path=${options.wpPath}`);
  }
  if (options.wpUrl) {
    args.push(`--url=${options.wpUrl}`);
  }
  args.push(...command);
  return args;
}

function parseCollectorJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('WP-CLI collector did not return JSON.');
  }
  return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
}

export function collectorSourceForTests(): string {
  return PHP_COLLECTOR;
}

export function registrationObserverForTests(): string {
  return PHP_REGISTRATION_OBSERVER;
}

// WP-CLI executes --exec before loading WordPress. Preinitialized hooks observe
// registration without installing site code or changing the registered values.
const PHP_REGISTRATION_OBSERVER = String.raw`
$GLOBALS['wesper_registration_files'] = array();
foreach (array('post_type', 'taxonomy') as $kind) {
    $observer = function($name) use ($kind) {
        $files = array();
        $registration = false;
        $trace = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 64);
        if (count($trace) === 64) {
            $GLOBALS['wesper_registration_files'][$kind][$name] = false;
            return;
        }
        foreach ($trace as $frame) {
            if (isset($frame['function']) && $frame['function'] === 'register_' . $kind) $registration = true;
            if ($registration && isset($frame['file']) && strpos($frame['file'], 'phar://') !== 0) $files[] = $frame['file'];
        }
        // The latest registration replaces any prior definition of this name.
        $GLOBALS['wesper_registration_files'][$kind][$name] = array_values(array_unique($files));
    };
    if (function_exists('add_action')) {
        add_action('registered_' . $kind, $observer, PHP_INT_MAX, 1);
    } else {
        $GLOBALS['wp_filter']['registered_' . $kind][PHP_INT_MAX][] = array('function' => $observer, 'accepted_args' => 1);
    }
}
`;

const PHP_COLLECTOR = String.raw`
$warnings = array();

function wesper_warning($code, $surface, $message, $severity = 'warning', $coverage = 'partial') {
    return array(
        'code' => $code,
        'severity' => $severity,
        'surface' => $surface,
        'message' => $message,
        'coverage' => $coverage,
    );
}

// PHP serializes an empty array as JSON [], but these collector surfaces are
// JSON object maps even when WordPress reports no entries.
function wesper_json_map($value) {
    return (object) (is_array($value) || is_object($value) ? $value : array());
}

global $wp_version;

$theme = wp_get_theme();
$settings = function_exists('wp_get_global_settings') ? wp_get_global_settings() : null;

// WP_Theme_JSON uses this exact core resolver when it writes font-size preset
// custom properties. Keep the resolved values separate from raw settings so
// the manifest retains the source theme.json while consumers receive CSS that
// agrees with the referenced custom property.
function wesper_font_size_values($settings) {
    if (!is_array($settings) || !isset($settings['typography']['fontSizes']) || !is_array($settings['typography']['fontSizes']) || !function_exists('wp_get_typography_font_size_value')) {
        return null;
    }
    $font_sizes = $settings['typography']['fontSizes'];
    $entries_are_direct = isset($font_sizes[0]) && is_array($font_sizes[0]);
    if ($entries_are_direct) {
        $values = array();
        foreach ($font_sizes as $key => $preset) {
            $values[$key] = is_array($preset) ? wp_get_typography_font_size_value($preset, $settings) : null;
        }
        return $values;
    }
    $values = array();
    foreach ($font_sizes as $origin => $presets) {
        if (!is_array($presets)) {
            continue;
        }
        $values[$origin] = array();
        foreach ($presets as $key => $preset) {
            $values[$origin][$key] = is_array($preset) ? wp_get_typography_font_size_value($preset, $settings) : null;
        }
    }
    return $values;
}
$font_size_values = wesper_font_size_values($settings);
$theme_data = array(
    'stylesheet' => $theme->get_stylesheet(),
    'template' => $theme->get_template(),
    'name' => (string) $theme->get('Name'),
    'version' => (string) $theme->get('Version'),
    'isBlockTheme' => function_exists('wp_is_block_theme') ? wp_is_block_theme() : false,
);
if (is_array($settings)) {
    $theme_data['settings'] = $settings;
    if (is_array($font_size_values)) {
        $theme_data['fontSizeValues'] = $font_size_values;
    }
}

$plugins = array();
if (!function_exists('get_plugin_data')) {
    require_once ABSPATH . 'wp-admin/includes/plugin.php';
}
$active_plugins = (array) get_option('active_plugins', array());
$network_plugins = is_multisite() ? array_keys((array) get_site_option('active_sitewide_plugins', array())) : array();
foreach (array_values(array_unique(array_merge($active_plugins, $network_plugins))) as $plugin_file) {
    $plugin_path = WP_PLUGIN_DIR . '/' . $plugin_file;
    $data = file_exists($plugin_path) ? get_plugin_data($plugin_path, false, false) : array();
    $plugins[] = array(
        'slug' => $plugin_file,
        'name' => isset($data['Name']) && $data['Name'] ? $data['Name'] : $plugin_file,
        'version' => isset($data['Version']) ? $data['Version'] : '',
        'active' => in_array($plugin_file, $active_plugins, true),
        'networkActive' => in_array($plugin_file, $network_plugins, true),
        'kind' => 'plugin',
    );
}
foreach (function_exists('get_mu_plugins') ? get_mu_plugins() : array() as $plugin_file => $data) {
    $plugins[] = array(
        'slug' => (string) $plugin_file,
        'name' => isset($data['Name']) && $data['Name'] ? $data['Name'] : (string) $plugin_file,
        'version' => isset($data['Version']) ? $data['Version'] : '',
        'active' => true,
        'kind' => 'mu-plugin',
    );
}

// Inspect only PHP files that WordPress actually included. A directory on disk
// alone is not evidence that a loader activated its package.
if (defined('WPMU_PLUGIN_DIR')) {
    $mu_root = realpath(WPMU_PLUGIN_DIR);
    foreach (get_included_files() as $included_file) {
        $included_path = realpath($included_file);
        if (!$mu_root || !$included_path || strpos($included_path, $mu_root . DIRECTORY_SEPARATOR) !== 0) continue;
        $relative = str_replace(DIRECTORY_SEPARATOR, '/', substr($included_path, strlen($mu_root) + 1));
        if (strpos($relative, '/') === false) continue;
        $data = get_plugin_data($included_path, false, false);
        if (empty($data['Name'])) continue;
        $plugins[] = array('slug' => $relative, 'name' => $data['Name'], 'version' => isset($data['Version']) ? $data['Version'] : '', 'active' => true, 'kind' => 'mu-plugin');
    }
}

// A matching block.json identifies a package candidate, not the PHP call that
// registered the block. Keep ambiguity and bounded-scan failures explicit.
function wesper_block_metadata_owners($roots, &$warnings) {
    $matches = array();
    $complete = true;
    $remaining = 20000;
    foreach ($roots as $root) {
        if (!is_dir($root['directory'])) continue;
        try {
            $directory = new RecursiveDirectoryIterator($root['directory'], FilesystemIterator::SKIP_DOTS);
            $files = new RecursiveIteratorIterator(new RecursiveCallbackFilterIterator($directory, function($file) {
                return !$file->isLink() && (!$file->isDir() || !in_array($file->getFilename(), array('node_modules', 'vendor', '.git'), true));
            }));
            foreach ($files as $file) {
                if (--$remaining < 0) { $complete = false; break 2; }
                if ($file->isLink() || !$file->isFile() || $file->getFilename() !== 'block.json') continue;
                if ($file->getSize() > 1048576) { $complete = false; continue; }
                $text = @file_get_contents($file->getPathname());
                $metadata = is_string($text) ? json_decode($text, true) : null;
                if (!is_array($metadata)) { $complete = false; continue; }
                if (!isset($metadata['name']) || !is_string($metadata['name']) || $metadata['name'] === '') continue;
                $owner = array('status' => 'matched', 'kind' => $root['kind'], 'slug' => $root['slug'], 'evidence' => 'block-metadata', 'path' => str_replace(DIRECTORY_SEPARATOR, '/', substr($file->getPathname(), strlen($root['directory']) + 1)));
                $identity = $root['kind'] . ':' . $root['slug'];
                if (!isset($matches[$metadata['name']][$identity]) || strcmp($owner['path'], $matches[$metadata['name']][$identity]['path']) < 0) {
                    $matches[$metadata['name']][$identity] = $owner;
                }
            }
        } catch (UnexpectedValueException $error) {
            $complete = false;
        }
    }
    if (!$complete) $warnings[] = wesper_warning('blocks.owner_scan_incomplete', 'blocks', 'Block metadata ownership scan was incomplete; owners remain unknown.');
    $owners = array();
    foreach ($matches as $name => $candidates) {
        $owners[$name] = count($candidates) === 1 ? reset($candidates) : array('status' => 'unknown', 'reason' => 'ambiguous_metadata');
    }
    return array($owners, $complete);
}
$owner_roots = array();
foreach ($plugins as $plugin) {
    if (strpos($plugin['slug'], '/') === false) continue;
    $base = $plugin['kind'] === 'mu-plugin' ? WPMU_PLUGIN_DIR : WP_PLUGIN_DIR;
    $directory = realpath($base . '/' . dirname($plugin['slug']));
    if ($directory) $owner_roots[] = array('directory' => $directory, 'kind' => $plugin['kind'], 'slug' => $plugin['slug']);
}
if (defined('WPINC')) $owner_roots[] = array('directory' => ABSPATH . WPINC . '/blocks', 'kind' => 'core', 'slug' => 'wordpress');
if (function_exists('get_stylesheet_directory')) $owner_roots[] = array('directory' => get_stylesheet_directory(), 'kind' => 'theme', 'slug' => $theme->get_stylesheet());
if ($theme->get_template() !== $theme->get_stylesheet() && function_exists('get_template_directory')) $owner_roots[] = array('directory' => get_template_directory(), 'kind' => 'theme', 'slug' => $theme->get_template());
list($block_owners, $owner_scan_complete) = wesper_block_metadata_owners($owner_roots, $warnings);

$block_types = array();
foreach (WP_Block_Type_Registry::get_instance()->get_all_registered() as $name => $block_type) {
    $block_styles = array();
    $registered_styles = class_exists('WP_Block_Styles_Registry')
        ? array_values(WP_Block_Styles_Registry::get_instance()->get_registered_styles_for_block($name))
        : array();
    $styles = array_merge((array) ($block_type->styles ?? array()), $registered_styles);
    foreach ($styles as $style) {
        if (!is_array($style) || !isset($style['name']) || !is_string($style['name']) || trim($style['name']) === '') {
            continue;
        }
        $entry = array('name' => $style['name']);
        if (isset($style['label'])) $entry['label'] = $style['label'];
        $default = $style['isDefault'] ?? $style['is_default'] ?? null;
        if (is_bool($default)) $entry['isDefault'] = $default;
        $block_styles[] = $entry;
    }
    $block_types[] = array(
        'name' => $name,
        'apiVersion' => isset($block_type->api_version) ? $block_type->api_version : null,
        'title' => isset($block_type->title) ? $block_type->title : null,
        'category' => isset($block_type->category) ? $block_type->category : null,
        'attributes' => wesper_json_map(isset($block_type->attributes) ? $block_type->attributes : array()),
        'supports' => wesper_json_map(isset($block_type->supports) ? $block_type->supports : array()),
        'source' => strpos($name, 'core/') === 0 ? 'core' : 'plugin',
        'owner' => !$owner_scan_complete ? array('status' => 'unknown', 'reason' => 'scan_incomplete') : (isset($block_owners[$name]) ? $block_owners[$name] : array('status' => 'unknown', 'reason' => 'metadata_not_found')),
        'parent' => isset($block_type->parent) ? array_values((array) $block_type->parent) : null,
        'ancestor' => isset($block_type->ancestor) ? array_values((array) $block_type->ancestor) : null,
        'allowedBlocks' => isset($block_type->allowed_blocks) ? array_values((array) $block_type->allowed_blocks) : null,
        'usesContext' => array_values((array) (isset($block_type->uses_context) ? $block_type->uses_context : array())),
        'providesContext' => wesper_json_map(isset($block_type->provides_context) ? $block_type->provides_context : array()),
        'styles' => $block_styles,
        'assets' => array(
            'editorScripts' => array_values((array) (isset($block_type->editor_script_handles) ? $block_type->editor_script_handles : array())),
            'scripts' => array_values((array) (isset($block_type->script_handles) ? $block_type->script_handles : array())),
            'viewScripts' => array_values((array) (isset($block_type->view_script_handles) ? $block_type->view_script_handles : array())),
            'viewScriptModules' => array_values((array) (isset($block_type->view_script_module_ids) ? $block_type->view_script_module_ids : array())),
            'editorStyles' => array_values((array) (isset($block_type->editor_style_handles) ? $block_type->editor_style_handles : array())),
            'styles' => array_values((array) (isset($block_type->style_handles) ? $block_type->style_handles : array())),
            'viewStyles' => array_values((array) (isset($block_type->view_style_handles) ? $block_type->view_style_handles : array())),
        ),
        'render' => array('isDynamic' => method_exists($block_type, 'is_dynamic') ? $block_type->is_dynamic() : !empty($block_type->render_callback)),
    );
}

$binding_sources = array();
$binding_source_names = array();
$bindings_available = function_exists('get_all_registered_block_bindings_sources');
if ($bindings_available) {
    foreach (get_all_registered_block_bindings_sources() as $name => $source) {
        $binding_source_names[] = $name;
        $binding_sources[] = array(
            'name' => $name,
            'label' => isset($source->label) ? $source->label : null,
            'usesContext' => isset($source->uses_context) ? array_values((array) $source->uses_context) : array(),
            'argsSchema' => null,
        );
    }
} else {
    $warnings[] = wesper_warning('bindings.unavailable', 'bindings', 'Block Bindings are unavailable before WordPress 6.5.', 'warning', 'unavailable');
}

$legacy_supported_attributes = array(
    'core/paragraph' => array('content'),
    'core/heading' => array('content'),
    'core/image' => array('id', 'url', 'title', 'alt'),
    'core/button' => array('url', 'text', 'linkTarget', 'rel'),
);
$supported_attributes = array();
if ($bindings_available) {
    if (function_exists('get_block_bindings_supported_attributes')) {
        foreach ($block_types as $block_type) {
            $attrs = get_block_bindings_supported_attributes($block_type['name']);
            if (!empty($attrs)) {
                $supported_attributes[$block_type['name']] = array_values($attrs);
            }
        }
    } elseif (version_compare($wp_version, '6.5', '>=') && version_compare($wp_version, '6.9', '<')) {
        // This was the complete core list in 6.5 through 6.8. Do not use it
        // beyond that range: 6.9 added the API and filters that expose site
        // extensions and subsequent core support.
        $supported_attributes = $legacy_supported_attributes;
        $warnings[] = wesper_warning('bindings.supported_attributes_partial', 'bindings.supportedAttributes', 'WordPress 6.5–6.8 does not expose supported binding attributes; using its documented core baseline only.');
    } else {
        $warnings[] = wesper_warning('bindings.supported_attributes_unavailable', 'bindings.supportedAttributes', 'Supported binding attributes could not be established by this WordPress version.', 'warning', 'unavailable');
    }
}
$supported_attributes = wesper_json_map($supported_attributes);

// Resolve observed callers against the same package identities used by blocks.
// Shared libraries can wrap registration. Match the package in the call chain,
// leaving chains involving multiple known packages explicitly ambiguous.
function wesper_registration_owner($kind, $name, $roots) {
    $files = isset($GLOBALS['wesper_registration_files'][$kind][$name]) ? $GLOBALS['wesper_registration_files'][$kind][$name] : array();
    if ($files === false) return array('status' => 'unknown', 'reason' => 'incomplete_registration_trace');
    if (!$files) return array('status' => 'unknown', 'reason' => 'registration_not_observed');
    $matches = array();
    foreach ($files as $file) {
        $file = realpath($file);
        if (!$file) continue;
        foreach ($roots as $root) {
            if ($root['kind'] === 'core') continue;
            $root['directory'] = realpath($root['directory']);
            if (!$root['directory']) continue;
            if (isset($root['entry']) ? $file !== $root['entry'] : strpos($file, $root['directory'] . DIRECTORY_SEPARATOR) !== 0) continue;
            $identity = $root['kind'] . ':' . $root['slug'];
            if (!isset($matches[$identity])) $matches[$identity] = array('status' => 'matched', 'kind' => $root['kind'], 'slug' => $root['slug'], 'evidence' => 'registration-call', 'path' => str_replace(DIRECTORY_SEPARATOR, '/', substr($file, strlen($root['directory']) + 1)));
        }
    }
    if (count($matches) > 1) return array('status' => 'unknown', 'reason' => 'ambiguous_registration');
    if ($matches) return reset($matches);
    $first = realpath($files[0]);
    $core = realpath(ABSPATH);
    // Only a direct core call is core evidence; an unmapped external caller
    // must not become core merely because WordPress appears later in its stack.
    if ($core && $first && (strpos($first, $core . DIRECTORY_SEPARATOR . 'wp-includes' . DIRECTORY_SEPARATOR) === 0 || strpos($first, $core . DIRECTORY_SEPARATOR . 'wp-admin' . DIRECTORY_SEPARATOR) === 0)) {
        return array('status' => 'matched', 'kind' => 'core', 'slug' => 'wordpress', 'evidence' => 'registration-call', 'path' => str_replace(DIRECTORY_SEPARATOR, '/', substr($first, strlen($core) + 1)));
    }
    return array('status' => 'unknown', 'reason' => 'unmapped_registration');
}
$registration_roots = $owner_roots;
// Single-file plugins do not have a private metadata directory, but a direct
// registration in their entry file is sufficient evidence.
foreach ($plugins as $plugin) {
    if (strpos($plugin['slug'], '/') !== false) continue;
    $base = $plugin['kind'] === 'mu-plugin' ? WPMU_PLUGIN_DIR : WP_PLUGIN_DIR;
    $entry = realpath($base . '/' . $plugin['slug']);
    if ($entry) $registration_roots[] = array('directory' => dirname($entry), 'entry' => $entry, 'kind' => $plugin['kind'], 'slug' => $plugin['slug']);
}

$post_types = array();
foreach (get_post_types(array(), 'objects') as $post_type_name => $post_type_object) {
    $rest_visible_meta_count = 0;
    $fields = array();
    // core/post-data was introduced in WordPress 6.9. A same-named source on
    // an older site is not sufficient evidence that it implements core fields.
    if (in_array('core/post-data', $binding_source_names, true) && version_compare($wp_version, '6.9', '>=')) {
        $fields = array(
            array('name' => 'date', 'key' => 'date', 'source' => 'core/post-data', 'args' => array('field' => 'date'), 'type' => 'string', 'bindable' => true),
            array('name' => 'modified', 'key' => 'modified', 'source' => 'core/post-data', 'args' => array('field' => 'modified'), 'type' => 'string', 'bindable' => true),
            array('name' => 'link', 'key' => 'link', 'source' => 'core/post-data', 'args' => array('field' => 'link'), 'type' => 'string', 'bindable' => true),
        );
    } elseif (in_array('core/post-data', $binding_source_names, true)) {
        $warnings[] = wesper_warning('content_model.post_data_unknown', 'contentModel.postTypes.' . $post_type_name . '.fields', 'core/post-data is registered, but this WordPress version cannot establish the core post-data field set.');
    }
    $registered_meta = array();
    $registered_meta_read = false;
    if (in_array('core/post-meta', $binding_source_names, true) && function_exists('get_registered_meta_keys')) {
        // Keep this ordering aligned with _block_bindings_post_meta_get_value().
        // A global registration therefore takes precedence over a subtype one.
        $subtype_meta = get_registered_meta_keys('post', $post_type_name);
        $global_meta = get_registered_meta_keys('post', '');
        $registered_meta = array_merge($subtype_meta, $global_meta);
        $registered_meta_read = true;
    } elseif (in_array('core/post-meta', $binding_source_names, true)) {
        $warnings[] = wesper_warning('content_model.post_meta_unknown', 'contentModel.postTypes.' . $post_type_name . '.fields', 'core/post-meta is registered, but registered meta keys could not be read.');
    }
    foreach ($registered_meta as $meta_key => $args) {
        $show_in_rest = !empty($args['show_in_rest']);
        // is_protected_meta() applies WordPress's protected_meta filter.
        if (!$show_in_rest || is_protected_meta($meta_key, 'post')) {
            continue;
        }
        $rest_visible_meta_count++;
        $fields[] = array(
            'name' => (string) $meta_key,
            'key' => (string) $meta_key,
            'source' => 'core/post-meta',
            'args' => array('key' => (string) $meta_key),
            'type' => isset($args['type']) ? (string) $args['type'] : 'string',
            'single' => isset($args['single']) ? (bool) $args['single'] : false,
            'showInRest' => true,
            'bindable' => true,
        );
    }
    if (in_array('core/post-meta', $binding_source_names, true)) {
        if ($registered_meta_read && (bool) $post_type_object->public && (bool) $post_type_object->show_in_rest && $rest_visible_meta_count === 0) {
            $warnings[] = wesper_warning('content_model.no_registered_meta', 'contentModel.postTypes.' . $post_type_name . '.fields', 'No registered REST-visible meta was discovered for this post type.', 'info', 'complete');
        }
    }
    $post_types[] = array(
        'name' => $post_type_name,
        'owner' => wesper_registration_owner('post_type', $post_type_name, $registration_roots),
        'label' => $post_type_object->label,
        'public' => (bool) $post_type_object->public,
        'showInRest' => (bool) $post_type_object->show_in_rest,
        'hierarchical' => isset($post_type_object->hierarchical) ? (bool) $post_type_object->hierarchical : false,
        'supports' => wesper_json_map(function_exists('get_all_post_type_supports') ? get_all_post_type_supports($post_type_name) : array()),
        'taxonomies' => array_values(get_object_taxonomies($post_type_name)),
        'fields' => $fields,
    );
}

$taxonomies = array();
foreach (function_exists('get_taxonomies') ? get_taxonomies(array(), 'objects') : array() as $name => $taxonomy) {
    $taxonomies[] = array(
        'name' => $name,
        'label' => $taxonomy->label,
        'public' => (bool) $taxonomy->public,
        'showInRest' => !empty($taxonomy->show_in_rest),
        'hierarchical' => !empty($taxonomy->hierarchical),
        'objectTypes' => array_values((array) $taxonomy->object_type),
        'owner' => wesper_registration_owner('taxonomy', $name, $registration_roots),
    );
}

$patterns = array();
if (class_exists('WP_Block_Patterns_Registry')) {
    foreach (WP_Block_Patterns_Registry::get_instance()->get_all_registered() as $pattern) {
        if (!is_array($pattern) || !isset($pattern['name']) || !is_string($pattern['name']) || trim($pattern['name']) === '') {
            $warnings[] = wesper_warning('patterns.invalid_identifier', 'patterns', 'A registered block pattern did not include a usable string name and was omitted.');
            continue;
        }
        $patterns[] = array(
            'name' => $pattern['name'],
            'title' => isset($pattern['title']) ? $pattern['title'] : null,
            'categories' => isset($pattern['categories']) ? array_values((array) $pattern['categories']) : array(),
            'blockTypes' => isset($pattern['blockTypes']) ? array_values((array) $pattern['blockTypes']) : array(),
            'postTypes' => isset($pattern['postTypes']) ? array_values((array) $pattern['postTypes']) : array(),
        );
    }
}

$output = array(
    'site' => array(
        'url' => get_bloginfo('url'),
        'name' => get_bloginfo('name'),
        'environment' => function_exists('wp_get_environment_type') ? wp_get_environment_type() : 'unknown',
        'isMultisite' => is_multisite(),
    ),
    'wordpress' => array(
        'version' => $wp_version,
        'locale' => get_locale(),
        'permalinkStructure' => (string) get_option('permalink_structure'),
        'features' => array(
            'blockBindings' => $bindings_available,
            'blockBindingsSupportedAttributesApi' => function_exists('get_block_bindings_supported_attributes'),
            'patterns' => class_exists('WP_Block_Patterns_Registry'),
        ),
    ),
    'theme' => $theme_data,
    'plugins' => $plugins,
    'blocks' => array('types' => $block_types),
    'bindings' => array(
        'available' => $bindings_available,
        'sources' => $binding_sources,
        'supportedAttributes' => $supported_attributes,
        'warnings' => array(),
    ),
    'contentModel' => array('postTypes' => $post_types, 'taxonomies' => $taxonomies),
    'media' => array(
        'imageSizes' => function_exists('wp_get_registered_image_subsizes') ? array_values(array_map(function($name, $size) {
            return array(
                'name' => $name,
                'width' => isset($size['width']) ? $size['width'] : 0,
                'height' => isset($size['height']) ? $size['height'] : 0,
                'crop' => isset($size['crop']) ? (bool) $size['crop'] : false,
            );
        }, array_keys(wp_get_registered_image_subsizes()), wp_get_registered_image_subsizes())) : array(),
        'maxUploadSize' => function_exists('wp_max_upload_size') ? wp_max_upload_size() : null,
    ),
    'warnings' => $warnings,
);

if (class_exists('WP_Block_Patterns_Registry')) {
    $output['patterns'] = array('items' => $patterns);
} else {
    $output['warnings'][] = wesper_warning('patterns.unavailable', 'patterns', 'The block pattern registry is unavailable.', 'warning', 'unavailable');
}

echo wp_json_encode($output);
`;
