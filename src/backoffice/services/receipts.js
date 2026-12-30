import { rolesOf } from './access.js';
import sharp from 'sharp';
import { withTransaction } from '../../shared/infrastructure/db.js';
import { amount, label, uuid, requireValue } from '../../shared/services/cash.js';
import { httpError } from '../../shared/domain/errors.js';

const columns = `r.id,r.serial,r.reference,r.site_id,r.sale_id,r.amount,r.status,r.keeper,r.created_at,
 r.reviewer,r.reviewed_at,r.reason,r.document IS NOT NULL AS has_document`;

async function evidence(encoded) {
  requireValue(
    typeof encoded === 'string' && encoded.length > 0 && encoded.length <= 4194304,
    'receipt image required',
  );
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
    throw httpError(400, 'upload a valid JPEG or PNG receipt up to 3 MB');
  }
}

function scope(actor) {
  const roles = rolesOf(actor);
  if (roles.includes('admin')) return null;
  const sites = [
    ...new Set([
      ...(roles.includes('warehouse_keeper') ? actor.keeper_site_ids : []),
      ...(roles.includes('warehouse_admin') ? actor.manager_site_ids : []),
    ]),
  ];
  requireValue(sites.length, 'warehouse assignment required', 403);
  return sites;
}

function allowed(actor, site, role) {
  if (!rolesOf(actor).includes(role)) return false;
  if (role === 'admin') return true;
  return (role === 'warehouse_keeper' ? actor.keeper_site_ids : actor.manager_site_ids)?.includes(site);
}

// Recheck assignments under lock, including when a role changes while an upload is being processed.
async function authorize(db, actor, site, roles) {
  const {
    rows: [current],
  } = await db.query(
    'SELECT username,roles,keeper_site_ids,manager_site_ids FROM public.dashboard_admins WHERE id=$1 FOR SHARE',
    [actor.id],
  );
  requireValue(
    current &&
      current.username === actor.username &&
      roles.some((role) => allowed(actor, site, role) && allowed(current, site, role)),
    'warehouse access denied',
    403,
  );
}

export class WarehouseReceipts {
  constructor(pg, sales) {
    this.pg = pg;
    this.sales = sales;
  }

  async list(actor, query = {}) {
    const sites = scope(actor);
    const offset = Number(query.offset ?? 0);
    requireValue(Number.isSafeInteger(offset) && offset >= 0);
    const search = String(query.search ?? '')
      .trim()
      .slice(0, 250);
    const { rows } = await this.pg.query(
      `SELECT ${columns},w.address,s.asset,trim_scale(s.net)::text AS net,
    s.reviewed_by AS quoted_by,s.status AS sale_status,s.verified_at,s.expires_at
    FROM public.cash_intakes r JOIN public.cash_sites w ON w.id=r.site_id
    LEFT JOIN public.cash_sales s ON s.id=r.sale_id
    WHERE ($1::uuid[] IS NULL OR r.site_id=ANY($1)) AND ($2='' OR r.status=$2)
    AND ($3::uuid IS NULL OR r.site_id=$3) AND ($4='' OR
      strpos(lower(concat_ws(' ',r.reference,'WH-'||r.serial,r.keeper,r.reviewer,w.address,r.sale_id)),lower($4))>0)
    ORDER BY r.serial DESC LIMIT 51 OFFSET $5`,
      [sites, query.status ?? '', query.site_id ? uuid(query.site_id) : null, search, offset],
    );
    const warehouses = await this.pg.query(
      'SELECT id,address,available FROM public.cash_sites WHERE $1::uuid[] IS NULL OR id=ANY($1) ORDER BY address',
      [sites],
    );
    const sales = rolesOf(actor).includes('warehouse_keeper')
      ? (
          await this.pg.query(
            `SELECT s.id,s.site_id,s.amount,s.asset,trim_scale(s.net)::text net,s.verified_at,s.expires_at,
    u.first_name,u.last_name,right(u.national_id,4) id_suffix FROM public.cash_sales s JOIN exchange.users u ON u.id=s.user_id
    WHERE s.site_id=ANY($1::uuid[]) AND s.status='quoted' AND s.expires_at>now()
    AND NOT EXISTS(SELECT FROM public.cash_intakes r WHERE r.sale_id=s.id AND r.status<>'rejected')
    ORDER BY s.verified_at DESC NULLS LAST,s.created_at DESC`,
            [actor.keeper_site_ids],
          )
        ).rows
      : [];
    return { receipts: rows.slice(0, 50), has_more: rows.length > 50, sites: warehouses.rows, sales };
  }

