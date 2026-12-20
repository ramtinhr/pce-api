import { withTransaction } from '../../shared/infrastructure/db.js';

/** Database access for customer identity; it knows nothing about HTTP or SMS. */
export class CustomerAuthRepository {
  constructor(pg, { challenges = 'marketbot_customer_challenges' } = {}) {
    if (!['marketbot_customer_challenges', 'marketbot_withdrawal_challenges'].includes(challenges)) throw new Error('invalid challenge table');
    this.challenges = challenges;
    this.pg = pg;
  }
  transaction(work) {
    return withTransaction(this.pg, (client) =>
      work(new AuthTransaction(client, this.challenges)),
    );
  }
  async findSession(tokenHash) {
    const { rows } = await this.pg.query(
      "SELECT u.* FROM marketbot_customer_sessions s JOIN exchange.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status='active' AND s.phone=u.phone",
      [tokenHash],
    );
    return rows[0] ?? null;
  }
  async deleteSession(tokenHash) {
    await this.pg.query(
      'DELETE FROM marketbot_customer_sessions WHERE token_hash=$1',
      [tokenHash],
    );
  }
}

class AuthTransaction {
  constructor(client, challenges = 'marketbot_customer_challenges') {
    this.challenges = challenges;
    this.client = client;
  }
  async lockPhone(phone) {
    await this.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `customer-phone:${phone}`,
    ]);
  }
  async lockSender(ip, phone) {
    await this.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `customer-ip:${ip}`,
    ]);
    await this.lockPhone(phone);
  }
  async sendUsage(phone, ip) {
    const { rows } = await this.client.query(
      `SELECT count(*) FILTER(WHERE phone=$1)::int AS n,count(*) FILTER(WHERE ip=$2)::int AS ip_n,extract(epoch FROM(now()-max(created_at) FILTER(WHERE phone=$1))) AS elapsed FROM ${this.challenges} WHERE created_at>now()-interval '1 hour' AND(phone=$1 OR ip=$2)`,
      [phone, ip],
    );
    return rows[0];
  }
  async replaceChallenge({ id, phone, ip, codeHash, ttlSeconds, intentHash = null, purpose = 'login' }) {
    const unverified = this.challenges === 'marketbot_customer_challenges' ? ' AND signup_token_hash IS NULL' : '';
    await this.client.query(
      `UPDATE ${this.challenges} SET consumed_at=now() WHERE phone=$1 AND consumed_at IS NULL${unverified}`,
      [phone],
    );
    await this.client.query(
      `INSERT INTO ${this.challenges}(id,phone,ip,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+($5::int*interval '1 second'))`,
      [id, phone, ip, codeHash, ttlSeconds],
    );
    if (this.challenges === 'marketbot_withdrawal_challenges')
      await this.client.query('UPDATE public.marketbot_withdrawal_challenges SET intent_hash=$2 WHERE id=$1', [id, intentHash]);
    else if (purpose === 'signup')
      await this.client.query("UPDATE public.marketbot_customer_challenges SET purpose='signup' WHERE id=$1", [id]);
  }
  async purgeChallenges() {
    await this.client.query(
      `DELETE FROM ${this.challenges} WHERE created_at<now()-interval '1 day'`,
    );
  }
  async findChallenge(id) {
    const { rows } = await this.client.query(
      `SELECT *,expires_at<=clock_timestamp() AS expired FROM ${this.challenges} WHERE id=$1 FOR UPDATE`,
      [id],
    );
    return rows[0] ?? null;
  }
  async lockCustomerChallenge({ id = null, tokenHash = null }) {
    const { rows } = await this.client.query(
      'SELECT id,phone FROM public.marketbot_customer_challenges WHERE id=$1 OR signup_token_hash=$2',
      [id, tokenHash],
    );
    const challenge = rows[0];
    if (!challenge) return null;
    await this.lockPhone(challenge.phone);
    return this.findChallenge(challenge.id);
  }
  async verifySignupPhone(id, tokenHash) {
    await this.client.query(
      "UPDATE public.marketbot_customer_challenges SET signup_token_hash=$2,expires_at=clock_timestamp()+interval '10 minutes' WHERE id=$1",
      [id, tokenHash],
    );
  }
  async reserveSignupEmail(id, email, ip, codeHash) {
    for (const key of [`signup-email-ip:${ip}`, `signup-email:${email}`]) {
      await this.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    }
    const { rows: [usage] } = await this.client.query(
      `SELECT count(*) FILTER (WHERE signup_email=$1)::int AS email_count,
              count(*) FILTER (WHERE email_ip=$2)::int AS ip_count
         FROM public.marketbot_customer_challenges
        WHERE email_sent_at>clock_timestamp()-interval '1 hour' AND (signup_email=$1 OR email_ip=$2)`,
      [email, ip],
    );
    if (usage.email_count >= 5 || usage.ip_count >= 20) return false;
    const result = await this.client.query(
      `UPDATE public.marketbot_customer_challenges
          SET signup_email=$2,email_ip=$3,email_code_hash=$4,email_sent_at=clock_timestamp()
        WHERE id=$1 AND expires_at>clock_timestamp()`,
      [id, email, ip, codeHash],
    );
    return result.rowCount === 1;
  }
  async recordEmailFailure(id) {
    await this.client.query('UPDATE public.marketbot_customer_challenges SET email_attempts=email_attempts+1 WHERE id=$1', [id]);
  }
  async recordFailure(id) {
    await this.client.query(
      `UPDATE ${this.challenges} SET attempts=attempts+1 WHERE id=$1`,
      [id],
    );
  }
  async findUser(phone) {
    const { rows } = await this.client.query(
      'SELECT * FROM exchange.users WHERE phone=$1 FOR UPDATE',
      [phone],
    );
    return rows[0] ?? null;
  }
  async createSignupUser(phone, username, profile, email) {
    const { rows } = await this.client.query(
      `INSERT INTO exchange.users(username,display_name,phone,first_name,last_name,national_id,email,referral_id,signup_completed_at,status,is_demo,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),'active',false,'customer') ON CONFLICT DO NOTHING RETURNING *`,
      [username, `${profile.firstName} ${profile.lastName}`, phone, profile.firstName, profile.lastName, profile.nationalId, email, profile.referralId],
    );
    return rows[0];
  }
  async createSession(tokenHash, user) {
    await this.client.query(
      "INSERT INTO marketbot_customer_sessions(token_hash,user_id,phone,expires_at) VALUES($1,$2,$3,now()+interval '30 days')",
      [tokenHash, user.id, user.phone],
    );
  }
  async consumeChallenge(id) {
    await this.client.query(
      `UPDATE ${this.challenges} SET consumed_at=now() WHERE id=$1`,
      [id],
    );
  }
}
