import sharp from 'sharp';
import { httpError } from '../domain/errors.js';

export async function evidence(encoded) {
  if (!(typeof encoded === 'string' && encoded.length > 0 && encoded.length <= 4194304))
    throw httpError(400, 'image required');
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw Error();
    const image = sharp(bytes, { limitInputPixels: 24000000, failOn: 'warning' });
    const { format, width, height, pages } = await image.metadata();
    if (!['jpeg', 'png'].includes(format) || Math.min(width, height) < 200 || pages > 1) throw Error();
    const jpeg = await image
      .rotate()
      .resize(2400, 2400, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 90 })
      .toBuffer();
    if (jpeg.length > 3145728) throw Error();
    return jpeg;
  } catch {
    throw httpError(400, 'upload a valid JPEG or PNG image up to 3 MB');
  }
}
