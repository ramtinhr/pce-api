import sharp from 'sharp';
import { withTransaction } from '../infrastructure/db.js';
import { httpError } from '../domain/errors.js';

const levels = [
  { level: 0, name: 'registered', checks: [] },
  { level: 1, name: 'identity_verified', checks: ['government_id', 'mobile_ownership'] },
  { level: 2, name: 'fully_verified', checks: ['selfie_liveness', 'bank_account_ownership'] },
  { level: 3, name: 'enhanced_review', checks: ['proof_of_address', 'source_of_funds'] },
];
const fields = 'id, user_id, target_level, status, created_at, reviewed_at';

async function identityImage(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 960000)
    throw httpError(400, 'a government ID image is required');
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new Error('invalid encoding');
    const image = sharp(bytes, { limitInputPixels: 12000000, failOn: 'warning' });
    const { format, width, height } = await image.metadata();
    if (!['jpeg', 'png'].includes(format) || Math.min(width, height) < 300)
      throw new Error('invalid image dimensions or format');
    const jpeg = await image.rotate().resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 }).toBuffer();
    if (jpeg.length > 2097152) throw new Error('image too large');
    return jpeg;
  } catch {
    throw httpError(400, 'invalid government ID image');
  }
}

export class Kyc {
  constructor(pg) {
    this.pg = pg;
  }

  async status(userId) {
    const { rows: [user] } = await this.pg.query(
      `SELECT kyc_level, (SELECT row_to_json(review) FROM (
          SELECT ${fields} FROM public.marketbot_kyc_reviews
          WHERE user_id = u.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) review) AS latest_review
       FROM exchange.users u WHERE u.id = $1`, [userId],
    );
    if (!user) throw httpError(404, 'user not found');
    return { ...user, levels };
  }

  async request(userId, targetLevel, encoded) {
    if (!Number.isInteger(targetLevel) || targetLevel < 1 || targetLevel > 3)
      throw httpError(400, 'target_level must be 1, 2, or 3');
    const document = targetLevel === 1 ? await identityImage(encoded) : null;
    return withTransaction(this.pg, async (c) => {
      const { rows: [user] } = await c.query(
        "SELECT kyc_level FROM exchange.users WHERE id=$1 AND status='active' AND NOT is_demo FOR UPDATE",
        [userId],
      );
      if (!user || targetLevel !== user.kyc_level + 1)
        throw httpError(409, 'an active account can request only its next KYC level');
      const { rows: [review] } = await c.query(
        `INSERT INTO public.marketbot_kyc_reviews (user_id, target_level, identity_image) VALUES ($1,$2,$3)
         ON CONFLICT (user_id) WHERE status='pending' DO NOTHING RETURNING ${fields}`,
        [userId, targetLevel, document],
      );
      if (!review) throw httpError(409, 'a verification request is already pending');
      return review;
    });
  }

  async document(id) {
    const { rows: [review] } = await this.pg.query(
      `SELECT identity_image FROM public.marketbot_kyc_reviews
       WHERE id=$1 AND status='pending' AND target_level=1`, [id],
    );
    if (!review?.identity_image) throw httpError(404, 'document unavailable');
    return Buffer.from(review.identity_image);
  }

  async queue(offset) {
    const { rows } = await this.pg.query(
      `SELECT r.id,r.user_id,r.target_level,r.status,r.created_at,u.display_name,u.username
       FROM public.marketbot_kyc_reviews r JOIN exchange.users u ON u.id=r.user_id
       WHERE r.status='pending' ORDER BY r.created_at,r.id LIMIT 51 OFFSET $1`, [offset],
    );
    return {
      reviews: rows.slice(0, 50).map((row) => ({ ...row, checks: levels[row.target_level].checks })),
      has_more: rows.length > 50,
    };
  }

  async decide(id, body, actor) {
    const { decision, checks } = body ?? {};
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!['approved', 'rejected'].includes(decision) || !reason || reason.length > 500)
      throw httpError(400, 'a valid decision and review reason are required');
    return withTransaction(this.pg, async (c) => {
      await c.query(
        `SELECT u.id FROM exchange.users u
         JOIN public.marketbot_kyc_reviews r ON r.user_id=u.id WHERE r.id=$1 FOR UPDATE OF u`, [id],
      );
      const { rows: [review] } = await c.query(
        `SELECT ${fields}, identity_image IS NOT NULL AS has_image FROM public.marketbot_kyc_reviews WHERE id=$1 FOR UPDATE`, [id],
      );
      if (!review) throw httpError(404, 'verification request not found');
      if (review.status !== 'pending') throw httpError(409, 'verification request has already been reviewed');
      if (decision === 'approved') {
        if (review.target_level === 1 && !review.has_image) throw httpError(409, 'missing government ID');
        if (!Array.isArray(checks) || !levels[review.target_level].checks.every((check) => checks.includes(check)))
          throw httpError(400, 'all required checks must be confirmed');
        const result = await c.query(
          `UPDATE exchange.users SET kyc_level=$2, updated_at=now()
           WHERE id=$1 AND kyc_level=$2::integer-1 AND status='active' AND NOT is_demo RETURNING id`,
          [review.user_id, review.target_level],
        );
        if (!result.rows.length) throw httpError(409, 'account is no longer eligible for this level');
      }
      const { rows: [updated] } = await c.query(
        `UPDATE public.marketbot_kyc_reviews SET identity_image=NULL, status=$2, reviewer=$3, reason=$4, reviewed_at=now()
         WHERE id=$1 RETURNING ${fields}`, [id, decision, actor, reason],
      );
      return updated;
    });
  }
}
