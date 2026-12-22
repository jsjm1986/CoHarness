/** Bounded window pictures for Web preview. @module @deepseek-ai/dsh-computer-use/frame */

/**
 * Shrink a driver screenshot for the browser. The image library loads on first use.
 * @param image - encoded screenshot returned by a desktop driver.
 * @param maxEdgePx - maximum width and height; smaller screenshots keep their size.
 * @returns the picture as base64 WebP.
 */
export async function encodeDesktopFrame(image: Buffer, maxEdgePx: number): Promise<{ mediaType: 'image/webp'; data: string }> {
  const { default: sharp } = await import('sharp')
  const encoded = await sharp(image).resize({ width: maxEdgePx, height: maxEdgePx, fit: 'inside', withoutEnlargement: true }).webp().toBuffer()
  return { mediaType: 'image/webp', data: encoded.toString('base64') }
}
