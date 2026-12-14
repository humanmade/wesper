// Run from the isolated, installed consumer project after the site is gone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from 'block-runner';
import { validate, sourceHash } from 'wesper';
import { validate as validateLegacy, sourceHash as legacyHash } from 'wesper-legacy';

const inputs = ['#112233', '#224466', '#336699'];
const results = [];
for (const transport of ['wp-cli', 'rest']) {
  const context = join(process.argv[2], transport + '.json');
  const raw = JSON.parse(readFileSync(context, 'utf8'));
  for (const [parse, hash] of [[validate, sourceHash], [validateLegacy, legacyHash]]) {
    const checked = parse(raw);
    assert.ok(checked.ok && checked.context);
    assert.equal(checked.context.provenance.collector, transport);
    assert.equal(hash(checked.context), checked.context.provenance.sourceHash);
  }
  for (const color of inputs) {
    const markup = `<!-- wp:group {"style":{"color":{"background":"${color}"}}} --><div class="wp-block-group has-background" style="background-color:${color}"><!-- wp:paragraph --><p>Brand</p><!-- /wp:paragraph --></div><!-- /wp:group -->`;
    const report = await canonicalize(markup, { context, tokenResolver: 'context', tokenMatch: 'exact' });
    assert.ok(report.ok && report.summary.invalid === 0);
    const expected = transport === 'wp-cli' && color !== '#112233'
      ? color === '#224466' ? 'wesper-shared' : 'wesper-user-only'
      : undefined;
    if (expected) {
      assert.ok(report.output.includes(`has-${expected}-background-color`));
      assert.ok(!report.output.includes(color));
    } else {
      assert.ok(report.output.includes('background-color:' + color));
      assert.ok(!report.output.includes('has-wesper-'));
    }
    results.push({ transport, color, output: expected ?? color });
  }
}
console.log(JSON.stringify(results));
