import { pageLanguage, renderExportPage } from './export-pages';

describe('export link pages', () => {
  it('offers a new export from an expired link', () => {
    const html = renderExportPage(
      'expired',
      'en',
      'https://zenlot.net/open?next=export',
    );
    expect(html).toContain('This download link has expired');
    expect(html).toContain('href="https://zenlot.net/open?next=export"');
    expect(html).toContain('Request a new export');
    expect(html).toContain('noindex');
  });

  it('only suggests retrying when storage is briefly unreachable', () => {
    const html = renderExportPage(
      'unavailable',
      'fr',
      'https://zenlot.net/open',
    );
    expect(html).toContain('Votre fichier n’est pas disponible');
    expect(html).not.toContain('href=');
  });

  it('escapes the app link', () => {
    expect(
      renderExportPage('invalid', 'es', 'https://x/"><script>'),
    ).not.toContain('<script>');
  });

  it('prefers the export language, then the browser', () => {
    expect(pageLanguage('hi', 'fr-CA,fr')).toBe('hi');
    expect(pageLanguage(null, 'fr-CA,fr;q=0.9')).toBe('fr');
    expect(pageLanguage(null, undefined)).toBe('en');
  });
});
