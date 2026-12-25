import { describe, expect, it } from 'vitest';
import { projectDomain, projectHost, resolveNewProjectAddress } from '../src/lib/domain.js';

describe('projectHost', () => {
  it('falls back to the slug when no subdomain is set — the state every project starts in', () => {
    expect(projectHost({ slug: 'shop', subdomain: null })).toBe('shop');
    expect(projectHost({ slug: 'shop' })).toBe('shop');
  });

  it('uses the subdomain once the project has been moved', () => {
    expect(projectHost({ slug: 'shop', subdomain: 'store' })).toBe('store');
  });

  it('treats a blank or whitespace-only subdomain as unset, rather than serving ".<base-domain>"', () => {
    expect(projectHost({ slug: 'shop', subdomain: '' })).toBe('shop');
    expect(projectHost({ slug: 'shop', subdomain: '   ' })).toBe('shop');
  });

  it('trims a stored subdomain', () => {
    expect(projectHost({ slug: 'shop', subdomain: ' store ' })).toBe('store');
  });
});

describe('projectDomain', () => {
  it('joins the host to the base domain', () => {
    expect(projectDomain({ slug: 'shop', subdomain: null }, 'apps.example.com')).toBe('shop.apps.example.com');
    expect(projectDomain({ slug: 'shop', subdomain: 'store' }, 'apps.example.com')).toBe('store.apps.example.com');
  });
});

describe('resolveNewProjectAddress', () => {
  it('uses the host as the slug when nothing holds either', () => {
    expect(resolveNewProjectAddress('shop', [{ slug: 'blog', subdomain: null }])).toEqual({ slug: 'shop', subdomain: null });
  });

  it('refuses a host another project is served at — by slug or by subdomain', () => {
    expect(resolveNewProjectAddress('shop', [{ slug: 'shop', subdomain: null }])).toBeNull();
    expect(resolveNewProjectAddress('store', [{ slug: 'shop', subdomain: 'store' }])).toBeNull();
  });

  it('steps around a slug whose project has moved away, keeping the requested host', () => {
    const moved = { slug: 'shop', subdomain: 'store' };
    expect(resolveNewProjectAddress('shop', [moved])).toEqual({ slug: 'shop-2', subdomain: 'shop' });
    expect(resolveNewProjectAddress('shop', [moved, { slug: 'shop-2', subdomain: 'elsewhere' }])).toEqual({
      slug: 'shop-3',
      subdomain: 'shop',
    });
  });

  it('keeps a derived slug within the 40-character limit', () => {
    const host = 'a'.repeat(38) + '-b';
    const resolved = resolveNewProjectAddress(host, [{ slug: host, subdomain: 'moved' }]);
    expect(resolved).toEqual({ slug: `${'a'.repeat(38)}-2`, subdomain: host });
  });
});