  async document(actor, id) {
    const {
      rows: [row],
    } = await this.pg.query(
      `SELECT document FROM public.cash_intakes WHERE id=$1
      AND ($2::uuid[] IS NULL OR site_id=ANY($2))`,
      [uuid(id), scope(actor)],
    );
    requireValue(row?.document, 'document unavailable', 404);
    return Buffer.from(row.document);
  }

  async submit(actor, body) {
    const site = uuid(body.site_id);
    requireValue(allowed(actor, site, 'warehouse_keeper'), 'assigned keeper required', 403);
    requireValue(body.cash_checked === true, 'count and authenticity check required');
    const intake = {
      site_id: site,
      amount: amount(body.amount),
      keeper: actor.username,
      sale_id: body.sale_id === undefined ? null : uuid(body.sale_id),
    };
    const reference = label(body.reference);
    const image = await evidence(body.document);
    return withTransaction(this.pg, async (db) => {
      await authorize(db, actor, site, ['warehouse_keeper']);
      if (intake.sale_id) {
        requireValue(body.identity_checked === true, 'identity check required');
        await this.sales.checkIntake(db, intake, body.national_id);
      }
      const {
        rows: [row],
      } = await db.query(
        `INSERT INTO public.cash_intakes AS r
       (site_id,sale_id,amount,reference,document,keeper_id,keeper)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING ${columns}`,
        [site, intake.sale_id, intake.amount, reference, image, actor.id, actor.username],
      );
      requireValue(row, 'duplicate receipt or sale', 409);
      return row;
    });
  }

  decide(actor, id, body) {
    return withTransaction(this.pg, async (db) => {
      const {
        rows: [r],
      } = await db.query(
        `SELECT ${columns},r.keeper_id FROM public.cash_intakes r
       WHERE id=$1 AND ($2::uuid[] IS NULL OR site_id=ANY($2)) FOR UPDATE`,
        [uuid(id), scope(actor)],
      );
      requireValue(r, 'receipt not found', 404);
      await authorize(db, actor, r.site_id, ['admin', 'warehouse_admin']);
      requireValue(
        Number(r.keeper_id) !== actor.id && r.keeper !== actor.username,
        'independent approval required',
        403,
      );
      const approve = body.action === 'approve';
      requireValue(approve || body.action === 'reject', 'invalid decision');
      const status = approve ? 'approved' : 'rejected';
      if (r.status === status && r.reviewer === actor.username) return { status, replayed: true };
      requireValue(r.status === 'pending', 'receipt already reviewed', 409);
      if (approve) {
        requireValue(body.document_checked === true, 'verify the receipt document');
        await db.query(
          `INSERT INTO public.cash_receipts(reference,site_id,amount,received_by)
         VALUES($1,$2,$3,$4)`,
          [r.reference, r.site_id, r.amount, r.keeper],
        );
        const stock = await db.query(
          `UPDATE public.cash_sites SET available=available+$2 WHERE id=$1
         AND available<=2147483647-$2 RETURNING id`,
          [r.site_id, r.amount],
        );
        requireValue(stock.rows.length, 'warehouse capacity exceeded', 409);
        if (r.sale_id) await this.sales.postSale(db, r, actor.username);
      }
      await db.query(
        `UPDATE public.cash_intakes SET status=$2,reviewer_id=$3,reviewer=$4,
       reviewed_at=clock_timestamp(),reason=$5 WHERE id=$1`,
        [id, status, actor.id, actor.username, approve ? null : label(body.reason)],
      );
      return { status, replayed: false };
    });
  }
}
