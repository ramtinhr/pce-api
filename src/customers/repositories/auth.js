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
  async replaceChallenge({ id, phone, ip, codeHash, ttlSeconds }) {
    await this.client.query(
      `UPDATE ${this.challenges} SET consumed_at=now() WHERE phone=$1 AND consumed_at IS NULL`,
      [phone],
    );
    await this.client.query(
      `INSERT INTO ${this.challenges}(id,phone,ip,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+($5::int*interval '1 second'))`,
      [id, phone, ip, codeHash, ttlSeconds],
    );
  }
  async purgeChallenges() {
    await this.client.query(
      `DELETE FROM ${this.challenges} WHERE created_at<now()-interval '1 day'`,
    );
  }
  async findChallenge(id) {
    const { rows } = await this.client.query(
      `SELECT *,expires_at<=now() AS expired FROM ${this.challenges} WHERE id=$1 FOR UPDATE`,
      [id],
    );
    return rows[0] ?? null;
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
  async createUser(phone, username) {
    const { rows } = await this.client.query(
      `INSERT INTO exchange.users(username,display_name,phone,status,is_demo,created_by) VALUES($1,$2,$2,'active',false,'customer') ON CONFLICT(phone) WHERE phone IS NOT NULL DO UPDATE SET phone=EXCLUDED.phone RETURNING *`,
      [username, phone],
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
