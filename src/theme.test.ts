import { describe, expect, it } from 'vitest';
import { normalizeCollectorOutput } from './collector/normalize.js';
import { checkTokenReference, focusContext, lookupNativeToken, sourceHash, validate } from './index.js';

const settings = {
  color: { gradients: [{ slug: 'fade', gradient: 'linear-gradient(red, blue)' }],
    duotone: [{ slug: 'ink', colors: ['#123', '#fff'] }] },
  shadow: { presets: [{ slug: 'deep', shadow: '0 1px black' }] },
  typography: { textShadowPresets: [{ slug: 'soft', textShadow: '0 2px gray' }] },
  dimensions: { aspectRatios: [{ slug: 'wide', ratio: '16/9' }], dimensionSizes: [{ slug: 'large', size: '40rem' }] },
  border: { radiusSizes: [{ slug: 'round', size: '2rem' }] },
};
const collect = () => normalizeCollectorOutput({ theme: { settings } }, { collector: 'wp-cli', collectorVersion: 'test' });

describe('additional WordPress preset families', () => {
  it('preserves scalar references and duotone colours through the V1 round trip', () => {
    const original = collect();
    const context = validate(JSON.parse(JSON.stringify(original))).context!;
    expect(sourceHash(context)).toBe(original.provenance.sourceHash);
    expect(context.theme?.tokens?.presets).toEqual([]);
    expect(context.theme?.duotones).toEqual([{ slug: 'ink', colors: ['#123', '#fff'], origin: 'unknown' }]);
    expect(context.theme?.additionalPresets?.map((token) => token.id)).toEqual([
      'aspect-ratio:wide', 'border-radius:round', 'dimension:large', 'gradient:fade', 'shadow:deep', 'text-shadow:soft',
    ]);
    expect(checkTokenReference(context, { kind: 'text-shadow', slug: 'soft' })).toMatchObject({
      status: 'compatible', token: { references: { cssCustomProperty: '--wp--preset--text-shadow--soft' } },
      evidence: expect.arrayContaining(['theme.additionalPresets']),
    });
    expect(focusContext(context, { tokenKinds: ['border-radius'] }).tokens[0]?.value).toBe('2rem');
  });

  it('distinguishes uncollected families in older manifests from observed emptiness', () => {
    const context = collect();
    const ref = { kind: 'gradient', slug: 'missing' } as const;
    expect(lookupNativeToken(context, ref).status).toBe('absent');
    delete context.theme!.additionalPresets;
    expect(lookupNativeToken(context, ref).status).toBe('unknown');
  });
});
