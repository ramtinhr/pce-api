export class WithdrawalOtpRepository {
  async latest(client, phone) {
    return (await client.query(`SELECT *, expires_at<=now() AS expired
      FROM public.marketbot_withdrawal_challenges WHERE phone=$1
      ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [phone])).rows[0];
  }
  async fail(client, id) {
    await client.query('UPDATE public.marketbot_withdrawal_challenges SET attempts=attempts+1 WHERE id=$1', [id]);
  }
  async consume(client, id) {
    await client.query('UPDATE public.marketbot_withdrawal_challenges SET consumed_at=now() WHERE id=$1', [id]);
  }
}
