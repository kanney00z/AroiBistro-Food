/**
 * Optimizes external image CDN URLs (especially Unsplash) for fast, lightweight delivery.
 * Automatically requests WebP format, optimal width, and balanced compression quality.
 */
export function getOptimizedImageUrl(
  url: string | undefined | null,
  width = 480,
  quality = 75
): string {
  if (!url) return '';

  // Skip data URIs, blob URLs, or local relative assets
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('/')) {
    return url;
  }

  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('images.unsplash.com')) {
      parsed.searchParams.set('auto', 'format');
      parsed.searchParams.set('fit', 'crop');
      parsed.searchParams.set('fm', 'webp');
      parsed.searchParams.set('w', String(width));
      parsed.searchParams.set('q', String(quality));
      return parsed.toString();
    }
  } catch {
    // Return original if URL parsing fails
  }

  return url;
}
